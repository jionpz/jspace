# 文件管理中心 (Filehub)

本目录是你的 JSpace **重资产本体库**（pdf / ppt / excel / 工程资料包等），可被 Obsidian 直接作为 vault 打开（纯 Markdown + 相对链接，不进工作台 git，内容走网盘或 Obsidian Sync）。

<!-- JSPACE:FILEHUB:START -->
> filehub-contract-version: 8

## 归档契约

**目录回答「属于哪项工作」；文件类型只做元数据。** 同一份资料仅一个规范物理位置（旧 `layout: flat | workstream | period` 字段仍可读但不限制目录结构；历史目录名如 docs/decks/data 不再被判定为违规）：

```text
filehub/
  _inbox/             # 待处理文件先落此处（点文件 / README / .skip-inbox-tidy 跳过）
  projects/<项目>/    # 活跃项目资产，必须有 index.md
  areas/<领域>/       # 长期职责域（如 areas/周报/），必须有 index.md 才能接收入库
  archive/<年>/       # 结项冷资料（须用户确认显式迁入）
```

### 索引、历史与支持路径

- 每个 owner 目录须包含 `index.md`（`| 文件 | 类型 | 日期 | gbrain slug |`）。工程脚手架文件可在 frontmatter `support_paths:` 显式声明，免于单独建记忆页。
- 历史退场条目归入 `<!-- JSPACE:ASSET-HISTORY:START -->…<!-- JSPACE:ASSET-HISTORY:END -->`（对应页须非现行状态）；外部引用归入 `<!-- JSPACE:ASSET-REFERENCES:START -->…<!-- JSPACE:ASSET-REFERENCES:END -->`。
- 成套工程/资料集合可走资料包 (`asset_kind: bundle`) 入库，manifest 存于 `<owner>/.jspace/bundles/<sha>.json`，禁止手改。
- 根 `README.md` 与 `projects/README.md` 中的 `JSPACE:FILEHUB:NAV:*` 为派生导航视图，由 `jspace doctor --fix` 维护；周报冲突裁决与跨库核对见 `jspace doctor --deep`。
- 结项优先用 `jspace project set-status <id> --status archived` 原地关闭；恢复用 `--status active`。
<!-- JSPACE:FILEHUB:END -->

## 命名与常规用法

- 推荐命名：`YYYY-MM-DD-语义名-vN.ext`（原生工程内部结构保持原名）。
- 新文件丢进 `_inbox/` 后调用 `jspace add <file> --to <owner>` 或触发 `asset-ingest` 技能完成归位、登记与 gbrain 写入；`jspace project filehub upgrade` 仅升级上方契约块，不移动任何资产。
