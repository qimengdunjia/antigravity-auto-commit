# Antigravity Auto Commit (`auto-commit`)

一个零依赖的 **Google Antigravity 原生插件**，提供 `/commit` 斜杠命令：自动采集当前 Git 仓库的实际文件变更并注入对话上下文，在**不调用任何工具**、**完整复用 Prompt Cache** 的前提下单轮生成纯文本 commit message，并自动执行 `git add -A` 与 `git commit`。

## 功能亮点

- **零依赖原生机制**：仅使用 Antigravity 官方 `plugin.json`、`skills/` 和 `hooks.json` 生命周期钩子 + Node.js 内置模块，无第三方依赖、无补丁。
- **单轮生成、复用上下文与缓存**：基于当前对话已知的修改动机与决策直接生成提交信息，不额外读取文件或执行命令，保持高 Prompt Cache 命中率。
- **自动暂存并提交**：通过 UTF-8 标准输入（`git commit -F -`）传递 commit message，兼容多行、引号与中文内容（无 Windows 命令行转义问题）。
- **健壮的会话追踪**：基于 `transcript_full.jsonl` 追加行号定位本轮回复，兼容对话编辑/回退/重跑导致的 `step_index` 重置；提供 `PostInvocation` 主流程 + `Stop` 钩子兜底。

## 工作原理

1. **`PreInvocation`**：检测到 `/commit`（或 `/auto-commit:commit`，支持附带额外风格要求）后：
   - 定位当前工作区 Git 仓库根目录（非 Git 仓库或工作区干净时直接提示并终止，不消耗模型调用）。
   - 执行 `git -c core.quotepath=false status --porcelain=v1 -uall` 获取实际变更列表。
   - 注入带真实文件变更列表的 commit message 生成提示词。
2. **模型生成**：结合当前对话上下文，单轮直接输出原始 commit message 文本（不调用任何工具）。
3. **`PostInvocation`（含 `Stop` 兜底）**：从 `transcript_full.jsonl` 提取本轮纯文本回复，自动执行 `git add -A` 与 `git commit -F -`，并在对话中反馈 commit hash 与提交标题。

## 安装方式

前置条件：本机已安装 `git` 和 `node`（Node.js 18+）。

### Windows (PowerShell)

```powershell
git clone https://github.com/qimengdunjia/antigravity-auto-commit.git "$env:USERPROFILE\.gemini\config\plugins\auto-commit"
```

### macOS / Linux

```bash
git clone https://github.com/qimengdunjia/antigravity-auto-commit.git ~/.gemini/config/plugins/auto-commit
```

安装完成后 Antigravity 会自动发现并启用该插件（无需重启，下一轮对话即可使用 `/commit`）。

## 使用方法

在任意 Git 工作区对话中输入：

```text
/commit
```

也可以在命令后附带额外要求（语言、风格等）：

```text
/commit 使用中文生成 commit message
/commit 使用 Conventional Commits 风格
```

## 目录结构

```text
auto-commit/
├── plugin.json              # 插件清单
├── hooks.json               # PreInvocation / PostInvocation / Stop 钩子配置
├── skills/
│   └── commit/
│       └── SKILL.md         # /commit 斜杠命令定义
├── scripts/
│   └── commit-hook.mjs      # 生命周期钩子核心脚本
├── LICENSE
└── README.md
```

## 日志排查

插件仅在 `/commit` 回合向 `$PLUGIN_DATA/auto-commit.log`（Windows 默认位于 `%USERPROFILE%\.gemini\antigravity\plugin_data\auto-commit\auto-commit.log`）写入轻量运行日志，便于排查提交状态。

## License

MIT
