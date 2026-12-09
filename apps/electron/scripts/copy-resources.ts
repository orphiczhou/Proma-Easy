#!/usr/bin/env bun
/**
 * 跨平台复制 apps/electron/resources → dist/resources。
 *
 * 开发模式下主进程按 `join(__dirname, 'resources')` 读取资源（见 src/main/index.ts），
 * 因此 `bun run dev` / `bun run build` 前需要把源码 resources 同步到 dist/resources。
 * 打包模式由 electron-builder 的 extraResources 直接提供，不使用这份副本。
 *
 * 原实现为 `cp -r resources dist/ 2>/dev/null || true`，依赖 POSIX shell；
 * 在 Windows 的 cmd/PowerShell 下会直接失败并中断 build 链。这里用 Node fs 实现，
 * 保持“合并覆盖、不删除目标多余文件”的语义。
 */

import { cpSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const appDir = resolve(scriptDir, '..')
const source = resolve(appDir, 'resources')
const target = resolve(appDir, 'dist', 'resources')

if (!existsSync(source)) {
  console.log('[copy-resources] resources/ 不存在，跳过')
  process.exit(0)
}

cpSync(source, target, { recursive: true, force: true })
console.log(`[copy-resources] ${source} -> ${target}`)
