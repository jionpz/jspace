# memory-writeback — 页型与 CAS 写回模板 (`writeback`)

## 1. 状态卡 (`project/<id>/state`，CAS 覆盖)

```markdown
---
type: project-state
project: <id>
source: claude | grok | opencode | pi | codex | manual
tags: [project, source:session]
---
# <项目名> 状态

## 这个项目是什么·解决什么
- ...

## 现在到哪了
- ...

## 下一步
- [ ] ...

## 执行层
- 任务载体与工程门禁路径（如 git / issue tracker）
```

- 更新前必先 `get_page(include_content:true)` 读取旧正文与 `revision`，再传 `expected_revision` 覆盖；禁止覆盖前未读回或跳过历史记录。
- 推荐使用 `jspace remember state --project <id> --body @state.md` 完成原子 CAS 更新、写后读回核验与锁暂存保护（多任务并行可用 `--task <task-id>` 写入隔离检查点 `records/project/<id>/checkpoint-<task-id>`）。

## 2. 追加页 (`decision` / `lesson` / `record` / `knowledge` / `profile`)

- `project/<id>/decisions/<slug>`、`project/<id>/lessons/<slug>`、`records/project/<id>/<slug>`、`knowledge/<domain>/<slug>`、`profile/<topic>` 一律 append-only 新建（`content_origin`: `user_said | tool_output | inferred`）；CLI 默认拒绝静默覆盖既有 append-only slug（返回 conflict，除非显式 `--allow-replace`）。
- 重要决策建议补充 `--epistemic decision|verified|recommendation|assumption|hypothesis`、`--rationale`、`--evidence`、`--constraints`、`--alternatives`、`--reevaluate`。
- 用户纠正文件归位规则 → 写入/追加 `profile/filing-prefs`，供 `asset-ingest` 下次自动读取。
- 发现历史页有误：执行 `jspace remember ... --supersedes <old-slug>` 写入新页（自动校验目标并在正文首行声明 `Supersedes: [[<old-slug>]]` 且将旧页 CAS 标为 `status:superseded`）。
- 写入完成后必确认读回 revision 与唯一来源 tag（并发双 tag 用 `remove_tag` 清理）。
