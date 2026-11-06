# Proma-Easy Windows 部署手册（win-port / D:\ 布局）

> 对齐 Linux 端 [deploy/DEPLOY.md](../DEPLOY.md) 的结构。Windows 侧部署真相源。
> 适用：win-port 分支（v0.17.139+，G1 实例补丁）构建的 win-unpacked 产物。

## 一、目录与实例对照

| 实例 | 目录 | 入口 bat | exe | PROMA_INSTANCE | userData | 配置目录 | CDP |
|---|---|---|---|---|---|---|---|
| dev | `D:\Proma-dev` | start-dev.bat | Proma-white.exe | dev | `%APPDATA%\Proma-dev` | `~/.proma-dev` | 9224 |
| pro | `D:\Proma-dev` | start-pro.bat | Proma-green.exe | pro | `%APPDATA%\Proma-pro` | `~/.proma-pro` | 9225 |
| release | `D:\Proma-dev` | start-release.bat（**未启用**，仅占位） | — | — | — | — | — |
| pilot（试点） | `D:\Proma-easy-pilot` | start-pilot.bat | Proma-white.exe | pilot | `%APPDATA%\Proma-pilot` | `~/.proma-pilot` | 9226 |
| 官方（不动） | `D:\Proma` | — | Proma.exe | — | `%APPDATA%\@proma\electron` | `~/.proma` | — |

- 旧 0.15.7 变量（`PROMA_INSTANCE_NAME` 之外的 `PROMA_INSTANCE_ISOLATED` / `PROMA_INDEPENDENT_PROFILE`）已废弃，新 bat 不设。
- `PROMA_INSTANCE_NAME` 仍设（bridge 实例名双保险，G16）。
- exe 多副本（white/green/blue）沿用本机惯例色：任务栏分组随 exe 身份天然隔离（源码未设 AUMID）。

## 二、构建与换包流程

```bash
# 仓库 D:\Codes\Proma-Easy（win-port 分支）
export PATH="$HOME/.bun/bin:$PATH"
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
bun run typecheck                       # 0 错才继续
bun run electron:build                  # renderer + cli + native(gated)
cd apps/electron && bun run pack        # → out/win-unpacked（内含 sync:runtime-deps）
```

- ⚠️ **必须走 `bun run pack` / `dist:win`**，禁止照抄 CI 的裸 `npx electron-builder`（CI 配方缺 sync:runtime-deps，产物缺 pi 运行时闭包 → G11）。
- ⚠️ 首次打包若报 winCodeSign 解压 symlink EPERM，见坑 1。

换包（部署）：

```powershell
# 干跑看计划（默认即干跑）
powershell -File D:\Codes\Proma-Easy\deploy\windows\deploy.ps1 `
  -Source D:\Codes\Proma-Easy\apps\electron\out\win-unpacked `
  -Target D:\Proma-easy-pilot -Pilot
# 确认无误后加 -Execute 执行
... -Execute
```

deploy.ps1 职责（幂等，可重跑）：
1. 校验 Source 完整性（asar + unpacked + bin + nanju 资源）；
2. **按路径**结束目标目录下运行中的实例（绝不误杀 `D:\Proma` 官方同名进程）；
3. Target 已有旧内容 → 全量移入 `Target\backup-<旧版本>-<yyyyMMdd-HHmm>\`（resources + bat + exe）；
4. robocopy /E 拷贝（不用 /MIR，保留 backup-*；排除 app-update.yml）；
5. exe 副本（dev/pro 部署：white/green/blue 三份；pilot：单 white）；
6. 渲染 bat（模板占位符替换，ASCII + CRLF）；
7. 删 `resources\app-update.yml`（D6 文件层中和，与 W24-4 软件层双保险）；
8. 补拷 `resources\icon.ico`（源码侧，win-unpacked 不带）；
9. 输出部署清单。

## 三、坑清单（实测踩过）

| # | 坑 | 症状 | 解法 |
|---|---|---|---|
| 1 | **winCodeSign 解压 symlink EPERM**（未开开发者模式） | `pack` 阶段 electron-builder 下载 winCodeSign-2.6.0.7z 成功但 7za 报「Cannot create symbolic link 客户端没有所需的特权」exit 2，重试 3 次失败 | 一次性绕过：手动 `7za x <缓存的7z> -o"%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\winCodeSign-2.6.0" -x!darwin -x!linux -y`（Windows 打包只需根部 rcedit-*.exe + windows-10/6）。根治：开 Windows 开发者模式（设置→隐私和安全性→开发者选项）允许非管理员建 symlink |
| 2 | CRLF 破坏构建 | clone 时 `core.autocrlf=true` 会破坏 bun patch 应用（G10）与 nanju 模板 sha256 门禁（G9） | 切分支**之前** `git config core.autocrlf false`，切后 `git rm --cached -r . && git reset --hard` 强制 LF 重检出；仓库已有 .gitattributes 固化 |
| 3 | winget 缺失 | PowerShell 5.1 内 `winget` CommandNotFound | bun 用官方脚本 `irm bun.sh/install.ps1 \| iex` 装（`~/.bun/bin`） |
| 4 | Git Bash 构建脚本 ENOENT | `build-eventkit-native.ts` 原在平台检查前 execFileSync('node')，Git Bash 无 node PATH 即崩 | 已修（win-port 7defc255：darwin gating 前置）；或从 PowerShell 发起构建 |
| 5 | updater 诱导升级 | 官方 0.21.92 > 本 fork 版本号，带 feed 会自动下载安装 | 三重中和：bat 设 `PROMA_DEV=1`（W24-4 短路）+ 部署删 app-update.yml + 验收观察（V7） |

## 四、启动/验证

- 启动：双击 `start-dev.bat` / `start-pro.bat`（或桌面 .lnk，零改动）。
- 日志：`%APPDATA%\Proma-<inst>\logs\`；预期首行含 `[配置] 配置目录: ~/.proma-<inst>/`（G1 生效证据）与多实例模式行。
- bridge：`curl http://127.0.0.1:<port>/get_instance_info`（端口 19876-19895 动态，先启者得 19876）→ `{"instance":"<inst>","proma_dev":true,...}`。
- 更新器静默：无更新弹窗/角标；`resources\app-update.yml` 不存在。
- 双实例隔离：dev+pro 并行，各自 userData/配置目录/bridge 端口，互不串扰。
- 已知限制：Nanju 工程执行链（dev server/测试进程）在 win32 源码级 blocked（G12，Job Object 未实现）——向导 UI/M1/M2/树编排不受影响，工程执行按钮优雅报错属预期。

## 五、回滚

```powershell
# 1. 结束新实例（按路径，见 deploy.ps1 逻辑或任务管理器）
# 2. 旧内容在 Target\backup-<旧版本>-<时间戳>\ 内完整保留：
#    resources\ + *.bat + *.exe（全量）
# 3. 手工把 backup 内容移回 Target 顶层即可（旧 0.15.7 时代环境原样复活）
```

## 六、新机器 checklist

1. Git for Windows + clone（autocrlf=false 先行，见坑 2）；
2. bun（官方脚本）+ Node（可选，仅部分脚本需要）；
3. `bun install --frozen-lockfile`；
4. 首次 `pack` 前处理坑 1（或开开发者模式）；
5. 部署走 deploy.ps1（干跑 → -Execute）。
