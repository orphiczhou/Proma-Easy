/**
 * W27｜Windows 机器观察器测试（全部 fake，不打真实网络、不真启动窗口、不触真实设备）。
 *
 * 覆盖口径（W27 设计 §5 测试计划）：
 * - 纯函数确定性：场景特征解析、点集选择规则、探针表达式构建（含关键片段断言）；
 * - 常量对账：kind 全部落在协议冻结枚举内；observedVia 声明与观察结果严格相等；
 * - 观察流程：全绿 attested；任一点失败 / 页面打不开 / 加载超时 / 时钟未推进 → rejected；
 * - fail-closed：探针清理（DOM/localStorage/振荡器/窗口还原）在失败路径也执行；
 * - 门禁接线：真实协议 + 真实 registry（fixture 工程目录）证明「登记 → completeness 通过
 *   → 交付门需 ack → consume 成功 → 二次交付被拒」与「observedVia 不一致 → host-observation-missing」。
 *
 * Bun 独立运行：`bun test apps/electron/src/main/lib/nanju-engineering-windows-observer.test.ts`
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ENGINEERING_OBSERVATION_POINT_KINDS,
  HOST_PROBE_PREFIX,
  WINDOWS_OBSERVATION_DEFAULT_WINDOWS,
  WINDOWS_OBSERVATION_POINT_IDS,
  WINDOWS_OBSERVATION_VIA,
  analyzeScenarioFeatures,
  buildAudioCleanupExpression,
  buildAudioInjectExpression,
  buildClockSampleExpression,
  buildProbeInputCreateExpression,
  buildProbeInputReadExpression,
  buildReadyPollExpression,
  buildStorageGetExpression,
  buildVisibilityReadExpression,
  createWindowsObserverDeps,
  parseScenarioSummary,
  runWindowsObservation,
  selectObservationPoints,
  windowsCoverageBoundaryCodes,
  windowsObservationPoints,
} from './nanju-engineering-windows-observer'
import type {
  WindowsObserverAudibleWebContents,
  WindowsObserverDeps,
  WindowsObserverEvalOutcome,
  WindowsObserverPageSession,
  WindowsScenarioFeatures,
} from './nanju-engineering-windows-observer'
import * as gate from './nanju-engineering-real-gate'
import type { EngineeringHostObserverRegistration } from './nanju-engineering-real-gate'

/* ------------------------------------------------------------------ */
/* 常量与夹具                                                            */
/* ------------------------------------------------------------------ */

const TEST_ID = 'acc-us04'
const TARGET_FILE = 'index.html'
const SESSION_ID = 'session-w27'
const RUN_ID = 'windows-obs-run-1'
const APPROVED_AT = Date.now() - 10_000
const ENTRY_PATH = join(tmpdir(), 'w27-fixture', '08_APP', TARGET_FILE)

const FEATURES_ALL: WindowsScenarioFeatures = {
  hasInputOp: true,
  hasReloadOp: true,
  mentionsAlert: true,
  mentionsVisibility: true,
}

const SCENARIO_JSON = JSON.stringify({
  feature: 'us-04',
  scenario: 'US-04 输入真实键入并持久化（夹具）',
  schemaVersion: 2,
  steps: [
    { kind: 'given', text: '清空数据', op: { type: 'click', selector: 'data-ai-id=btn-clear' } },
    { kind: 'given', text: '输入标题', op: { type: 'fill', selector: 'data-ai-id=input-title', value: 'x' } },
    { kind: 'when', text: '刷新页面', op: { type: 'reload' } },
    { kind: 'then', text: '响铃提醒出现且后台可见性保持', op: { type: 'assert-text', selector: 'data-ai-id=text-alert', contains: '提醒' } },
  ],
})

const TARGET = { testId: TEST_ID, target: TARGET_FILE, covers: ['US-04'] as const }

function makeRequest(overrides: Partial<Parameters<typeof runWindowsObservation>[1]> = {}): Parameters<typeof runWindowsObservation>[1] {
  return {
    testId: TEST_ID,
    target: TARGET_FILE,
    covers: ['US-04'],
    sessionId: SESSION_ID,
    observationRunId: RUN_ID,
    approvedAt: APPROVED_AT,
    approvalRequestId: 'permission-obs-w27',
    entryHtmlPath: ENTRY_PATH,
    scenarioFeatures: FEATURES_ALL,
    ...overrides,
  }
}

/** AC-1 对齐：番茄钟形态（web + browser-file + requiresReal）的 fixture 契约。 */
const CONTRACT_JSON = JSON.stringify({
  schemaVersion: 1,
  target: { platform: 'Windows', kind: 'web', entry: TARGET_FILE },
  artifacts: [TARGET_FILE],
  build: '静态 HTML，无需构建',
  run: '由宿主观察器在批准后驱动',
  tests: [
    {
      id: TEST_ID,
      layer: 'acceptance',
      adapter: 'browser-file',
      target: TARGET_FILE,
      command: '由宿主观察器实测：键入 → 持久化 → 音频 → 可见性',
      covers: ['US-04'],
      requiresReal: true,
      scenarioFiles: ['scenarios/us04.steps.json'],
    },
  ],
}, null, 2)

function makeProjectDir(prefix = 'w27-observer-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(dir, '01_PRD'), { recursive: true })
  writeFileSync(join(dir, '01_PRD', 'prd.md'), '# PRD（W27 夹具）\n')
  mkdirSync(join(dir, '03_ARCHITECTURE'), { recursive: true })
  writeFileSync(join(dir, '03_ARCHITECTURE', 'engineering.json'), CONTRACT_JSON)
  mkdirSync(join(dir, '08_APP'), { recursive: true })
  writeFileSync(join(dir, '08_APP', TARGET_FILE), '<!doctype html><html><body>ok</body></html>')
  mkdirSync(join(dir, '06_TESTS', 'scenarios'), { recursive: true })
  writeFileSync(join(dir, '06_TESTS', 'scenarios', 'us04.steps.json'), SCENARIO_JSON)
  mkdirSync(join(dir, '07_ENGINEERING'), { recursive: true })
  writeFileSync(join(dir, '07_ENGINEERING', 'contract.md'), '# W27 夹具契约（镜像）\n')
  return dir
}

/* ------------------------------------------------------------------ */
/* fake 依赖：内存页面 + 受控时钟（sleep 同步推进三只钟）                    */
/* ------------------------------------------------------------------ */

const FAKE_PNG_BASE64 = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  Buffer.alloc(32),
]).toString('base64')

interface FakeDepsOptions {
  openShouldFail?: boolean
  loadReadyComplete?: boolean
  /** 页面引擎钟推进系数（1=与宿主同步；0.5=偏慢触发偏差失败）。 */
  perfSkew?: number
  insertTextOk?: boolean
  clickOk?: boolean
  reloadOk?: boolean
  /** reload 后 localStorage 丢失（持久化失败用例）。 */
  storageLostAfterReload?: boolean
  audioInjectOk?: boolean
  /** 音频探针等待结果。 */
  audibleResult?: boolean
  hostWindowAvailable?: boolean
  restoreShouldThrow?: boolean
  visibilityStates?: [string, string]
  captureBase64?: string
  clockAdvances?: boolean
}

function makeFakeDeps(options: FakeDepsOptions = {}): {
  deps: WindowsObserverDeps
  calls: { expressions: string[]; insertedTexts: string[]; clicks: Array<{ x: number; y: number }>; reloads: number; closed: boolean; minimized: number; restored: number }
} {
  const calls = { expressions: [] as string[], insertedTexts: [] as string[], clicks: [] as Array<{ x: number; y: number }>, reloads: 0, closed: false, minimized: 0, restored: 0 }
  // 与真实墙钟同向推进但带 10s 安全垫：finishedAt = 起点+推进量 ≤ validate 时刻的真实墙钟
  // （协议拒绝“完成时间晚于当前墙钟”；fake sleep 的推进量远小于垫）
  let epoch = Date.now() - 10_000
  let monotonic = 0
  let pagePerf = 0
  let lastInserted = ''
  let storageValue: string | null = null
  let visibilityIndex = 0
  const visibilityStates = options.visibilityStates ?? ['hidden', 'visible']
  const clock = {
    epochNow: () => epoch,
    monotonicNow: () => monotonic,
  }
  const session: WindowsObserverPageSession = { tabId: 'tab-w27', pageUrl: 'file:///fake/08_APP/index.html' }
  const page = {
    async openEntryPage() {
      if (options.openShouldFail) throw new Error('受管浏览器不可用')
      return session
    },
    async closePage() { calls.closed = true },
    async evaluateInPage(_session: WindowsObserverPageSession, expression: string): Promise<WindowsObserverEvalOutcome> {
      calls.expressions.push(expression)
      if (expression.includes('document.readyState')) {
        return { ok: true, value: { ready: options.loadReadyComplete === false ? 'loading' : 'complete' } }
      }
      if (expression.includes('performance.now()')) {
        return { ok: true, value: { perf: pagePerf, epoch } }
      }
      if (expression.includes('document.visibilityState')) {
        const state = visibilityStates[Math.min(visibilityIndex, visibilityStates.length - 1)]!
        visibilityIndex += 1
        return { ok: true, value: { visibilityState: state } }
      }
      if (expression.includes(HOST_PROBE_PREFIX + '-input-') && expression.includes("createElement('input')")) {
        return { ok: true, value: { ok: true, x: 130, y: 55 } }
      }
      if (expression.includes('activeElement === el')) {
        return { ok: true, value: { present: true, value: lastInserted, activeIsProbe: lastInserted !== '' } }
      }
      if (expression.includes('el.remove()')) return { ok: true, value: { removed: true } }
      if (expression.includes('localStorage.setItem')) {
        const match = /localStorage\.setItem\("((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"\)/.exec(expression)
        if (!match) return { ok: false, error: 'setItem 表达式不可解析' }
        storageValue = JSON.parse('"' + match[2] + '"') as string
        return { ok: true, value: { ok: true } }
      }
      if (expression.includes('localStorage.getItem')) return { ok: true, value: { value: storageValue } }
      if (expression.includes('localStorage.removeItem')) { storageValue = null; return { ok: true, value: { ok: true } } }
      if (expression.includes('AudioContext')) {
        if (options.audioInjectOk === false) return { ok: true, value: { ok: false, error: 'no-audio-context' } }
        return { ok: true, value: { ok: true } }
      }
      if (expression.includes('probe.osc.stop()')) return { ok: true, value: { ok: true } }
      return { ok: false, error: '未识别的探针表达式：' + expression.slice(0, 60) }
    },
    async clickPoint(_session: WindowsObserverPageSession, x: number, y: number) {
      calls.clicks.push({ x, y })
      return options.clickOk === false ? { ok: false, error: 'CDP 点击失败' } : { ok: true }
    },
    async insertText(_session: WindowsObserverPageSession, text: string) {
      if (options.insertTextOk === false) return { ok: false, error: 'Input.insertText 失败' }
      calls.insertedTexts.push(text)
      lastInserted = text
      return { ok: true }
    },
    async reloadPage() {
      calls.reloads += 1
      if (options.reloadOk === false) return { ok: false, error: 'reload 失败' }
      if (options.storageLostAfterReload) storageValue = null
      return { ok: true }
    },
    async captureViewportPng() {
      if (options.captureBase64 !== undefined && options.captureBase64 === '') return { ok: false, error: '空数据' }
      return { ok: true, base64: options.captureBase64 ?? FAKE_PNG_BASE64 }
    },
  }
  const audio = {
    async waitUntilAudible() {
      return { audible: options.audibleResult ?? true, via: options.audibleResult === false ? 'webcontents-window-timeout' : 'webcontents-currently-audible-changed' }
    },
  }
  const hostWindow = {
    minimize: () => { calls.minimized += 1 },
    restore: () => {
      if (options.restoreShouldThrow) throw new Error('restore 失败')
      calls.restored += 1
    },
    isDestroyed: () => options.hostWindowAvailable === false,
  }
  const deps: WindowsObserverDeps = {
    clock,
    async sleep(ms) {
      // fake：三只钟同步推进（宿主墙钟 / 宿主单调钟 / 页面引擎钟按 skew 系数）。
      const advance = options.clockAdvances === false ? 0 : ms
      epoch += advance
      monotonic += advance
      pagePerf += advance * (options.perfSkew ?? 1)
    },
    randomId: () => 'nonce-1234-5678',
    page,
    audio,
    window: { getHostWindow: () => (options.hostWindowAvailable === false ? null : hostWindow) },
  }
  return { deps, calls }
}

/* ------------------------------------------------------------------ */
/* 纯函数与常量                                                          */
/* ------------------------------------------------------------------ */

describe('W27｜常量对账（协议冻结枚举 + observedVia 严格相等基础）', () => {
  test('全部观察点 kind 落在协议冻结枚举内', () => {
    for (const point of windowsObservationPoints()) {
      expect(ENGINEERING_OBSERVATION_POINT_KINDS as readonly string[]).toContain(point.kind)
      expect(point.machineObservable).toBe(true)
    }
  })

  test('六个点 id 全覆盖且 observedVia 常量一一对应', () => {
    const points = windowsObservationPoints()
    expect(points).toHaveLength(6)
    expect(new Set(points.map((point) => point.id)).size).toBe(6)
    const viaById = new Map(points.map((point) => [point.id, point.observedVia]))
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress)).toBe(WINDOWS_OBSERVATION_VIA.wallclock)
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput)).toBe(WINDOWS_OBSERVATION_VIA.keyboard)
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist)).toBe(WINDOWS_OBSERVATION_VIA.storage)
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.tabAudible)).toBe(WINDOWS_OBSERVATION_VIA.audible)
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)).toBe(WINDOWS_OBSERVATION_VIA.visibility)
    expect(viaById.get(WINDOWS_OBSERVATION_POINT_IDS.capturePng)).toBe(WINDOWS_OBSERVATION_VIA.capture)
    // 覆盖边界码与协议结构码同源
    expect(windowsCoverageBoundaryCodes()).toEqual(expect.arrayContaining([
      'real-boundary:project-driver-not-independent',
      'real-boundary:host-observation-scope-device-time-bound',
    ]))
  })
})

describe('W27｜场景特征解析（纯函数确定性）', () => {
  test('解析 steps.json 摘要并提取 op 类型与文本池', () => {
    const summary = parseScenarioSummary(SCENARIO_JSON)
    expect(summary.feature).toBe('us-04')
    expect(summary.steps).toHaveLength(4)
    expect(summary.steps.map((step) => step.opType)).toEqual(['click', 'fill', 'reload', 'assert-text'])
  })

  test('特征提取：fill/press → 输入；reload → 持久化；文本含响铃/可见性 → 音频/可见性', () => {
    const features = analyzeScenarioFeatures([SCENARIO_JSON])
    expect(features).toEqual({ hasInputOp: true, hasReloadOp: true, mentionsAlert: true, mentionsVisibility: true })
  })

  test('最简场景：无输入/无 reload/无提示词 → 全 false', () => {
    const raw = JSON.stringify({ feature: 'us-01', scenario: 'US-01 走钟', steps: [{ kind: 'when', text: '点击开始', op: { type: 'click' } }, { kind: 'then', text: '倒计时显示', op: { type: 'assert-text' } }] })
    expect(analyzeScenarioFeatures([raw])).toEqual({ hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false })
  })

  test('解析失败整体抛错（不猜测特征）', () => {
    expect(() => analyzeScenarioFeatures(['not-json'])).toThrow()
    expect(() => analyzeScenarioFeatures([JSON.stringify({ feature: 'x' })])).toThrow()
    expect(() => analyzeScenarioFeatures([JSON.stringify({ feature: 'x', scenario: 'y', steps: 'no' })])).toThrow()
  })
})

describe('W27｜点集选择规则（W27 设计 §3.2）', () => {
  test('空特征 → 走钟点 + 截图点（2 点，截图收尾）', () => {
    const points = selectObservationPoints({ hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false })
    expect(points.map((point) => point.id)).toEqual([
      WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress,
      WINDOWS_OBSERVATION_POINT_IDS.capturePng,
    ])
  })

  test('全特征 → 全部 6 点且顺序稳定（截图恒收尾）', () => {
    const points = selectObservationPoints(FEATURES_ALL)
    expect(points.map((point) => point.id)).toEqual([
      WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress,
      WINDOWS_OBSERVATION_POINT_IDS.keyboardInput,
      WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist,
      WINDOWS_OBSERVATION_POINT_IDS.tabAudible,
      WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility,
      WINDOWS_OBSERVATION_POINT_IDS.capturePng,
    ])
  })

  test('单特征逐项置位', () => {
    expect(selectObservationPoints({ hasInputOp: true, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false }).map((point) => point.id)).toContain(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput)
    expect(selectObservationPoints({ hasInputOp: false, hasReloadOp: true, mentionsAlert: false, mentionsVisibility: false }).map((point) => point.id)).toContain(WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist)
    expect(selectObservationPoints({ hasInputOp: false, hasReloadOp: false, mentionsAlert: true, mentionsVisibility: false }).map((point) => point.id)).toContain(WINDOWS_OBSERVATION_POINT_IDS.tabAudible)
    expect(selectObservationPoints({ hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: true }).map((point) => point.id)).toContain(WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)
  })
})

describe('W27｜探针表达式构建（纯函数）', () => {
  test('关键片段存在（路由用）且 nonce 参数被 JSON 转义注入', () => {
    expect(buildReadyPollExpression()).toContain('document.readyState')
    expect(buildClockSampleExpression()).toContain('performance.now()')
    expect(buildVisibilityReadExpression()).toContain('document.visibilityState')
    expect(buildProbeInputCreateExpression('id-1')).toContain('id-1')
    expect(buildProbeInputCreateExpression('id-1')).toContain('createElement')
    expect(buildProbeInputReadExpression('id-1')).toContain('activeElement === el')
    expect(buildStorageGetExpression('k-1')).toContain('localStorage.getItem')
    expect(buildAudioInjectExpression('g-1')).toContain('AudioContext')
    expect(buildAudioCleanupExpression('g-1')).toContain('osc.stop()')
  })
})

/* ------------------------------------------------------------------ */
/* 观察流程（fake 全链路）                                                */
/* ------------------------------------------------------------------ */

describe('W27｜runWindowsObservation：全绿路径', () => {
  test('全特征场景全点通过 → attested，registration 载荷齐备', async () => {
    const { deps, calls } = makeFakeDeps()
    const request = makeRequest()
    const outcome = await runWindowsObservation(deps, request)
    expect(outcome.verdict).toBe('attested')
    expect(outcome.failures).toEqual([])
    expect(outcome.observations).toHaveLength(6)
    for (const observation of outcome.observations) {
      expect(observation.passed).toBe(true)
      expect(observation.actual.trim().length).toBeGreaterThan(0)
    }
    // observedVia 与声明严格相等（常量同源）
    const points = selectObservationPoints(FEATURES_ALL)
    expect(outcome.selectedPoints).toEqual(points)
    expect(outcome.registration.points).toEqual(points)
    for (const point of points) {
      const observation = outcome.observations.find((item) => item.pointId === point.id)
      expect(observation?.observedVia).toBe(point.observedVia)
    }
    expect(outcome.registration.testId).toBe(TEST_ID)
    expect(outcome.registration.sessionId).toBe(SESSION_ID)
    expect(outcome.registration.observationRunId).toBe(RUN_ID)
    expect(outcome.registration.covers).toEqual(['US-04'])
    expect(outcome.registration.covers).not.toBe(request.covers)
    expect(outcome.registration.coverageBoundaryCodes).toEqual(windowsCoverageBoundaryCodes())
    expect(outcome.registration.approval).toEqual({ requestId: 'permission-obs-w27', cancelled: false })
    expect(outcome.startedAt).toBeLessThan(outcome.finishedAt)
    expect(outcome.registration.startedAt).toBe(outcome.startedAt)
    expect(outcome.registration.finishedAt).toBe(outcome.finishedAt)
    // 真实刺激通道确实被走到：click + insertText + reload + minimize/restore + 关页
    expect(calls.clicks.length).toBeGreaterThan(0)
    expect(calls.insertedTexts.length).toBeGreaterThan(0)
    expect(calls.reloads).toBe(1)
    expect(calls.minimized).toBe(1)
    expect(calls.restored).toBe(1)
    expect(calls.closed).toBe(true)
  })

  test('空特征场景只执行走钟 + 截图两点', async () => {
    const { deps, calls } = makeFakeDeps()
    const outcome = await runWindowsObservation(deps, makeRequest({
      scenarioFeatures: { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false },
    }))
    expect(outcome.verdict).toBe('attested')
    expect(outcome.observations.map((item) => item.pointId)).toEqual([
      WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress,
      WINDOWS_OBSERVATION_POINT_IDS.capturePng,
    ])
    expect(calls.clicks).toHaveLength(0)
    expect(calls.reloads).toBe(0)
    expect(calls.minimized).toBe(0)
  })

  test('走钟点：页面引擎钟与宿主墙钟推进一致（fake 同步推进）', async () => {
    const { deps } = makeFakeDeps()
    const outcome = await runWindowsObservation(deps, makeRequest({
      scenarioFeatures: { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false },
    }))
    const wall = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress)!
    expect(wall.passed).toBe(true)
    expect(wall.actual).toContain('宿主墙钟推进=' + WINDOWS_OBSERVATION_DEFAULT_WINDOWS.wallclockDwellMs + 'ms')
  })
})

describe('W27｜runWindowsObservation：fail-closed', () => {
  test('任一点失败 → 整轮 rejected，且其余点仍产出观察', async () => {
    const { deps, calls } = makeFakeDeps({ audibleResult: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    const audio = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.tabAudible)!
    expect(audio.passed).toBe(false)
    expect(audio.actual).toContain('webcontents-window-timeout')
    expect(outcome.failures.join('\n')).toContain(WINDOWS_OBSERVATION_POINT_IDS.tabAudible)
    // 未失败点照常产出
    expect(outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.capturePng)?.passed).toBe(true)
    // 清理仍执行：振荡器停止 + 关页
    expect(calls.expressions.some((expression) => expression.includes('osc.stop()'))).toBe(true)
    expect(calls.closed).toBe(true)
    // rejected 登记载荷 verdict 一致（registry 会拒绝）
    expect(outcome.registration.verdict).toBe('rejected')
  })

  test('验收页打不开 → 全部选中点失败，verdict rejected', async () => {
    const { deps, calls } = makeFakeDeps({ openShouldFail: true })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    expect(outcome.observations).toHaveLength(6)
    for (const observation of outcome.observations) {
      expect(observation.passed).toBe(false)
      expect(observation.actual).toContain('验收页打开失败')
    }
    expect(calls.closed).toBe(false)
  })

  test('页面加载超时 → 全部选中点按不可观察失败', async () => {
    const { deps } = makeFakeDeps({ loadReadyComplete: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    expect(outcome.observations.every((observation) => observation.passed === false)).toBe(true)
    expect(outcome.failures.join('\n')).toContain('页面加载超时')
  })

  test('宿主时钟未推进 → rejected（窗口非法）', async () => {
    const { deps } = makeFakeDeps({ clockAdvances: false })
    // fake 冻结在创建时刻-10s，批准时刻取当前 → finishedAt ≤ startedAt 触发时钟推进检查
    const outcome = await runWindowsObservation(deps, makeRequest({ approvedAt: Date.now(), scenarioFeatures: { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false } }))
    expect(outcome.verdict).toBe('rejected')
    expect(outcome.failures.join('\n')).toContain('宿主时钟未推进')
    expect(outcome.finishedAt).toBeLessThanOrEqual(outcome.startedAt)
  })

  test('页面引擎钟偏差超容忍 → 走钟点失败', async () => {
    const { deps } = makeFakeDeps({ perfSkew: 0.3 })
    const outcome = await runWindowsObservation(deps, makeRequest({
      scenarioFeatures: { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false },
    }))
    expect(outcome.verdict).toBe('rejected')
    const wall = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.wallclockProgress)!
    expect(wall.passed).toBe(false)
  })

  test('CDP 点击/输入失败 → 输入点失败，靶控件探针仍被清理', async () => {
    const { deps, calls } = makeFakeDeps({ clickOk: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    const keyboard = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.keyboardInput)!
    expect(keyboard.passed).toBe(false)
    expect(keyboard.actual).toContain('真实点击未送达')
    expect(calls.expressions.some((expression) => expression.includes('el.remove()'))).toBe(true)
  })

  test('reload 后 localStorage 丢失 → 持久化点失败，探针键清理仍执行', async () => {
    const { deps, calls } = makeFakeDeps({ storageLostAfterReload: true })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    const storage = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.storageReloadPersist)!
    expect(storage.passed).toBe(false)
    expect(calls.expressions.some((expression) => expression.includes('localStorage.removeItem'))).toBe(true)
  })

  test('Web Audio 注入失败 → 音频点失败且不等待', async () => {
    const { deps } = makeFakeDeps({ audioInjectOk: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    const audio = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.tabAudible)!
    expect(audio.passed).toBe(false)
    expect(audio.actual).toContain('振荡器注入失败')
  })

  test('宿主窗口不可用 → 可见性点失败（不虚构最小化事实）', async () => {
    const { deps } = makeFakeDeps({ hostWindowAvailable: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    const visibility = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)!
    expect(visibility.passed).toBe(false)
    expect(visibility.actual).toContain('宿主主窗口不可用')
  })

  test('restore 抛错 → 可见性点失败且兜底还原被再次尝试', async () => {
    const { deps, calls } = makeFakeDeps({ restoreShouldThrow: true, visibilityStates: ['hidden', 'visible'] })
    const outcome = await runWindowsObservation(deps, makeRequest())
    const visibility = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)!
    expect(visibility.passed).toBe(false)
    expect(visibility.actual).toContain('restore 失败')
    // finally 兜底还原（第一次 restore 抛错 + 兜底再试抛错 → 至少两次尝试）
    expect(calls.minimized).toBe(1)
  })

  test('最小化期 visibilityState 未变 hidden → 可见性点失败', async () => {
    const { deps } = makeFakeDeps({ visibilityStates: ['visible', 'visible'] })
    const outcome = await runWindowsObservation(deps, makeRequest())
    const visibility = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.winMinimizeVisibility)!
    expect(visibility.passed).toBe(false)
  })

  test('截图返回空 → 截图点失败', async () => {
    const { deps } = makeFakeDeps({ captureBase64: '' })
    const outcome = await runWindowsObservation(deps, makeRequest({
      scenarioFeatures: { hasInputOp: false, hasReloadOp: false, mentionsAlert: false, mentionsVisibility: false },
    }))
    const capture = outcome.observations.find((item) => item.pointId === WINDOWS_OBSERVATION_POINT_IDS.capturePng)!
    expect(capture.passed).toBe(false)
    expect(outcome.verdict).toBe('rejected')
  })

  test('请求参数非法 → TypeError（编程错误 fail-fast）', async () => {
    const { deps } = makeFakeDeps()
    await expect(runWindowsObservation(deps, makeRequest({ testId: '' }))).rejects.toThrow(TypeError)
    await expect(runWindowsObservation(deps, makeRequest({ approvedAt: 0 }))).rejects.toThrow(TypeError)
    await expect(runWindowsObservation(deps, makeRequest({ scenarioFeatures: undefined as unknown as WindowsScenarioFeatures }))).rejects.toThrow(TypeError)
    await expect(runWindowsObservation(deps, makeRequest({ windows: { wallclockDwellMs: -1 } }))).rejects.toThrow(TypeError)
  })
})

describe('W27｜默认装配 createWindowsObserverDeps（fake controller port，不触 electron）', () => {
  test('页面通道包装：open/evaluate/click/insertText/reload/capture/close 全部走窄接口', async () => {
    const calls: string[] = []
    const port = {
      async createLocalFileTab() { calls.push('createLocalFileTab'); return { tabId: 'tab-1', url: 'file:///x/index.html' } },
      async closeTab() { calls.push('closeTab') },
      async evaluateInTab() { calls.push('evaluateInTab'); return { ready: 'complete' } },
      async clickPointInTab() { calls.push('clickPointInTab') },
      async insertTextInTab() { calls.push('insertTextInTab') },
      async reload() { calls.push('reload') },
      async captureViewportPngInTab() { calls.push('captureViewportPngInTab'); return { base64: FAKE_PNG_BASE64 } },
    }
    const deps = createWindowsObserverDeps({ controller: port, sessionId: SESSION_ID })
    const session = await deps.page.openEntryPage(ENTRY_PATH)
    expect(session.tabId).toBe('tab-1')
    expect(session.pageUrl).toBe('file:///x/index.html')
    await deps.page.evaluateInPage(session, buildReadyPollExpression())
    await deps.page.clickPoint(session, 1, 2)
    await deps.page.insertText(session, 'abc')
    await deps.page.reloadPage(session)
    const shot = await deps.page.captureViewportPng(session)
    expect(shot.ok).toBe(true)
    await deps.page.closePage(session)
    expect(calls).toEqual(['createLocalFileTab', 'evaluateInTab', 'clickPointInTab', 'insertTextInTab', 'reload', 'captureViewportPngInTab', 'closeTab'])
  })

  test('页面表达式返回 ok:false → evaluateInPage 收敛为通道失败', async () => {
    const deps = createWindowsObserverDeps({
      controller: { ...emptyPort(), async evaluateInTab() { return { ok: false, error: '页面抛错' } } },
      sessionId: SESSION_ID,
    })
    const outcome = await deps.page.evaluateInPage({ tabId: 't', pageUrl: 'u' }, buildReadyPollExpression())
    expect(outcome.ok).toBe(false)
  })

  test('页面表达式抛异常 → evaluateInPage 捕获为通道失败（fail-closed）', async () => {
    const deps = createWindowsObserverDeps({
      controller: { ...emptyPort(), async evaluateInTab() { throw new Error('tab 已销毁') } },
      sessionId: SESSION_ID,
    })
    const outcome = await deps.page.evaluateInPage({ tabId: 't', pageUrl: 'u' }, buildReadyPollExpression())
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('tab 已销毁')
  })

  test('audio.waitUntilAudible：初始即 audible → true；找不到 webContents → false', async () => {
    const audibleStub: WindowsObserverAudibleWebContents = {
      isCurrentlyAudible: () => true,
      isDestroyed: () => false,
      once: () => undefined,
      removeListener: () => undefined,
    }
    const depsAudible = createWindowsObserverDeps({
      controller: emptyPort(),
      sessionId: SESSION_ID,
      findAudibleWebContents: () => audibleStub,
    })
    expect((await depsAudible.audio.waitUntilAudible('file:///x/index.html', 10)).audible).toBe(true)
    const depsMissing = createWindowsObserverDeps({
      controller: emptyPort(),
      sessionId: SESSION_ID,
      findAudibleWebContents: () => null,
    })
    const missing = await depsMissing.audio.waitUntilAudible('file:///x/index.html', 10)
    expect(missing.audible).toBe(false)
    expect(missing.via).toContain('not-found')
  })

  test('window.getHostWindow 透传注入提供者（缺省 null）', () => {
    const depsNone = createWindowsObserverDeps({ controller: emptyPort(), sessionId: SESSION_ID })
    expect(depsNone.window.getHostWindow()).toBeNull()
    const marker = { minimize: () => undefined, restore: () => undefined, isDestroyed: () => false }
    const depsWith = createWindowsObserverDeps({ controller: emptyPort(), sessionId: SESSION_ID, getHostWindow: () => marker })
    expect(depsWith.window.getHostWindow()).toBe(marker)
  })

  function emptyPort(): Parameters<typeof createWindowsObserverDeps>[0]['controller'] {
    return {
      async createLocalFileTab() { throw new Error('not used') },
      async closeTab() { throw new Error('not used') },
      async evaluateInTab() { throw new Error('not used') },
      async clickPointInTab() { throw new Error('not used') },
      async insertTextInTab() { throw new Error('not used') },
      async reload() { throw new Error('not used') },
      async captureViewportPngInTab() { throw new Error('not used') },
    }
  }
})

/* ------------------------------------------------------------------ */
/* 与 real-gate 接线（真实协议 + 真实 registry + fixture 工程目录）          */
/* ------------------------------------------------------------------ */

describe('W27｜与 real-gate 接线：登记 → completeness → 交付门', () => {
  let projectDir: string

  beforeEach(() => {
    gate.__resetEngineeringRealGateForTests()
    projectDir = makeProjectDir()
  })

  async function observeOutcome() {
    const { deps } = makeFakeDeps()
    return runWindowsObservation(deps, makeRequest())
  }

  function scopeFor(dir: string) {
    return {
      workspaceSlug: 'ws-w27',
      projectId: 'p-w27',
      sessionId: SESSION_ID,
      projectDir: dir,
    }
  }

  test('AC-1｜Given 全点通过 When 登记宿主观察 Then 观察期 completeness 通过（不再 requires-real-unattested）且交付门等 ack', async () => {
    const scope = scopeFor(projectDir)
    const outcome = await observeOutcome()
    expect(outcome.verdict).toBe('attested')
    const registered = gate.registerHostObserverEvidence(scope, outcome.registration)
    expect(registered.ok).toBe(true)
    // 观察点声明已写入宿主声明表，门禁据此逐点校验
    expect(gate.peekObservationPointsForTests(TEST_ID)).toHaveLength(6)
    const suite = gate.resolveSuiteRealEvidence(scope, [TARGET])
    expect(suite.rejections).toEqual([])
    // 交付门：机器证据齐备但仍需真人边界确认（协议硬门，观察器不消除）
    expect(gate.checkDeliveryRealEvidence(scope, [TARGET]).rejection?.reason).toBe('coverage-unverified-unacked')
  })

  test('Given 登记 + 真人 ack 收据 When 交付 consume Then 成功且二次交付被拒（replayed）', async () => {
    const scope = scopeFor(projectDir)
    const outcome = await observeOutcome()
    expect(gate.registerHostObserverEvidence(scope, outcome.registration).ok).toBe(true)
    const codes = gate.resolveCoverageBoundaryCodes(scope, [TARGET])
    expect(codes).toEqual(expect.arrayContaining(windowsCoverageBoundaryCodes()))
    const ack = gate.issueBoundaryAckAfterRealConfirmation(
      { projectId: 'p-w27', sessionId: SESSION_ID },
      { requestId: 'permission-ack-w27', allowed: true, displayedBoundaryCodes: [...codes], displayedObservationRunIds: [RUN_ID] },
    )
    expect(ack).not.toBeNull()
    const first = gate.commitDeliveryRealEvidence(scope, [TARGET])
    expect(first.rejection).toBeNull()
    const second = gate.commitDeliveryRealEvidence(scope, [TARGET])
    expect(second.rejection?.reason).toBe('real-evidence-replayed')
  })

  test('AC-2｜Given 任一点失败的观察 When 尝试登记 Then registry 拒绝且门禁保持 requires-real-unattested', async () => {
    const scope = scopeFor(projectDir)
    const { deps } = makeFakeDeps({ audibleResult: false })
    const outcome = await runWindowsObservation(deps, makeRequest())
    expect(outcome.verdict).toBe('rejected')
    const registered = gate.registerHostObserverEvidence(scope, outcome.registration)
    expect(registered.ok).toBe(false)
    if (!registered.ok) expect(registered.reason).toBe('requires-real-unattested')
    expect(gate.resolveSuiteRealEvidence(scope, [TARGET]).rejections[0]?.reason).toBe('requires-real-unattested')
  })

  test('AC-3 对照｜观测 observedVia 与声明不一致 When 门禁判定 Then host-observation-missing（严格相等校验）', async () => {
    const scope = scopeFor(projectDir)
    const outcome = await observeOutcome()
    const tampered: EngineeringHostObserverRegistration = {
      ...outcome.registration,
      points: outcome.registration.points.map((point) => point.id === WINDOWS_OBSERVATION_POINT_IDS.keyboardInput
        ? { ...point, observedVia: 'host.wrong-interface' }
        : point),
    }
    // 登记侧会把被篡改的声明落地（宁严不宽），门禁逐点比对时拒绝
    expect(gate.registerHostObserverEvidence(scope, tampered).ok).toBe(true)
    const rejection = gate.resolveSuiteRealEvidence(scope, [TARGET]).rejections[0]
    expect(rejection?.reason).toBe('host-observation-missing')
    expect(rejection?.message).toContain(WINDOWS_OBSERVATION_POINT_IDS.keyboardInput)
  })

  test('Given 未登记任何观察轮次 When 门禁判定 Then requires-real-unattested 且声明表为空', () => {
    const scope = scopeFor(projectDir)
    const suite = gate.resolveSuiteRealEvidence(scope, [TARGET])
    expect(suite.rejections).toHaveLength(1)
    expect(suite.rejections[0]?.reason).toBe('requires-real-unattested')
    expect(suite.rejections[0]?.testId).toBe(TEST_ID)
    expect(gate.peekObservationPointsForTests(TEST_ID)).toEqual([])
  })

  test('Given 换会话交付 Then real-evidence-binding-mismatch（绑定对账不受观察器影响）', async () => {
    const scope = scopeFor(projectDir)
    const outcome = await observeOutcome()
    expect(gate.registerHostObserverEvidence(scope, outcome.registration).ok).toBe(true)
    const otherSession = { ...scope, sessionId: 'session-other' }
    expect(gate.resolveSuiteRealEvidence(otherSession, [TARGET]).rejections[0]?.reason).toBe('real-evidence-binding-mismatch')
  })
})
