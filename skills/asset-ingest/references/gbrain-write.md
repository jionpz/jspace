# asset-ingest — 资产指针页模板 (`gbrain-write`)

每份归档资产对应一个规范 slug：`assets/<owner>/<语义名>`（完整读写契约见 `../jspace-use/references/gbrain.md`）：

```yaml
---
type: asset
project: <owner-id>
owner_kind: project | area | resource
source: claude | grok | opencode | pi | codex | manual
file_type: document | deck | sheet | data | note | bundle
rel_path: projects/<owner>/<YYYY-MM-DD-语义名-v1.ext>
source_sha256: <64-hex>         # 走 jspace add --page-file 时可省略，由 CLI 自动核对写入
asset_kind: bundle              # 仅资料包需要
# bundle_root / bundle_manifest / bundle_sha256 / bundle_manifest_sha256 由 CLI 管理
tags: [asset, <topic>, source:session|cron]
---
# <资产标题>

- **Pointer**: `rel_path` (可附原件关键页码或 sheet 名)
- **核心要点**：2–4 条可复检的关键结论 / 数字。
- **深度抽取产物**：（如有 `.md` 伴生文件，填相对路径）。
```

`rel_path` 按 owner kind 使用对应前缀：project 为 `projects/<id>/`，area 为 `areas/<id>/`，resource 为 `resources/<id>/`。

- `source_sha256` 用于后续 `jspace doctor --deep` 检测原件字节变化（`source_digest_changed` 告警）。
- 若需修正已入库资产内容或版本，新建 `-vN` 页并在正文首部声明 `Supersedes: [[assets/<owner>/<old>]]`，同时用 CAS 给旧页加上 `status:superseded`。
