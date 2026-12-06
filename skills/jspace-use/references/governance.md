# JSpace 工作台治理与生命周期规则

## §1 域创建规则 (Domain Governance)

- **初始无域**：域从真实使用中自然涌现，不预设分类。
- **创建阈值（至少满足 2 项且持续存在）**：跨天/跨会话复现的工作焦点；需要独立的入口 README 与资源索引；拥有专属规则（`AGENTS.md`）或可复用操作流程（`runbook.md`）。
- 确定度高时建最小形态 `workspace/<id>/{README.md, domain.json}` 并用 `jspace project domain add` 注册；中/低确定度先问用户。禁止为一次性任务或替代项目内部 issue tracker 建域。

## §2 资源与项目治理

- **资源**：值得跨会话再次定位的仓库、目录、URL 或本地工具；通过 `jspace project resource add` 注册，路径 entrypoint 必须通过 `local.json` binding 并恰好一个 `primary: true`。
- **项目生命周期**：新建项目同步登记 `.jspace/hub.json`（`jspace project add <id>`）、`filehub/projects/<id>/index.md` 与 `project/<id>/state`；结项用 `jspace project set-status <id> --status archived` 原地关闭（`filehub.project_stale` 超过 120 天未动时提示候选，物理搬移至 `archive/` 需用户确认）。

## §3 Skill 治理

- 官方技能物化在 `.jspace/skills/` 并软链投影到 `.agents/skills/`、`.claude/skills/`、`.grok/skills/`、`.opencode/skills/`，勿手工编辑。
- 用户自建专属技能放工作台根 `skills/`（创建前必须征询确认），仅当同套工作流跨会话反复复用 3 次以上时提议；机器级技能（`harness-config`、`jspace-adopt`）只装在 `~/.agents/skills/`。

## §4 Cron 与无头运维门槛

- 出厂 `.jspace/cron.json` 任务全部默认 `enabled: false`；启用前须用户确认模型/额度与睡眠影响，并依次跑完 `enable → cron run --id <id> → cron install → cron status`。
- 周期契约留在 skill 层，不在 `cron.json` 写长 prompt 冻结演进（`cron.json` 属于用户数据，upgrade 不覆盖）。
