import { describe, expect, test, beforeEach, mock } from 'bun:test'
import { getConfigDirName, __resetConfigDirNameForTests } from './config-paths'

// electron mock：getConfigDirName 内部是懒 require('electron')，
// 这里通过变量控制 app.isPackaged，或模拟加载失败走 catch 兜底。
let electronMode: 'packaged' | 'unpackaged' | 'throw' = 'unpackaged'
mock.module('electron', () => {
  // 注意 bun mock 语义：factory 返回对象的属性会在首次 require 时求值缓存，
  // 行为切换必须下沉到 isPackaged getter 里动态读 electronMode。
  return {
    app: {
      get isPackaged() {
        // 模拟 require('electron') 失败（真实包在非 Electron 进程导出路径字符串，
        // 解构后访问 isPackaged 即 TypeError）→ 源码走 catch 兜底 '.proma'。
        if (electronMode === 'throw') throw new TypeError('no electron in test')
        return electronMode === 'packaged'
      },
    },
  }
})

describe('getConfigDirName: PROMA_INSTANCE 实例隔离（win-port G1）', () => {
  beforeEach(() => {
    __resetConfigDirNameForTests()
    delete process.env.PROMA_INSTANCE
    delete process.env.PROMA_DEV
    electronMode = 'unpackaged'
  })

  test('PROMA_INSTANCE=dev → .proma-dev（与 Linux 部署约定天然兼容）', () => {
    process.env.PROMA_INSTANCE = 'dev'
    expect(getConfigDirName()).toBe('.proma-dev')
  })

  test('PROMA_INSTANCE=pro → .proma-pro（衔接旧 pro 实例遗留目录）', () => {
    process.env.PROMA_INSTANCE = 'pro'
    expect(getConfigDirName()).toBe('.proma-pro')
  })

  test('PROMA_INSTANCE 优先级高于 PROMA_DEV', () => {
    process.env.PROMA_INSTANCE = 'pro'
    process.env.PROMA_DEV = '1'
    expect(getConfigDirName()).toBe('.proma-pro')
  })

  test('实例名清洗非法字符（路径注入防护）', () => {
    process.env.PROMA_INSTANCE = 'd../e\\v'
    expect(getConfigDirName()).toBe('.proma-dev')
  })

  test('未设 PROMA_INSTANCE + PROMA_DEV=1 → .proma-dev（原行为不变）', () => {
    process.env.PROMA_DEV = '1'
    expect(getConfigDirName()).toBe('.proma-dev')
  })

  test('未设 + unpackaged → .proma-dev（原行为不变）', () => {
    expect(getConfigDirName()).toBe('.proma-dev')
  })

  test('未设 + packaged → .proma（原行为不变）', () => {
    electronMode = 'packaged'
    expect(getConfigDirName()).toBe('.proma')
  })

  test('未设 + electron 加载失败 → 兜底 .proma（原行为不变）', () => {
    electronMode = 'throw'
    expect(getConfigDirName()).toBe('.proma')
  })
})
