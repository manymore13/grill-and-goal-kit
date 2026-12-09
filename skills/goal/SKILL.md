---
name: goal
description: >-
  Autonomous, verification-gated long-running goal loop backed by a Node.js Stop
  Hook (with optional --verify command gate, 15-iteration default cap,
  externalized ~/.goal-loop state, exact token session binding, stuck-loop
  recovery, and <GOAL_BLOCKED> escape hatch). Use when the user asks for
  "goal模式", "长程目标", "挂机跑完", "不达目标不许停", "直到测试全过",
  "持续修到全绿", or "ralph loop".
version: 0.1.0
---
<!-- grill-and-goal-kit -->

# Goal Loop — 长程自主完走与硬验收循环

当用户明确希望 Agent 持续推进任务、自动纠错并验证通过后才结束（而不是聊一半就停下），使用本技能激活持久化 `/goal` 循环。

## 启动流程

1. 若用户尚未明确目标描述或验收标准，先用一句简短确认补全目标（以及可选的 `--verify` 验收命令与 `--max` 轮次）。
2. 使用终端 / Bash 工具执行初始化脚本创建状态文件（状态外置保存在 `~/.goal-loop/`，自动归一化到 Git 仓库根目录，不在工作区留残留）：

```bash
node "${CODEBUDDY_PLUGIN_ROOT}/hooks/setup-goal.cjs" [--max 15] [--verify "<验收命令>"] [--verify-timeout 180] [--force] "<清晰的目标描述>"
```

如需手动中止运行中的循环，可随时提示用户执行 `/cancel-goal`，或直接运行：

```bash
node "${CODEBUDDY_PLUGIN_ROOT}/hooks/cancel-goal.cjs"
```

## 执行与验收纪律

1. **逐项推进、不提前收尾**：将目标拆解为明确清单并持续落地修改与验证，禁止在未完成时用“接下来你可以……”退出。
2. **强验证优先**：
   - 配置了 `--verify` 时，结束前必须先自行跑通该命令并确保退出码为 `0`；Stop Hook 会在放行前独立重跑 `--verify`，失败会自动拦截并回喂报错日志。
   - 未配置 `--verify` 时，必须逐项核对产物文件、功能路径或内容完整性，确保无遗漏、无占位符。
3. **诚实标记约定（必须位于回复最后一行独立出现）**：
   - 全部目标真正达成且验证通过后，才可在回复的**最后一行单独输出** `<GOAL_COMPLETE>`（勿包裹在代码块或行内反引号中）。
   - 仅当遇到真实外部阻塞（缺真实密钥/凭证、需人工登录或验证码、高危授权）时，才可在**最后一行单独输出**阻塞标记（`GOAL_BLOCKED` 包裹阻塞原因）。普通报错与测试失败必须继续自修，禁止用阻塞标记逃逸。
