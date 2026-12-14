# 全局规则入口：先看能否验证

`scripts/detect.sh` 输出的是 PATH 和配置目录线索，不是生效证明。`installed` 只表示命令可见；`config_only` 也可能是 GUI 或旧配置。路径受 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR` 等影响；下表是默认布局，不向默认路径和覆盖路径各写一份。自定义目录要按实际宿主确认，不能把默认路径的检查结果套用过去。

| 宿主 | 默认全局检查能力 | 处理方式 |
|---|---|---|
| Claude Code | `~/.claude/CLAUDE.md` | 指向 `~/.agents/AGENTS.md` 的软链，或宿主支持的 `@~/.agents/AGENTS.md` 引用 |
| Codex | `~/.codex/AGENTS.md` | 检查同目录 `AGENTS.override.md` 是否遮蔽；只对明确的生效入口做获批的软链，不覆盖 override |
| Pi | `~/.pi/agent/AGENTS.md` | 软链；自定义 agent 目录不再次拼接 `agent/` |
| Cursor | manual | 人工核对 User Rules，项目目录规则不能证明全局生效 |
| Grok Build、OpenCode | unverified | 当前没有可验证的统一入口契约；报告限制，不猜文件位置或写通用 import |

非空个性规则、无法解析的链接或无软链权限均先保留现状。只有宿主明确支持才用导入语法；普通文本中提到一个路径不代表加载。撤销时仅恢复本次变更的指针，不删仍被其他宿主使用的共享源。
