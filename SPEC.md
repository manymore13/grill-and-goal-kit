# `grill-and-goal-kit` 技术规格说明书 (SPEC)

> 本文档为 `grill-and-goal-kit` (`v0.1.0`) 的完整设计与工程规格，采用 Clean-room（洁净室）原创实现，面向开源发布与跨 Harness 无人值守部署。

---

## 1. 背景与设计目标

将 Antigravity 风格的两大核心工作流——**`/grill-me`（结构化需求深挖访谈）** 与 **`/goal`（长程自主完走与硬验收循环）**——以及面向超长过夜任务的 **外部清新上下文循环器（`goal-runner.cjs`）**，跨平台移植到 **WorkBuddy**、**CodeBuddy** 与 **Claude Code** 等 Agent Harness 中。

### 1.1 还原度边界说明

| 能力模块 | 实现机制 | 预期还原度 | 边界说明 |
| :--- | :--- | :--- | :--- |
| `/grill-me` | `commands/grill-me.md` + `skills/grill-me/SKILL.md` | 95%–100% | 沿设计树逐题追问、先查工作区再提问、每题给出 `(Recommended)` 选项、调用交互 UI、收尾输出决策摘要与 `/goal` 指令 |
| `/goal`（单会话内循环） | `commands/goal.md` + `skills/goal/SKILL.md` + `hooks/stop-hook.cjs` | 92%–97% | `Stop` 生命周期 Hook 拦截早停、独立复跑 `--verify` 门禁（无 1MB 缓冲上限 + 进程树超时强杀）、`GOAL_LOOP_TOKEN` 精确会话绑定、连续卡死自救换思路与自动熔断交接报告 |
| `goal-runner.cjs`（外循环） | `scripts/goal-runner.cjs` | 95%+ | 每轮启动全新短会话读取 `SPEC.md` + 进度文件 + 上轮失败摘要，解决超长过夜任务的上下文退化（Context Rot），同样集成 `--verify` 与卡死熔断 |
| `/cancel-goal` | `commands/cancel-goal.md` + `hooks/cancel-goal.cjs` | 100% | 按项目根哈希清理 `~/.goal-loop/` 状态与锁文件并解除拦截 |
| 宿主客户端原生能力 | 由宿主自身提供 | 不在本套件范围内 | 客户端防系统休眠、右侧辅助树状面板（Artifacts / Subagents）等属于宿主 GUI/内核特性 |

### 1.2 三端 × 双模式兼容矩阵

| Harness | 独立安装器模式 (`node scripts/install.cjs`) | 原生插件模式 (`plugin.json`) | Hook 环境变量 / 路径解析 |
| :--- | :--- | :--- | :--- |
| **WorkBuddy** | ✅ 完全支持 (`~/.workbuddy`) | ✅ 兼容 `.codebuddy-plugin/plugin.json` | 插件模式使用 `${CODEBUDDY_PLUGIN_ROOT}` (`hooks/hooks.codebuddy.json`)；安装器模式写入绝对 `process.execPath` 与安装目录路径 |
| **CodeBuddy** | ✅ 完全支持 (`~/.codebuddy`) | ✅ 原生支持 `.codebuddy-plugin/plugin.json` | 插件模式使用 `${CODEBUDDY_PLUGIN_ROOT}` (`hooks/hooks.codebuddy.json`)；安装器模式写入绝对 `process.execPath` 与安装目录路径 |
| **Claude Code** | ✅ 完全支持 (`~/.claude`) | ✅ 原生支持 `.claude-plugin/plugin.json` | 插件模式使用 `${CLAUDE_PLUGIN_ROOT}` (`hooks/hooks.claude.json`)；安装器模式写入绝对 `process.execPath` 与安装目录路径 |

> **并存保护**：如果同一 Harness 同时启用了原生插件与独立安装器，`install.cjs` 会在安装时发出提示（也可使用 `--skip-hook`），同时 `stop-hook.cjs` 内置基于锁文件 + 10 秒轮次去重窗口的运行期防重入保护，防止单回合被重复触发或重复扣减轮次。

---

## 2. 安全模型与执行边界

1. **状态外置防仓库投毒**：
   - 运行状态不再写入工作区 `.goal-loop.local.json`，而是统一存放在当前用户主目录 `~/.goal-loop/<sha256(realpath(projectRoot))>.json`（可通过 `GOAL_LOOP_STATE_DIR` 覆盖，主要用于隔离测试）。
   - 即使 clone 了一个包含伪造 `.goal-loop.local.json` 的恶意仓库，`stop-hook.cjs` 也不会读取工作区内的任何状态文件，彻底消除“克隆仓库即触发任意 `verifyCmd` 执行”的供应链投毒风险。
2. **`verifyCmd` 执行边界**：
   - `--verify "<命令>"` 仅由用户在当前会话中显式通过 `setup-goal.cjs` 或 `goal-runner.cjs` 传入并写入用户目录状态文件，且由 `stop-hook.cjs` / `goal-runner.cjs` 以当前用户的 shell 权限在 `projectRoot` 下执行。
   - **安全原则**：切勿在不受信任的代码仓库中以高权限宿主机直接无人值守运行 `--verify`；建议结合 `git worktree`、容器或只读/受限沙箱环境使用。
3. **默认拒绝静默覆盖**：
   - 若同一项目已存在活跃 `/goal` 循环，`setup-goal.cjs` 默认报错拒绝覆盖，必须先执行 `/cancel-goal` 或显式传入 `--force`。
4. **超时与孤儿进程清理**：
   - `verifyCmd` 与 `goal-runner.cjs` 单轮会话均通过临时日志文件捕获输出（无 `spawnSync` 1MB `maxBuffer` 限制，仅读取尾部 2500 字符），超时后执行完整进程树强杀（Windows 使用 `taskkill /T /F /PID`，POSIX 使用独立进程组 `detached: true` + `process.kill(-pid)`）。
   - Hook 清单默认 `timeout` 为 `240s`，大于默认 `verifyTimeoutSec`（`180s`）至少 `60s`（满足 `>= 30s` 余量）。

---

## 3. 核心协议与数据契约

### 3.1 项目根目录归一化与状态文件 Schema

- **根目录归一化**：无论 `cwd` 位于仓库根目录还是任意子目录，`resolveProjectRoot(cwd)` 会先计算 `realpath`（Windows 归一化盘符大小写），再向上查找 `.git`（兼容普通仓库目录与 git worktree 的 `.git` 文件）；若非 Git 仓库则回退为当前目录的 `realpath`。
- **状态路径**：`~/.goal-loop/<sha256(projectRoot)>.json`（完整 64 位 SHA-256 十六进制）。

```json
{
  "version": 2,
  "active": true,
  "token": "550e8400-e29b-41d4-a716-446655440000",
  "goal": "目标描述",
  "iteration": 1,
  "maxIterations": 15,
  "verifyCmd": "npm test",
  "verifyTimeoutSec": 180,
  "promise": "GOAL_COMPLETE",
  "allowBlocked": true,
  "sessionId": null,
  "projectRoot": "/abs/realpath/to/project",
  "cwd": "/abs/realpath/to/project",
  "handoverPath": "~/.goal-loop/<hash>.handover.md",
  "initialWorkspaceFingerprint": "<sha256>",
  "stagnationCount": 0,
  "history": [],
  "lastFailureOutput": "",
  "lastHandledTurnKey": null,
  "lastHandledAtMs": 0,
  "createdAt": "2026-12-09T00:00:00.000Z",
  "updatedAt": "2026-12-09T00:00:00.000Z"
}
```

- **原子写入与 Windows 重试**：先写 `<statePath>.tmp.<pid>.<ts>.<rand>` 再 `renameSync`；遇 Windows `EPERM` / `EBUSY` / `EACCES` 时同步退避重试 3 次，最终失败必清理 `.tmp` 文件。
- **损坏兜底**：若状态文件 JSON 损坏，`stop-hook.cjs` 自动清理损坏文件、输出 `{"systemMessage": "..."}` 提示并退出 `0` 放行。

### 3.2 `Stop` Hook 输入/输出契约

- **stdin 输入**：由 Harness 注入 JSON（`cwd`、`session_id`、`transcript_path`、`last_assistant_message`）。
- **读取优先级**：优先使用宿主传入的 `last_assistant_message`；仅在其缺失或为空时，才对 `transcript_path` 执行 **末尾 256KB 窗口读取**作为兜底，避免长会话全量读盘卡顿。
- **静默放行**：退出码 `0` 且 **stdout 为空**（无活跃状态、非绑定会话、或完成标记与 `--verify` 均通过）。
- **终止通知放行**（到达轮次上限、`<GOAL_BLOCKED>` 熔断、连续 3 轮卡死熔断、状态损坏清理）：退出码 `0` 且 stdout 输出 `{"systemMessage": "..."}`（不含 `decision: "block"`），同时向 stderr 打印摘要。
- **拦截并续跑**：退出码 `0` 且 stdout 输出：
  ```json
  {
    "decision": "block",
    "reason": "[Goal Loop 自动续跑 · 第 X/Y 轮] ...",
    "systemMessage": "🔄 /goal 第 X/Y 轮 | ..."
  }
  ```

### 3.3 精确会话绑定与退化策略

1. `setup-goal.cjs` 生成唯一 UUID 写入 `state.token`，并在终端打印 `GOAL_LOOP_TOKEN=<uuid>`。
2. 当 `state.sessionId` 尚未绑定且宿主传入 `session_id` 时：
   - 若 `transcript_path` 存在且可读：**严格要求**会话记录（或 `last_assistant_message`）中包含 `GOAL_LOOP_TOKEN=<uuid>`（彻底移除宽泛的 `/goal` 子串匹配，避免同工作区 `/grill-me` 或其他标签页误抢绑定）。
   - 若 `transcript_path` 不可用（精简宿主）：退化为按当前 `projectRoot` 首次 Stop 绑定该 `session_id`。
3. **缺失 `session_id` 的退化策略**：若宿主完全不提供 `session_id`，无法实现同项目多标签页隔离，循环将退化为**项目根目录级单活跃任务**（仍受状态外置、完成标记、最大轮次与卡死熔断保护），直至任务完成、熔断或 `/cancel-goal` 清理。

### 3.4 标记防误判规则

`matchesCompletion()` 与 `matchesBlocked()` 在匹配前会依次执行：
1. 逐行剔除所有 Markdown 围栏代码块（```` ```...``` ```` 与 `~~~...~~~`）；
2. 剔除所有行内反引号代码片段（`` `...` ``）；
3. 仅取**最后一条非空行**，且要求标记**整行独立出现**（`^...$`）：
   - 完成标记：`^<GOAL_COMPLETE\s*/?>$` 或 `^<promise>\s*GOAL_COMPLETE\s*</promise>$`（支持自定义 `--promise`，大小写不敏感）。
   - 阻塞标记：`^<GOAL_BLOCKED(?:\s+reason=(?:"([^"]*)"|'([^']*)'))?\s*>([\s\S]*?)</GOAL_BLOCKED>$` 或自闭合 `^<GOAL_BLOCKED\s+reason=(?:"([^"]*)"|'([^']*)')\s*/?>$`（正确支持 `reason="can't ..."` 或 `reason='say "hi"'` 等嵌套引号）。

### 3.5 卡死检测、换思路自救与交接报告

每轮未放行结束时计算并记录：
- `workspaceFingerprint`：Git 仓库为 `HEAD` + `git diff HEAD --no-ext-diff --binary` + 未跟踪文件列表与元信息的 SHA-256 哈希；非 Git 目录为递归浅层文件元信息哈希（自动排除 `.git`、`node_modules` 及外循环 `progressPath`）。
- `verifyFailureHash`：去除挥发性时间戳/耗时后的验收失败退出码、超时状态与末尾输出 SHA-256 哈希。
- 状态中保留最近 3 轮的 `history`。
- **判定规则**：
  - `stagnationCount` 统计**连续零代码/文件变更轮次**（有改动即清零）；`sameErrorCount` 独立统计**连续完全相同验收报错指纹轮次**（避免有代码进展时被同一端到端报错过早误杀）。
  - `stagnationCount === 2` 或 `sameErrorCount === 2`：在续跑 `reason` 中自动注入 **「🔁 强制换思路诊断」** 指令，要求重新核查根因并切换策略。
  - `stagnationCount >= 3`（或 `sameErrorCount >= 5`）：自动熔断停止，删除活跃状态文件，并在 `handoverPath`（默认 `~/.goal-loop/<hash>.handover.md`）生成 Markdown 交接报告，说明卡点、最近 3 轮指纹与最后一次失败摘要。

---

## 4. 外部清新上下文循环器 (`scripts/goal-runner.cjs`)

针对超长过夜任务（数十轮迭代后单会话上下文退化 / Context Rot），提供独立的外部循环器 CLI：

```bash
node scripts/goal-runner.cjs \
  --harness claude \
  --spec SPEC.md \
  --max 15 \
  --verify "npm test" \
  --progress .goal-progress.md
```

- 支持 `--harness codebuddy|claude|agy`（并支持 `--harness-bin <path>` 自定义可执行文件，以及 `--harness-args "..."` 或 `-- <额外参数>` 透传非交互权限参数如 `--permission-mode acceptEdits`、`--allowedTools`、`--add-dir`）。
- 每轮将完整多行 Prompt 原子写入 `~/.goal-loop/<hash>.prompt.md`（权限 `0600`），仅通过不含任何 Shell 元字符的单行路径指令触发 Harness，彻底避免 Windows `cmd.exe` 截断、换行中断与命令注入问题。
- 同样具备 `--verify` 硬门禁、进程树超时强杀（`--turn-timeout` / `--verify-timeout`）与 `SIGINT`/`SIGTERM` 信号子进程清理、`<GOAL_BLOCKED>` 退出（退出码 `2`）、连续 3 轮零进展熔断交接报告（退出码 `3`）以及达到轮次上限退出（退出码 `4`）。

---

## 5. 验收矩阵 (Verification Matrix)

由 `tests/goal-loop.test.cjs`（`npm test`）在临时隔离目录 + 隔离 `GOAL_LOOP_STATE_DIR` 中全自动验证，并由 `.github/workflows/ci.yml` 在 Windows / macOS / Linux 三平台 × Node 18/20/22 矩阵执行。
