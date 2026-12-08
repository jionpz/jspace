# asset-ingest — 归档与命名规范 (`filing`)

## 1. 目录职责

- `_inbox/`：待处理入口；点文件、契约常驻文档与含 `.skip-inbox-tidy` 标记的目录跳过且不搬动。
- `projects/<项目>/`：具体进行中的项目资产（须有 `index.md`）。
- `areas/<领域>/`：长期主题/跨周期资产（含 `areas/周报/`，须有 `index.md`）。
- `resources/<资源>/`：可复用资源的归属 owner（须有 `index.md`）；这是文件中心内的 owner 目录，不是工作台 resource registry。
- `archive/<年>/`：已明确归档的冷资料存放位置，不是新入库 owner。

新入库用 `jspace add <src> --to project:<id>`、`--to area:<id>` 或 `--to resource:<id>` 显式选择 owner kind。裸 `--to <id>` 仅在该 id 唯一对应一个 owner 时可用；若多个 kind 有同名 owner，先解决归属歧义再入库，因为 gbrain slug `assets/<owner>/...` 不包含 owner kind。资源 owner 对应 `resources/<id>/`，并须有 `index.md`。

## 2. 命名与组织原则

- 目录按「所属项目/领域 → 稳定工作流阶段」组织，**不按格式**建顶层目录；旧 `layout: flat | workstream | period` 字段仅作说明。
- 文件名推荐 `YYYY-MM-DD-语义名-vN.ext`（原生工程包保留内部结构与自身相对路径）。
- 若成套工程或资料集合需保持完整结构，整体走 bundle 入库：入口为包内常规文档，manifest 由 CLI 自动维护，禁止手工修改 `.jspace/bundles/*.json`；遇 symlink 或超过预算直接拒绝。

## 3. Owner `index.md` 与历史/引用块

- 当前资产登记于 `index.md` 主表（`| 文件 | 类型 | 日期 | gbrain slug |`）；支持型脚手架（不单独建 gbrain 页）可列在 `support_paths:`。
- 退场资产移入 `<!-- JSPACE:ASSET-HISTORY:START -->` 块并配 `status:superseded|deprecated|archived`；跨项目外部借鉴放入 `<!-- JSPACE:ASSET-REFERENCES:START -->`，不混入当前拥有表。
- 阻塞或 `sourcePolicy: retain` 的源件仍留 `_inbox/`，已提交项由 `jspace project inbox status` 标记 `archived/source_retained`（不可重入 `begin/block/retry`，待用户常规清理）。
