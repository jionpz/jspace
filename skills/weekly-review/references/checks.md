# weekly-review 自省检查项（retro 权威清单）

> M7 `../jspace-use/references/usage-mileage.md` §R2 的计数口径与本文件「检查 1」同源。

## 检查 1：会话写回比例与来源诚实度

- 使用 keyset 分页遍历窗口内更新页，逐页 `get_page(include_content:true)`（列表行不算证据）。
- 排除 `atoms/*`、`extracts/*` 与 `weekly` 投影页；扣除带 `activity:maintenance` 的纯维护写入，统计 `source:session` 与 `source:cron` 的业务更新页数，不是写入次数。M7 再排除 `project/jspace*`、`knowledge/{agent-harness,ai-infra,tools}*` 工具页。无来源或双来源单列，不凑达标。
- 若存在无头写入标为 `source:session` 或人工写回长期为 0，列为 high 级告警。

## 检查 2：资产本体与索引一致性

- 运行 `jspace doctor --deep --json`，核查 `hub.json` 项目、filehub `index.md` 与 `assets/*` 指针三方对齐。
- 若存在 `_inbox/` 长期积压未闭环阻塞项或 `duplicate_content`，记录文件名与原因。

## 检查 3：cron 与 pending 队列健康

- 结合 `jspace cron list --json`、`jspace cron failures --json` 与 `jspace workspace pending list --json` 检查。
- `enabled: false` 的预置任务标 `deferred`，不将「手动 cron run 成功」误判为「已自动调度」。
- 对连续超时或 `terminal_failed` 的 pending 给出可核查证据（run id / reason / error）。

## 检查 4：周期边界与命名纪律

- 核查 `records/consolidate/<Monday>`、`records/retro/<Monday>` 与周报日期是否严格对齐本地周一。
- 发现以执行当天冒充目标周一或周报双份冲突时立即标 `conflict`。

## 检查 5：工作台静态层与 seed 漂移

- 检查 `jspace workspace diff --json`、`domain`/`resource` 失效绑定与 `AGENTS.md` 边界（工作台只存路由，不复制任务 tracker）。
- 检查项目 `state` 卡是否出现过度膨胀、无实质内容却被频繁覆写。

## 检查 6：往期建议闭环追踪

- 读取上期 `records/retro/<prev-Monday>` 的建议清单（`open | in_progress | resolved | dropped`）。
- 连续两周未关闭的 high 项在本次报告内升级优先级，但 `retro` 只输出分级建议表，不越权修改业务文件。

## 建议分级格式

| 级别 | 含义 | 处理要求 |
|---|---|---|
| `high` | 破坏事实一致性/数据完整性或静默失效 | 需下周优先处置，附明确 CLI 命令或修复入口 |
| `medium` | 契约漂移、绑定过时或效率损耗 | 计划内清理，允许合并处置 |
| `low` | 可读性/结构优化建议 | 供人过目，不强制执行 |
