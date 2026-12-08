# Windows 移植与构建指南

> 适用版本：Proma v0.17.139 起（本文修订于 v0.17.141；分支 `p1-quick-engineering`）｜整理：2026-12-08 GMT+8
> 基线：Linux 环境完成构建链核验；Windows 实机步骤依据 `.github/workflows/release.yml` 的 `windows-latest` job 与仓库内跨平台脚本整理，尚未在 Windows 实机完成端到端验收。

本文面向从 GitHub 获取本仓库、希望在 Windows 上运行或二次开发的用户，重点说明**构建链、平台差异，以及任务树（Task Tree）相关模块的入口与数据位置**。

---

## 1. 平台支持一览

| 能力 | Windows | 说明 |
| --- | --- | --- |
| `bun install` / `bun run dev` | 支持 | 开发模式使用 `~/.proma-dev` 作为配置目录（Windows 为 `%USERPROFILE%\.proma-dev`） |
| `bun run build` | 支持 | `build:resources` 已改为跨平台 Bun 脚本 |
| `bun run dist:win` | 支持 | NSIS x64 安装包，产物在 `apps/electron/out/` |
| Agent / Pi Runtime | 支持 | Pi 运行时以 external 依赖同步进包 |
| 任务树窗口（SidePanel「任务树」） | 支持 | 纯 Node/React 实现，不依赖 macOS 原生模块 |
| `mcp__tree__*` 工具 | 支持 | 由 `tree-engine.cjs` 提供，使用 `path.join` 处理平台路径 |
| macOS 灵动岛 / EventKit | 跳过 | 构建脚本在非 macOS 自动 no-op |
| 南大向导 browser-url 工程服务测试 | **暂不可用** | `win32` 下被环境门禁主动阻断，见 §7 |

---

## 2. 环境准备

1. **Git for Windows**：提供 `git`，同时附带 Git Bash（仅可选脚本需要）。
2. **Bun**（必需，官方 CI 使用 latest）：<https://bun.sh>
3. **Node.js 22**（推荐，与 CI 一致）：`electron-builder`、部分脚本与原生依赖需要。
4. **Visual Studio Build Tools**（可选）：仅在需要重建原生依赖时使用；本项目的主要原生模块已提供预编译产物。

建议在 PowerShell 中确认：

```powershell
git --version
bun --version
node --version
```

> 如果 `bun` 不在 PATH，重启终端，或把 `%USERPROFILE%\.bun\bin` 加入用户 PATH。

### 长路径与换行

```powershell
git config --system core.longpaths true
```

仓库已提交 `.gitattributes`，统一使用 LF 换行；不要用会强制 CRLF 的编辑器全局设置覆盖它，否则 shell 脚本和部分哈希校验可能出现异常。

---

## 3. 获取代码与安装依赖

```powershell
git clone https://github.com/orphiczhou/Proma-Easy.git
cd Proma-Easy
git checkout p1-quick-engineering
bun install
```

CI 使用冻结锁文件；需要完全复现时：

```powershell
bun install --frozen-lockfile
```

本仓库统一使用 **Bun**，不要混用 `npm` / `pnpm` 生成新的 lockfile。

---

## 4. 开发模式

```powershell
bun run dev
```

该命令会：

1. 清理残留的 `electronmon` / Electron 进程（`scripts/dev-kill.ts` 已含 Windows 分支）。
2. 并行启动 Vite（5173）与 Electron 主进程构建。
3. 通过 `electronmon` 监听主进程变化。

开发态配置目录为 `%USERPROFILE%\.proma-dev`，不会污染正式版的 `%USERPROFILE%\.proma`。

> 可选脚本 `bun run dev:split` 依赖 Bash，只在 Git Bash / WSL 中使用；PowerShell 下请直接用 `bun run dev`。

---

## 5. 构建与 Windows 打包

### 5.1 只构建（不打包安装程序）

```powershell
bun run electron:build
```

等价于 `bun run --filter='@proma/electron' build`，依次执行：

- `build:main` / `build:agent-runtime` / `build:preload`（esbuild）
- `build:renderer`（Vite）
- `build:cli`（`bun build --compile`，Windows 产出 `proma.exe`）
- `build:native-helpers`（macOS 专属，Windows 自动跳过）
- `build:resources`（跨平台复制资源到 `dist/resources`）

### 5.2 生成 NSIS 安装包

```powershell
cd apps\electron
bun run dist:win
```

产物：`apps/electron/out/` 下的 NSIS 安装程序（x64）。

与 CI 等价的显式命令：

```powershell
bun run electron:build
cd apps\electron
bunx electron-builder --win --x64
```

`electron-builder.yml` 的 Windows 段固定为 NSIS + x64；如需 arm64，需自行扩展 `win.target.arch`。

### 5.3 打包前检查

- `scripts/sync:runtime-deps` 会把 Pi 运行时依赖闭包复制到 `apps/electron/node_modules`。
- `scripts/after-pack-verify-resources.cjs` 会校验 `nanju-engineering-templates` 的哈希与完整性，失败会中止打包。
- 若出现“检测到绝对 symlink”，说明 `node_modules` 中存在指向绝对路径的链接（Windows 上可能是 junction）。先删除 `node_modules` 后重新 `bun install`；仍失败时检查是否使用了非 Bun 的包管理器。

---

## 6. 任务树（Task Tree）模块

任务树是本仓库相对上游的重点分支能力，Windows 上与 macOS/Linux 共用同一套实现。

### 6.1 界面入口

Agent 会话右侧的 SidePanel 中有两个互斥标签：

- **任务树**：`TreeViewPanel`，展示当前工作区所有树的层级、状态、里程碑与审计结果。
- **向导图**：南大向导阶段的可视化（存在向导项目时替代任务树标签）。

界面数据由 IPC `proma:get-tree-states` 提供，渲染端每 3 秒轮询一次。

### 6.2 数据位置

任务树状态文件位于**工作区目录**，不是源码项目根：

```text
%USERPROFILE%\.proma\agent-workspaces\<workspace-slug>\workspace-files\.context\trees\<tree_id>\tree-state.json
```

开发模式把 `.proma` 换成 `.proma-dev`。兼容回退路径为：

```text
%USERPROFILE%\.proma\agent-workspaces\<workspace-slug>\.context\trees\<tree_id>\tree-state.json
```

如果面板显示「Agent 使用 `mcp__tree__tree_init` 创建树后会在此显示」，说明当前工作区还没有可解析的 `tree-state.json`。

### 6.3 工具与代码链路

| 层 | 位置 |
| --- | --- |
| 状态引擎 | `apps/electron/src/main/lib/tree-engine.cjs` |
| Pi 工具封装（`mcp__tree__*`） | `apps/electron/src/main/lib/tree-mcp-tools.ts` |
| 工具注册 | `apps/electron/src/main/lib/adapters/pi-builtin-tools.ts` |
| 面板 IPC | `apps/electron/src/main/lib/tree-view-ipc.ts` |
| 渲染面板 | `apps/electron/src/renderer/components/agent/TreeViewPanel.tsx` |
| 面板挂载 | `apps/electron/src/renderer/components/agent/SidePanel.tsx` |
| 向导 coding 阶段自动建树 | `apps/electron/src/main/lib/nanju-coding-tree-bridge.ts` |
| 默认 Skills | `apps/electron/default-skills/tree-{commander,worker,auditor,iterative-development}/SKILL.md` |

Agent 使用树工具前应先调用 `mcp__tree__tree_help(topic)`。常用主题：`how_to_init`、`role_semantics`、`v10_constraints`、`self_audit_forbidden`、`common_mistakes`、`error_code_index`。

### 6.4 Windows 注意事项

- 树路径全部由 `path.join` / `path.resolve` 生成，不需要手工拼接反斜杠。
- `tree_help` 与 Skill 中的 `skills/tree-commander/SKILL.md` 是**工作区相对路径**，在 Windows 上同样按相对路径解析。
- 树锁文件为 `tree-state.json.lock`；如果进程异常退出后长期无法写入，先确认没有残留 Electron/Agent 进程占用，再按 `tree_help` 的错误码处理，不要直接删除状态文件。
- 任务树面板只读 `tree-state.json`；手工修改必须保持 JSON 合法，否则面板会显示解析错误。

---

## 7. 已知平台差异与限制

### 7.1 南大向导工程服务（browser-url 测试）

Windows 下以下路径会被主动阻断：

```text
Windows 平台尚未实现服务进程树回收（Job Object），browser-url 测试不可用；
当前不在 Windows 上启动工程服务。
```

对应实现：`apps/electron/src/main/lib/nanju-engineering-service.ts` 的 `validateEngineeringServiceEnvironment` 与 `startEngineeringService`。这是**有意的安全门禁**，不是配置问题；在 Job Object 支持落地前，请在其他平台执行此类测试。

### 7.2 macOS 专属能力

- 灵动岛 helper（Swift）与 EventKit（Objective-C++）构建脚本在 Windows 自动跳过。
- Dock 图标、部分托盘行为与 macOS 不同；这是 Electron 平台差异，不影响任务树与 Agent 主流程。

### 7.3 仅 POSIX 的可选脚本

| 脚本 | Windows 替代方式 |
| --- | --- |
| `bun run dev:split` | 使用 `bun run dev` |
| `bun run generate:icons` | 图标已提交；确需重建时在 Git Bash / WSL 执行 |
| `deploy/dev/start-dev.sh` | 参考脚本内容手动设置环境变量，或使用 WSL |

---

## 8. 故障排查

| 现象 | 处理 |
| --- | --- |
| `'cp' 不是内部或外部命令` | 旧版本构建脚本；确认已包含 `scripts/copy-resources.ts` 且 `package.json` 的 `build:resources` 指向它 |
| `EPERM: operation not permitted, symlink` | 开启 Windows 开发者模式，或以管理员身份执行一次 `bun install` |
| `bun run dev` 卡在 Vite 端口 | 5173 被占用；`scripts/dev-kill.ts` 会尝试清理，仍失败时手动结束占用进程 |
| 打包后 Agent 无法启动 Pi 工具 | 确认执行过 `sync:runtime-deps`，且 `apps/electron/node_modules` 中有 `@earendil-works/*` |
| 打包后找不到 `proma` CLI | 确认 `build:cli` 已生成 `apps/electron/resources/bin/proma.exe` |
| 任务树面板空白 | 检查 §6.2 的 `trees` 目录与 `tree-state.json` 是否为合法 JSON |
| `afterPack` 模板哈希失败 | 不要手工改动 `resources/nanju-engineering-templates/`；从 Git 恢复后重新构建 |

---

## 9. 提交前验证清单（Windows）

```powershell
bun install
bun run typecheck
bun run electron:build
cd apps\electron
bun run dist:win
```

人工冒烟：

- [ ] 应用可启动，设置页可打开
- [ ] 新建 Agent 会话，Pi 工具可调用
- [ ] 右侧面板可切换到「任务树」，无树的空态提示正常
- [ ] 调用 `mcp__tree__tree_help` 与 `tree_init` 后，任务树面板出现新树
- [ ] 打包版可启动，CLI 与默认 Skills 已落位

---

## 10. 相关文档

- 工程规则与提交规范：[AGENTS.md](../AGENTS.md)
- 项目资料索引：[Agent.md](../Agent.md)
- Windows 移植建议（分阶段路线与改造优先级）：[Windows移植建议-20261208.md](./reports/2026-12-08-windows-porting/Windows移植建议-20261208.md)
- 打包配置：[apps/electron/electron-builder.yml](../apps/electron/electron-builder.yml)
- 发布流水线：[.github/workflows/release.yml](../.github/workflows/release.yml)
