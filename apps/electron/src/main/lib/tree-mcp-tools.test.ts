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
 * 隔离策略：PROMA_DEV=1 使 getConfigDir 落到 ~/.proma-dev；每个用例用随机 slug，
 * afterAll 精确清理本次创建的 workspace 目录，避免触碰真实 workspace 与跨运行残留。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { callTree, findTreesDir, resolveTreesDirLoose } from './tree-mcp-tools'

const createdSlugs: string[] = []
let origDev: string | undefined

function freshSlug(prefix: string): string {
  const slug = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  createdSlugs.push(slug)
  return slug
}

beforeAll(() => {
  origDev = process.env.PROMA_DEV
  process.env.PROMA_DEV = '1'
})

afterAll(() => {
  // 精确清理本次运行创建的 workspace 目录（PROMA_DEV=1 → ~/.proma-dev）
  for (const slug of createdSlugs) {
    rmSync(join(homedir(), '.proma-dev', 'agent-workspaces', slug), { recursive: true, force: true })
  }
  if (origDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = origDev
})

describe('trees 目录解析：严格 vs 宽松', () => {
  test('findTreesDir：全新 workspace 返回 null', () => {
    expect(findTreesDir(freshSlug('ws-strict-empty'))).toBeNull()
  })

  test('resolveTreesDirLoose：全新 workspace 返回待建路径（非 null）', () => {
    const slug = freshSlug('ws-loose-empty')
    const ws = resolveTreesDirLoose(slug)
    expect(ws).not.toBeNull()
    expect(ws!.treesDir).toContain(join('workspace-files', '.context', 'trees'))
    expect(ws!.workspaceRoot).toContain(slug)
  })
})

describe('callTree 死锁修复回归', () => {
  test('help 命令在全新 workspace 不再被 E_NO_TREES_DIR 拦截', async () => {
    const result = await callTree(freshSlug('ws-help'), ['help'], undefined)
    expect(result.ok).toBe(true)
  })

  test('init 命令在全新 workspace 能自建目录（不再死锁）', async () => {
    const slug = freshSlug('ws-init')
    expect(findTreesDir(slug)).toBeNull()

    const result = await callTree(slug, ['init', 'tree-deadlock', '--root-brief', '{}', '--root-dod', '{}'], undefined)
    expect(result.ok).toBe(true)

    expect(findTreesDir(slug)).not.toBeNull()
  })

  test('严格命令在目录不存在时仍返回 E_NO_TREES_DIR（语义不放松）', async () => {
    const result = await callTree(freshSlug('ws-strict'), ['validate', 'tree-x'], undefined)
    expect(result.ok).toBe(false)
    const error = result.error as { code?: string }
    expect(error.code).toBe('E_NO_TREES_DIR')
  })
})
