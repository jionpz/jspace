# memory-recall — 读侧严谨度纪律 (`discipline`)

1. **只读不篡改**：recall 只负责查证与回答；发现缺页、`Supersedes` 断链、索引漂移或原文不一致，列清差距并建议交由 `memory-writeback` / `asset-ingest` / `jspace doctor --fix` 处理。
2. **不拿派生与旧快照当现行答案**：
   - `atoms/*`、`extracts/*` 只作定位线索，回答前必读其 `source_slug` 源页；
   - 带 `status:superseded`、`status:deprecated`、`status:archived` 或 `weekly` 投影页不得直接冒充现状（除非明确问及历史）。
3. **重资产开原件**：含关键数字、合同条款或图表的问题，通过 `rel_path` + 本机 filehub 打开实际文件核对，不靠记忆猜测页码或百分比。
4. **不确定性诚实声明**：未命中、只找到派生页、或处于 `embed_skip`/filehub 未绑定降级状态时，直接回答「不确定 + 缺什么证据」。
