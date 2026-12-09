# grill-and-goal-kit

[English](README.en.md) | [技术规格说明书 (SPEC)](SPEC.md)

将 **Antigravity 风格** 的 **`/grill-me`（结构化需求拷打访谈）** 与 **`/goal`（长程自主完走 + Stop Hook 硬验收循环）** 洁净室复刻并打包为跨平台开源套件，并附带面向超长过夜任务的 **外部清新上下文循环器 (`goal-runner.cjs`)**，原生适配 **WorkBuddy**、**CodeBuddy** 与 **Claude Code**。

- **纯 Node.js（`>= 18`）零第三方依赖**：Windows / macOS / Linux 全平台开箱即用，不依赖 `bash` / `jq` / `perl`。
- **状态外置防仓库投毒**：运行状态统一保存在 `~/.goal-loop/<sha256(projectRoot)>.json`（自动归一化到 Git 仓库根目录），工作区零残留，彻底杜绝恶意仓库伪造状态文件触发 `verifyCmd`。
- **精确会话绑定 & 严格标记防误判**：基于 `GOAL_LOOP_TOKEN` 绑定发起会话，仅匹配剔除代码块与行内反引号后**最后一行独立出现**的完成/阻塞标记。
- **卡死自救与自动熔断**：追踪最近 3 轮工作区变更指纹与报错指纹，连续 2 轮无进展注入换思路诊断，连续 3 轮零进展自动熔断并生成交接报告。
- **双循环架构**：支持单会话 `Stop` Hook 内循环（`/goal`）与外部清新上下文循环器（`scripts/goal-runner.cjs`），解决长程任务的上下文退化（Context Rot）。

---

## 兼容矩阵（Harness × 分发模式）

| Harness | 独立安装器 (`node scripts/install.cjs`) | 原生插件清单 (`plugin.json`) | Hook 配置与路径 |
| :--- | :--- | :--- | :--- |
| **WorkBuddy** | ✅ `~/.workbuddy` | ✅ `.codebuddy-plugin/plugin.json` | 插件走 `hooks/hooks.codebuddy.json` (`${CODEBUDDY_PLUGIN_ROOT}`)；安装器写入 `process.execPath` 绝对路径 |
| **CodeBuddy** | ✅ `~/.codebuddy` | ✅ `.codebuddy-plugin/plugin.json` | 插件走 `hooks/hooks.codebuddy.json` (`${CODEBUDDY_PLUGIN_ROOT}`)；安装器写入 `process.execPath` 绝对路径 |
| **Claude Code** | ✅ `~/.claude` | ✅ `.claude-plugin/plugin.json` | 插件走 `hooks/hooks.claude.json` (`${CLAUDE_PLUGIN_ROOT}`)；安装器写入 `process.execPath` 绝对路径 |

> 所有 Hook 清单默认 `timeout` 为 `240s`（高于默认 `--verify-timeout 180s` 达 60s），并内置运行期锁与去重窗口，避免插件与安装器并存时重复触发。

---

## 工作原理

```text
用户需求 ──▶ /grill-me（逐分支对齐 + (Recommended) 推荐 + 只读调研）
                 │
                 ▼ 生成决策摘要 + 可执行指令 / SPEC.md
             /goal [--max 15] [--verify "npm test"] <目标>
                 │
                 ├─▶ setup-goal.cjs 写入 ~/.goal-loop/<sha256(gitRoot)>.json
                 │   并输出唯一 GOAL_LOOP_TOKEN=<uuid> 绑定当前会话
                 │
                 ▼ Agent 执行与自检
             Agent 尝试结束回合 ──▶ Stop Hook (stop-hook.cjs) 拦截检查
                 ├── 非本会话 / 无状态文件 ──▶ 静默放行
                 ├── 末行独立 <GOAL_BLOCKED> ──▶ 清理状态并熔断退出
                 ├── 末行独立 <GOAL_COMPLETE>：
                 │     ├── 未设 --verify ──▶ 清理状态并放行
                 │     └── 设了 --verify ──▶ 独立复跑（无 1MB 限制 + 进程树超时强杀）
                 │           ├── 退出码 0 ──▶ 清理状态并放行
                 │           └── 非 0 ──▶ 拒绝放行，截取末尾 2500 字回喂修复
                 ├── 连续 2 轮无进展/同报错 ──▶ 注入「强制换思路诊断」
                 ├── 连续 3 轮仍零进展 ──▶ 自动熔断 + 输出交接报告
                 └── 达到 --max 轮次上限 ──▶ 清理状态并输出提示放行
```

---

## 快速安装

克隆仓库后，在仓库根目录运行：

```bash
# 自动检测本机已存在的 ~/.workbuddy、~/.codebuddy、~/.claude 并安装
node scripts/install.cjs

# 或显式指定目标 Harness
node scripts/install.cjs --target workbuddy
node scripts/install.cjs --target workbuddy,codebuddy
node scripts/install.cjs --target all
```

### 安装选项

- `--target <workbuddy|codebuddy|claude|all>`：支持逗号分隔多个目标。
- `--mode <dual|commands|skills>`：默认 `dual`（同时安装斜杠命令与 Skill）。
- `--skip-hook`：仅安装命令/Skill 与脚本，不修改 `settings.json` 中的 Stop Hook（适合已启用插件模式的用户）。
- `--dry-run`：仅预览变更，不写入磁盘。
- `--uninstall`：安全卸载本套件文件并仅移除本套件注册的 Stop Hook，保留你的原有配置、自定义 Hook 以及非本套件覆盖前备份的文件。

> 安装器支持剥离 `settings.json` 的 UTF-8 BOM 并原子写入，首次修改前自动生成 `.bak-before-grill-and-goal` 备份；覆盖已有同名非本套件 command/skill 前也会自动备份。

---

## 使用示例

### 1. 先对齐需求：`/grill-me`

```text
/grill-me 我想给现有项目加一个本地任务队列与失败重试机制
```

### 2. 单会话长程完走：`/goal`

```text
/goal --max 20 --verify "npm test" 实现登录态刷新并补齐单测，确保所有测试通过
```

常用参数：
- `--max <N>`：最大轮次（默认 `15`，`0` 表示不限）
- `--verify "<命令>"`：硬验收命令（退出码 `0` 才放行）
- `--verify-timeout <秒>`：验收命令超时（默认 `180`）
- `--handover "<路径>"`：自定义卡死熔断时的交接报告路径
- `--force`：强制覆盖同项目已有活跃循环（默认拒绝静默覆盖）

### 3. 超长过夜任务（清新上下文外循环）：`goal-runner.cjs`

当任务需要跨几十轮迭代、单会话容易出现上下文退化（Context Rot）时，使用外部进程循环器，每轮启动全新短会话读取 `SPEC.md` 与进度文件：

```bash
# 预览第 1 轮调用命令与 Prompt
node scripts/goal-runner.cjs --harness claude --spec SPEC.md --verify "npm test" --dry-run

# 实际启动外循环（支持 --harness codebuddy|claude|agy）
npm run goal:run -- --harness claude --spec SPEC.md --max 15 --verify "npm test" --progress .goal-progress.md
```

### 4. 随时刹车：`/cancel-goal`

```text
/cancel-goal
```

---

## 安全模型与无人值守最佳实践

1. **状态外置与 `verifyCmd` 边界**：
   - 状态文件保存在当前用户目录 `~/.goal-loop/`，**绝不读取工作区内的 `.goal-loop.local.json`**，防止恶意仓库投毒。
   - `--verify` 命令将以当前用户权限通过 shell 在项目根目录执行，仅应用于你信任的仓库和显式指定的验收命令。
2. **推荐的无人值守沙箱实践**：
   - 使用独立的 `git worktree` 或临时分支运行过夜 `/goal`，避免污染主分支：
     ```bash
     git worktree add ../my-repo-goal -b feat/overnight-goal
     ```
   - 在容器（Docker / DevContainer）或受限沙箱账号中运行无人值守任务，配合 `--max` 上限、卡死熔断和只读凭据，把“自主执行”的爆炸半径控制在单一工作树内。

---

## 本地测试

```bash
npm test
```

## 目录结构

```text
grill-and-goal-kit/
├── .codebuddy-plugin/plugin.json     # CodeBuddy / WorkBuddy 插件清单
├── .claude-plugin/plugin.json        # Claude Code 插件清单
├── .github/workflows/ci.yml          # Windows / macOS / Linux 三平台 CI
├── commands/                         # /grill-me, /goal, /cancel-goal 命令定义
├── skills/                           # 对应 Skill 定义 (SKILL.md)
├── hooks/
│   ├── hooks.codebuddy.json          # CodeBuddy / WorkBuddy 插件 Stop Hook 清单
│   ├── hooks.claude.json             # Claude Code 插件 Stop Hook 清单
│   ├── goal-lib.cjs                  # 公共底层（路径归一化、原子写、标记解析、进程树超时、指纹）
│   ├── setup-goal.cjs                # 状态初始化脚本
│   ├── cancel-goal.cjs               # 手动终止与清理脚本
│   └── stop-hook.cjs                 # Stop Hook 核心拦截、验收与卡死熔断引擎
├── scripts/
│   ├── install.cjs                   # 跨平台安装 / 卸载脚本
│   └── goal-runner.cjs               # 外部清新上下文循环器 (Outer Ralph Loop)
├── tests/
│   └── goal-loop.test.cjs            # 端到端自动化测试套件
├── package.json
├── SPEC.md
├── LICENSE
├── README.md
└── README.en.md
```

---

## 灵感来源与免责声明

- 本项目受 **Antigravity** 的 `/grill-me` 与 `/goal` 工作流以及社区 **Ralph Loop**（外部清新上下文迭代）理念启发，采用 **Clean-room（洁净室）** 方式从零原创实现，不包含任何闭源软件的代码或专有提示词。
- 文中提及的 Antigravity、WorkBuddy、CodeBuddy、Claude Code 等产品名称均为其各自所有者的商标；本项目为独立开源工具，与上述厂商无官方隶属或背书关系。

## License

MIT
