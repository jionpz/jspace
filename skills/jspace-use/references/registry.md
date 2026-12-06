# 注册表契约 (hub.json & local.json)

工作台将**可同步逻辑身份**（`.jspace/hub.json`）与**本机绝对路径真理**（`.jspace/local.json`，git 忽略）分离：

- **`hub.json`**（`schema_version: 1`）：包含 `domains[]`（`id`, `path`, `tags?`）、`resources[]`（`id`, `type`, `domain`, `entrypoints[]`, `tags?`, `notes?`）与 `projects[]`（`id`, `domain`, `asset_rel_path`, `status: active|archived`）。最多只允许 1 个 `type: "filehub"` 资源。
- **`local.json`**（`schema_version: 1`）：存本机 `bindings: Record<string, string>` 映射绝对路径。`path` 类 entrypoint 只写 `binding` 键与 `primary: true|false`（有 path entrypoint 的资源必须恰好 1 个 `primary: true`）；`url` 类只写 `value`。
- **`marker.json`**：标识已初始化的工作台与稳定 `workbench_id`（用于三平台 cron 标签隔离）。
- **多机漂移约定**：新机器拉取仓库后若缺 `local.json` 或某些 binding 路径不存在，`jspace doctor` 只报 warning（`local.missing` / `binding.unbound` / `binding.missing`），按需绑定本机路径即可，不篡改共享 `hub.json`。
- **操作命令**：`jspace project <list|add|set-status>`、`jspace project domain <list|add|remove>`、`jspace project resource <list|add|remove>`、`jspace project filehub <init|upgrade|check>`。
