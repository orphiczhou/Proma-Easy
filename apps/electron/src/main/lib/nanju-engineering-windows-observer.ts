/**
 * W27｜Windows 机器观察器（host observer）：browser-file 验收项的宿主侧真实能力观察。
 *
 * 归属与边界（与 W27 设计 §3、real-evidence 协议冻结语义、linux-observer 五段式对齐）：
 * - 本模块是**宿主观察器**：持有刺激权（CDP 真实键入、真实 reload、宿主窗口最小化/还原、
 *   标准 Web Audio 注入）与系统观察权（宿主墙钟、CDP 引擎读回、Chromium 音频管线、
 *   CDP 视口截图）。只读系统事实，**不读项目自报**（`__pomoTestApi` 等页面钩子一律不作为
 *   事实源）、不解析项目 stdout、不写项目文件（探针 DOM/localStorage 用后即清理，
 *   不触碰磁盘上的交付物）。
 * - **刺激与观察分离**：产品行为（计时器业务、响铃、持久化正确性）由被验收工程项目实现，
 *   GWT 场景断言承担；本观察器只证「宿主在真实设备通道上刺激可达、引擎事实可读回且一致」。
 * - **全部依赖注入**：页面通道（CDP）、音频管线探针、宿主窗口、时钟、延时、随机 id 均由
 *   调用方注入；测试一律用 fake，不打真实网络、不真启动窗口。本模块**不 import electron**，
 *   默认装配（`createWindowsObserverDeps`）只依赖调用方注入的窄接口。
 * - **不虚构（fail-closed）**：任一观察点失败即整轮 `verdict:'rejected'`，登记会被 registry
 *   拒绝；宿主时钟未推进（finishedAt ≤ startedAt）同样 rejected。本模块不生成见证、不做
 *   登记（登记入口在 `nanju-engineering-real-gate.ts`），只产出 `EngineeringHostObserverRegistration`
 *   载荷，由调用方（agent-orchestrator）交给门禁票据登记。
 * - **kind 语义映射（协议冻结枚举裁决留痕，W27 设计 §3.1）**：枚举只有
 *   `hotkey|recording|asr|cursor-input|process|network` 六值。web 场景的走钟/持久化/可见性/
 *   截图取 `process`（宿主进程内引擎事实），输入取 `cursor-input`，音频管线取 `recording`。
 *   本版不扩枚举不改协议；语义扩展留待父层协议裁决。
 * - **observedVia 严格相等**：宿主观察接口名是固定常量，同时写进观察点声明与观察结果；
 *   门禁要求二者严格相等（`host-observation-missing`），因此不接收调用方自定义字符串。
 */
import { createHash, randomUUID } from 'node:crypto'

import { ENGINEERING_REAL_BOUNDARY_CODES } from './nanju-engineering-real-evidence'
import type {
  EngineeringObservationPoint,
  EngineeringRealClock,
  EngineeringRealObservation,
} from './nanju-engineering-real-evidence'
import type { EngineeringHostObserverRegistration } from './nanju-engineering-real-gate'

/* ------------------------------------------------------------------ */
/* 第 1 段：观察点与观察接口常量                                          */
/* ------------------------------------------------------------------ */

/** 六个机器观察点 id（`windows.*` 命名空间；与 W27 设计 §3.1 表一一对应）。 */
export const WINDOWS_OBSERVATION_POINT_IDS = {
  wallclockProgress: 'windows.timer.wallclock-progress',
  keyboardInput: 'windows.cursor-input.keyboard',
  storageReloadPersist: 'windows.storage.reload-persist',
  tabAudible: 'windows.audio.tab-audible',
  winMinimizeVisibility: 'windows.visibility.win-minimize',
  capturePng: 'windows.screen.capture-png',
} as const

/**
 * 宿主观察接口名（`observedVia`）：**固定常量**，同时写进观察点声明与观察结果。
 * 门禁要求二者严格相等，因此这里不接收调用方自定义字符串。
 */
export const WINDOWS_OBSERVATION_VIA = {
  wallclock: 'host.wallclock-vs-dom-sample',
  keyboard: 'host.cdp-input-dispatch',
  storage: 'host.cdp-reload-readback',
  audible: 'host.webcontents-currently-audible',
  visibility: 'host.electron-minimize-visibilitystate',
  capture: 'host.capture-viewport-png',
} as const

/**
 * 声明全部机器观察点（`machineObservable:true`）。登记时按 `selectObservationPoints`
 * 选出的子集作为该 testId 的 `points`；门禁据此逐点校验宿主实测。
 */
export function windowsObservationPoints(): EngineeringObservationPoint[] {
  return [
    { id: WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress, kind: 'process', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.wallclock },
    { id: WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, kind: 'cursor-input', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.keyboard },
    { id: WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, kind: 'process', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.storage },
    { id: WINDOWS_OBSERVATION_POINT_IDS.tabAudible, kind: 'recording', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.audible },
    { id: WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility, kind: 'process', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.visibility },
    { id: WINDOWS_OBSERVATION_POINT_IDS.capturePng, kind: 'process', machineObservable: true, observedVia: WINDOWS_OBSERVATION_VIA.capture },
  ]
}

/** 本观察器固定的结构性覆盖边界码（与 linux-observer 同源口径：项目驱动不独立 + 宿主观察受设备与时间约束）。 */
export function windowsCoverageBoundaryCodes(): string[] {
  return [
    ENGINEERING_REAL_BOUNDARY_CODES.projectDriverNotIndependent,
    ENGINEERING_REAL_BOUNDARY_CODES.hostObservationScope,
  ]
}

/** 协议 kind 冻结枚举（仅供测试对账；本模块不重定义语义）。 */
export const ENGINEERING_OBSERVATION_POINT_KINDS = ['hotkey', 'recording', 'asr', 'cursor-input', 'process', 'network'] as const

/* ------------------------------------------------------------------ */
/* 第 2 段：注入依赖——页面通道 / 音频探针 / 宿主窗口 / 时钟               */
/* ------------------------------------------------------------------ */

/** 页面内求值结果：ok=false 表示通道失败（超时/页面销毁/表达式异常），一律 fail-closed。 */
export interface WindowsObserverEvalOutcome {
  ok: boolean
  /** JSON 可序列化的页面返回值（表达式统一返回 plain object）。 */
  value?: unknown
  error?: string
}

/** 单个验收页会话句柄：观察器自开自关，不复用 suite 已关闭的标签。 */
export interface WindowsObserverPageSession {
  tabId: string
  /** 页面 URL（file:// 形态），供音频探针定位对应 webContents。 */
  pageUrl: string
}

/**
 * CDP 页面通道（宿主持有、isTrusted 语义与 suite 驱动同源）。
 * 实现侧（agent-orchestrator）用 BrowserController 装配；测试注入内存 fake。
 */
export interface WindowsObserverPageChannel {
  /** 以受管浏览器标签加载验收入口页（等待 load 完成）；失败抛错。 */
  openEntryPage(entryHtmlPath: string): Promise<WindowsObserverPageSession>
  closePage(session: WindowsObserverPageSession): Promise<void>
  evaluateInPage(session: WindowsObserverPageSession, expression: string): Promise<WindowsObserverEvalOutcome>
  /** 坐标级真实点击（isTrusted mouse 事件）。 */
  clickPoint(session: WindowsObserverPageSession, x: number, y: number): Promise<{ ok: boolean; error?: string }>
  /** 文本直入（Input.insertText，isTrusted beforeinput/input 管线）。 */
  insertText(session: WindowsObserverPageSession, text: string): Promise<{ ok: boolean; error?: string }>
  /** 真实 reload（保留 localStorage 等 Web 存储；与 loadFile 重载不同）。 */
  reloadPage(session: WindowsObserverPageSession): Promise<{ ok: boolean; error?: string }>
  /** 视口截图（Page.captureScreenshot），返回 base64 PNG。 */
  captureViewportPng(session: WindowsObserverPageSession): Promise<{ ok: boolean; base64?: string; error?: string }>
}

/** Chromium 音频管线事实探针：对应页面在 timeoutMs 内是否真实出声（isCurrentlyAudible）。 */
export interface WindowsObserverAudioProbe {
  /** 返回 audible=false 含「找不到对应 webContents」与「窗口内未出声」两种失败（via 字段区分）。 */
  waitUntilAudible(pageUrl: string, timeoutMs: number): Promise<{ audible: boolean; via: string }>
}

/** 宿主窗口句柄最小形状（Electron BrowserWindow 的结构子集；不 import electron）。 */
export interface WindowsObserverHostWindow {
  minimize(): void
  restore(): void
  isDestroyed(): boolean
}

/** 宿主主窗口提供者：默认装配由 agent-orchestrator 注入 getMainWindow()；测试注入受控窗口。 */
export interface WindowsObserverWindowVisibility {
  getHostWindow(): WindowsObserverHostWindow | null
}

export type WindowsObserverSleep = (ms: number) => Promise<void>
export type WindowsObserverRandomId = () => string

export interface WindowsObserverDeps {
  /** 与登记/门禁同源的宿主时钟（epoch 墙钟 + monotonic 单调钟）。 */
  clock: EngineeringRealClock
  /** 真实延时（默认 setTimeout）；fake 可瞬时推进 clock。 */
  sleep: WindowsObserverSleep
  /** 一次性 nonce 生成器（探针标记/防重放前缀用）。 */
  randomId: WindowsObserverRandomId
  page: WindowsObserverPageChannel
  audio: WindowsObserverAudioProbe
  window: WindowsObserverWindowVisibility
}

/* ------------------------------------------------------------------ */
/* 第 3 段：纯函数——场景特征 / 点集选择 / 探针表达式构建 / 校验            */
/* ------------------------------------------------------------------ */

/** 场景结构特征（从 steps.json 的 op 类型与文本池提取——非项目自报结论）。 */
export interface WindowsScenarioFeatures {
  /** 场景含 fill / press 输入类步骤。 */
  hasInputOp: boolean
  /** 场景含 reload 步骤。 */
  hasReloadOp: boolean
  /** 场景文本涉及响铃/提醒/声音（音频点在出声窗内验证音频管线）。 */
  mentionsAlert: boolean
  /** 场景文本涉及可见性/后台/最小化。 */
  mentionsVisibility: boolean
}

const SCENARIO_ALERT_PATTERN = /响铃|铃声|提醒|声音|音频|audio|alert|ring|bell|notify/i
const SCENARIO_VISIBILITY_PATTERN = /可见性|后台|visibility|hidden|最小化|minimi/i

export interface ParsedScenarioSummary {
  feature: string
  scenario: string
  steps: Array<{ kind: string; text: string; opType: string | null }>
}

/**
 * 解析单个 steps.json 文本为结构摘要（只取特征所需字段）。
 * 解析失败 / 结构不符抛错（调用方捕获后跳过该 testId 的机器观察，落回真人见证链）。
 */
export function parseScenarioSummary(raw: string): ParsedScenarioSummary {
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('场景文件不是 JSON 对象')
  const record = parsed as Record<string, unknown>
  if (typeof record.feature !== 'string' || typeof record.scenario !== 'string' || !Array.isArray(record.steps)) {
    throw new Error('场景文件缺少 feature/scenario/steps')
  }
  const steps: ParsedScenarioSummary['steps'] = []
  for (const step of record.steps) {
    if (!step || typeof step !== 'object') throw new Error('场景步骤结构不合法')
    const stepRecord = step as Record<string, unknown>
    const op = (stepRecord.op && typeof stepRecord.op === 'object' && !Array.isArray(stepRecord.op))
      ? stepRecord.op as Record<string, unknown>
      : null
    steps.push({
      kind: typeof stepRecord.kind === 'string' ? stepRecord.kind : '',
      text: typeof stepRecord.text === 'string' ? stepRecord.text : '',
      opType: op && typeof op.type === 'string' ? op.type : null,
    })
  }
  return { feature: record.feature, scenario: record.scenario, steps }
}

/**
 * 从多个场景文件文本提取结构特征（任一文件命中即置位）。
 * 解析失败整体抛错：无法可靠选点时**不猜**（fail-closed，由调用方落回真人见证链）。
 */
export function analyzeScenarioFeatures(rawScenarios: readonly string[]): WindowsScenarioFeatures {
  const features: WindowsScenarioFeatures = { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false }
  for (const raw of rawScenarios) {
    const summary = parseScenarioSummary(raw)
    for (const step of summary.steps) {
      if (step.opType === 'fill' || step.opType === 'press') features.hasInputOp = true
      if (step.opType === 'reload') features.hasReloadOp = true
    }
    const textPool = summary.feature + ' ' + summary.scenario + ' ' + summary.steps.map((step) => step.text).join(' ')
    if (SCENARIO_ALERT_PATTERN.test(textPool)) features.mentionsAlert = true
    if (SCENARIO_VISIBILITY_PATTERN.test(textPool)) features.mentionsVisibility = true
  }
  return features
}

/**
 * 点集选择规则（W27 设计 §3.2，纯函数可确定性测试）：
 * - 全部场景 → 走钟点 + 截图存证点；
 * - 含 fill/press → 输入点；含 reload → 持久化点；
 * - 涉及响铃/提醒 → 音频点；涉及可见性 → 可见性点。
 * 未选中的点不声明、不校验、不执行。产出顺序即声明顺序（截图点恒收尾）。
 */
export function selectObservationPoints(features: WindowsScenarioFeatures): EngineeringObservationPoint[] {
  const byId = new Map(windowsObservationPoints().map((point) => [point.id, point]))
  const selected: EngineeringObservationPoint[] = [byId.get(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress)!]
  if (features.hasInputOp) selected.push(byId.get(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput)!)
  if (features.hasReloadOp) selected.push(byId.get(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist)!)
  if (features.mentionsAlert) selected.push(byId.get(WINDOWS_OBSERVATION_POINT_IDS.tabAudible)!)
  if (features.mentionsVisibility) selected.push(byId.get(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)!)
  selected.push(byId.get(WINDOWS_OBSERVATION_POINT_IDS.capturePng)!)
  return selected
}

/* ---------------------- 探针表达式（字符串构建，纯函数） ---------------------- */

/** 宿主探针在页面侧的命名空间前缀（DOM id / localStorage key / window 全局）。 */
export const HOST_PROBE_PREFIX = '__host_obs_probe__'

export function buildReadyPollExpression(): string {
  return '(() => ({ ready: document.readyState }))()'
}

export function buildClockSampleExpression(): string {
  return '(() => ({ perf: performance.now(), epoch: Date.now() }))()'
}

export function buildVisibilityReadExpression(): string {
  return '(() => ({ visibilityState: document.visibilityState }))()'
}

/** 创建临时靶输入控件（fixed 定位视口内、z-index 顶、用后即删），返回坐标供 CDP 真实点击。 */
export function buildProbeInputCreateExpression(domId: string): string {
  return `(() => {
    const existing = document.getElementById(${JSON.stringify(domId)});
    if (existing) existing.remove();
    const el = document.createElement('input');
    el.id = ${JSON.stringify(domId)};
    el.setAttribute('autocomplete', 'off');
    el.style.cssText = 'position:fixed;left:40px;top:40px;width:180px;height:30px;z-index:2147483647;opacity:0.01;';
    document.body.appendChild(el);
    const rect = el.getBoundingClientRect();
    return { ok: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`
}

export function buildProbeInputReadExpression(domId: string): string {
  return `(() => {
    const el = document.getElementById(${JSON.stringify(domId)});
    return { present: !!el, value: el ? el.value : null, activeIsProbe: !!el && document.activeElement === el };
  })()`
}

export function buildProbeInputRemoveExpression(domId: string): string {
  return `(() => { const el = document.getElementById(${JSON.stringify(domId)}); if (el) el.remove(); return { removed: true }; })()`
}

export function buildStorageSetExpression(key: string, value: string): string {
  return `(() => { window.localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)}); return { ok: true }; })()`
}

export function buildStorageGetExpression(key: string): string {
  return `(() => ({ value: window.localStorage.getItem(${JSON.stringify(key)}) }))()`
}

export function buildStorageRemoveExpression(key: string): string {
  return `(() => { window.localStorage.removeItem(${JSON.stringify(key)}); return { ok: true }; })()`
}

/**
 * 注入标准 Web Audio 振荡器（非项目钩子；经 Chromium 真实音频输出管线）。
 * 播放与停止、AudioContext 关闭都由观察器控制，离开观察轮次前必然清理。
 */
export function buildAudioInjectExpression(globalName: string): string {
  return `(() => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return { ok: false, error: 'no-audio-context' };
      const existing = window[${JSON.stringify(globalName)}];
      if (existing) { try { existing.osc.stop(); existing.ctx.close(); } catch {} }
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.12;
      osc.frequency.value = 440;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      try { ctx.resume(); } catch {}
      window[${JSON.stringify(globalName)}] = { ctx, osc };
      return { ok: true };
    } catch (error) { return { ok: false, error: String(error) }; }
  })()`
}

export function buildAudioCleanupExpression(globalName: string): string {
  return `(() => {
    const probe = window[${JSON.stringify(globalName)}];
    if (!probe) return { ok: true, absent: true };
    try { probe.osc.stop(); } catch {}
    try { probe.ctx.close(); } catch {}
    delete window[${JSON.stringify(globalName)}];
    return { ok: true };
  })()`
}

/* ---------------------- 请求 / 窗口参数校验 ---------------------- */

export interface WindowsObservationWindows {
  /** 页面 readyState 轮询上限。 */
  loadReadyTimeoutMs: number
  /** 走钟点两次采样之间的真实墙钟停留。 */
  wallclockDwellMs: number
  /** 页面引擎钟与宿主墙钟的允许偏差基数（随 dwell 比例放大）。 */
  wallclockSkewToleranceMs: number
  /** 音频出声等待窗。 */
  audioWindowMs: number
  /** minimize/restore 后等待可见性状态稳定的时间。 */
  visibilitySettleMs: number
}

export const WINDOWS_OBSERVATION_DEFAULT_WINDOWS: WindowsObservationWindows = {
  loadReadyTimeoutMs: 8_000,
  wallclockDwellMs: 1_200,
  wallclockSkewToleranceMs: 300,
  audioWindowMs: 4_000,
  visibilitySettleMs: 700,
}

export interface WindowsObservationRequest {
  testId: string
  target: string
  covers: readonly string[]
  sessionId: string
  /** 本轮一次性标识（防重放；由调用方生成，登记后不可复用）。 */
  observationRunId: string
  /** 真实单次批准时刻（墙钟毫秒）；观察窗口从批准起算，不得自造。 */
  approvedAt: number
  /** 真实 permission_request 的 requestId（对账用，不得自造）。 */
  approvalRequestId: string
  /** 验收入口页绝对路径（08_APP/<target>）。 */
  entryHtmlPath: string
  /** 场景结构特征（null = 调用方不应触发本轮；请求期直接拒绝）。 */
  scenarioFeatures: WindowsScenarioFeatures
  windows?: Partial<WindowsObservationWindows>
}

export interface WindowsObservationOutcome {
  /** 本轮选中点的观察结果（每点恰好一条；顺序 = 声明顺序）。 */
  observations: EngineeringRealObservation[]
  verdict: 'attested' | 'rejected'
  /** 逐点失败说明（人类可读）。 */
  failures: string[]
  startedAt: number
  approvedAt: number
  finishedAt: number
  /** 选中的观察点集（= registration.points；随登记落审计日志）。 */
  selectedPoints: EngineeringObservationPoint[]
  /** 交给 `registerHostObserverEvidence` 的登记载荷。 */
  registration: EngineeringHostObserverRegistration
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.name + '：' + error.message
  return String(error)
}

function makeObservation(pointId: string, expected: string, actual: string, observedVia: string, passed: boolean): EngineeringRealObservation {
  return { pointId, expected, actual, observedVia, passed }
}

function failureObservation(pointId: string, expected: string, observedVia: string, error: unknown): EngineeringRealObservation {
  return makeObservation(pointId, expected, '失败：' + describeError(error), observedVia, false)
}

function assertRequest(request: WindowsObservationRequest): void {
  const required: Array<[string, string]> = [
    ['testId', request.testId],
    ['target', request.target],
    ['sessionId', request.sessionId],
    ['observationRunId', request.observationRunId],
    ['approvalRequestId', request.approvalRequestId],
    ['entryHtmlPath', request.entryHtmlPath],
  ]
  for (const [field, value] of required) {
    if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError('观察请求缺少必填字段：' + field)
  }
  if (!Array.isArray(request.covers) || request.covers.some((item) => typeof item !== 'string')) throw new TypeError('covers 必须为字符串数组')
  if (!Number.isFinite(request.approvedAt) || request.approvedAt <= 0) throw new TypeError('approvedAt 必须为真实批准的墙钟毫秒')
  if (!request.scenarioFeatures || typeof request.scenarioFeatures !== 'object') {
    throw new TypeError('scenarioFeatures 必须为结构特征对象（场景不可解析时调用方应跳过机器观察）')
  }
}

function assertWindows(windows: WindowsObservationWindows): void {
  const entries: Array<[string, number]> = Object.entries(windows)
  for (const [field, value] of entries) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError('观察窗口参数必须为正数：' + field)
  }
}

/** 页面求值：通道失败 / 返回结构不符都收敛为 null（各观察点自行判失败）。 */
async function evaluateJson(deps: WindowsObserverDeps, session: WindowsObserverPageSession, expression: string): Promise<Record<string, unknown> | null> {
  const outcome = await deps.page.evaluateInPage(session, expression)
  if (!outcome.ok) return null
  const value = outcome.value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 等待页面 readyState=complete（轮询；openEntryPage/reloadPage 返回后页面可能仍在装载）。 */
async function waitForPageReady(deps: WindowsObserverDeps, session: WindowsObserverPageSession, windows: WindowsObservationWindows): Promise<boolean> {
  const deadline = deps.clock.monotonicNow() + windows.loadReadyTimeoutMs
  for (;;) {
    const value = await evaluateJson(deps, session, buildReadyPollExpression())
    if (value && value.ready === 'complete') return true
    if (deps.clock.monotonicNow() >= deadline) return false
    await deps.sleep(150)
  }
}

/* ------------------------------------------------------------------ */
/* 第 4 段：默认装配（agent-orchestrator 用；测试不用）                    */
/* ------------------------------------------------------------------ */

/** BrowserController 的窄接口（结构类型；避免观察器 import 实现类）。 */
export interface WindowsObserverControllerPort {
  createLocalFileTab(sessionId: string, filePath: string): Promise<{ tabId: string; url: string }>
  closeTab(sessionId: string, tabId: string): Promise<unknown>
  evaluateInTab(sessionId: string, tabId: string, expression: string): Promise<unknown>
  clickPointInTab(sessionId: string, tabId: string, x: number, y: number): Promise<void>
  insertTextInTab(sessionId: string, tabId: string, text: string): Promise<void>
  reload(sessionId: string, tabId: string): Promise<unknown>
  captureViewportPngInTab(sessionId: string, tabId: string): Promise<{ base64: string }>
}

/** webContents 最小形状（Electron WebContents 结构子集；不 import electron）。 */
/** Chromium 音频管线事实探针：对应页面在 timeoutMs 内是否真实出声（isCurrentlyAudible）。 */
export interface WindowsObserverAudibleWebContents {
  isCurrentlyAudible(): boolean
  isDestroyed(): boolean
  once(channel: string, listener: () => void): unknown
  removeListener(channel: string, listener: () => void): unknown
}

export interface WindowsObserverDepsOptions {
  controller: WindowsObserverControllerPort
  sessionId: string
  clock?: EngineeringRealClock
  sleep?: WindowsObserverSleep
  randomId?: WindowsObserverRandomId
  /**
   * 按 URL 前缀定位页面对应的 webContents（生产：electron webContents.getAllWebContents；
   * 注入而非本模块 require，保持模块与 electron 解耦且可测）。
   */
  findAudibleWebContents?: (pageUrlPrefix: string) => WindowsObserverAudibleWebContents | null
  /** 宿主主窗口提供者（生产：main-window-store 的 getMainWindow）。 */
  getHostWindow?: () => WindowsObserverHostWindow | null
}

/**
 * 装配默认 Windows 观察依赖。音频探针在「事件等待 + 100ms 轮询」上取先到者；
 * 页面通道全部走 BrowserController（CDP 1.3），与 suite 驱动同源但独立使用。
 */
export function createWindowsObserverDeps(options: WindowsObserverDepsOptions): WindowsObserverDeps {
  const { controller, sessionId } = options
  const toEvalOutcome = (value: unknown): WindowsObserverEvalOutcome => {
    if (value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).ok === false) {
      return { ok: false, value, error: '页面表达式返回 ok:false' }
    }
    return { ok: true, value }
  }
  const page: WindowsObserverPageChannel = {
    async openEntryPage(entryHtmlPath) {
      const created = await controller.createLocalFileTab(sessionId, entryHtmlPath)
      return { tabId: created.tabId, pageUrl: created.url }
    },
    async closePage(session) {
      await controller.closeTab(sessionId, session.tabId)
    },
    async evaluateInPage(session, expression) {
      try {
        return toEvalOutcome(await controller.evaluateInTab(sessionId, session.tabId, expression))
      } catch (error) {
        return { ok: false, error: describeError(error) }
      }
    },
    async clickPoint(session, x, y) {
      try { await controller.clickPointInTab(sessionId, session.tabId, x, y); return { ok: true } } catch (error) { return { ok: false, error: describeError(error) } }
    },
    async insertText(session, text) {
      try { await controller.insertTextInTab(sessionId, session.tabId, text); return { ok: true } } catch (error) { return { ok: false, error: describeError(error) } }
    },
    async reloadPage(session) {
      try { await controller.reload(sessionId, session.tabId); return { ok: true } } catch (error) { return { ok: false, error: describeError(error) } }
    },
    async captureViewportPng(session) {
      try {
        const shot = await controller.captureViewportPngInTab(sessionId, session.tabId)
        if (typeof shot?.base64 !== 'string' || shot.base64.length === 0) return { ok: false, error: '截图返回空数据' }
        return { ok: true, base64: shot.base64 }
      } catch (error) { return { ok: false, error: describeError(error) } }
    },
  }
  const audio: WindowsObserverAudioProbe = {
    async waitUntilAudible(pageUrl, timeoutMs) {
      const find = options.findAudibleWebContents
      if (!find) return { audible: false, via: 'audio-probe-unavailable' }
      const prefix = decodeURIComponent(pageUrl)
      const webContents = find(prefix) ?? find(pageUrl)
      if (!webContents || webContents.isDestroyed()) return { audible: false, via: 'webcontents-not-found' }
      if (webContents.isCurrentlyAudible()) return { audible: true, via: 'webcontents-isCurrentlyAudible(poll)' }
      let audible = false
      const listener = (): void => { audible = true }
      try { webContents.once('currently-audible-changed', listener) } catch { /* 事件不可用则仅轮询 */ }
      const deadline = Date.now() + timeoutMs
      try {
        while (!audible && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          if (webContents.isDestroyed()) break
          if (webContents.isCurrentlyAudible()) audible = true
        }
      } finally {
        try { webContents.removeListener('currently-audible-changed', listener) } catch { /* 事件不可用 */ }
      }
      return { audible, via: audible ? 'webcontents-currently-audible-changed' : 'webcontents-window-timeout' }
    },
  }
  const windowChannel: WindowsObserverWindowVisibility = {
    getHostWindow() {
      return options.getHostWindow ? options.getHostWindow() : null
    },
  }
  return {
    clock: options.clock ?? { epochNow: () => Date.now(), monotonicNow: () => performance.now() },
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    randomId: options.randomId ?? (() => randomUUID()),
    page,
    audio,
    window: windowChannel,
  }
}

/* ------------------------------------------------------------------ */
/* 第 5 段：观察流程（六点，按点集选择执行；任一点失败整轮 rejected）         */
/* ------------------------------------------------------------------ */

/** 走钟点：宿主墙钟停留 dwell 后，页面引擎钟（performance.now）推进量与墙钟一致。 */
async function observeWallclockProgress(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
  windows: WindowsObservationWindows,
): Promise<EngineeringRealObservation> {
  const expected = '宿主墙钟停留 ' + windows.wallclockDwellMs + 'ms 期间，页面引擎时钟（performance.now）两次 CDP 采样推进量与宿主墙钟一致（偏差 ≤ '
    + windows.wallclockSkewToleranceMs + 'ms 基数按比例放大）'
  try {
    const first = await evaluateJson(deps, session, buildClockSampleExpression())
    if (!first || typeof first.perf !== 'number' || !Number.isFinite(first.perf)) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress, expected, '失败：页面时钟首次采样不可读', WINDOWS_OBSERVATION_VIA.wallclock, false)
    }
    const wallStart = deps.clock.epochNow()
    await deps.sleep(windows.wallclockDwellMs)
    const wallEnd = deps.clock.epochNow()
    const second = await evaluateJson(deps, session, buildClockSampleExpression())
    if (!second || typeof second.perf !== 'number' || !Number.isFinite(second.perf)) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress, expected, '失败：页面时钟第二次采样不可读', WINDOWS_OBSERVATION_VIA.wallclock, false)
    }
    const wallDelta = wallEnd - wallStart
    const pageDelta = second.perf - first.perf
    const tolerance = Math.max(windows.wallclockSkewToleranceMs, wallDelta * 0.25)
    const passed = wallDelta > 0 && pageDelta > 0 && Math.abs(pageDelta - wallDelta) <= tolerance
    const actual = '宿主墙钟推进=' + wallDelta + 'ms；页面引擎钟推进=' + Math.round(pageDelta * 100) / 100 + 'ms；偏差='
      + Math.round(Math.abs(pageDelta - wallDelta) * 100) / 100 + 'ms；容忍=' + Math.round(tolerance) + 'ms'
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress, expected, actual, WINDOWS_OBSERVATION_VIA.wallclock, passed)
  } catch (error) {
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress, expected, WINDOWS_OBSERVATION_VIA.wallclock, error)
  }
}

/** 输入点：CDP 真实点击聚焦临时靶输入 + insertText（isTrusted），读回值与焦点一致。 */
async function observeKeyboardInput(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
  nonce: string,
): Promise<EngineeringRealObservation> {
  const domId = HOST_PROBE_PREFIX + '-input-' + nonce
  const expected = 'CDP 真实点击（isTrusted mouse）聚焦宿主临时靶输入控件，Input.insertText 写入探针文本后读回 value 与焦点一致，随后移除探针'
  let created = false
  try {
    const createdValue = await evaluateJson(deps, session, buildProbeInputCreateExpression(domId))
    if (!createdValue || createdValue.ok !== true || typeof createdValue.x !== 'number' || typeof createdValue.y !== 'number') {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, expected, '失败：临时靶输入控件创建失败', WINDOWS_OBSERVATION_VIA.keyboard, false)
    }
    created = true
    const click = await deps.page.clickPoint(session, createdValue.x, createdValue.y)
    if (!click.ok) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, expected, '失败：CDP 真实点击未送达（' + (click.error ?? '未知') + '）', WINDOWS_OBSERVATION_VIA.keyboard, false)
    }
    const insert = await deps.page.insertText(session, nonce)
    if (!insert.ok) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, expected, '失败：Input.insertText 未送达（' + (insert.error ?? '未知') + '）', WINDOWS_OBSERVATION_VIA.keyboard, false)
    }
    const read = await evaluateJson(deps, session, buildProbeInputReadExpression(domId))
    const passed = !!read && read.present === true && read.value === nonce && read.activeIsProbe === true
    const actual = '注入文本长度=' + nonce.length + '；读回值一致=' + String(read?.value === nonce) + '；焦点在靶控件=' + String(read?.activeIsProbe === true)
      + '；通道=isTrusted(click+insertText)'
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, expected, actual, WINDOWS_OBSERVATION_VIA.keyboard, passed)
  } catch (error) {
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput, expected, WINDOWS_OBSERVATION_VIA.keyboard, error)
  } finally {
    if (created) {
      try { await evaluateJson(deps, session, buildProbeInputRemoveExpression(domId)) } catch { /* 清理失败不影响结论 */ }
    }
  }
}

/** 持久化点：写入探针 key → 真实 reload → 读回一致 → 清理探针（localStorage 管线 + 真实重载）。 */
async function observeStorageReloadPersist(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
  windows: WindowsObservationWindows,
  nonce: string,
): Promise<EngineeringRealObservation> {
  const storageKey = HOST_PROBE_PREFIX + '-storage-' + nonce
  const expected = '宿主向页面 localStorage 写入探针键值，经真实 reload（保留 Web 存储）后读回一致，随后清理探针键'
  try {
    const setValue = await evaluateJson(deps, session, buildStorageSetExpression(storageKey, nonce))
    if (!setValue || setValue.ok !== true) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, expected, '失败：localStorage 探针写入失败', WINDOWS_OBSERVATION_VIA.storage, false)
    }
    const reload = await deps.page.reloadPage(session)
    if (!reload.ok) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, expected, '失败：真实 reload 未完成（' + (reload.error ?? '未知') + '）', WINDOWS_OBSERVATION_VIA.storage, false)
    }
    if (!(await waitForPageReady(deps, session, windows))) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, expected, '失败：reload 后页面未在 ' + windows.loadReadyTimeoutMs + 'ms 内就绪', WINDOWS_OBSERVATION_VIA.storage, false)
    }
    const read = await evaluateJson(deps, session, buildStorageGetExpression(storageKey))
    const passed = !!read && read.value === nonce
    const actual = '探针键=' + storageKey + '；reload 后读回一致=' + String(passed) + '；通道=CDP Runtime.evaluate(localStorage)'
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, expected, actual, WINDOWS_OBSERVATION_VIA.storage, passed)
  } catch (error) {
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist, expected, WINDOWS_OBSERVATION_VIA.storage, error)
  } finally {
    try { await evaluateJson(deps, session, buildStorageRemoveExpression(storageKey)) } catch { /* 清理失败不影响结论 */ }
  }
}

/** 音频点：注入标准 Web Audio 振荡器，等待 Chromium 音频管线真实出声（isCurrentlyAudible）。 */
async function observeTabAudible(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
  windows: WindowsObservationWindows,
): Promise<EngineeringRealObservation> {
  const globalName = HOST_PROBE_PREFIX + '-audio'
  const expected = '宿主注入标准 Web Audio 振荡器（非项目钩子）后，Chromium 音频管线在 ' + windows.audioWindowMs + 'ms 内报告该页面真实出声（isCurrentlyAudible），随后停止并清理'
  try {
    const inject = await evaluateJson(deps, session, buildAudioInjectExpression(globalName))
    if (!inject || inject.ok !== true) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.tabAudible, expected, '失败：Web Audio 振荡器注入失败（' + String(inject?.error ?? '未知') + '）', WINDOWS_OBSERVATION_VIA.audible, false)
    }
    const probe = await deps.audio.waitUntilAudible(session.pageUrl, windows.audioWindowMs)
    const actual = '探针通道=' + probe.via + '；等待窗=' + windows.audioWindowMs + 'ms；管线出声=' + String(probe.audible)
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.tabAudible, expected, actual, WINDOWS_OBSERVATION_VIA.audible, probe.audible === true)
  } catch (error) {
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.tabAudible, expected, WINDOWS_OBSERVATION_VIA.audible, error)
  } finally {
    try { await evaluateJson(deps, session, buildAudioCleanupExpression(globalName)) } catch { /* 清理失败不影响结论 */ }
  }
}

/**
 * 可见性点：宿主主窗口 minimize → CDP 读 visibilityState=hidden → restore（finally 兜底）→ 读回 visible。
 * 最小化的是宿主主窗口（受管浏览器标签附着其中）；restore 失败时仍重试一次，避免宿主停在最小化。
 */
async function observeWindowVisibility(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
  windows: WindowsObservationWindows,
): Promise<EngineeringRealObservation> {
  const expected = '宿主主窗口 minimize 刺激后页面 visibilityState=hidden，restore 后恢复 visible（CDP 引擎读回，非页面自报）'
  const hostWindow = deps.window.getHostWindow()
  if (!hostWindow || hostWindow.isDestroyed()) {
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility, expected, '失败：宿主主窗口不可用（无法施加最小化刺激）', WINDOWS_OBSERVATION_VIA.visibility, false)
  }
  let restored = false
  try {
    hostWindow.minimize()
    await deps.sleep(windows.visibilitySettleMs)
    const hidden = await evaluateJson(deps, session, buildVisibilityReadExpression())
    const hiddenState = hidden && typeof hidden.visibilityState === 'string' ? hidden.visibilityState : null
    try { hostWindow.restore(); restored = true } catch { try { hostWindow.restore(); restored = true } catch { restored = false } }
    if (!restored) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility, expected,
        '失败：宿主窗口 restore 失败（最小化期读数=' + String(hiddenState) + '；请人工检查宿主窗口状态）', WINDOWS_OBSERVATION_VIA.visibility, false)
    }
    await deps.sleep(windows.visibilitySettleMs)
    const visible = await evaluateJson(deps, session, buildVisibilityReadExpression())
    const visibleState = visible && typeof visible.visibilityState === 'string' ? visible.visibilityState : null
    const passed = hiddenState === 'hidden' && visibleState === 'visible'
    const actual = '最小化期 visibilityState=' + String(hiddenState) + '；还原后 visibilityState=' + String(visibleState)
      + '；通道=win.minimize/restore + CDP(document.visibilityState)'
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility, expected, actual, WINDOWS_OBSERVATION_VIA.visibility, passed)
  } catch (error) {
    // 兜底还原：任何异常路径都不把宿主留在最小化。
    if (!restored) { try { hostWindow.restore() } catch { /* 已尽力 */ } }
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility, expected, WINDOWS_OBSERVATION_VIA.visibility, error)
  }
}

/** 截图存证点：CDP 视口截图，记录字节数与 sha256（进 reportDigest 绑定，不落盘、不写项目文件）。 */
async function observeCapturePng(
  deps: WindowsObserverDeps,
  session: WindowsObserverPageSession,
): Promise<EngineeringRealObservation> {
  const expected = 'CDP 视口截图产出非空 PNG（字节数与 sha256 进登记材料摘要绑定，不落盘）'
  try {
    const shot = await deps.page.captureViewportPng(session)
    if (!shot.ok || typeof shot.base64 !== 'string' || shot.base64.length === 0) {
      return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.capturePng, expected, '失败：截图通道返回空（' + (shot.error ?? '未知') + '）', WINDOWS_OBSERVATION_VIA.capture, false)
    }
    const bytes = Buffer.from(shot.base64, 'base64')
    const pngHeader = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    const digest = createHash('sha256').update(bytes).digest('hex')
    const passed = bytes.length > 0 && pngHeader
    const actual = 'PNG 字节=' + bytes.length + '；PNG 头合法=' + String(pngHeader) + '；sha256=' + digest.slice(0, 16) + '…'
    return makeObservation(WINDOWS_OBSERVATION_POINT_IDS.capturePng, expected, actual, WINDOWS_OBSERVATION_VIA.capture, passed)
  } catch (error) {
    return failureObservation(WINDOWS_OBSERVATION_POINT_IDS.capturePng, expected, WINDOWS_OBSERVATION_VIA.capture, error)
  }
}

/**
 * 执行一轮 Windows 机器观察：按点集选择规则执行选中点（顺序 = 声明顺序，截图恒收尾）。
 * 每个选中点必定产出**恰好一条**观察结果；任一点失败即整轮 `rejected`（不登记）；
 * 宿主时钟未推进（finishedAt ≤ startedAt）同样 rejected。
 * 参数错误（缺字段 / 非法窗口参数）抛 `TypeError`（编程错误，不伪装成观察结论）。
 */
export async function runWindowsObservation(
  deps: WindowsObserverDeps,
  request: WindowsObservationRequest,
): Promise<WindowsObservationOutcome> {
  assertRequest(request)
  const windows: WindowsObservationWindows = { ...WINDOWS_OBSERVATION_DEFAULT_WINDOWS, ...(request.windows ?? {}) }
  assertWindows(windows)
  const selectedPoints = selectObservationPoints(request.scenarioFeatures)
  // 观察窗口从真实批准时刻起算（与 linux-observer 同口径；协议要求 approvedAt ∈ [startedAt, finishedAt]）
  const startedAt = request.approvedAt
  const observations: EngineeringRealObservation[] = []
  let session: WindowsObserverPageSession | null = null
  let openFailure: string | null = null
  try {
    session = await deps.page.openEntryPage(request.entryHtmlPath)
  } catch (error) {
    openFailure = describeError(error)
  }
  if (session) {
    const ready = await waitForPageReady(deps, session, windows)
    if (!ready) {
      // 页面未就绪：所有选中点按「不可观察」失败（不假装通过）。
      for (const point of selectedPoints) {
        observations.push(makeObservation(point.id, '页面在 ' + windows.loadReadyTimeoutMs + 'ms 内就绪后执行观察', '失败：页面加载超时，观察通道不可用', point.observedVia, false))
      }
    } else {
      const nonce = 'obs-' + deps.randomId().slice(0, 8)
      for (const point of selectedPoints) {
        if (point.id === WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress) {
          observations.push(await observeWallclockProgress(deps, session, windows))
        } else if (point.id === WINDOWS_OBSERVATION_POINT_IDS.keyboardInput) {
          observations.push(await observeKeyboardInput(deps, session, nonce))
        } else if (point.id === WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist) {
          observations.push(await observeStorageReloadPersist(deps, session, windows, nonce))
        } else if (point.id === WINDOWS_OBSERVATION_POINT_IDS.tabAudible) {
          observations.push(await observeTabAudible(deps, session, windows))
        } else if (point.id === WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility) {
          observations.push(await observeWindowVisibility(deps, session, windows))
        } else if (point.id === WINDOWS_OBSERVATION_POINT_IDS.capturePng) {
          observations.push(await observeCapturePng(deps, session))
        }
      }
    }
  } else {
    for (const point of selectedPoints) {
      observations.push(makeObservation(point.id, '加载验收页后执行观察', '失败：验收页打开失败（' + (openFailure ?? '未知') + '）', point.observedVia, false))
    }
  }
  if (session) {
    try { await deps.page.closePage(session) } catch { /* 关闭失败不影响结论 */ }
  }
  const finishedAt = deps.clock.epochNow()
  const clockAdvanced = Number.isFinite(finishedAt) && finishedAt > startedAt
  const failures = observations.filter((item) => !item.passed).map((item) => item.pointId + '：' + item.actual)
  if (!clockAdvanced) failures.push('宿主时钟未推进（finishedAt ≤ startedAt），本轮观察窗口非法')
  const verdict: WindowsObservationOutcome['verdict'] = failures.length === 0 ? 'attested' : 'rejected'
  return {
    observations,
    verdict,
    failures,
    startedAt,
    approvedAt: request.approvedAt,
    finishedAt,
    selectedPoints,
    registration: {
      testId: request.testId,
      target: request.target,
      covers: [...request.covers],
      sessionId: request.sessionId,
      observationRunId: request.observationRunId,
      startedAt,
      approvedAt: request.approvedAt,
      finishedAt,
      observations,
      points: selectedPoints,
      verdict,
      coverageBoundaryCodes: windowsCoverageBoundaryCodes(),
      approval: { requestId: request.approvalRequestId, cancelled: false },
    },
  }
}
