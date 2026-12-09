---
name: grill-me
description: >-
  Structured, one-question-at-a-time design & requirements interview that walks
  down each branch of the decision tree until shared understanding is reached,
  then outputs a Decision Summary and ready-to-run /goal command. Use when the
  user mentions "grill-me", "grill me", "拷打需求", "深度访谈需求",
  "帮我抠一下方案细节", "先别写代码先问我", or wants rigorous spec alignment
  before implementation.
version: 0.1.0
---
<!-- grill-and-goal-kit -->

# Grill Me — 结构化需求深挖与决策对齐

当用户希望在正式执行前把需求、技术边界、异常处理与验收标准彻底对齐时使用本技能。

## 核心规则

1. **一次只问一个问题**：每次只抛当前决策树上的 1 个未决分叉，不要一次甩出一长串问题清单。
2. **先查代码库再开口**：能通过阅读本地代码、配置、目录结构确认的事实，先自行查明，不要浪费用户时间提问。
3. **每题附带 `(Recommended)` 推荐答案**：推荐项放第一位，并用一句话说明推荐原因。
4. **优先调用交互提问 UI**：若当前 Harness 支持 `AskUserQuestion`，务必使用该工具展示选项；若无该工具，则在回复中用清晰的编号选项列出并把 `(Recommended)` 放第一项。
5. **访谈结束前绝不改文件**：访谈期间只做只读调查与对齐，不修改工作区源码或配置。

## 访谈路线

沿着依赖顺序逐分支收敛：
1. **目标与交付形态**（做什么、跑在哪里、给谁用）
2. **关键架构与交互分叉**（数据结构、核心流程、外部依赖、兼容性取舍）
3. **边界条件与风险兜底**（报错处理、权限控制、幂等/回滚）
4. **不做项（Non-Goals）与验收标准**（如何客观测出已完成）

## 收尾交付

全部关键分支对齐后：
1. 输出结构化 **决策摘要（Decision Summary）**：目标、核心决策、边界与不做项、验收标准。
2. 给出一行**可直接运行的 `/goal` 启动指令**：
   - 代码类：`/goal --max 15 --verify "<实测命令>" <精炼目标描述>`
   - 非代码类：`/goal --max 15 <精炼目标与交付检查清单>`
3. 询问用户是否需要落盘为 `SPEC.md` 或立即启动 `/goal`，未经确认不擅自动工。
