# JSpace Workbench

本目录由 JSpace CLI (`jspace init`) 生成，是日常工作的本地控制平面（非 JSpace 开发仓库）。

## 目录布局与升级边界

**位置即所有权**：入口在根，官方资产在 `.jspace/`。`jspace workspace upgrade` 按四类所有权处理文件（可用 `jspace workspace diff --json` 预览）：

| 位置 | 所有权 | 升级行为 |
|---|---|---|
| 根 `AGENTS.md` | 块内 managed / 块外 user | 仅更新 `<!-- JSPACE:START -->…<!-- JSPACE:END -->` 块内（备份可回滚），块外永不动 |
| `CLAUDE.md` / `README.md` / `.gitignore`、`.claude/settings.json`、`.cursor/hooks.json`、`.opencode/plugins/jspace.ts`、`.jspace/skills/` 与 `.claude/.opencode/.agents/skills/` 软链投影 | seed (模板) | 未修改随升级刷新；本地改动保留为 `skip`（投影链接自动校准） |
| `.jspace/hub.json`、`.jspace/cron.json` | user (数据) | 永不覆盖；schema 演进走安全迁移 |
| `.jspace/{marker.json,local.json,logs,state}`、自建 `.agents/skills/<name>/`（根 `skills/<name>` 可选兼容软链）、`workspace/` | machine / user | 不进模板覆盖范围 |

## 快速上手与常用命令

```bash
jspace status --dir .                    # 日常状态看板（inbox/pending/cron/告警）
jspace brief --dir .                     # 聚焦项目上下文简报
jspace add <file> --to <owner>           # 归档或复用资产，验证 index 与 GBrain 指针
jspace remember state --body @state.md --project alpha --origin tool_output  # 示例：工具实测的项目状态
jspace doctor --deep --dir .             # 只读健康检查与跨库审计
jspace project filehub init <root> --register  # 初始化并注册外部重资产中心
```

1. 机器级全局 skill（`harness-config` / `jspace-adopt`）同步到 `~/.agents/skills/`：`jspace workspace skills install`。
2. 首次接入 AI 客户端见 `.jspace/skills/jspace-use/SKILL.md`；将选定 harness 接入当前工作台 gbrain：`jspace workspace harness wire --harness <claude|opencode|cursor|pi> --dir .`。
