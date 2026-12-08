/**
 * E_NO_TREES_DIR 死锁修复回归测试
 *
 * 覆盖：
 * - findTreesDir 在全新 workspace（.context/trees/ 未建）返回 null（严格模式不变）；
 * - resolveTreesDirLoose 在全新 workspace 返回待建路径（供 init/help 自建）；
 * - callTree 对 help 命令不再被 E_NO_TREES_DIR 拦截；
 * - callTree 对 init 命令在全新 workspace 能自建目录（不再死锁），且之后严格模式可定位；
 * - callTree 对严格命令（validate）在目录不存在时仍返回 E_NO_TREES_DIR（语义不放松）。
 *
 * 隔离策略：PROMA_DEV=1 + 临时 HOME，使 getConfigDir 落到临时目录，
 * 绝不触碰真实 ~/.proma / ~/.proma-dev。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callTree, findTreesDir, resolveTreesDirLoose } from './tree-mcp-tools'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'proma-tree-mcp-'))
let origHome: string | undefined
let origDev: string | undefined

beforeAll(() => {
  origHome = process.env.HOME
  origDev = process.env.PROMA_DEV
  process.env.HOME = TEST_HOME
  process.env.PROMA_DEV = '1'
})

afterAll(() => {
  if (origHome === undefined) delete process.env.HOME
  else process.env.HOME = origHome
  if (origDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = origDev
  rmSync(TEST_HOME, { recursive: true, force: true })
})

describe('trees 目录解析：严格 vs 宽松', () => {
  test('findTreesDir：全新 workspace 返回 null', () => {
    expect(findTreesDir('ws-strict-empty')).toBeNull()
  })

  test('resolveTreesDirLoose：全新 workspace 返回待建路径（非 null）', () => {
    const ws = resolveTreesDirLoose('ws-loose-empty')
    expect(ws).not.toBeNull()
    expect(ws!.treesDir).toContain(join('workspace-files', '.context', 'trees'))
    expect(ws!.workspaceRoot).toContain('ws-loose-empty')
  })
})

describe('callTree 死锁修复回归', () => {
  test('help 命令在全新 workspace 不再被 E_NO_TREES_DIR 拦截', async () => {
    const result = await callTree('ws-help', ['help'], undefined)
    expect(result.ok).toBe(true)
  })

  test('init 命令在全新 workspace 能自建目录（不再死锁）', async () => {
    const slug = 'ws-init'
    expect(findTreesDir(slug)).toBeNull()

    const result = await callTree(slug, ['init', 'tree-deadlock', '--root-brief', '{}', '--root-dod', '{}'], undefined)
    expect(result.ok).toBe(true)

    expect(findTreesDir(slug)).not.toBeNull()
  })

  test('严格命令在目录不存在时仍返回 E_NO_TREES_DIR（语义不放松）', async () => {
    const result = await callTree('ws-strict', ['validate', 'tree-x'], undefined)
    expect(result.ok).toBe(false)
    const error = result.error as { code?: string }
    expect(error.code).toBe('E_NO_TREES_DIR')
  })
})
