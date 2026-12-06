---
name: weekly-review
description: "周期回顾与记忆整理统一技能：支持周报(report)、记忆巩固(consolidate)和每周纪律自省(retro)三个入口。Use when 生成周报/记忆巩固/周自省/每周复盘。Do NOT use for 单份资料入库(→asset-ingest)、会话即时写回(→memory-writeback)或日常问句召回(→memory-recall)。"
triggers:
  - "生成周报"
  - "本周周报"
  - "weekly report"
  - "记忆巩固"
  - "巩固记忆"
  - "consolidate"
  - "周自省"
  - "每周复盘"
  - "workbench retro"
---

# weekly-review — 周期周报 / 巩固 / 自省

将周期人读汇总（`report`）、周记忆巩固（`consolidate`）与纪律体检（`retro`）统一在同一周期时钟之下。三个入口共享「本地周一 `[周一 00:00, 下周一 00:00)` + 原始页逐页取证」纪律；无新事实时诚实报告，绝不用旧报告或执行当天代替目标周。

## 触发 / 非目标

- 用：周一凌晨 cron 触发（`report` / `consolidate` / `retro`）或人工指定周期复盘。
- 不用：单份文件归位 → `asset-ingest`；会话实时写回 → `memory-writeback`；即时提问查找 → `memory-recall`。

## 输入与前置

- 目标周期：优先按「本地周一 00:00 到下周一 00:00」半开窗口锁定（定时周一凌晨跑取刚结束的完整周；周中手动跑截断到当前时刻 `observed_through`）。
- 只读取证：`jspace status --json`、`jspace doctor --deep --json`、`jspace cron failures --json`、gbrain `list_pages` keyset 分页 + 逐页 `get_page(include_content:true)`。
- 严格区分来源与模式：无头 cron 带 `source:cron`，人工会话带 `source:session`；禁止把既有周报或旧 consolidate 当成事实权威。

## 权威引用

- 本 skill 内引用：`references/checks.md`（自省检查项与计分口径，也是 M7 `usage-mileage.md` §R2 的引用源）
- 跨 skill 记忆与写回契约：`../jspace-use/references/gbrain.md`、`../jspace-use/references/usage-mileage.md`

## 写集

- `report`：人读周报 `<filehub>/areas/周报/<Monday>-周报.md`，并通过 `jspace add` 或 `jspace remember` 登记 `assets/周报/<Monday>`（`owner_kind: area`, `tags: [asset, weekly, source:...]`）。
- `consolidate`：机器快照 `records/consolidate/<Monday>`（`tags: [consolidate, weekly, source:...]`），按需 CAS 刷新发生实质变化的 `project/<id>/state`。
- `retro`：只读取证并写 `records/retro/<Monday>`（`tags: [retro, weekly, source:...]`）；**不修改代码、注册表、cron.json 或其他任何业务文件**。

## 输出

- 目标周期 `week_start`、半开窗口与 `observed_through`；覆盖度 `complete | partial | unknown`。
- 对应产出页 slug / 文件路径、读回 revision 摘要与 `jspace cron list --json` 启用/安装状态。

## 主流程

1. **定周期**：确定目标周周一日期 `<Monday>`（定时刚结束周 = 上周一；周中 = 本周一；补跑不得写成当前周）。
2. **盘点取证**：用 `list_pages` keyset 分页扫目标窗口内 canonical 页（排除 `atoms/*`/`extracts/*` 派生证据，必要时回源原件）；运行 `jspace doctor --deep --json` 获取账本与 drift 证据。
3. **按入口执行**：
   - **`report`**：汇总项目进展、关键产物（读 filehub 原件核对数字）、阻塞与下周待定；同周重跑更新同文件与同条 index，出现冲突立即停止。
   - **`consolidate`**：仅在窗口内有新事实时写/CAS 更新 `records/consolidate/<Monday>`（无新事实跳过不建空页）；维护晋升/衰减候选状态（`no action | pending verification | conflict | resolved`）；补跑旧周时若目标页更新晚于窗口则跳过并标注 `state_newer_than_window`。
   - **`retro`**：按 `references/checks.md` 执行 6 项检查（`source:session` 占比、资产指针一致性、pending/cron 状态、周期规范性、冗余/漂移、建议追踪），生成分级建议并写 `records/retro/<Monday>`。
4. **写后读回**：所有 gbrain 写入经 `get_page(include_content:true)` 核对 revision、frontmatter (`project` / `source`) 与唯一来源 tag（并发双 tag 用 `remove_tag` 清理）。

## 完成证据

- 目标页/周报可读回且不含矛盾双来源 tag；`doctor --deep --json` 与 cron 状态报告一致。
- 列表中无空页充数、无用旧周报直接改标题冒充本期、无无头模式下改写业务文件。

## 失败与恢复

- 分页预算耗尽 / coverage 退化：继续写已有证据，但显式标注 `coverage: partial`，不宣称全量。
- CAS 冲突或 gbrain 锁：使用 `jspace remember` 或显式 `expected_revision` 重试（`jspace doctor --fix` 处理可重试 pending）。
- `retro` 禁止自行「顺手修 bug」：发现违规只记建议，转人工或对应写侧修复。

## 转交

- 新增资产文件或归位异常 → `asset-ingest`
- 会话即时沉淀事实 → `memory-writeback`
- 深度查找历史依据 → `memory-recall`
- 工作台维修或调度修复 → `jspace-use`
