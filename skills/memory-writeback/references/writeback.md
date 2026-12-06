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

## 在做什么
- ...

## 现在到哪
- ...

## 下一步
- [ ] ...
```

- 更新前必先 `get_page(include_content:true)` 读取旧正文与 `revision`，再传 `expected_revision` 覆盖；禁止覆盖前未读回或跳过历史记录。
- 推荐使用 `jspace remember "<progress>" --project <id> --kind state` 完成原子 CAS 更新与锁暂存保护。

## 2. 追加页 (`decision` / `lesson` / `record` / `knowledge` / `profile`)

- `project/<id>/decisions/<slug>`、`project/<id>/lessons/<slug>`、`records/project/<id>/<slug>`、`knowledge/<domain>/<slug>`、`profile/<topic>` 一律 append-only 新建（`content_origin`: `user_said | tool_output | inferred`）。
- 用户纠正文件归位规则 → 写入/追加 `profile/filing-prefs`，供 `asset-ingest` 下次自动读取。
- 发现历史页有误：写入新页并于正文首行声明 `Supersedes: [[<old-slug>]]`，再单独用 CAS 为旧页加 `status:superseded`。
- 写入完成后必调用 `get_page(include_content:true)` 读回核对 revision 与唯一来源 tag（并发双 tag 用 `remove_tag` 清理）。
