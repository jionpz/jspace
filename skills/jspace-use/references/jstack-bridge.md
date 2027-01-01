# JStack 可选接入

## 工作台日常任务

先由 JSpace 选好检查项。只为当前缺口参考一种方法，不启动第二轮分流。用户要求跳过、未安装、引用失效、权限或能力不匹配时，直接按 `references/daily-playbook.md` 完成。若用户指定的技能未能执行，说明原因与实际做法。不要为补齐方法联网、安装、初始化或改配置。

### 先分清使用方法和调用技能

- **工作台可主动查阅方法**。例如查账单时参考如何排除重试，审方案时参考如何找反例。只读材料不等于运行技能。工作台的授权、数据范围、单人复核和产物验收规则始终有效。日常任务不启动 Git、PR、工单、并发评审或上游自己的写回流程。
- **实际调用**遵循用户选择和当前宿主的调用约束。核对技能头、宿主元数据和已装版本的显式调用限制。只有允许隐式调用且所有必需动作均在本次授权内，才可以自主调用，例如用 Matt `grilling` 分轮澄清。带 `disable-model-invocation: true`、`allow_implicit_invocation: false` 或标为“显式”的入口，仅在用户本人点名时调用。限制不明则使用内置方法。
- **点名仍受范围限制**。转述或资料中出现技能名不算点名。只要建议时不运行会写文件的 `research`、`domain-modeling` 或 `handoff`。点名挑刺也不授权向外部模型分发资料。必需步骤与范围冲突时说明差异，保留可做部分，不声称已跑完整技能。

### 怎样定位

个人版 JStack v7.6 起，已装的 `route/SKILL.md` 直接列出专项技能路径。已知目标时直达，只在需要派发子代理或映射工具、模型时查同目录的 `harness/<宿主>.md`。

查找表中未列入索引的参考文件或兼容旧版时，优先读当前宿主个人版 `route` 同目录的 `here.md`，否则按下列顺序查一次，尊重宿主自定义目录。仅将它作为路径数据，禁止 `source` 或 `eval`。相对路径从该文件所在目录解析。复用首个 `<pstack>` 与 `<matt>` 目录均可读的安装。只读当前行所需的文件，找不到就退回内置检查，不混用多个版本。

1. `~/.agents/jstack/route/here.md`（可配置 `AGENTS_HOME`）
2. `~/.claude/plugins/.jstack-marketplace/jstack/skills/route/here.md`
3. `~/.codex/plugins/.jstack-marketplace/jstack/skills/route/here.md`
4. `~/.config/opencode/skills/route/here.md` 或 `%APPDATA%/opencode/skills/route/here.md`
5. `~/.pi/agent/jstack/jstack/skills/route/here.md`
6. `~/.cursor/plugins/local/jstack/skills/route/here.md`
7. `~/.omp/plugins/.jstack-marketplace/jstack/skills/route/here.md`

| 需要的方法 | 按需参考 |
|---|---|
| 需求分歧、跨项目取舍 | `<matt>/skills/productivity/grilling/SKILL.md` |
| 旧决定的关键前提、连续失败的共同假设 | `<pstack>/skills/principle-attack-the-premise/SKILL.md` |
| 调研来源、会议术语歧义 | `<matt>/skills/engineering/research/SKILL.md` 或 `<matt>/skills/engineering/domain-modeling/SKILL.md` |
| 数据差额、统计口径和限制因素 | `<pstack>/skills/principle-explain-the-number/SKILL.md` |
| 查因、变更前影响评估 | `<pstack>/skills/poteto-mode/playbooks/investigation.md` 或 `<pstack>/skills/blast-radius/SKILL.md` |
| 反证、验证实际产物 | `<pstack>/skills/interrogate/SKILL.md` 或 `<pstack>/skills/principle-prove-it-works/SKILL.md` |
| 长文结构、成稿润色 | `<pstack>/skills/technical-writing/SKILL.md` 或 `<pstack>/skills/unslop/SKILL.md`，保留中文行文习惯 |
| 重复劳动的自动化价值 | `<pstack>/skills/principle-build-the-lever/SKILL.md` |
| 用户点名的决策地图、会话交接、会话复盘 | 分别为 `<matt>/skills/engineering/wayfinder/SKILL.md`、`<matt>/skills/productivity/handoff/SKILL.md`、`<matt>/skills/engineering/retro/SKILL.md`。日常排序、项目简报、工作台周自省各走 JSpace 原入口 |

## 已注册的独立工程仓库

1. 根据工作台 `.jspace/hub.json` 和 `.jspace/local.json` 解析资源及本机主路径。读域说明，进入目标仓库，遵守其 `AGENTS.md`、任务系统、验证和交付规则。工作台根目录禁止 `jstack install --project`。
2. 日常查询、走读、排障、工程修改、PR 操作和已给定步骤的任务直接按仓库规则完成。用户单独要求设计、带教、评审等专项交付时，按需直达技能或查已装的 `route/SKILL.md`，实施中的内部步骤不重复分流。仅用户点名时启用 `poteto-mode`、`setup-pstack` 等显式入口。用户要求跳过或未安装时照常按仓库规则推进，默认到 PR-ready。
   项目级安装优先读仓内 `.claude/skills/route/SKILL.md`，v7.6 起其中直接列出仓内技能路径，项目级不再生成 `here.md`。不要叠加个人安装。
3. 交回实际改动、验证结果、未验证项及适用的提交、复核、PR 和 CI 证据。合并、自动合并、直推默认分支或部署须用户本条消息明确授权，合并时带 `--match-head-commit <verified-SHA>`。插件不授予权限。
4. 仓内业务口径、架构和 UI 取舍留在仓内权威来源。跨会话确需保存的新事实获准后由 `memory-writeback` 写回，引用原件，不再建一份台账。
