---
name: weekly-review
description: "为指定周生成 JSpace 项目周报（report）、巩固记忆（consolidate）或做工作台纪律自省（retro）。每次只做一种产物。只查旧报告、口头问进展、修定时任务时不用。"
triggers:
  - "生成项目周报"
  - "补写上周周报"
  - "generate a weekly report"
  - "巩固本周记忆"
  - "consolidate weekly memory"
  - "工作台周自省"
  - "workbench retro"
---

# weekly-review：一个目标周，一种产物

## 触发 / 非目标

按**交付物**选择唯一入口。用户要两种就分开执行、分别验收。查已有周报或口头汇总进展走 `memory-recall`，只要本次工作改进建议走 `jspace-use`。仅在用户要工作台周自省或已绑定该任务时选 `retro`。仍有歧义才澄清。无头任务只认已配置的入口，不猜、不串跑。

## 输入与前置

- 无头 cron 取运行器指定的 `week_start`（刚结束完整周的本地周一）与 `observed_through`。窗口是本地 [周一 00:00, 下周一 00:00)，截止点为右端。缺失或矛盾则停，不以执行日期代替。
- 人工按指定周和本地时区确定窗口。本周未结束则截止到当前时刻，标为部分周。补跑沿用目标周。仅要周报草稿时，完成来源核对后在对话中交付，附窗口、覆盖与缺口，跳过全部持久写入和写后验收，不报告已归档。正式写入需有对应授权。

## 权威引用

共享读写与分页：`../jspace-use/references/gbrain.md` §2–4。按所选入口读：周报用 `../asset-ingest/references/gbrain-write.md`；仅需更新状态时读 `../memory-writeback/references/writeback.md`；自省用 `references/checks.md`，涉及 M7 再看 `../jspace-use/references/usage-mileage.md`。

## 写集

| 入口 | 仅允许的持久结果 |
|---|---|
| `report` | `areas/周报/<Monday>-周报.md`、该 owner 的索引与 `assets/周报/<Monday>`，以及入库回执 |
| `consolidate` | `records/consolidate/<Monday>`；另有授权且确有新变化时才更新相应 `project/<id>/state` |
| `retro` | 仅 `records/retro/<Monday>`；不执行修复、改业务数据、启停任务或处理 pending |

## 输出

说明入口、窗口、覆盖度、证据缺口、实际产物位置和 revision。区分已核验、无变化、部分完成和阻塞。进程输出或历史成功记录不是本周交付物。

## 主流程

1. 以 `week_start` 的 `YYYY-MM-DD` 作为下文 `<Monday>`。在授权范围按时间和 slug 分页，逐项读回窗口内的原始页；派生页、旧周报或快照只用于定位。记录检查范围和缺口，不把漏读当零。
2. 在**周报文件**或**对应记录页**的 YAML frontmatter 写 `week_start`、带时区的 ISO 时间 `observed_through` 和 `coverage`（`complete` / `partial` / `unknown`）。下列三条只执行选中一条：
   - **report**：用原件核对关键数字，写进展、可打开的交付物、阻塞和下周决定。先确认已绑定的 filehub 内已有 `areas/周报/`；缺失即报告前置未满足，cron 不自行建目录，首次设置另行授权。再在临时目录准备报告及独立指针页；后者用 `project: 周报`、`owner_kind: area`、精确 `rel_path` 和 `tags: [asset, weekly, source:cron]`。无头示例：`jspace add <report.md> --to area:周报 --target <Monday>-周报.md --slug assets/周报/<Monday> --page-file <pointer.md> --cron --origin inferred --json`。同周已有同一成果先核验，不原位覆盖不同内容。
   - **consolidate**：只归纳有来源的新事实和待核分歧，列出处及其对下步行动的影响。无新事实不造空页；只有运行器独立证实该窗口无索引页更新才能免页通过。补跑时状态卡比窗口更新则跳过并标 `state_newer_than_window`。允许更新时用 `jspace remember state`，显式给来源和运行模式。
   - **retro**：按六项清单给出证据、风险、建议和上次遗留项；检查发现不等于修复授权。
3. 两类 `records` 周页用 `gbrain call put_page` 写本入口精确 slug；`content` 含完整页头和非空正文，标签为入口名、`weekly` 及唯一运行来源。综合判断用 `content_origin: inferred`。先查同周页；仅明确不存在才新建，同周获准更新须带原 `expected_revision`。`jspace remember record` 只写项目记录，不能替代周页。所有人工写入用 `source:session` 且不传 `--cron`，无头用 `source:cron`。

## 完成证据

读回对应现行页、非空正文与 revision，核对 `weekly` 和唯一来源；周报另核索引恰有一条对应登记，指针 `rel_path` 与 `source_sha256` 对得上实际文件。核对窗口和覆盖度；无头仅完整覆盖、正确周期和真实产物通过，例外仅限已独立证明的空窗口巩固。

## 失败与恢复

分页受限、来源不可达或窗口未完，按实标记 `partial` / `unknown`，不得补写 `complete`。同周异文、来源冲突、CAS 失败或读回不一致，保留既有结果，列出缺口。勿换日期、复制旧报告或直接重放整批。

## 转交

只读查证 → `memory-recall`；单次会话增量 → `memory-writeback`；归档冲突 → `asset-ingest`；调度维修 → `jspace-use`。
