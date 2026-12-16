# 文件管理中心 (Filehub)

本目录是你的 JSpace **重资产本体库**（pdf / ppt / excel / 工程资料包等），可被 Obsidian 直接作为 vault 打开（纯 Markdown + 相对链接，不进工作台 git，内容走网盘或 Obsidian Sync）。

<!-- JSPACE:FILEHUB:START -->
> filehub-contract-version: 9

## 归档契约

**目录回答「属于哪项工作」；文件类型只做元数据。** 同一份资料仅一个规范物理位置（旧 `layout: flat | workstream | period` 字段仍可读但不限制目录结构；历史目录名如 docs/decks/data 不再被判定为违规）：

```text
filehub/
  _inbox/             # 待处理文件先落此处（点文件 / README / .skip-inbox-tidy 跳过）
  projects/<项目>/    # 活跃项目资产，必须有 index.md
  areas/<领域>/       # 长期职责域（如 areas/周报/），必须有 index.md 才能接收入库
  resources/<资源 owner>/ # 可复用资源的归属 owner，必须有 index.md
  archive/<年>/       # 结项冷资料（须用户确认显式迁入）
```

`resources/<资源 owner>/` 表示文件中心内资料的归属 owner。它与工作台 `hub.json` 的 resource registry 不同：registry 描述可访问的资源入口及其元数据，不是文件夹，也不决定这些文件归谁。新入库目标可选 `projects/`、`areas/` 或 `resources/` 中具备 `index.md` 的 owner；`archive/` 只接收明确归档的既有资料，不能作为新入库 owner。

### 索引、历史与支持路径

- 每个 owner 目录须包含 `index.md`（`| 文件 | 类型 | 日期 | gbrain slug |`）。工程脚手架文件可在 frontmatter `support_paths:` 显式声明，免于单独建记忆页。
- 历史退场条目归入 `<!-- JSPACE:ASSET-HISTORY:START -->…<!-- JSPACE:ASSET-HISTORY:END -->`（对应页须非现行状态）；外部引用归入 `<!-- JSPACE:ASSET-REFERENCES:START -->…<!-- JSPACE:ASSET-REFERENCES:END -->`。
- 成套工程/资料集合可走资料包 (`asset_kind: bundle`) 入库，manifest 存于 `<owner>/.jspace/bundles/<sha>.json`，禁止手改。
- 根 `README.md` 与 `projects/README.md` 中的 `JSPACE:FILEHUB:NAV:*` 为派生导航视图，由 `jspace doctor --fix` 与 `jspace project filehub refresh` 维护；各 owner `index.md` 可包含只读派生的 `JSPACE:ASSET-NAV:*` 事项导航块（GBrain 离线时保留已有导航不变）；周报冲突裁决与跨库核对见 `jspace doctor --deep`。
- 结项优先用 `jspace project set-status <id> --status archived` 原地关闭；恢复用 `--status active`。
- 可选治理配置由本机绑定的 FileHub 持有：`.jspace/policy.json`；升级不会生成或覆盖它，备份可携带。详见 `asset-ingest` 的 filing 参考。

### 升级、边界与退出说明

- **可直接用普通文件管理器 / Obsidian 读取**：所有资产均为标准目录与 Markdown `index.md` / 相对链接，不绑定 JSpace 运行时即可浏览或迁出。
- **GBrain 备份边界**：`jspace workspace export` 默认导出工作台与 FileHub（`memory_status: external_not_included`），请另行备份 GBrain（或显式附带 GBrain 快照）；仅有 FileHub 与索引时可通过 `asset-ingest` 重新索引。
- **单写端与跨设备同步边界**：`.jspace/policy.json` 与迁移/入库锁均为本机工作台互斥锁（非分布式多端实时锁），勿多台设备同时执行自动迁移。
- **可见性与外链边界**：跨 `private`/`work`/`shared` 可见性移动须显式授权；CAD/Office/OS 快捷方式等非 Markdown 外链不在自动重写校验范围内，请人工复核。
- **存量整理与周期治理（显式授权）**：历史存量通过 `jspace project filehub plan --backfill` 只读盘点并由用户确认 `apply --plan` 分项执行；周期治理 `jspace project filehub govern --cadence daily|weekly|monthly` 复用共享每日注意力预算，支持 `pause` / `exceptions`，默认仅在授权下刷新派生导航、不隐式搬运或删除原件。
- **不默认迁移存量**：`jspace project filehub upgrade` 只补齐 V9 根结构与契约说明，不自动移动既有历史文件。
<!-- JSPACE:FILEHUB:END -->

## 命名与常规用法

- 推荐命名：`YYYY-MM-DD-语义名-vN.ext`（原生工程内部结构保持原名）。
- **日常自然语言入库**：直接把文件或工程套件交由工作台通过 `asset-ingest` 技能或 `jspace add <file> --to <owner>` 入库（附带业务用途、`--workstream`、`--produced-at` 等上下文并写入只读派生 `JSPACE:ASSET-NAV` 事项导航，GBrain 离线时仍可按 `index.md` 查找）。
- **一次性存量整理**：先跑 `jspace project filehub plan --backfill --annotations <file>` 查看只读建议，确认范围后执行 `jspace project filehub apply --plan <id>`（支持断点 `--resume`）；`jspace project filehub upgrade` 只补齐 V9 结构与契约块，不移动任何资产。
