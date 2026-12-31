# 工作台非平凡日常任务提质剧本 (`daily-playbook`)

本引用服务于工作台（Work mode）下的**非平凡日常任务**，用显式的分流检查点与完成标志弥补中等模型在模糊需求拆解、故障追查、配置变更影响评估、反例自检与文稿去套话上的短板。它不是第 8 个默认官方技能，也不在工作台根目录引入代码仓的 Git 分支 / PR 交付流程。

## 1. 何时启用 / 何时直通放行

- **直通放行（不加载本剧本，零额外步骤）**：
  - 官方 5 个工作台技能覆盖的常规数据与周期操作：资料入库（`asset-ingest`）、记忆检索（`memory-recall`）、记忆写回（`memory-writeback`）、周期周报/巩固/自省（`weekly-review`）、工作台日常健康检查与绑定（`jspace-use`）；
  - 单步确定性查询或常规状态查看（如 `jspace status`、`jspace doctor`）；
  - 无头定时任务（cron 仍严格执行各自绑定的 skill entrypoint）；
  - 目标为已登记在 `.jspace/hub.json` 的独立 Git 工程仓库研发（进入目标仓库目录，按该仓库 `AGENTS.md` 与 `references/jstack-bridge.md` 执行）。
- **必须启用本剧本的 4 类工作台日常任务**：
  1. 想法或需求存在未决分歧，直接动手易返工；
  2. 服务、网关、远程连接、同步目录或调度异常排障，以及关键统计数字核查；
  3. 修改模型网关、代理服务、远程主机、目录结构、自动化脚本或调度配置前的影响评估；
  4. 撰写或评审高影响方案、规则、分析报告（需反例挑刺或去 AI 套话），以及长任务跨会话交接。

工作台完全自足；未安装个人端 JStack 时直接按下方场景分流表的「内置必做检查」与「做完的标志」闭环执行。

## 2. 工作台日常适配与安全边界（优先级高于上游剧本默认假设）

1. **跳过代码仓 Git/PR 套路**：在工作台日常非代码事务中，忽略上游剧本内的 Git 分支、`git worktree`、`Pull the PR`、`opening-a-pr`、`babysit` 与 `throughput checkpoint`；核验对象为真实服务状态、配置文件、脚本输出、目录树、日志与文件原件。
2. **权限与确认门禁不放宽**：上游剧本中的自主执行（Autonomy）条款**不得覆盖**用户全局安全红线或工作台 `AGENTS.md` 的 `Confirmation Rules`（新建/删除域、资源或自建 skill，修改既有资源 `notes`/`tags`，启用 `.jspace/cron.json` 任务，迁移/删除历史资产目录，以及高危破坏性操作，仍须先获用户明确确认）；只读分析、讨论和草稿请求交付即停。
3. **限流与单只读子代理克制**：环境事实优先由主会话只读核实；日常挑刺（`interrogate`）默认最多只派 **1 个**只读子代理（无子代理宿主则由主会话完成单轮反例核查），**严禁在工作台启动多模型并发 `arena` 或创建 worktree**；对限流或排队敏感的上游模型网关/供应商**严禁**并发压测或反复探测队列（严格遵守对应域文档的速率与配额限制）。
4. **中文写作适配**：保持工作台默认中文交流与写作（代码、命令、标识符保留英文）。执行 `unslop` / `technical-writing` 的实质去套话与清晰度要求，**不机械套用英文专属排版禁令**（如英文句首大小写标题、英文冠词规则，或一刀切禁用中文括号补充路径/参数）。
5. **凭据与记忆归属**：密钥与令牌严格遵循凭据路由规则（见 `references/access-routing.md` 及所属域规范），绝不在会话输出、报告或交接稿中回显明文；产生值得跨会话保留的持久事实时，仍以 `memory-writeback` 为唯一 `gbrain` 权威写入口，不在工作台另建平行任务或记忆台账。

## 3. 可选关联个人端 JStack 上游剧本（跨平台、版本无关）

若用户个人端已安装 JStack v7（含 v7.6+，兼容 v7.0–v7.5 / v6；切勿对工作台根目录执行 `jstack install --project`；v7.6+ 已在个人端已装 `route` 的 `SKILL.md` 直接投影具体技能绝对路径并保留个人端 `here.md` 供 `<pstack>` / `<matt>` 根目录探测与 `jspace doctor --verbose` 体检，在工作台根目录仍以本剧本的直通规则、去 Git/PR 边界与确认门禁为准）：

- **单次只读探测与复用**：同会话优先复用已确认有效的解析结果；首次使用时在**一次只读探测**中按顺序检查以下 `here.md`（记录宿主、对照表与 `<pstack>` / `<matt>` 路径；POSIX 下 `~` 为 `$HOME`，Windows 下对应 `%USERPROFILE%`，勿硬编码版本号），命中**第一个文件存在且其中 `<pstack>` 与 `<matt>` 目录真实可读**的条目即停（相对路径基于该 `here.md` 所在目录解析；将 `here.md` 作为纯路径数据解析，严禁 `source` 或 `eval` 执行）。
- **方法借用 vs 正式调用**：工作台优先执行下方场景分流表的内置必做检查；仅借用上游叶子文档的检查方法时可直读该文档（免读宿主对照表），仅在需要调用宿主子代理或映射工具/模型时加读 `route` 同目录下的 `harness/<宿主>.md`。

1. 当前宿主已加载的 `route` 技能同目录下的 `here.md`
2. `~/.agents/jstack/route/here.md`
3. `~/.claude/plugins/.jstack-marketplace/jstack/skills/route/here.md`
4. `~/.codex/plugins/.jstack-marketplace/jstack/skills/route/here.md`
5. `~/.config/opencode/skills/route/here.md`（Windows 亦可见 `%APPDATA%/opencode/skills/route/here.md`）
6. `~/.pi/agent/jstack/jstack/skills/route/here.md`
7. `~/.cursor/plugins/local/jstack/skills/route/here.md`
8. `~/.omp/plugins/.jstack-marketplace/jstack/skills/route/here.md`

> **未安装或路径失效时的确定性降级**：若某个 `here.md` 指向的上游目录已失效则继续检查下一项；若全部候选均不存在、不可读或对应上游文件缺失，**不得报错阻断，也不得联网克隆或自动安装插件**；直接执行下方场景分流表内的「内置必做检查」与「做完的标志」。

## 4. 场景分流表（只执行匹配行）

| 日常场景 | 内置必做检查（无论是否安装 JStack 均须执行） | 已装 JStack 时加读的上游剧本 | 做完的标志（全部满足方可结案） |
|---|---|---|---|
| **1. 想法模糊 / 多方案未定** | 优先由主会话通过本地文件与只读命令查清环境事实（绝不把能自己查到的事实反问用户，避免为常规事实额外派发子代理）；按决策依赖树只问当前轮会改变做法的分歧，每题给明确推荐项。 | `<matt>/skills/productivity/grilling/SKILL.md`（跨多域复杂事项可参考 `<matt>/skills/engineering/wayfinder/SKILL.md`；`wayfinder` 在 JStack v7.5+ 属显式技能，未点名时仅借用决策梳理结构，严禁创建本地或外部工单、建分支及推送） | 关键分歧已有用户确认的答案，未达成一致前零文件修改。 |
| **2. 故障排查 / 查根因 / 答疑** | 只读追查日志、配置与实际产物，严格区分「实测观察到的事实」与「待验假设」；**同一问题连续两次尝试未解决时立即停手**，写下一句话共同前提并设计直接观测先证伪/证实该前提。 | `<pstack>/skills/poteto-mode/playbooks/investigation.md`（`poteto-mode` 在 JStack v7.6+ 属显式编排技能，工作台排障仅只读借用其 `Investigation` 叶子剧本）；连败两次必加读 `<pstack>/skills/principle-attack-the-premise/SKILL.md`；系统/模块机制讲解按需加读 `<pstack>/skills/teach/SKILL.md` | 结论附真实命令输出或 `文件:行号` 出处；未证实项明确标注为假设。 |
| **3. 数字 / 耗时 / 额度 / 统计核查** | 报关键数字前先写明统计口径与样本范围，逐一排查并排除混杂因素（缓存、跳过项、失败重试、口径漂移、噪声），指出限制该数字的真实瓶颈。 | `<pstack>/skills/principle-explain-the-number/SKILL.md` | 数字旁附带样本量/窗口、混杂排除证据与限制因素，不孤立报单次结果。 |
| **4. 运维 / 服务 / 脚本 / 目录配置变更** | 动手前先找出决定本次变更安全的「那一个关键前提」，用只读探测、`--dry-run`、语法校验或下游调用方反查**实跑证实**（口头推断不算），并备好可执行的回退方式。 | `<pstack>/skills/blast-radius/SKILL.md`（变更后核验实际产物加读 `<pstack>/skills/principle-prove-it-works/SKILL.md`） | 关键安全前提已实跑验证（或诚实标为未证实并停手询问），回退路径明确。 |
| **5. 高影响方案 / 规则修订挑刺** | 单开 **1 个**独立只读子代理（无子代理宿主则单开一轮纯反例核查），任务是「用实跑探测或原件比对证明该方案/变更会出错」；剔除无实证的主观挑剔，只报告不顺手改文件。 | `<pstack>/skills/interrogate/SKILL.md`（仅借用其反例构造、实测证伪与剔除无证据结论方法；最多 1 个只读子代理，严禁进入 `arena` 多模型并发或创建 worktree） | 每个保留问题均附复现命令/原件出处及如何破坏目标；无实证问题已剔除。 |
| **6. 重要报告 / 规则 / 方案成稿打磨** | 删净客套寒暄、空洞大词、模糊归因与重复铺垫；一句话只表达一件事；用真实命令、路径、配置键与数字替代抽象修辞。 | `<pstack>/skills/unslop/SKILL.md`（结构化长文档加读 `<pstack>/skills/technical-writing/SKILL.md`；编写或精简 `AGENTS.md`、`CLAUDE.md`、`SKILL.md` 等代理指引加读 `<matt>/skills/productivity/writing-for-agents/SKILL.md`） | 正文无模板套话与无出处断言，命令、路径和数字可复查。 |
| **7. 长任务跨会话交接** | 仅要求交接草稿或讨论时直接在会话内输出脱敏内容，不落盘；获准导出保存时，若关联已注册项目先运行 `jspace brief [<project>] [--task <task>] --handoff` 单独保存导出 packet（勿向同一 packet 文件追加自由文字以免破坏 `handoff_sha256` 校验），并在系统临时目录（`$TMPDIR`、`/tmp` 或 `%TEMP%`）生成带时间戳的交接稿，引用已有原件路径而不重复抄录正文。 | `<matt>/skills/productivity/handoff/SKILL.md`（显式技能：未点名时仅借用交接字段检查，不主动落盘或写业务仓） | 交接稿标明「生成时刻状态可能已变，接手先重验」，且已脱敏全部密钥与个人敏感信息。 |
