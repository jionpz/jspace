# asset-ingest — 资产指针页模板 (`gbrain-write`)

普通新增可由 `jspace add` 生成指针；`referenced` 复用原权威页，不另建页。需自定义 `--page-file` 时使用实际值替换下例。规范 slug：`assets/<owner>/<语义名>`（完整读写契约见 `../jspace-use/references/gbrain.md`）：

```yaml
---
type: asset
project: alpha
owner_kind: project
source: codex
file_type: document
rel_path: projects/alpha/报价/2026-09-14-报价-v1.pdf
asset_title: 客户首轮正式报价单 v1
purpose: 明确硬件 BOM 与现场调试报价范围
workstream: 报价与商务
concept_id: quotes
produced_at: 2026-09-14
ingested_at: 2026-12-16
evidence_source: 客户邮件附件
evidence_status: user_stated
doc_ref: specs/alpha-quote.md
supersedes: assets/alpha/quote-v0
tags: [asset, source:session]
---
# <资产标题>

- **Pointer**: `projects/alpha/报价/2026-09-14-报价-v1.pdf` (可附原件关键页码或 sheet 名)
- **核心要点**：2–4 条可复检的关键结论 / 数字。
- **关联文档**：`specs/alpha-quote.md`（外部项目规范指针，不复制任务清单或完整对话）。
- **深度抽取产物**：（如有 `.md` 伴生文件，填相对路径）。
```

单个文件的 `source_sha256` 由 CLI 根据实际文件补齐；资料包另标 `asset_kind: bundle`，路径指向包内入口，清单与摘要由 CLI 管理。`produced_at` 只填有证据支持的 `YYYY-MM-DD` 或明确填 `unknown`，严禁用文件修改时间或入库当天冒充。无头传 `--cron` 时还要将自定义页里的 `source:session` 改成 `source:cron`，避免双来源。周报指针另加 `weekly`。`rel_path` 按 owner kind 使用对应前缀：project 为 `projects/<id>/`，area 为 `areas/<id>/`，resource 为 `resources/<id>/`。

- `source_sha256` 用于后续 `jspace doctor --deep` 检测原件字节变化（`source_digest_changed` 告警）。
- 若需修正已入库资产内容或版本，新建 `-vN` 页并在正文首部声明 `Supersedes: [[assets/<owner>/<old>]]`，只有明确获准变更历史指针并同步索引时，才用 CAS 给旧页加上 `status:superseded`。
