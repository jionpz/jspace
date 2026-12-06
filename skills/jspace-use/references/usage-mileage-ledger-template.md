# M7 使用里程台账模板

> 复制本模板内容到独立验收文档记录真实使用证据（详见 `references/usage-mileage.md`）。禁止造假字段或以 `rehearsal` 冒充系统自然触发。

```markdown
# JSpace M7 Usage Mileage Ledger

- workbench_id: <marker.workbench_id>
- harness: <claude | grok | opencode | pi | cursor>
- start_date: YYYY-MM-DD

## R1: 自然定时触发证据 (Inbox Tidy / Weekly Review)
| 日期 | cron_id | 目标 Monday | observed_through | 输出 slug / log | doctor 状态变化 | 备注 |
|---|---|---|---|---|---|---|

## R2: 连续两周 source:session 占比取证 (仅计非 maintenance 现行写回)
| 周次 (Monday) | session 页数 (净业务) | cron 页数 (净业务) | 占比 | 核对命令输出摘要 |
|---|---|---|---|---|

## R3: 真实项目跨会话接续与 Recall Accuracy
| 日期 | 项目 id | 恢复耗时 | 关键问题 / 召回答案 | 出处 slug + filehub 原件核对 | 结论 (pass/fail) |
|---|---|---|---|---|---|
```
