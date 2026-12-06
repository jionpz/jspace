# jspace-adopt — 只读盘点矩阵 (`inventory`)

收编前逐项扫描旧目录，**只读不写**并输出分类报告：

| 检查面 | 排查信号 | 风险与保留策略 |
|---|---|---|
| 工作台标记 | 是否已含 `.jspace/marker.json` | 已有且健康 → 改走 `jspace workspace upgrade`（无需 adopt）；无 marker → 可收编 |
| 旧布局残留 | 根目录 `hub.json` / `.jspace.json` | 需先备份并移开，否则 `jspace init --force` 会显式拒绝 |
| 用户文档与规则 | 根 `AGENTS.md`、`README.md`、`CLAUDE.md` | `AGENTS.md` 块外全文保留；其他入口同文件名需比对/备份 |
| 技能目录 | 用户自建 `skills/` vs 旧官方同名目录 | 用户自建移交根 `skills/`；旧官方残余交由 `jspace workspace skills` 判定清理或 conflict |
| 域与资料层 | 已有子目录、散落 filehub、`index.md`、`.jspace-logs/` | 域保持原位，用 `jspace project domain add` 绑定；filehub 原地 `--register` 不搬动资产 |
