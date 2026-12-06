# 机器级全局治理入口 (`harnesses`)

本机全局治理入口（`~/.agents/AGENTS.md`）与工作台会话 MCP 接线（`jspace workspace harness wire`）分工独立：

| Harness | 全局治理入口 | 推荐接线方式 | 说明 |
|---|---|---|---|
| Claude Code | `~/.claude/CLAUDE.md` | `@~/.agents/AGENTS.md` 或 symlink | 不触碰 `~/.claude.json`（MCP）与 `.claude/settings.json`（项目 hooks） |
| Codex CLI | `~/.codex/AGENTS.md` | symlink → `~/.agents/AGENTS.md` | 先删 symlink 再删源目录，防悬空；JSpace 不代写 `~/.codex/config.toml` |
| Grok Build | `~/.grok/AGENTS.md` | symlink → `~/.agents/AGENTS.md` | 会话 MCP 与 hooks 留在工作台/用户 `~/.grok/` |
| OpenCode | `~/.config/opencode/AGENTS.md` | symlink 或 `@import` | 插件事件由工作台 `.opencode/plugins/jspace.ts` 提供 |
| Pi | `~/.pi/agent/AGENTS.md` | symlink → `~/.agents/AGENTS.md` | 扩展目录由工作台 `harness wire --harness pi` 管理 |
| Cursor | User Rules / `.cursor/rules/` | 规则指针引用 `~/.agents/AGENTS.md` | 无需用户级 `~/.cursor/skills` 链（工作台通过 `.agents/skills` 共享） |

- 若某个 harness 全局入口已有非空用户规则，**先备份并并入** `~/.agents/AGENTS.md`，或在原文件顶部加入引用，绝不静默覆盖。
- Windows 若未开启 symlink 权限，统一使用 `@import` 或显式引用行替代。
