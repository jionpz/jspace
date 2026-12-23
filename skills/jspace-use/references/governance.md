# JSpace 工作台治理与生命周期规则

## §1 域创建规则 (Domain Governance)

- **初始无域**：域从真实使用中自然涌现，不预设分类。
- **提议阈值（至少满足 2 项且持续存在）**：跨天/跨会话复现的工作焦点；需要独立的入口 README 与资源索引；拥有专属规则（`AGENTS.md`）或可复用操作流程（`runbook.md`）。
- 即使确定度高，也只能提出建议。说明现有域为何不足、候选 id 和写入范围，用户确认后再用 `jspace project domain add <id>` 建最小骨架。禁止为一次性任务或替代项目内部 issue tracker 建域。

## §2 资源与项目治理

- **资源**：值得跨会话再次定位的仓库、目录、URL 或本地工具；新建、删除和修改 notes/tags 都需先确认。通过 `jspace project resource add` 注册，路径 entrypoint 必须通过 `local.json` binding 并恰好一个 `primary: true`。
- **项目生命周期**：获准用 `jspace project add <id> --domain <domain>` 只登记身份，不能据此声称已建 filehub 索引或 gbrain 状态卡。结项获准后用 `jspace project set-status <id> --status archived` 原地关闭；闲置只是候选，不自动搬移或删除。

## §3 Skill 治理

- 官方技能物化在 `.jspace/skills/` 并软链投影到 `.agents/skills/`、`.claude/skills/`、`.opencode/skills/`，勿手工编辑。
- 用户自建专属技能真身放 `.agents/skills/<name>/`（创建前必须征询确认），工作台根 `skills/<name>` 可选保留指向 `../.agents/skills/<name>` 的兼容软链；历史根 `skills/<name>` 真目录用 `jspace workspace skills migrate`（或 `jspace doctor --fix`）迁移，退役/失效投影用 `jspace workspace skills prune` 清理。仅当同套工作流跨会话反复复用 3 次以上时提议；机器级技能（`harness-config`、`jspace-adopt`）只装在 `~/.agents/skills/`。

## §4 Cron 与无头运维门槛

- 出厂 `.jspace/cron.json` 任务全部默认 `enabled: false`；启用前须用户确认模型/额度与睡眠影响。仅启用确认的 id：`jspace cron enable <id>`；已批准真实试跑时用 `jspace cron run --id <id>` 核实产物。`jspace cron install --dry-run` 预览所有启用项，全部影响已获准后才执行 `jspace cron install`，再查 `jspace cron status <id>`。
- 周期契约留在 skill 层，不在 `cron.json` 写长 prompt 冻结演进（`cron.json` 属于用户数据，upgrade 不覆盖）。
