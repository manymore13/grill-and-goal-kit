---
description: "手动终止当前项目正在运行的 /goal 长程循环"
---
<!-- grill-and-goal-kit -->

# `/cancel-goal` — 终止当前 `/goal` 循环

立即使用终端 / Bash 工具运行以下命令，清理当前项目对应的 `~/.goal-loop/` 状态文件并解除 Stop Hook 拦截：

```bash
node "${CODEBUDDY_PLUGIN_ROOT}/hooks/cancel-goal.cjs"
```

> 提示：若在 Claude Code 原生插件模式下运行，请将 `${CODEBUDDY_PLUGIN_ROOT}` 替换为 `${CLAUDE_PLUGIN_ROOT}`；独立安装器模式已自动解析为绝对路径。

执行完成后，将命令输出原样简明反馈给用户（包括已终止的目标与轮次，或提示当前没有正在运行的循环）。
