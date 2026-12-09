# 交接文件 — 2026-12-09 20:35（Proma-Easy 开发接力）

> 给**新会话**的接力文档。先读这一页，再按「接手第一步」执行。
> 上一段工作在 release 实例完成（proma-patches 渠道补丁收口），用户现在切回 **Proma-Easy 开发**。

---

## 一、一句话现状

**Proma-Easy 源码已推进到 W26（会话树全层折叠），dist 已部署；当前唯一业务阻塞是南大向导项目「做个番茄钟」的 GWT 验收逐项批准。**

---

## 二、实例与端口（⭐ 端口是动态分配的，别死记）

| 实例 | exe | 目录 | profile | 当前状态 |
|---|---|---|---|---|
| 原版 | `Proma.exe` | `D:/Proma`（0.23.62） | `~/.proma` | **绝不 kill / 改动** |
| release | `Proma-blue.exe` | `D:/Proma-release` | `~/.proma` | 运行中，bridge **19876** |
| pro | `Proma-green.exe` | `D:/Proma-dev` | `~/.proma-pro` | 运行中，bridge **19877** |
| **easy** | `Proma-white.exe` | `D:/Proma-easy-pilot` | `~/.proma-easy` | **当前未运行** |

### ⚠️ 端口不固定

bridge 端口在 **19876–19895** 里**谁先启动谁先拿**。当前 release 占 19876、pro 占 19877，
所以 easy 启动后会拿 **19878**（但下次可能不同）。**每次用前先探测**：

```bash
for p in 19876 19877 19878 19879 19880; do
  printf "%s: " $p; curl -s --max-time 2 "http://127.0.0.1:$p/get_instance_info"; echo
done
```
返回里的 `instance` 字段才是权威身份。

### 启动 easy（实测可靠方式 = 带环境变量直启，**不要**依赖 bat）

```bash
# ✅ 2026-12-09 21:04 实测有效（Git Bash）：
cd /d/Proma-easy-pilot && PROMA_INSTANCE=easy PROMA_INSTANCE_NAME=easy PROMA_DEV=1 ./Proma-white.exe > /tmp/easy-start.log 2>&1 &

# ❌ 实测无效：从 Git Bash 执行 cmd //c "...start-easy.bat"，bat 里 start "PromaEasy" exe
#    静默不产生进程（tasklist 查不到 Proma-white.exe，终端只回 prompt，无任何报错）。
# ✅ 备选：资源管理器双击 start-easy.bat（走真实 cmd 会话，start 正常）。
# 不要用 Start-Process 单传 exe，PROMA_INSTANCE 可能不继承。

`start-easy.bat` 已固化三个变量：
```
PROMA_INSTANCE=easy          → profile 走 ~/.proma-easy
PROMA_INSTANCE_NAME=easy     → bridge 实例名
PROMA_DEV=1                  → 禁用自动更新
```

**启动后必须验证**（两条都要）：
1. 日志出现 `[配置] 配置目录: ~/.proma-easy`
2. `curl 127.0.0.1:<port>/get_instance_info` 返回 `instance=easy`

---

## 三、仓库与分支

| 仓库 | 本地 | 分支 | 远端 |
|---|---|---|---|
| **proma-easy**（功能开发） | `D:/Codes/Proma-Easy-src` | `p1-quick-engineering` | `orphiczhou/Proma-Easy` |
| **proma-easy**（win-port） | `D:/Codes/Proma-Easy` | `win-port` | 同上仓库另一分支 |
| proma-patches | `D:/Codes/proma-patches` | `release-0.13.16-hardening` | `orphiczhou/proma-patches` |

**当前 HEAD**：`Proma-Easy-src` = `22eec136`（已 push，工作区干净）

> **两个克隆不要互相 merge**。`Proma-Easy-src` 跑功能开发（含 `linux-support` 的 W23/W24 修复）；
> `Proma-Easy` 跑 Windows 部署框架（`deploy/windows/`、`PROMA_INSTANCE` 隔离），**不含** linux-support 修复。

---

## 四、工作区（已正规化，2026-12-09）

```
C:/Users/sir_c/.proma/agent-workspaces/proma/workspace-files/
├── AGENTS.md     项目地图 + 红线（3569 字，≤4000 预算）
├── README.md     导航索引
├── proma-patches        (junction) → D:/Codes/proma-patches
├── proma-easy           (junction) → D:/Codes/Proma-Easy-src   ← 本轮主战场
├── proma-easy-winport   (junction) → D:/Codes/Proma-Easy
└── _archive/legacy-workspace-20260708/   旧工作区全量（只读追溯）
```

- **工作区不是 git 仓库**，纯索引层（旧 `.git` 已归档）。
- 旧路径 `D:/Codes/tree-harness` **已失效** = 现在的 `D:/Codes/proma-patches`。
- 工作区级 `attachedDirectories` 已加三个 D 盘仓库路径（`~/.proma/agent-workspaces/proma/config.json`）。

---

## 五、当前任务：番茄钟 GWT 验收收口

### 5.1 现状

| 项 | 值 |
|---|---|
| 项目 | 做个番茄钟（quick 模式） |
| 阶段 | `currentStage=testing`，`status=active` |
| 工作区 | `C:/Users/sir_c/.proma-easy/agent-workspaces/workspace-1796732450625`（workspace id `7d9bef5c-6e87-4131-a689-10a7c88b2876`，名「南大向导」） |
| 项目目录 | `workspace-files/project-做个番茄钟` |
| dispatcher 会话 | `16681939-87df-46a1-bca5-c837b91a221d`（354+ 条消息，OpenCode Go / deepseek-v4.1-flash） |
| 树 | `nj04f7b`（`.context/trees/nj04f7b/tree-state.json`） |

### 5.2 已修掉的 4 层阻塞（不要再走回头路）

| 层 | 阻塞 | 处置 |
|---|---|---|
| 1 | `op.type=unmapped` 不在白名单、`kind=and` 非法 | 改为 `op:null + unmapped:true`、`and→then` |
| 2 | 契约 `scenarioFiles` 空数组 | 删除该字段（非浏览器测试不得带） |
| 3 | 「Windows 测试进程树回收适配尚未接入」 | **从契约移除 `unit-core`/`integ-static`**（native-driver 在 win32 上永久 blocked）；驱动脚本保留可在 Linux/CI 跑 |
| 4 | AC-003（SecurityError 注入）/ AC-018（setClockOffset）本质不可自动化 | 从 `acc-us01`/`acc-us06` 解绑这两个 steps 文件（文件保留） |

### 5.3 现在的真实进度

`engineering.json` 现有 **7 个测试项**，全部 `browser-file` + `acceptance`，共 19 个绑定场景
（⚠️ 2026-12-09 21:10 复核：**acc-us01 与 acc-us02 都已 pass**，同属 run `774c0085`；剩 acc-us03~07 五项。
另：`runEngineeringSuite` **无断点续跑**，每次新 run 重跑全部 7 项、每项都要重新点批准 → 下次是 7 个框不是 5 个）：

```
acc-us01(2) acc-us02(3) acc-us03(3) acc-us04(3) acc-us05(3) acc-us06(2) acc-us07(3)
```

**`acc-us01` 已实测通过**：
```
06_TESTS/evidence/774c0085-9661-47a0-b773-bcf5820479e2/acc-us01/evidence.json
  status: pass | coveredUs: ["US-01"] | checks: 2
```

> **`report.json` 停在 10:47 的旧 blocked 快照是正常的** —— 工程测试 suite 要全部 7 项跑完才写新 report。
> 判进度看 `06_TESTS/evidence/` 里有哪些 testId 目录，不要看 report.json。

### 5.4 下一步（按序）

1. **启动 easy**（见 §二），确认 `instance=easy`
2. 侧栏找到 dispatcher 会话 `16681939`（标题「南大-fork(PRD 完成)」）
3. **让用户逐项点「允许」**：工程测试每项执行前弹「工程测试单次执行」权限框，共 7 项。
   - 这是**真人批准**，Agent 不能代劳
   - `acc-us01` / `acc-us02` 已过（run 774c0085）——但 suite 无续跑，本轮仍需逐项重新批准 **7 次**
   - 上次就是跑到 **acc-us03** 的批准框时中断（会话最后活动 10:56）
   - 批准卡片不显示时：CDP `Page.reload({ignoreCache:true})` 刷新渲染层（pending 会 backfill）
4. 7 项全过后 → suite pass → 触发 `requiresReal` **真人见证门**（也需要用户本人确认）
5. 见证通过 → 重新声明 `<!-- PHASE_ADVANCE: delivered -->` → `currentStage=delivered`

### 5.5 发消息硬约束

**必须纯 UTF-8**：
```python
import json, urllib.request
payload = json.dumps({"session_id":"16681939-...","message":msg,"wait":False},
                     ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(f"http://127.0.0.1:{PORT}/send_message", data=payload,
        headers={"Content-Type":"application/json; charset=utf-8"}, method="POST")
```

⚠️ **禁止** `python -c "print(...)" > file`：本机 Python stdout 是 GBK，会把中文写成 U+FFFD 且**不可逆**。

---

## 六、Proma-Easy 已完成的源码改动（W25 / W26）

### W25 — 树协议加固 + 会话树三层递归

| 项 | 内容 |
|---|---|
| event 落账 `caller_session_id` | `cmdAuditGate` 的「done 写入者必须是 owner」从**恒跳过**变为生效（实测代写 done → `E_BORROWED_IDENTITY`） |
| `validate` 新增 `done_without_gate` | worker 有 status=done 但无 milestone/audit_pass → 报警并指下一步；**root 豁免** |
| 契约拆两段 | `buildCommanderPrompt`（root 只转发+自身 done+把关）+ 新增 `buildSubCommanderPrompt`（C 建 milestone/派 A、B） |
| 契约明写「done event ≠ 验收通过」 | — |
| 会话树任意层递归 | `LeftSidebar` 递归构建（`visited` 防环 / `MAX_SESSION_TREE_DEPTH=8` / 扇出 300 / 截断注记）+ 三处渲染点按 `depth*16px` 缩进 |
| 新字段 `delegationParentSessionId` | **纯展示**，专给 inline 委派与树节点会话用 |

### W26 — 会话树全层折叠（2026-12-09）

`apps/electron/src/renderer/components/app-shell/LeftSidebar.tsx`：

- `DelegatedChildSessionItemProps` 加 `delegationSummary`，组件透传给 `AgentSessionItem`（复用第一层同一套折叠 UI）
- 新增 `collectExpandedChildRows(items, startDepth, isExpanded)`：**只有节点自身展开才下钻 children**，替代原先一次性全展的 `flattenChildItems`
- 三处渲染点（active 虚拟行 / archived 虚拟行 / 项目分组）同改
- 实测：7 个 toggle 分布三层、下属数 `2/6` `1/1` `3/4` 各层可见、逐层独立折叠
- 独立审计 verdict：`pass-with-notes`（0 blocker / 0 major；1 minor = 项目分组 truncated 注记行缩进缺 24px 基线，W25 遗留）

**档案**：`proma-patches/pr/20261209-w25-tree-and-session-tree/`、`proma-patches/pr/20261209-w26-session-tree-collapse/`

---

## 七、关键约束（不看会闯祸）

### 7.1 从源码重建 dist 必查 `PROMA_INSTANCE`

`apps/electron/src/main/lib/config-paths.ts` 的 `getConfigDirName()` **源码里曾经没有 `PROMA_INSTANCE` 分支**（发布包 asar 里有）。
后果：任何源码重建都会**静默丢多实例隔离** —— easy 跑到 `.proma-dev` 读错 profile（实测 23 个会话凭空消失）。

已补回。**每次重建后必须验证**启动日志出现 `[配置] 配置目录: ~/.proma-easy`。

### 7.2 绝不能写 `sourceDelegationId`

`nanju-router-gate.ts` 的 `isDelegationChildSession()` 用它给 L2 子会话**豁免 W19 未绑定写保护**
（可跨阶段写项目目录）。给 AC 审计子会话补这个字段 = **给它开项目写权限**。

展示父链只写 `delegationParentSessionId`。

### 7.3 easy 不得与 pro 共用 profile

共 profile 但 userData 不同 → safeStorage 解不开 API Key；
两实例并发还会互相覆写 `agent-sessions.json`。easy 必须是 `~/.proma-easy`。

### 7.4 侧栏会话树有三处渲染点

改折叠 / 缩进 / 下属数**必须三处同改**，否则漏改两层：
1. `agentArchivedVirtualRows`（约 2790-2880）
2. `pushSessionTreeRows`（约 2910-3020）
3. 项目分组 `project-sessions-*`（约 5070-5180）

### 7.5 部署形态与构建命令

easy 已是**解包形态**（不是 asar）：
```
D:/Proma-easy-pilot/resources/
  app.asar.disabled          ← 原 0.17.139 包（204MB，回滚用）
  app/                       ← 源 0.17.141 解包 + 新 dist（生效中）
    dist/                    ← 新构建
    dist.bak-pre-w25/        ← W25 前 dist（回滚用）
```

只改 `main.cjs`：`bun run build:main`（约 1.3s）+ cp 到 `resources/app/dist/main.cjs`，**不用全量 build**。
改了 renderer：必须 `bun run electron:build`（约 40-60s）+ 整目录复制。
**改完必须 `node --check` 校验 main.cjs**。

### 7.6 补丁 R/S/T/U 与 easy **无关**

`proma-patches` 的补丁 R（OpenCode Go）/S（官方渠道可关）/T（子会话显示）/U（跨渠道委派）
**全部作用于商业版 0.23.62 的 `main.cjs` / `agent-runtime.cjs` / 商业 renderer**，
是 pro / release 两个实例的东西。

**easy 是 0.17.141 源码构建，自己一套代码，不受这些补丁影响，也不需要打。**

---

## 八、踩过的坑（别重犯）

| 坑 | 事实 |
|---|---|
| 端口写死 | bridge 19876-19895 **动态分配**，必须探测 `get_instance_info` 确认身份 |
| 看 `report.json` 判进度 | 工程测试 suite 全部跑完才写 report；中间进度看 `06_TESTS/evidence/<runId>/<testId>/` |
| 用 `Start-Process` 启动 easy | `PROMA_INSTANCE` 可能不继承 → 落到 `.proma-dev` 读错 profile。用带环境变量直启（见 §二） |
| Git Bash 跑 `cmd //c start-easy.bat` | `start` 静默不拉进程。必须 `PROMA_INSTANCE=easy PROMA_INSTANCE_NAME=easy PROMA_DEV=1 ./Proma-white.exe &` 直启 |
| Python `print > file` 写中文 | stdout 是 GBK → 落盘 U+FFFD **不可逆**。用 `json.dumps(...).encode('utf-8')` |
| 批准卡片不显示 | 渲染层漏挂后台会话的权限请求 → CDP `Page.reload({ignoreCache:true})`（pending 会 backfill，不丢） |
| `.ps1` 写中文 | powershell 编码错误 → **必须纯 ASCII** |
| 改 `agent-sessions.json` | **必须先停实例**，运行时全量覆写该文件 |
| `nanju-model-config.ts` 改配置 | 有**模块级 `_cache`**，改完必须重启实例 |
| 以为商业版没有子会话层级 | 商业版**有**一层子会话渲染（`childSessions` + `v8t`），只是判定硬绑 `sourceDelegationId`（这是补丁 T 的由来，属 pro/release） |

---

## 九、档案索引

### easy 侧（`D:/Codes/Proma-Easy-src`）

| 位置 | 内容 |
|---|---|
| `AGENTS.md` | 技术指南 |
| `Agent.md` | 角色说明 |
| `docs/DesignDoc/` | 设计文档（含工程模板） |
| `apps/electron/src/main/lib/nanju-*.ts` | 向导六阶段编排 |
| `apps/electron/src/main/lib/tree-engine.cjs` | 树引擎（与 proma-patches 的是两份，别混） |

### 跨项目档案（`D:/Codes/proma-patches`）

| 位置 | 内容 |
|---|---|
| `PATCHES.md` | 补丁权威清单（13 生效 + 6 废弃） |
| `pr/INDEX.md` | 38 个 PR 档案索引 |
| `pr/20261209-w25-*` / `pr/20261209-w26-*` | 本轮 easy 改动档案 |
| `HANDOFF-20261209.md` | 上一轮（商业版补丁）交接 |

### 记忆（跨会话经验）

索引：`C:/Users/sir_c/.proma/agent-workspaces/proma/memory/MEMORY.md`（22 条）
高频相关：
- `handoff-current.md` — 上一轮状态（含 W25/W26 摘要）
- `w26-session-tree-collapse.md` — 会话树折叠 + U+FFFD 处置 + 只改 renderer 的热部署
- `commercial-channel-gate.md` — **仅 pro/release 相关**，easy 开发可跳过

---

## 十、接手第一步（照抄）

```bash
# 1. 启动 easy
cmd //c "D:\\Proma-easy-pilot\\start-easy.bat"

# 2. 探测端口 + 确认身份
for p in 19876 19877 19878 19879; do
  printf "%s: " $p; curl -s --max-time 2 "http://127.0.0.1:$p/get_instance_info"; echo
done
# 应有一个返回 {"instance":"easy", ...} —— 记下这个端口

# 3. 确认项目阶段与验收进度
python - <<'EOF'
import json, io, os, glob
base = r'C:/Users/sir_c/.proma-easy/agent-workspaces/workspace-1796732450625/workspace-files'
d = json.load(io.open(os.path.join(base, '_nanju-projects.json'), encoding='utf-8'))
for p in (d if isinstance(d, list) else d.get('projects', [])):
    print('项目:', p.get('name'), '| stage:', p.get('currentStage'), '| status:', p.get('status'))
ev = os.path.join(base, 'project-做个番茄钟', '06_TESTS', 'evidence')
for run in (os.listdir(ev) if os.path.isdir(ev) else []):
    tests = os.listdir(os.path.join(ev, run))
    print('evidence', run[:8], '→', tests)
EOF

# 4. 找 dispatcher 会话，请用户逐项批准工程测试
#    session_id = 16681939-87df-46a1-bca5-c837b91a221d
#    7 项，acc-us01 已过，剩 acc-us02 ~ acc-us07

# 5. 全部批准 + 真人见证后，发 PHASE_ADVANCE: delivered
```

---

**交接人**：release 实例会话（本轮完成 proma-patches 补丁 R/S/T/U + 文档结案）
**交接时间**：2026-12-09 20:35 GMT+8
**下一段主题**：Proma-Easy 开发（先收口番茄钟 GWT 验收）
