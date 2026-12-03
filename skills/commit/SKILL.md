---
name: commit
description: >-
  根据当前对话上下文自动生成 Git commit message，并通过插件生命周期钩子自动提交所有已暂存和未暂存的变更。
  当用户输入 /commit 时，工具处于禁用状态——请勿调用 read_file 读取本 SKILL.md 或调用任何其他工具，
  直接按照注入的提示词仅输出原始 commit message 文本。
---

# 自动提交（`/commit`）

该斜杠命令由 `auto-commit` 插件的生命周期钩子（`hooks.json` + `scripts/commit-hook.mjs`）自动驱动：

1. `PreInvocation`：通过 `git status` 收集实际的文件变更列表，并将 commit message 生成提示词注入当前对话上下文。
2. `PostInvocation`（含 `Stop` 兜底）：提取模型返回的原始 commit message，自动执行 `git add -A` 与 `git commit -F -`。

如果你在 `/commit` 回合中读到了本文件，请立即停止调用任何工具，仅输出原始 commit message 文本。
