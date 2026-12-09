/**
 * Agent 内置协作会话工具
 *
 * 通过 Pi custom tools 暴露 Proma Agent 子会话委派能力。
 * Skill 负责判断何时协作；这里负责受控创建真实 Agent 会话、运行、等待和停止。
 */

import { randomUUID } from 'node:crypto'
import type {
  AgentDelegationRole,
  AgentDelegationStatus,
  AgentMessage,
  AgentSessionMeta,
  AgentStreamPayload,
  AskUserRequest,
  NanjuDelegationSlot,
  PermissionRequest,
  PromaPermissionMode,
  SDKMessage,
} from '@proma/shared'
import { isNanjuDelegationSlot } from '@proma/shared'
import {
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import {
  runRegisteredHeadlessAgent,
  stopRegisteredAgent,
} from './agent-headless-runner-registry'
import {
  MAX_RUNNING_DELEGATIONS_PER_PARENT,
  buildRecoveredDelegationState,
  buildDelegationTaskWithSharedContext,
  buildDelegationPrompt,
  createToolCallIdempotencyCache,
  resolveDelegationPermissionMode,
} from './agent-collaboration-utils'
import { assertEnabledModelForChannel, listEnabledAgentModelsForChannel, pickDefaultModelForChannel } from './agent-model-selection'
import { findNanjuFallbackProject, getFallbackChain, recordModelFallbackUsed, shouldSkipFallbackChainForDelegation, type ModelEndpoint } from './nanju-model-fallback'
import { waitForLiveRecords as waitForLiveRecordsPure } from './agent-collaboration-wait'

export interface CollaborationToolContext {
  sessionId: string
  channelId: string
  modelId?: string
  workspaceId?: string
  /** W13：工作区 slug（nanju fallback 链的范围判定与埋点路径用；普通会话可不传） */
  workspaceSlug?: string
  permissionMode?: PromaPermissionMode
  triggeredBy?: 'user' | 'automation' | 'delegation'
}

interface CollaborationToolResult extends Record<string, unknown> {
  content: Array<{ type: 'text'; text: string }>
}

interface DelegationRecord {
  delegationId: string
  parentSessionId: string
  childSessionId: string
  channelId: string
  modelId?: string
  title: string
  role: AgentDelegationRole
  goal: string
  permissionMode: PromaPermissionMode
  status: AgentDelegationStatus
  startedAt: number
  completedAt?: number
  error?: string
  resultSummary?: string
  completion: Promise<void>
  resolveCompletion: () => void
  /** v2.4：nanju_clarify_proxy 代理委派标记（独立时钟/渠道固定/工具面封闭的判定源） */
  nanjuProxy?: boolean
  /**
   * W-B B2：委派槽位（内部 producer 权威写入；公开工具入口不可设置）。
   * 由 startDelegation 从内部参数 args.slot 写入，并同步到子会话 meta。
   */
  slot?: NanjuDelegationSlot
}


const MAX_WAIT_SECONDS = 2 * 60 * 60
const DEFAULT_WAIT_SECONDS = 30 * 60
/**
 * W24/M-1 修复（用户裁定 2026-09-13 19:34）：南大向导 auto 开启项目的 wait 分段上限 = 2 分钟。
 * 背景：wait_for_delegations 不被 blocked 唤醒 → L1 白等默认 30min（实测体验≈20min），
 * 自动补全介入被拖慢、全链 6h 的主因。auto 项目分段轮询：每 2min 回到 L1 手里重估局面；
 * 通用 blocked 即唤醒（waitForLiveRecords）对所有会话生效。
 */
const NANJU_AUTO_WAIT_SECONDS = 2 * 60
const RESULT_SUMMARY_CHAR_LIMIT = 50_000
const DELEGATION_GOAL_CHAR_LIMIT = 1_000
/** live Map 中保留的已结束委派上限，超出时按完成时间清理最老的（持久化仍可回查） */
const MAX_RETAINED_FINISHED_DELEGATIONS = 200

const delegations = new Map<string, DelegationRecord>()
// Pi 的 provider/retry 流可能重放同一个 tool call；委派会创建真实会话，必须幂等。
const piDelegateAgentCalls = createToolCallIdempotencyCache<PiDelegationToolResult>()
const piDelegateAgentsCalls = createToolCallIdempotencyCache<PiBatchDelegationResult>()

// ===== 阻塞事件追踪（Level 1: Blocked Event Bubbling） =====

interface BlockedEvent {
  id: string
  delegationId: string
  childSessionId: string
  type: 'ask_user' | 'permission'
  askUserRequestId?: string
  askUserQuestions?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }> }>
  permissionRequestId?: string
  permissionToolName?: string
  resolved: boolean
  createdAt: number
  /**
   * v2.4 自动补完需求（D7 §4 类别门）：由 main 构造时按委派任务的 phase.role 固定映射
   * 赋值（deriveBlockedEventCategory，nanju-clarify-proxy-tool）；L2 声明不参与赋值
   * （AskUserRequest 无 category 位，L2 无写入载体）。未知/缺失 fail-closed 视为非 clarify。
   */
  category?: 'requirement-clarify' | 'design-preference' | 'other'
}

const blockedEvents = new Map<string, BlockedEvent>()

let _eventBusRef: import('./agent-event-bus').AgentEventBus | null = null

/**
 * 注册 EventBus（per-bus 幂等：同一 bus 重复调用只挂一次监听；换新 bus 则挂新监听）。
 * 生产环境 orchestrator 只调一次（同 bus → 行为不变）；测试环境各文件各自的假 bus
 * 都能拿到监听（旧实现的模块级单次守卫会让后跑的测试文件拿到死 handler）。
 */
export function registerCollaborationEventBus(eventBus: import('./agent-event-bus').AgentEventBus): void {
  if (_eventBusRef === eventBus) return
  _eventBusRef = eventBus

  eventBus.on((sessionId: string, payload: AgentStreamPayload) => {
    const record = Array.from(delegations.values()).find((d) => d.childSessionId === sessionId)
    if (!record || record.status !== 'running') return
    if (payload.kind !== 'proma_event') return

    const event = payload.event
    if (event.type === 'ask_user_request') {
      const req = event.request as AskUserRequest
      // v2.4 类别门（D7 §4）：main 按 phase.role 固定映射赋值（懒加载避免静态环）
      const { deriveBlockedEventCategory } = require('./nanju-clarify-proxy-tool') as typeof import('./nanju-clarify-proxy-tool')
      const blocked: BlockedEvent = {
        id: randomUUID(),
        delegationId: record.delegationId,
        childSessionId: sessionId,
        type: 'ask_user',
        askUserRequestId: req.requestId,
        askUserQuestions: req.questions.map((q) => ({
          question: q.question,
          header: q.header,
          options: q.options.map((o) => ({ label: o.label, description: o.description })),
        })),
        resolved: false,
        createdAt: Date.now(),
        category: deriveBlockedEventCategory(record.goal, record.title),
      }
      blockedEvents.set(blocked.id, blocked)

      eventBus.emit(record.parentSessionId, {
        kind: 'proma_event',
        event: {
          type: 'delegation_blocked' as const,
          delegationId: record.delegationId,
          blockedEvent: blocked,
        } as import('@proma/shared').PromaEvent,
      })
    }

    if (event.type === 'permission_request') {
      const req = event.request as PermissionRequest
      const blocked: BlockedEvent = {
        id: randomUUID(),
        delegationId: record.delegationId,
        childSessionId: sessionId,
        type: 'permission',
        permissionRequestId: req.requestId,
        permissionToolName: req.toolName,
        resolved: false,
        createdAt: Date.now(),
      }
      blockedEvents.set(blocked.id, blocked)

      eventBus.emit(record.parentSessionId, {
        kind: 'proma_event',
        event: {
          type: 'delegation_blocked' as const,
          delegationId: record.delegationId,
          blockedEvent: blocked,
        } as import('@proma/shared').PromaEvent,
      })
    }

    if (event.type === 'ask_user_resolved' || event.type === 'permission_resolved') {
      const requestId = 'requestId' in event ? (event as { requestId: string }).requestId : undefined
      if (requestId) {
        for (const be of blockedEvents.values()) {
          if (be.resolved) continue
          if (be.askUserRequestId === requestId || be.permissionRequestId === requestId) {
            be.resolved = true
            break
          }
        }
      }
    }
  })

  console.log('[协作工具] EventBus 阻塞事件监听已注册')
}

/**
 * W24-3：按 root 会话归属枚举运行中委派标题（向导图子步骤推导的事实源）。
 * 覆盖任意深度嵌套（L1 直接子委派 + L2 内部 inline AC 攻防孙委派——rootSessionId 链）；
 * nanjuProxy 代理委派除外（代答不是阶段工序）。
 */
export function listRunningDelegationTitlesByRoot(rootSessionId: string): string[] {
  const out: string[] = []
  for (const record of delegations.values()) {
    if (record.status !== 'running') continue
    if (record.nanjuProxy === true) continue
    if (record.parentSessionId === rootSessionId) {
      out.push(record.title)
      continue
    }
    // W24-3 实测修正：inline 委派（L2 内部 AC 攻防）不写 child meta（parentSessionId/
    // rootSessionId 均空）——改走 DelegationRecord.parentSessionId 查父会话 meta 的
    // rootSessionId（L2 由 L1 非 inline 委派创建，meta 齐全：root=L1）。
    const parentMeta = getAgentSessionMeta(record.parentSessionId)
    const parentRoot = parentMeta?.rootSessionId ?? parentMeta?.id
    if (parentRoot === rootSessionId) out.push(record.title)
  }
  return out
}

function getPendingBlockedEvents(delegationId: string): BlockedEvent[] {
  return Array.from(blockedEvents.values()).filter((be) => be.delegationId === delegationId && !be.resolved)
}

function getBlockedEventById(blockedEventId: string): BlockedEvent | undefined {
  return blockedEvents.get(blockedEventId)
}

/**
 * 清理内存中过多的已结束委派，避免 live Map 无界增长。
 * 仅清理 status !== 'running' 的记录；被清理项仍可通过持久化会话回查。
 */
function pruneFinishedDelegations(): void {
  const finished = Array.from(delegations.values()).filter((item) => item.status !== 'running')
  const excess = finished.length - MAX_RETAINED_FINISHED_DELEGATIONS
  if (excess <= 0) return
  finished
    .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
    .slice(0, excess)
    .forEach((item) => delegations.delete(item.delegationId))
}


/**
 * B2：公开工具入口剥离内部字段（slot）——L1/L2 无自报载体，视觉槽位权威只在内部
 * producer。此函数只用于工具 execute 分支；内部调用（startNanjuProxyDelegation 等）
 * 不经此处，slot 不会被剥离。
 */
function stripInternalDelegationFields<T extends DelegateAgentArgs>(args: T): T {
  const { slot: _internalSlot, ...rest } = args
  return rest as T
}

/**
 * B-a：主进程授权的独立视觉委派端点（唯一可信写入点 = orchestrator canUseTool）。
 *
 * 为什么需要它：L1 的 `delegate_agent` 入参由模型生成，不可信；而公开工具入口会剥离 `slot`
 * （stripInternalDelegationFields），所以「在 canUseTool 里改 toolInput」的写法会写入后立刻被剥掉。
 * 这里改用同进程共享的登记表：orchestrator 用 `resolveVisualValidatorSlotForProject`（config 驱动的
 * producer 权威）判定端点后登记，工具 execute 只在「委派目标与该端点完全一致」时补 slot。
 * 模型无法伪造：公开 schema 无 slot，登记值只能由主进程写入，且端点为 config 事实。
 */
const authorizedVisualEndpoints = new Map<string, { channelId: string; modelId: string }>()

/**
 * 登记/撤销某父会话被授权的独立视觉端点（orchestrator 在 L1 委派放行时调用）。
 * 传 null 表示撤销（非活跃项目/未配置/同端点自证等），避免陈旧登记跨阶段生效。
 */
export function registerAuthorizedVisualDelegationEndpoint(
  parentSessionId: string,
  endpoint: { channelId: string; modelId: string } | null,
): void {
  if (!endpoint) {
    authorizedVisualEndpoints.delete(parentSessionId)
    return
  }
  authorizedVisualEndpoints.set(parentSessionId, { channelId: endpoint.channelId, modelId: endpoint.modelId })
}

/** 供测试/诊断观察当前登记（不进工具面，不可由模型读写） */
export function getAuthorizedVisualDelegationEndpoint(
  parentSessionId: string,
): { channelId: string; modelId: string } | undefined {
  return authorizedVisualEndpoints.get(parentSessionId)
}

/**
 * B-a：按登记端点判定是否给该委派补内部 slot（端点是 channel+model 全等，判据与 gate 机制二同源）。
 * 已有内部 slot 的调用（startSlotBoundDelegation）保持不变。
 */
function applyAuthorizedDelegationSlot<T extends DelegateAgentArgs>(parentSessionId: string, args: T): T {
  if (isNanjuDelegationSlot(args.slot)) return args
  const endpoint = authorizedVisualEndpoints.get(parentSessionId)
  if (!endpoint) return args
  if ((args.channelId?.trim() ?? '') !== endpoint.channelId) return args
  if ((args.modelId?.trim() ?? '') !== endpoint.modelId) return args
  return { ...args, slot: 'visual-validator' }
}

function normalizeTitle(input: string | undefined, fallback: string): string {
  const trimmed = input?.trim()
  if (trimmed) return trimmed.slice(0, 80)
  return fallback.slice(0, 80)
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n\n[内容过长，已截断 ${text.length - limit} 字符]`
}

function assertNonBlank(value: string | undefined, field: string): string {
  const trimmed = value?.trim()
  if (!trimmed) {
    throw new Error(`${field} 不能为空`)
  }
  return trimmed
}

/** 允许子委派的会话注册表（南大向导 L2 角色子会话需要内部做 AC 审计） */
const sessionsAllowingSubDelegation = new Set<string>()

/** 检查指定会话是否允许创建协作子会话（用于 L2 内部 AC 审计） */
export function sessionAllowsSubDelegation(sessionId: string): boolean {
  return sessionsAllowingSubDelegation.has(sessionId)
}

// ===== 南大向导 L2 委派超时兑底查询接口（v0.17.64 Sprint C1） =====

/** 父会话下运行中委派的精简视图（orchestrator 轮询用，不暴露内部 Record） */
export interface RunningDelegationView {
  delegationId: string
  childSessionId: string
  title: string
  role: string
  /** 委派记录创建时间（毫秒；注意 continue_delegation 重派后不重置，超时计时以 orchestrator 侧首次观测为准） */
  startedAt: number
  /** 是否有未解决的阻塞事件（等用户回答/权限）：用户驱动的等待不计入烧钱超时 */
  hasPendingBlockedEvents: boolean
  /** v2.4：nanjuProxy 代理委派（独立时钟：软 5min/硬 10min 不因 blocked 重置，不计熔断） */
  isNanjuProxy?: boolean
  /** v2.4 兼容视图：nanju-ipc 关闭处置按 meta.nanjuProxy 形态消费（B 域接线字段，D7 §7） */
  meta?: { nanjuProxy?: boolean }
  /** W-B B2：内部 producer 写入的委派槽位（权威；缺省表示未标注） */
  slot?: NanjuDelegationSlot
}

/** 列出父会话下全部运行中委派（内存 live Map；重启后的遗留委派不在内） */
export function listRunningDelegationsForParent(parentSessionId: string): RunningDelegationView[] {
  return Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId && item.status === 'running')
    .map((item) => ({
      delegationId: item.delegationId,
      childSessionId: item.childSessionId,
      title: item.title,
      role: item.role,
      startedAt: item.startedAt,
      hasPendingBlockedEvents: getPendingBlockedEvents(item.delegationId).length > 0,
      isNanjuProxy: item.nanjuProxy === true,
      meta: item.nanjuProxy === true ? { nanjuProxy: true } : undefined,
      slot: item.slot,
    }))
}

/**
 * 程序化强停委派（stop_delegation 工具的内部通道，供 orchestrator 硬超时兑底使用）。
 * 找不到记录/状态非 running 时返回 stopped:false（幂等，不抛错）。
 */
export function forceStopDelegation(parentSessionId: string, delegationId: string): { stopped: boolean; note?: string } {
  try {
    const result = stopDelegation(parentSessionId, delegationId) as { stopped?: boolean; note?: string }
    return { stopped: result?.stopped === true, note: result?.note }
  } catch (e) {
    return { stopped: false, note: e instanceof Error ? e.message : String(e) }
  }
}

// ===== v2.4 自动补完需求（D7 §4）：nanjuProxy 代理委派内部接口（nanju-clarify-proxy-tool 专用） =====

/** 代理委派内部视图（提问方渠道直查/等待/答案提取；不暴露完整 DelegationRecord） */
export interface NanjuProxyDelegationInternals {
  delegationId: string
  childSessionId: string
  channelId: string
  modelId?: string
  title: string
  status: AgentDelegationStatus
  resultSummary?: string
  /** settle 兑底 promise（任何终态都会 resolve；与委派记录同生命周期） */
  completion: Promise<void>
}

/**
 * 创建 nanjuProxy 代理委派（inline:true + 最小 meta{nanjuProxy:true} +
 * allowSubDelegation:false + 渠道固定跳 fallback 链）。仅 nanju-clarify-proxy-tool
 * 调用——不走 delegate_agent 工具面，L1/L2 无自报载体。
 */
export function startNanjuProxyDelegation(
  ctx: CollaborationToolContext,
  args: { channelId: string; modelId: string; task: string; title: string },
): NanjuProxyDelegationInternals {
  const parent = assertCanCreateDelegation(ctx)
  const { record } = startDelegation(ctx, parent, {
    task: args.task,
    title: args.title,
    channelId: args.channelId,
    modelId: args.modelId,
    inline: true,
    allowSubDelegation: false,
    nanjuProxy: true,
  })
  return {
    delegationId: record.delegationId,
    childSessionId: record.childSessionId,
    channelId: record.channelId,
    modelId: record.modelId,
    title: record.title,
    status: record.status,
    resultSummary: record.resultSummary,
    completion: record.completion,
  }
}

/**
 * B2：内部 slot 绑定的委派（供 orchestrator/I 接线；**不经公开工具面**）。
 *
 * 与 delegate_agent 的区别：slot 由内部 producer 权威传入（不进工具 schema），
 * startDelegation 会把它写入 DelegationRecord.slot 与子会话 meta.delegationSlot。
 * 公开工具入口会剥离 slot（stripInternalDelegationFields），所以 L1/L2 无法伪造。
 */
export function startSlotBoundDelegation(
  ctx: CollaborationToolContext,
  args: DelegateAgentArgs & { slot: NanjuDelegationSlot },
): PiDelegationToolResult {
  const parent = assertCanCreateDelegation(ctx)
  const created = startDelegation(ctx, parent, args)
  return {
    delegationId: created.record.delegationId,
    effectivePermissionMode: created.effectivePermissionMode,
    effectiveModelId: created.effectiveModelId,
  }
}

/** 直查代理/普通委派内部视图（main 内部直查，不经导出视图；找不到/非本会话返回 undefined） */
export function getNanjuProxyDelegationInternals(
  parentSessionId: string,
  delegationId: string,
): NanjuProxyDelegationInternals | undefined {
  const record = delegations.get(delegationId)
  if (!record || record.parentSessionId !== parentSessionId) return undefined
  return {
    delegationId: record.delegationId,
    childSessionId: record.childSessionId,
    channelId: record.channelId,
    modelId: record.modelId,
    title: record.title,
    status: record.status,
    resultSummary: record.resultSummary,
    completion: record.completion,
  }
}

/** 类别门输入：取指定委派下指定 blocked 事件（含 category；不存在/已清理返回空） */
export function getBlockedEventsForClarifyProxy(
  delegationId: string,
  blockedEventIds: readonly string[],
): Array<{
  id: string
  category?: 'requirement-clarify' | 'design-preference' | 'other'
  resolved: boolean
  askUserRequestId?: string
  questions?: Array<{ question: string; options: Array<{ label: string; description?: string }> }>
}> {
  const wanted = new Set(blockedEventIds)
  return Array.from(blockedEvents.values())
    .filter((be) => be.delegationId === delegationId && wanted.has(be.id))
    .map((be) => ({
      id: be.id,
      category: be.category,
      resolved: be.resolved,
      askUserRequestId: be.askUserRequestId,
      questions: be.askUserQuestions,
    }))
}

/** 代答回注：与 answer_delegation_question 同链路（askUserService + ask_user_resolved 广播） */
export function answerBlockedEventFromProxy(
  parentSessionId: string,
  blockedEventId: string,
  answers: Record<string, string>,
): { answered: boolean; note?: string } {
  const blocked = getBlockedEventById(blockedEventId)
  if (!blocked) return { answered: false, note: `阻塞事件不存在: ${blockedEventId}` }
  if (blocked.resolved) return { answered: false, note: '该阻塞事件已被解决' }
  const record = delegations.get(blocked.delegationId)
  if (record && record.parentSessionId !== parentSessionId) {
    throw new Error(`委派不属于当前父会话: ${blocked.delegationId}`)
  }
  if (blocked.type === 'ask_user' && blocked.askUserRequestId) {
    // 动态 import：与 answer_delegation_question 保持同链路（服务惰性加载）
    const { askUserService } = require('./agent-ask-user-service') as typeof import('./agent-ask-user-service')
    const sessionId = askUserService.respondToAskUser(blocked.askUserRequestId, answers)
    blocked.resolved = !!sessionId
    if (blocked.resolved && _eventBusRef) {
      _eventBusRef.emit(blocked.childSessionId, {
        kind: 'proma_event',
        event: { type: 'ask_user_resolved', requestId: blocked.askUserRequestId },
      })
    }
    return { answered: blocked.resolved, note: blocked.resolved ? undefined : 'askUserService 未找到待答请求' }
  }
  return { answered: false, note: `无法匹配阻塞事件类型（${blocked.type}）——代理只代答 ask_user` }
}

/** 列出运行中的 nanjuProxy 代理委派 id（关闭/升级 in-flight 处置数据源，D7 §7） */
export function listRunningNanjuProxyDelegations(parentSessionId: string): string[] {
  return Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId && item.status === 'running' && item.nanjuProxy === true)
    .map((item) => item.delegationId)
}

// ===== 南大 R1（W1）：委派生命周期事件订阅（additive；nanju 等待 Toast 数据源） =====

/** 委派生命周期事件（真值源：startDelegation / continue_delegation 重派 / markDelegationFinished） */
export interface DelegationLifecycleEvent {
  parentSessionId: string
  childSessionId: string
  delegationId: string
  title: string
  startedAt: number
  /** settle 时刻（start 事件缺省） */
  settledAt?: number
  phase: 'start' | 'done' | 'fail'
  /** fail 的原因摘要（completed 缺省） */
  reason?: string
}

type DelegationLifecycleListener = (event: DelegationLifecycleEvent) => void

const delegationLifecycleListeners = new Set<DelegationLifecycleListener>()

/** 订阅委派生命周期（返回退订函数；orchestrator 接线用，订阅方异常不影响委派） */
export function subscribeDelegationLifecycle(listener: DelegationLifecycleListener): () => void {
  delegationLifecycleListeners.add(listener)
  return () => { delegationLifecycleListeners.delete(listener) }
}

/** 通知生命周期监听者（additive 通知点；任一监听者抛错不影响其余与委派本身） */
function notifyDelegationLifecycle(event: DelegationLifecycleEvent): void {
  for (const listener of delegationLifecycleListeners) {
    try {
      listener(event)
    } catch { /* 监听者异常不影响委派 */ }
  }
}

interface DelegateAgentArgs {
  title?: string
  role?: AgentDelegationRole
  task: string
  expectedOutput?: string
  permissionMode?: PromaPermissionMode
  modelId?: string
  /** 南大向导扩展：跨渠道委派。指定后子会话使用此渠道而非父会话渠道。 */
  channelId?: string
  /** 南大向导扩展：内联子Agent。设为 true 时不创建侧边栏可见会话，
   *  在后台运行并将结果直接返回给调用方。用于不需要人工交互的角色委派。 */
  inline?: boolean
  /** 南大向导扩展：允许该子会话内部继续创建 inline 子会话（用于 AC 审计）。 */
  allowSubDelegation?: boolean
  /**
   * v2.4 自动补完需求（D7 §4，内部专用）：nanju_clarify_proxy 创建的代理委派。
   * 不暴露在 delegate_agent 工具 schema（L1/L2 无自报载体）——仅 startNanjuProxyDelegation
   * 内部通道传入：inline 最小 meta{nanjuProxy:true} + 渠道固定跳 fallback 链 + 独立时钟。
   */
  nanjuProxy?: boolean
  /**
   * W-B B2：委派槽位（**内部专用**，不暴露在 delegate_agent/delegate_agents 工具 schema）。
   * 权威来源为 nanju-router-prompt.resolvePhaseDelegationSlots（config/schema 驱动）；
   * 公开工具入口会剥离此字段（见 stripInternalDelegationFields），防 L1/L2 伪造内部身份。
   */
  slot?: NanjuDelegationSlot
}

interface StartDelegationResult {
  record: DelegationRecord
  effectivePermissionMode: PromaPermissionMode
  effectiveModelId?: string
}

interface PiDelegationToolResult {
  delegationId: string
  effectivePermissionMode: PromaPermissionMode
  effectiveModelId?: string
}

interface PiBatchDelegationResult {
  created: PiDelegationToolResult[]
  failures: Array<{ index: number; title?: string; error: string }>
}

function getRunningDelegationCount(parentSessionId: string): number {
  return Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId && item.status === 'running')
    .length
}

function createDelegationCompletion(): Pick<DelegationRecord, 'completion' | 'resolveCompletion'> {
  let resolveCompletion: () => void = () => {}
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  return { completion, resolveCompletion }
}

function assertCanCreateDelegation(
  ctx: CollaborationToolContext,
  requestedCount = 1,
): AgentSessionMeta | undefined {
  const parent = getAgentSessionMeta(ctx.sessionId)
  const delegationDepth = parent?.delegationDepth ?? 0

  if (ctx.triggeredBy === 'delegation' || delegationDepth > 0) {
    // 南大向导 L2 角色子会话允许创建 inline 子会话（用于 AC 审计）
    if (!sessionAllowsSubDelegation(ctx.sessionId)) {
      throw new Error('协作子会话不能继续创建新的子会话')
    }
  }

  const runningCount = getRunningDelegationCount(ctx.sessionId)
  if (runningCount + requestedCount > MAX_RUNNING_DELEGATIONS_PER_PARENT) {
    throw new Error(`当前父会话已有 ${runningCount} 个运行中的协作子会话，最多允许 ${MAX_RUNNING_DELEGATIONS_PER_PARENT} 个`)
  }

  if (!ctx.channelId) {
    throw new Error('创建协作子会话需要可用的 channelId')
  }
  if (!ctx.workspaceId) {
    throw new Error('创建协作子会话需要绑定项目')
  }

  return parent
}

function extractTextFromSdkMessage(message: SDKMessage): string[] {
  const record = message as Record<string, unknown>
  if (record.type !== 'assistant') return []

  const outerMessage = record.message
  if (!outerMessage || typeof outerMessage !== 'object') return []

  const content = (outerMessage as Record<string, unknown>).content
  if (!Array.isArray(content)) return []

  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const blockRecord = block as Record<string, unknown>
    if (blockRecord.type === 'text' && typeof blockRecord.text === 'string') {
      parts.push(blockRecord.text)
    }
  }
  return parts
}

function summarizeChildResult(childSessionId: string, messages?: AgentMessage[]): string {
  const lastAssistant = [...(messages ?? [])]
    .reverse()
    .find((message) => message.role === 'assistant' && message.content.trim().length > 0)
  if (lastAssistant) return truncateText(lastAssistant.content.trim(), RESULT_SUMMARY_CHAR_LIMIT)

  const sdkMessages = getAgentSessionSDKMessages(childSessionId)
  const sdkTexts: string[] = []
  for (const message of sdkMessages) {
    sdkTexts.push(...extractTextFromSdkMessage(message))
  }
  const text = sdkTexts.join('\n\n').trim()
  if (text) return truncateText(text, RESULT_SUMMARY_CHAR_LIMIT)

  return '子会话已结束，但未找到可摘要的 assistant 文本。请打开子会话查看完整记录。'
}

function markDelegationFinished(
  record: DelegationRecord,
  status: AgentDelegationStatus,
  fields: { error?: string; resultSummary?: string } = {},
): void {
  if (record.status !== 'running') return
  record.status = status
  record.completedAt = Date.now()
  record.error = fields.error
  record.resultSummary = fields.resultSummary
  updateAgentSessionMeta(record.childSessionId, { delegationStatus: status })
  record.resolveCompletion()
  // 南大 R1（W1）：settle 通知（completed→done；failed/cancelled/interrupted→fail，cancelled 附原因）
  notifyDelegationLifecycle({
    parentSessionId: record.parentSessionId,
    childSessionId: record.childSessionId,
    delegationId: record.delegationId,
    title: record.title,
    startedAt: record.startedAt,
    settledAt: record.completedAt,
    phase: status === 'completed' ? 'done' : 'fail',
    reason: fields.error ?? (status !== 'completed' ? `委派已${status === 'failed' ? '失败' : status === 'cancelled' ? '被停止' : '被中断'}` : undefined),
  })
}

function getDelegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    parentSessionId: record.parentSessionId,
    childSessionId: record.childSessionId,
    channelId: record.channelId,
    modelId: record.modelId,
    title: record.title,
    role: record.role,
    goal: record.goal,
    permissionMode: record.permissionMode,
    status: record.status,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    error: record.error,
    resultSummary: record.resultSummary,
    pendingBlockedEvents: getPendingBlockedEvents(record.delegationId),
    nanjuProxy: record.nanjuProxy === true,
    slot: record.slot,
  }
}

function listKnownDelegations(parentSessionId: string): Array<Record<string, unknown>> {
  const live = Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId)
    .map(getDelegationSummary)

  const liveIds = new Set(live.map((item) => item.delegationId))
  const persisted = listAgentSessions()
    .filter((session) => session.parentSessionId === parentSessionId && session.sourceDelegationId && !liveIds.has(session.sourceDelegationId))
    .map((session) => ({
      delegationId: session.sourceDelegationId,
      parentSessionId,
      childSessionId: session.id,
      channelId: session.channelId,
      modelId: session.modelId,
      title: session.title,
      role: session.delegationRole,
      goal: session.delegationGoal,
      permissionMode: session.permissionMode,
      status: session.delegationStatus,
      startedAt: session.createdAt,
      completedAt: session.delegationStatus && session.delegationStatus !== 'running' ? session.updatedAt : undefined,
    }))

  return [...live, ...persisted]
}

function getDelegationResult(parentSessionId: string, delegationId: string): Record<string, unknown> {
  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== parentSessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    return getDelegationSummary(live)
  }

  const session = getPersistedDelegationSession(parentSessionId, delegationId)
  if (!session) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }

  const resultSummary = session.delegationStatus && session.delegationStatus !== 'running'
    ? summarizeChildResult(session.id)
    : undefined

  return {
    delegationId,
    parentSessionId: session.parentSessionId ?? parentSessionId,
    childSessionId: session.id,
    channelId: session.channelId,
    modelId: session.modelId,
    title: session.title,
    role: session.delegationRole,
    goal: session.delegationGoal,
    permissionMode: session.permissionMode,
    status: session.delegationStatus,
    startedAt: session.createdAt,
    completedAt: session.delegationStatus && session.delegationStatus !== 'running' ? session.updatedAt : undefined,
    resultSummary,
  }
}

function findPersistedDelegationSessions(delegationId: string): AgentSessionMeta[] {
  return listAgentSessions()
    .filter((item) => item.sourceDelegationId === delegationId)
}

function getPersistedDelegationSession(parentSessionId: string, delegationId: string): AgentSessionMeta | undefined {
  const sessions = findPersistedDelegationSessions(delegationId)
  const scoped = sessions.find((item) => item.parentSessionId === parentSessionId)
  if (scoped) return scoped

  // 应用重启、恢复或旧数据修复后，父会话上下文可能暂时不完整。
  // delegationId 本身是 UUID；当全局只有唯一命中时，允许用它恢复，避免误报“当前会话下未找到”。
  // 但只有该会话未记录父会话、或父会话与当前一致时才接受，避免凭 UUID 跨父会话误恢复他人的委派。
  if (sessions.length !== 1) return undefined
  const unique = sessions[0]
  if (!unique) return undefined
  if (unique.parentSessionId == null || unique.parentSessionId === parentSessionId) {
    return unique
  }
  return undefined
}

function recoverDelegationRecordFromSession(
  parentSessionId: string,
  delegationId: string,
  session: AgentSessionMeta,
  fallbackPermissionMode: PromaPermissionMode | undefined,
  fallbackChannelId: string,
  fallbackModelId: string | undefined,
): DelegationRecord {
  const state = buildRecoveredDelegationState({
    // 与 getDelegationResult 保持一致：优先信任持久化记录里的父会话归属，
    // 仅在缺失时回落到当前会话上下文，避免两条恢复路径对 owner 判断不一致。
    parentSessionId: session.parentSessionId ?? parentSessionId,
    delegationId,
    session,
    fallbackPermissionMode,
  })
  const completionHandle = createDelegationCompletion()
  const record: DelegationRecord = {
    ...state,
    channelId: session.channelId ?? fallbackChannelId,
    modelId: session.modelId ?? fallbackModelId,
    ...completionHandle,
  }
  if (record.status !== 'running') {
    record.resolveCompletion()
    delegations.set(delegationId, record)
  }
  return record
}

function getDelegationRecordForContinuation(
  ctx: CollaborationToolContext,
  delegationId: string,
): DelegationRecord | undefined {
  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== ctx.sessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    return live
  }

  const session = getPersistedDelegationSession(ctx.sessionId, delegationId)
  if (!session) return undefined
  return recoverDelegationRecordFromSession(ctx.sessionId, delegationId, session, ctx.permissionMode, ctx.channelId, ctx.modelId)
}

interface WaitResolution {
  /** 仍在内存中、需要实际等待的委派 */
  liveRecords: DelegationRecord[]
  /** 不在内存、但持久化记录已是终态的委派（如应用重启后的遗留委派） */
  settled: Array<Record<string, unknown>>
}

/**
 * 解析等待目标：内存中的进行中委派照常等待；
 * 不在内存的委派回退到持久化记录（重启后遗留），已终态则直接计入完成。
 * 两处都查不到才抛错。
 */
function resolveWaitTargets(ids: string[], parentSessionId: string): WaitResolution {
  const liveRecords: DelegationRecord[] = []
  const settled: Array<Record<string, unknown>> = []
  for (const id of ids) {
    const record = delegations.get(id)
    if (record) {
      if (record.parentSessionId !== parentSessionId) {
        throw new Error(`委派不属于当前父会话: ${id}`)
      }
      liveRecords.push(record)
      continue
    }
    // 不在内存：回退到持久化记录；getDelegationResult 在完全找不到时抛错
    settled.push(getDelegationResult(parentSessionId, id))
  }
  return { liveRecords, settled }
}

function getFinishedDelegationCount(records: DelegationRecord[]): number {
  return records.filter((record) => record.status !== 'running').length
}

function waitForLiveRecords(
  records: DelegationRecord[],
  timeoutSeconds: number,
  liveTarget: number,
): Promise<'completed' | 'timeout' | 'blocked'> {
  // W24/M-1：实现抽至 agent-collaboration-wait（纯逻辑可单测）；此处注入真实阻塞计数
  return waitForLiveRecordsPure(records, timeoutSeconds, liveTarget, {
    countPendingBlocked: (delegationId: string) => getPendingBlockedEvents(delegationId).length,
  })
}

function getCurrentParentPermissionMode(
  parent: AgentSessionMeta | undefined,
  fallback: PromaPermissionMode | undefined,
): PromaPermissionMode | undefined {
  const latestParent = parent ? getAgentSessionMeta(parent.id) : undefined
  return latestParent?.permissionMode ?? parent?.permissionMode ?? fallback
}

function getAvailableAgentModels(ctx: CollaborationToolContext): Record<string, unknown> {
  const currentModelId = ctx.modelId?.trim() || undefined
  const summary = listEnabledAgentModelsForChannel(ctx.channelId, '读取协作子会话可用模型')
  return {
    channelId: summary.channelId,
    channelName: summary.channelName,
    provider: summary.provider,
    currentModelId,
    currentModelAvailable: currentModelId
      ? summary.models.some((model) => model.id === currentModelId)
      : false,
    models: summary.models.map((model) => ({
      ...model,
      current: model.id === currentModelId,
    })),
    modelCount: summary.models.length,
    note: summary.models.length > 0
      ? '创建协作子会话时，可从 models[].id 中选择 modelId；不传则继承 currentModelId。'
      : '当前渠道没有启用的 Agent 模型，请先在渠道设置中启用模型。',
  }
}

function stopDelegation(parentSessionId: string, delegationId: string): Record<string, unknown> {
  const record = delegations.get(delegationId)
  if (!record) {
    // 不在内存：可能是应用重启后的遗留委派。回退到持久化记录（完全找不到才抛错），无法主动停止
    return {
      delegation: getDelegationResult(parentSessionId, delegationId),
      stopped: false,
      note: '该委派不在当前运行内存中（可能因应用重启已中断），无法主动停止。',
    }
  }
  if (record.parentSessionId !== parentSessionId) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }
  if (record.status !== 'running') {
    return {
      delegation: getDelegationSummary(record),
      stopped: false,
    }
  }

  stopRegisteredAgent(record.childSessionId)
  // AC Z-4（v0.17.65）：停止即清理该委派的未决阻塞事件（置 resolved，保留事件记录可回查）。
  // continue_delegation 重派会复用同一 delegationId——若陈旧 blocked 事件残留，观察哨
  // （nanju-delegation-watch）会把重派误判为「等用户」而豁免硬超时，挂死无法兑底。
  for (const be of blockedEvents.values()) {
    if (be.delegationId === delegationId && !be.resolved) be.resolved = true
  }
  markDelegationFinished(record, 'cancelled')
  return {
    delegation: getDelegationSummary(record),
    stopped: true,
  }
}

function startDelegation(
  ctx: CollaborationToolContext,
  parent: AgentSessionMeta | undefined,
  args: DelegateAgentArgs,
): StartDelegationResult {
  const task = assertNonBlank(args.task, 'task')
  const delegationId = randomUUID()
  const role = args.role ?? 'custom'
  // B2：内部 slot（白名单校验；未知值不写入——回退文本检测由 gate 侧完成）
  const slot = isNanjuDelegationSlot(args.slot) ? args.slot : undefined
  const title = normalizeTitle(args.title, `协作：${task}`)
  const goal = truncateText(task, DELEGATION_GOAL_CHAR_LIMIT)
  const parentPermissionMode = getCurrentParentPermissionMode(parent, ctx.permissionMode)
  const permissionMode = resolveDelegationPermissionMode(
    parentPermissionMode,
    args.permissionMode,
  )
  // 目标渠道：未传则继承父会话渠道
  let effectiveChannelId = args.channelId && args.channelId.trim()
    ? args.channelId.trim()
    : ctx.channelId
  // W13 模型 fallback 让步链（nanju 会话范围限定）：显式 channel:model 委派的启动失败
  // （渠道/模型校验抛错，或 headless 启动/运行失败）按链降级重试，重试次数 ≤ 链长；
  // 每次降级埋点 model.fallback.used（原值→新值→原因）。委派内容（task/权限模式）不变
  // 只换执行模型——非「超范围」变更，不重复扣用户确认；全链失败走既有失败路径。
  // 范围限定：parent 会话必须是 nanju 项目绑定的 L1 调度员会话（findNanjuProjectBySession
  // 同模式）；普通 Proma 会话与 L2 内部 inline AC 委派不在保护范围（链为空 = 零行为变化）。
  // v2.4（D7 §4）：nanjuProxy 代理委派渠道固定——跳过 fallback 链（shouldSkipFallbackChain
  // ，代理价值在模型多样性，降级侵蚀；代理失败由工具 fallback:'human' 兑底）。
  const fallbackProject = shouldSkipFallbackChainForDelegation(args.nanjuProxy)
    ? undefined
    : findNanjuFallbackProject(ctx.workspaceSlug, ctx.sessionId)
  const fallbackChain = fallbackProject
    ? getFallbackChain(effectiveChannelId, args.modelId?.trim())
    : []
  let fallbackIndex = 0
  let fallbackFrom: ModelEndpoint = { channelId: effectiveChannelId, modelId: args.modelId?.trim() ?? '' }
  /** 推进降级链：返回下一端点或 null（链尽/不在范围）；埋点后自增游标 */
  const advanceFallback = (reason: string): ModelEndpoint | null => {
    if (fallbackIndex >= fallbackChain.length) return null
    const next = fallbackChain[fallbackIndex]
    if (!next) return null
    fallbackIndex += 1
    if (ctx.workspaceSlug) {
      recordModelFallbackUsed({
        workspaceSlug: ctx.workspaceSlug,
        project: fallbackProject,
        from: fallbackFrom,
        to: next,
        reason,
        context: { delegationTitle: title, parentSessionId: ctx.sessionId },
      })
    }
    fallbackFrom = next
    return next
  }
  // 目标模型：
  // - 显式传了 modelId → 校验属于目标渠道且已启用
  // - 跨渠道但未传 modelId → 自动选目标渠道第一个 enabled 模型
  //   （若沿用父会话 modelId，它属于另一个渠道，下游会以 API 400 失败）
  // - 同渠道且未传 → 继承父会话模型
  // W13：校验抛错（渠道不存在/模型未启用）时按链降级后重校（同步启动失败的重试点）
  let effectiveModelId: string | undefined
  let requestedModelId = args.modelId
  for (;;) {
    try {
      effectiveModelId = requestedModelId !== undefined
        ? assertEnabledModelForChannel({
            channelId: effectiveChannelId,
            modelId: requestedModelId,
            purpose: '创建协作子会话',
          })
        : effectiveChannelId !== ctx.channelId
          ? pickDefaultModelForChannel({ channelId: effectiveChannelId, purpose: '跨渠道协作子会话' })
          : ctx.modelId?.trim() || undefined
      break
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const next = advanceFallback(reason)
      if (!next) throw error
      effectiveChannelId = next.channelId
      requestedModelId = next.modelId
    }
  }

  const { completion, resolveCompletion } = createDelegationCompletion()

  // 内联模式：不创建可见的父子关系
  const inlineMode = args.inline === true
  const child = createAgentSession(title, effectiveChannelId, ctx.workspaceId, effectiveModelId)
  // 南大向导：允许子会话内部创建 inline 子会话（用于 AC 审计）
  if (args.allowSubDelegation === true) {
    sessionsAllowingSubDelegation.add(child.id)
  }
  if (!inlineMode) {
    const rootSessionId = parent?.rootSessionId ?? parent?.id ?? ctx.sessionId
    updateAgentSessionMeta(child.id, {
      parentSessionId: ctx.sessionId,
      rootSessionId,
      sourceDelegationId: delegationId,
      sourceAutomationId: parent?.sourceAutomationId,
      delegationRole: role,
      delegationStatus: 'running',
      delegationDepth: (parent?.delegationDepth ?? 0) + 1,
      delegationGoal: goal,
      permissionMode,
      ...(slot ? { delegationSlot: slot } : {}),
    })
  } else if (args.nanjuProxy === true) {
    // v2.4（D7 §4）：inline 代理委派写最小 meta——仅 {nanjuProxy:true}，不写
    // sourceDelegationId（避免 W19 未绑定写豁免扩散到普通 inline 会话）；路由门禁
    // 首分支（isNanjuProxySession）据此走代理工具面白名单（思考/WebSearch/WebFetch/Read/LS）。
    // 2026-12-09：代理会话在侧栏**完全不显示**（isNanjuProxySession 在树构建时 continue），
    // 所以不写 delegationParentSessionId。
    updateAgentSessionMeta(child.id, { nanjuProxy: true })
  } else if (slot) {
    // R3：inline（非代理）委派同样写 delegationSlot meta——视觉验证者按 prompt 要求走
    // inline:true，若只在 !inlineMode 写 meta，该槽位在 inline 路径永远写不进去（自相矛盾）。
    // 与 record.slot 保持同一事实：仅在内部 slot 存在时写，不新增其他 meta 字段。
    // B-a：updateAgentSessionMeta 白名单已含 delegationSlot，类型桥接已删除。
    // W25-fix (2026-12-09)：**同时写纯展示父链** delegationParentSessionId——否则 AC 审计/视觉
    // 验证等 inline 子会话会以顶层会话身份泄漏到侧栏（用户实测 8 个 AC 会话全部平铺）。
    // 注意：只写展示字段，**不写** parentSessionId/sourceDelegationId（后者会给 L2 子会话豁免
    // W19 未绑定写保护，等于给攻防子会话开项目写权限，源码 :1099-1101 已明确否决）。
    updateAgentSessionMeta(child.id, {
      delegationSlot: slot,
      delegationParentSessionId: ctx.sessionId,
    })
  } else if (inlineMode) {
    // 无 slot 的普通 inline 委派：同样需要展示父链，否则平铺。
    updateAgentSessionMeta(child.id, { delegationParentSessionId: ctx.sessionId })
  }

  const record: DelegationRecord = {
    delegationId,
    parentSessionId: ctx.sessionId,
    childSessionId: child.id,
    channelId: effectiveChannelId,
    modelId: effectiveModelId,
    title,
    role,
    goal,
    permissionMode,
    status: 'running',
    startedAt: Date.now(),
    completion,
    resolveCompletion,
    nanjuProxy: args.nanjuProxy === true ? true : undefined,
    slot,
  }
  delegations.set(delegationId, record)
  pruneFinishedDelegations()
  // 南大 R1（W1）：委派启动通知（渲染端等待 Toast 5s/30s 阈值计时起点）
  notifyDelegationLifecycle({
    parentSessionId: ctx.sessionId,
    childSessionId: child.id,
    delegationId,
    title,
    startedAt: record.startedAt,
    phase: 'start',
  })

  const prompt = buildDelegationPrompt({
    parentSessionId: ctx.sessionId,
    delegationId,
    role,
    task,
    expectedOutput: args.expectedOutput,
    allowSubDelegation: args.allowSubDelegation === true,
  })

  // W13：headless 启动/运行失败（promise 拒绝或 onError 回调——如渠道解析失败、
  // API 鉴权/模型错误）按链降级重试。generation 守卫：被降级取代的旧 run 的
  // onComplete/onError 回调直接丢弃——防旧 run 收尾回调把新 run 的 record 误标
  // completed/failed（runAgentHeadless 的 catch 分支会先 onError 后 onComplete 连发）。
  // 重试复用同一 delegationId/childSessionId：wait_for_delegations 等待不中断、
  // 委派内容不变不重复扣用户确认；record.channelId/modelId 随降级更新（可观测）。
  let runGeneration = 0
  const launchHeadlessRun = (runChannelId: string, runModelId: string | undefined): void => {
    const generation = ++runGeneration
    runRegisteredHeadlessAgent(
      {
        sessionId: child.id,
        userMessage: prompt,
        // 运行渠道必须用目标渠道（runChannelId），而不是父会话渠道：
        // orchestrator 会用这里的 channelId 解析 baseUrl/apiKey，若误传父渠道，
        // 请求会打到父渠道端点 + 子渠道模型名，直接 API 400（如智谱端点收到
        // deepseek-v4-pro 会报 1214 modelCode 不存在）。
        channelId: runChannelId,
        modelId: runModelId,
        workspaceId: ctx.workspaceId,
        permissionModeOverride: permissionMode,
        triggeredBy: 'delegation',
        startedAt: record.startedAt,
      },
      {
        source: 'delegation',
        originSessionId: ctx.sessionId,
        onError: (error) => {
          if (generation !== runGeneration) return
          const next = advanceFallback(error)
          if (next) {
            record.channelId = next.channelId
            record.modelId = next.modelId
            launchHeadlessRun(next.channelId, next.modelId)
            return
          }
          markDelegationFinished(record, 'failed', { error })
        },
        onComplete: (messages) => {
          if (generation !== runGeneration) return
          if (record.status !== 'running') return
          const resultSummary = summarizeChildResult(child.id, messages)
          markDelegationFinished(record, 'completed', { resultSummary })
        },
        onTitleUpdated: (updatedTitle) => {
          record.title = updatedTitle
        },
      },
    ).catch((error: unknown) => {
      if (generation !== runGeneration) return
      const message = error instanceof Error ? error.message : '未知错误'
      const next = advanceFallback(message)
      if (next) {
        record.channelId = next.channelId
        record.modelId = next.modelId
        launchHeadlessRun(next.channelId, next.modelId)
        return
      }
      markDelegationFinished(record, 'failed', {
        error: message,
      })
    })
  }
  launchHeadlessRun(effectiveChannelId, effectiveModelId)

  return { record, effectivePermissionMode: permissionMode, effectiveModelId }
}

// ===== Pi Runtime 桥接 =====

/**
 * 为 Pi runtime 构建协作会话工具定义。
 * 复用同一份内部状态（delegations Map、blocked events 等），
 * 只是用 Pi SDK 的 defineTool() + TypeBox schema 包装。
 */
export function buildPiCollaborationTools(
  sdk: typeof import('@earendil-works/pi-coding-agent'),
  ctx: CollaborationToolContext,
): unknown[] {
  const { Type } = require('typebox') as typeof import('typebox')

  const roleType = Type.Optional(Type.Union([
    Type.Literal('explore'),
    Type.Literal('research'),
    Type.Literal('implement'),
    Type.Literal('review'),
    Type.Literal('custom'),
  ], { description: '子任务角色' }))

  const delegateItemType = Type.Object({
    title: Type.Optional(Type.String({ description: '子会话标题' })),
    role: roleType,
    task: Type.String({ description: '发送给子 Agent 的完整任务说明' }),
    expectedOutput: Type.Optional(Type.String({ description: '希望子 Agent 最终返回的格式或要点' })),
    modelId: Type.Optional(Type.String({ description: '可选目标模型 ID' })),
  })
  function piJsonResult(payload: unknown): { content: Array<{ type: 'text'; text: string }>; details: unknown } {
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      details: payload,
    }
  }

  const tools: unknown[] = [
    sdk.defineTool({
      name: 'mcp__collaboration__list_available_agent_models',
      label: '列出可用模型',
      description: '列出当前父会话渠道下已启用、可用于协作子 Agent 的模型。需要给 delegate_agent/delegate_agents 指定 modelId 前应先调用此工具。',
      parameters: Type.Object({}),
      async execute() {
        return piJsonResult(getAvailableAgentModels(ctx))
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__delegate_agent',
      label: '委派子 Agent',
      description: '创建一个真实可见的 Proma 协作子 Agent 会话来并行处理独立子任务。只用于长耗时、可并行、需要追踪的任务。',
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: '子会话标题' })),
        role: roleType,
        task: Type.String({ description: '发送给子 Agent 的完整任务说明，必须自包含必要上下文' }),
        expectedOutput: Type.Optional(Type.String({ description: '希望子 Agent 最终返回的格式或要点' })),
        modelId: Type.Optional(Type.String({ description: '可选目标模型 ID（默认继承父会话模型）' })),
        channelId: Type.Optional(Type.String({ description: '跨渠道委派。指定后子会话使用此渠道（如 glm-zhipu, deepseek）。' })),
        inline: Type.Optional(Type.Boolean({ description: '内联子Agent（不在侧边栏创建会话）。适合不需要人工交互的角色委派，结果直接返回。' })),
        allowSubDelegation: Type.Optional(Type.Boolean({ description: '允许子会话内部创建 inline 子会话（南大向导 AC 审计用）。' })),
      }),
      async execute(toolCallId: string, params: unknown) {
        // B-a：先剥离模型自报 slot，再按主进程登记端点补权威 slot（端点全等才盖章）
        const args = applyAuthorizedDelegationSlot(ctx.sessionId, stripInternalDelegationFields(params as DelegateAgentArgs))
        const result = piDelegateAgentCalls.getOrCreate(ctx.sessionId, toolCallId, () => {
          const parent = assertCanCreateDelegation(ctx)
          const created = startDelegation(ctx, parent, args)
          return {
            delegationId: created.record.delegationId,
            effectivePermissionMode: created.effectivePermissionMode,
            effectiveModelId: created.effectiveModelId,
          }
        })
        return piJsonResult({
          delegation: getDelegationResult(ctx.sessionId, result.delegationId),
          effectivePermissionMode: result.effectivePermissionMode,
          effectiveModelId: result.effectiveModelId,
          note: '子会话已启动。需要结果时调用 wait_for_delegations。',
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__delegate_agents',
      label: '批量委派子 Agent',
      description: '批量创建多个真实可见的 Proma 协作子 Agent 会话。适合把同一大任务拆成多片并行处理。',
      parameters: Type.Object({
        sharedContext: Type.Optional(Type.String({ description: '批量子任务共用背景' })),
        items: Type.Array(delegateItemType, { description: '要创建的子会话列表，最多 50 个' }),
      }),
      async execute(toolCallId: string, params: unknown) {
        const raw = params as { sharedContext?: string; items: DelegateAgentArgs[] }
        // B2：公开工具入口剥离内部 slot 字段（批量项同样处理）；B-a：再按登记端点补权威 slot
        const args = { ...raw, items: (raw.items ?? []).map((item) => applyAuthorizedDelegationSlot(ctx.sessionId, stripInternalDelegationFields(item))) }
        const batch = piDelegateAgentsCalls.getOrCreate(ctx.sessionId, toolCallId, () => {
          const parent = assertCanCreateDelegation(ctx, args.items.length)
          const created: PiDelegationToolResult[] = []
          const failures: Array<{ index: number; title?: string; error: string }> = []
          args.items.forEach((item, index) => {
            try {
              const started = startDelegation(ctx, parent, {
                ...item,
                task: buildDelegationTaskWithSharedContext({
                  sharedContext: args.sharedContext,
                  task: item.task,
                }),
              })
              created.push({
                delegationId: started.record.delegationId,
                effectivePermissionMode: started.effectivePermissionMode,
                effectiveModelId: started.effectiveModelId,
              })
            } catch (error) {
              failures.push({
                index,
                title: item.title,
                error: error instanceof Error ? error.message : '未知错误',
              })
            }
          })
          return { created, failures }
        })
        return piJsonResult({
          delegations: batch.created.map((item) => getDelegationResult(ctx.sessionId, item.delegationId)),
          effectivePermissionModes: batch.created.map((item) => ({
            delegationId: item.delegationId,
            permissionMode: item.effectivePermissionMode,
          })),
          effectiveModels: batch.created.map((item) => ({
            delegationId: item.delegationId,
            modelId: item.effectiveModelId,
          })),
          failures: batch.failures,
          createdCount: batch.created.length,
          failedCount: batch.failures.length,
          maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__wait_for_delegations',
      label: '等待子会话完成',
      description: '等待一个或多个 Proma 协作子会话完成，并返回结构化结果摘要。',
      parameters: Type.Object({
        delegationIds: Type.Optional(Type.Array(Type.String(), { description: '要等待的委派 ID' })),
        mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
        minCompleted: Type.Optional(Type.Number({ description: 'mode=any 时至少等待完成的数量，默认 1' })),
        timeoutSeconds: Type.Optional(Type.Number({ description: '最长等待秒数，默认 1800；南大向导 auto 项目自动分段为 120 秒（W24/M-1）。检测到子会话阻塞事件会提前返回 status=blocked（不等到超时）' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationIds?: string[]; mode?: 'all' | 'any'; minCompleted?: number; timeoutSeconds?: number }
        const ids = args.delegationIds?.length
          ? args.delegationIds
          : Array.from(delegations.values())
            .filter((item) => item.parentSessionId === ctx.sessionId && item.status === 'running')
            .map((item) => item.delegationId)
        const { liveRecords, settled } = resolveWaitTargets(ids, ctx.sessionId)
        const totalTargets = liveRecords.length + settled.length
        if (totalTargets === 0) {
          return piJsonResult({ delegations: [], note: '没有找到可等待的协作委派' })
        }
        const mode = args.mode ?? 'all'
        const minCompleted = args.minCompleted ?? 1
        // W24/M-1：南大 auto 项目 wait 分段 2min（未显式传更短值时）；显式传值尊重但不放大
        const nanjuAutoProject = findNanjuFallbackProject(ctx.workspaceSlug, ctx.sessionId)
        const isNanjuAuto = nanjuAutoProject?.autoClarify?.enabled === true
        const requestedSeconds = args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS
        const timeoutSeconds = Math.min(
          isNanjuAuto ? Math.min(requestedSeconds, NANJU_AUTO_WAIT_SECONDS) : requestedSeconds,
          MAX_WAIT_SECONDS,
        )
        const targetCompleted = mode === 'all' ? totalTargets : Math.max(1, Math.min(minCompleted, totalTargets))
        const liveTarget = Math.max(0, targetCompleted - settled.length)
        const waitResult = liveRecords.length > 0
          ? await waitForLiveRecords(liveRecords, timeoutSeconds, liveTarget)
          : 'completed'
        const allDelegations = [...liveRecords.map(getDelegationSummary), ...settled]
        // W24/M-1：blocked 提前返回——把未解决阻塞事件带回给 L1（nanju auto → nanju_clarify_proxy；普通会话 → answer_delegation_question 或再 wait）
        const pendingBlockedEvents = waitResult === 'blocked'
          ? liveRecords.flatMap((record) =>
            getPendingBlockedEvents(record.delegationId).map((be) => ({
              id: be.id,
              delegationId: be.delegationId,
              type: be.type,
              category: be.category ?? 'other',
              question: be.askUserQuestions?.[0]?.question?.slice(0, 80) ?? be.permissionToolName ?? '',
            })))
          : []
        return piJsonResult({
          status: waitResult,
          mode,
          completedCount: allDelegations.filter((item) => item.status !== 'running').length,
          runningCount: allDelegations.filter((item) => item.status === 'running').length,
          delegations: allDelegations,
          ...(pendingBlockedEvents.length > 0
            ? {
              pendingBlockedEvents,
              note: '检测到子会话阻塞事件（等待应答），提前返回。南大向导 auto 模式：请立即调用 nanju_clarify_proxy（blockedEventIds）代答/代决；普通会话：answer_delegation_question 应答或处理后再次 wait_for_delegations。',
            }
            : waitResult === 'blocked'
              ? { note: '检测到子会话阻塞事件但已解除（竞态），如仍需结果请再次 wait_for_delegations。' }
              : {}),
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__list_delegations',
      label: '列出协作子会话',
      description: '列出当前父会话创建的 Proma 协作子会话及状态。',
      parameters: Type.Object({
        includeCompleted: Type.Optional(Type.Boolean({ description: '是否包含已完成委派，默认 true' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { includeCompleted?: boolean }
        const items = listKnownDelegations(ctx.sessionId)
        const delegationsResult = args.includeCompleted === false
          ? items.filter((item) => item.status === 'running')
          : items
        return piJsonResult({
          maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
          runningCount: delegationsResult.filter((item) => item.status === 'running').length,
          delegations: delegationsResult,
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__get_delegation_results',
      label: '读取子会话结果',
      description: '按委派 ID 读取一个或多个 Proma 协作子会话的结果摘要。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要读取结果的委派 ID 列表' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationIds: string[] }
        return piJsonResult({
          delegations: args.delegationIds.map((delegationId) => getDelegationResult(ctx.sessionId, delegationId)),
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__stop_delegation',
      label: '停止子会话',
      description: '停止一个正在运行的 Proma 协作子会话。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要停止的委派 ID' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string }
        return piJsonResult(stopDelegation(ctx.sessionId, args.delegationId))
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__stop_delegations',
      label: '批量停止子会话',
      description: '批量停止多个正在运行的 Proma 协作子会话。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要停止的委派 ID 列表' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationIds: string[] }
        return piJsonResult({
          results: args.delegationIds.map((delegationId) => stopDelegation(ctx.sessionId, delegationId)),
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__answer_delegation_question',
      label: '代答子会话问题',
      description: '代答协作子会话的阻塞问题或审批权限请求。从 delegation 的 pendingBlockedEvents 获取 blockedEventId。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '子会话所属的委派 ID' }),
        blockedEventId: Type.String({ description: '要回答的阻塞事件 ID' }),
        answers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'AskUserQuestion 的回答' })),
        permissionBehavior: Type.Optional(Type.Union([Type.Literal('allow'), Type.Literal('deny')])),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string; blockedEventId: string; answers?: Record<string, string>; permissionBehavior?: 'allow' | 'deny' }
        const blocked = getBlockedEventById(args.blockedEventId)
        if (!blocked) throw new Error(`阻塞事件不存在: ${args.blockedEventId}`)
        if (blocked.resolved) return piJsonResult({ answered: false, note: '该阻塞事件已被解决' })

        const record = delegations.get(blocked.delegationId)
        if (record && record.parentSessionId !== ctx.sessionId) {
          throw new Error(`委派不属于当前父会话: ${blocked.delegationId}`)
        }

        if (blocked.type === 'ask_user' && blocked.askUserRequestId) {
          const { askUserService } = await import('./agent-ask-user-service')
          const answers = args.answers ?? {}
          const sessionId = askUserService.respondToAskUser(blocked.askUserRequestId, answers)
          blocked.resolved = !!sessionId
          if (blocked.resolved && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'proma_event',
              event: { type: 'ask_user_resolved', requestId: blocked.askUserRequestId },
            })
          }
          return piJsonResult({ answered: blocked.resolved, type: 'ask_user' })
        }

        if (blocked.type === 'permission' && blocked.permissionRequestId) {
          const { permissionService } = await import('./agent-permission-service')
          const behavior = args.permissionBehavior ?? 'allow'
          const sessionId = permissionService.respondToPermission(blocked.permissionRequestId, behavior, false)
          blocked.resolved = !!sessionId
          if (blocked.resolved && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'proma_event',
              event: { type: 'permission_resolved', requestId: blocked.permissionRequestId, behavior },
            })
          }
          return piJsonResult({ answered: blocked.resolved, type: 'permission', behavior })
        }

        return piJsonResult({ answered: false, note: '无法匹配阻塞事件类型' })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__continue_delegation',
      label: '追加后续指令',
      description: '向已完成、已失败、已取消或已中断的协作子会话追加后续指令。子会话保留完整上下文继续执行。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要继续操作的委派 ID' }),
        message: Type.String({ description: '追加给子 Agent 的后续指令' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string; message: string }
        const record = getDelegationRecordForContinuation(ctx, args.delegationId)
        if (!record) throw new Error(`未找到当前会话下的委派: ${args.delegationId}`)
        if (record.status === 'running') {
          throw new Error(`委派正在运行中，无法追加指令: ${args.delegationId}`)
        }

        record.status = 'running'
        record.error = undefined
        record.resultSummary = undefined
        record.completedAt = undefined
        const completionHandle = createDelegationCompletion()
        record.completion = completionHandle.completion
        record.resolveCompletion = completionHandle.resolveCompletion

        updateAgentSessionMeta(record.childSessionId, { delegationStatus: 'running' })
        // 南大 R1（W1）：重派视作新一轮等待（渲染端重新计时；delegationId 不变）
        notifyDelegationLifecycle({
          parentSessionId: ctx.sessionId,
          childSessionId: record.childSessionId,
          delegationId: record.delegationId,
          title: record.title,
          startedAt: Date.now(),
          phase: 'start',
        })

        runRegisteredHeadlessAgent(
          {
            sessionId: record.childSessionId,
            userMessage: args.message,
            channelId: record.channelId,
            modelId: record.modelId,
            workspaceId: ctx.workspaceId,
            permissionModeOverride: record.permissionMode,
            triggeredBy: 'delegation',
            startedAt: Date.now(),
          },
          {
            source: 'delegation',
            originSessionId: ctx.sessionId,
            onError: (error) => {
              markDelegationFinished(record, 'failed', { error })
            },
            onComplete: (messages) => {
              if (record.status !== 'running') return
              const resultSummary = summarizeChildResult(record.childSessionId, messages)
              markDelegationFinished(record, 'completed', { resultSummary })
            },
            onTitleUpdated: () => {},
          },
        ).catch((error: unknown) => {
          markDelegationFinished(record, 'failed', {
            error: error instanceof Error ? error.message : '未知错误',
          })
        })

        const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), DEFAULT_WAIT_SECONDS * 1000))
        await Promise.race([record.completion, timeout])

        return piJsonResult({
          delegation: getDelegationSummary(record),
          note: record.status === 'running' ? '子会话仍在运行中（等待超时），可稍后用 wait_for_delegations 等待结果。' : undefined,
        })
      },
    }),
  ]

  // v2.4（D7 §4）：快消型 + autoClarify 开启时，向 L1 动态注册 nanju_clarify_proxy
  // （参照 harness 工具可见性控制模式：非 L1 会话/未开启项目零可见；懒加载避免静态环）。
  try {
    const { buildNanjuClarifyProxyTool } = require('./nanju-clarify-proxy-tool') as typeof import('./nanju-clarify-proxy-tool')
    const clarifyTool = buildNanjuClarifyProxyTool(sdk, {
      sessionId: ctx.sessionId,
      channelId: ctx.channelId,
      modelId: ctx.modelId,
      workspaceId: ctx.workspaceId,
      workspaceSlug: ctx.workspaceSlug,
    })
    if (clarifyTool) tools.push(clarifyTool)
  } catch (error) {
    console.warn('[协作工具] nanju_clarify_proxy 注册失败（不影响其余工具）:', error instanceof Error ? error.message : error)
  }

  return tools
}
