# jspace-adopt — 文件与所有权映射 (`migration-map`)

| 原内容 | 目标位置 | 所有权分类 | 收编动作 |
|---|---|---|---|
| 旧目录原有规则与正文 (`AGENTS.md`) | `AGENTS.md` 块外用户区 | `user` | `jspace init --force` 仅在文首嵌入 `JSPACE` 受管块 |
| 用户自建 skills | 工作台根 `skills/<name>/` | `user` | 原地保留；禁止混入 `.jspace/skills/` |
| 官方 5 个工作台 skill | `.jspace/skills/<name>/` + `.agents/skills/` 等软链 | `managed` | 由 `init --force` / `workspace upgrade` 自动物化 |
| 机器级 2 个 global skill | `~/.agents/skills/<name>/` | `managed` | 运行 `jspace workspace skills install` 同步 |
| 已有域文件夹与 README | `workspace/<id>/` | `user` | `jspace project domain add <id> --path <rel>` |
| 既有重资产库 | 外部独立目录（原地） | `user` | `jspace project filehub init <root> --register` |
| 既有 gbrain 页面 | 当前 gbrain 库 | `user` | 不迁移页内容，只修复/补齐 `hub.json` 项目登记 |
