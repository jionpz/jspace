---
name: jspace-use
description: "在 JSpace 查待决事项、比较跨项目取舍、评估重复工作、交接项目，或定位资源、配置工作台、排查接线与调度、路由已明确选择的凭据入口。查旧决定、归档、记忆写回和正式周产物有各自入口。"
triggers:
  - "新建 JSpace 工作台"
  - "set up this JSpace workbench"
  - "diagnose JSpace cron"
  - "工作台怎么用"
  - "定位工作台资源"
  - "今天哪些事等我拍板"
  - "比较跨项目取舍"
  - "评估工作流程自动化"
  - "生成项目交接简报"
  - "检查工作台 gbrain 接线"
  - "jspace doctor"
  - "jspace cron failures"
  - "jspace workspace upgrade"
  - "JSpace 连接 1Password"
  - "jspace secret route"
  - "jspace secret local list"
---

# jspace-use：工作安排、项目交接与工作台运维

## 触发 / 非目标

按交付物分流。“今天哪些事需要我决定”查待决来源，“周报任务为什么没跑”查运行记录，“这个仓库在哪”解析注册表。只需定位时不开展分析，查到问题不自动修复。交互中需综合判断时只读 `references/daily-playbook.md` 对应项。

## 输入与前置

先确认可读范围，按**实际读取**判断权限。限定项目或原件时优先执行下表第一行，适用于查询、比较、排障和交接。需要且获准查登记信息时按根 `AGENTS.md` 定位 `.jspace/hub.json` 和本机 `.jspace/local.json`。下文命令在目标工作台运行，或传 `--dir <wb>`。

### 简报读取范围

生成简报或交接包前，先用已有授权核对下列范围。项目名、任务名和输出格式都不隔离读取。不要先运行命令或打开未授权来源来检查范围。

- **工作台登记**。工作台标识 `.jspace/marker.json`、全台登记 `.jspace/hub.json`、本机绑定 `.jspace/local.json` 和绑定路径的存在性检查。
- **共享记录**。全台待处理记录 `.jspace/state/pending/*.APPLY.json`、收件箱阻塞快照 `.jspace/state/inbox-blockers.json`、GBrain 全局知识目录（`list_pages` 按 `knowledge` 标签枚举）。其中可能有其他项目的信息。
- **目标项目资料**。项目状态、所选任务的检查点、近期决策、教训与记录正文，以及已绑定 FileHub 中该项目的 `index.md`。

**任一所需来源未获准或范围不清时，只在会话里给摘要**，使用已有对话及获准直读的原件，列出尚缺的范围。不查共享目录、不生成简报或交接包、不创建输出文件。读取范围齐全后，写文件还需有导出授权和明确的新路径。仅校验已有包时直接验证获准文件，不重新采集。

## 权威引用

按问题选读，不预载整套文档：

- 定位与变更见 `references/registry.md`、`references/governance.md`。工程交接与可选外部方法见 `references/jstack-bridge.md`。
- 宿主与记忆后端：`references/harnesses.md`、`references/gbrain.md`；调度故障：`references/headless-ops.md`。
- 凭据入口：`references/access-routing.md`，只路由，不请求或读取密钥。
- 仅验收 M7 时读 `references/usage-mileage.md`、`references/usage-mileage-ledger-template.md`。

## 写集

诊断、路由和预览只读。变更前按工作台 Confirmation Rules 确认对象、范围和副作用。**把握再高也只能提议**，不能自行增删域、资源、自建 skill 或改资源资料。初始化、接线、升级和调度安装可能写工作台以外的位置，分别核准。

## 输出

回答用户问的对象、可复查的路径或检查结果、未完成项和下一步。区分只做了预览、配置已写入、宿主已加载、真实业务已验证。

## 主流程

选择最小分支，不把下表当安装顺序。

| 目标 | 从这里开始 | 停止条件或获批后的操作 |
|---|---|---|
| 限定项目或材料 | 直读指定原件或已知获准记录。跳过共享索引、全台状态、简报和交接包生成，不能先扫后筛 | 只给范围内的结论或交接摘要。缺原件时请用户指定来源。若必须导出校验包，说明额外读取范围，未获准前不运行 |
| 全工作台待决盘点 | 允许读取全台登记、本机绑定和所有活跃项目的已登记来源时用 `jspace status --attention --json`，先看 `coverage.status` 和 `coverage.projects` | 分开待决、到点复查、冲突与未核实来源。覆盖有缺口时不报清零 |
| 跨项目取舍 | 在获准来源内核实承诺、依赖和截止日 | 列依据、延误代价与建议，不代为承诺、变更任务或另建台账 |
| 复盘一次工作、评估自动化 | 核对实际输入、反复出现的步骤、失败回执与已有工具 | 只交改进建议和验证办法。保存长期教训、编写工具、启用调度分别看授权 |
| 全台健康 | 仅在获准全台诊断时用 `jspace status --json`，涉及登记、绑定、调度与事件、收件箱与阻塞快照、入库日志、待处理记录和工作台健康检查 | 报告总体健康和异常，不用来替代项目简报 |
| 共享来源获准的项目简报 | 逐项满足「简报读取范围」后用 `jspace brief <project> --json`，任务接续加 `--task <id>` | 仅在另有导出授权时改用 `--handoff`。未获准导出时不写文件 |
| 找域、项目或资源 | `jspace project domain list`、`jspace project list` 或 `jspace project resource list` | 按注册路径读域说明；缺绑定不改共享身份，缺域先提案。 |
| 空目录首配 | `jspace init --dir <wb> --no-wire --dry-run` | 仅获准本地初始化就只去掉 `--dry-run`；去掉 `--no-wire` 会同步全局技能并尝试宿主接线。`--filehub <root>` 还会初始化并注册独立目录。 |
| 工作台接线 | `jspace workspace harness status` | 仅对获批且支持的宿主用 `jspace workspace harness wire --harness <name>`；会改用户级 MCP 配置。Codex 用显式简报。 |
| 排障或升级 | `jspace doctor --json`；需要跨库时加 `--deep` | `jspace workspace diff` → `jspace workspace upgrade --dry-run`。实际升级还会刷新全局技能、清理可识别的旧投影；迁移根 `skills/` 真目录用 `jspace workspace skills migrate`，清理退役/失效投影用 `jspace workspace skills prune`；仅限本目录时停在预览。 |
| 个人工作台使用 1Password | 显式选择 `jspace secret route 1password <用途>`，按凭据入口说明转交已授权的官方能力 | 未确认宿主能力时只给官方入口，不读取、安装或宣告已连接。 |
| 公司环境用本地凭据 | 先确认允许使用 macOS 系统钥匙串；只读 `jspace secret local list <project>` | 实际新增、替换、删除必须用户在本机终端明确操作，不用 1Password，不接受值。 |
| 查定时任务 | `jspace cron status <id> --json`、`jspace cron failures --json` | 查 incident 与目标产物。手动重跑会消耗额度且可能写业务数据，不是诊断步骤。 |

## 完成证据

定位要能打开对应入口。变更需读回实际目标，复跑相关检查。交接包单独保存到获准的新路径，用 `jspace brief --verify-handoff <file>` 校验，接手仍需复查时效。`doctor` 无阻断只证明所查配置。入库再从原件召回才是业务证据，未获授权不造样本。

## 失败与恢复

- `gbrain` 按 `$GBRAIN_BIN` → PATH 解析。缺失时报告受影响的能力；远程安装（如 `curl … | bash`）不默认执行，先核验来源并获显式确认。
- 升级冲突保留用户编辑；只对明确的升级日志用 `jspace workspace upgrade --rollback <id>`，不承诺回退全局副作用。单条未提交写入按 `references/gbrain.md` §4 处理。

## 转交

既有目录整体收编 → `jspace-adopt`；全局规则 → `harness-config`；找证据 → `memory-recall`；归档文件 → `asset-ingest`；保存事实 → `memory-writeback`；指定周产物 → `weekly-review`。转交不扩大权限。
