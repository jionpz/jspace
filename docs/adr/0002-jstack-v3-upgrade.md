# 升级开发仓 JStack 工作流至 v3.0.2（最小入口与单提交水合）

> 状态：已被 JStack v5+（现行 v6）自足仓库与个人端插件工作流取代（本仓不再维护 `.jstack/` 锁或 `scripts/hydrate-jstack.py`）。

将本仓锁定的 JStack 从 `0.1.0`（`2c46438`）升级至 `v3.0.2`（`d7db23c`）。`v3.0.2` 已内置 `jstack hydrate`、`jstack doctor` 与构建好的 `plugins/` 产物，因此退役 [ADR-0001](./0001-jstack-workflow-delivery.md) 中的双提交 `CAS_TOOL` + `migrate-cas` 过渡桥接，由 `scripts/hydrate-jstack.py` 直接检出 `.jstack/lock.json` 锁定的单一提交完成冷缓存构建、只读水合与隔离体检。

同时采用 JStack v3 默认设置：
- **`entry_mode: minimal`**：`.claude/skills/` 与 `.agents/skills/` 仅挂载 `route` 软链，降低五端常驻技能列表开销；单跳快路径协议与各阶段提供者仍通过 `.jstack/vendor/` 与 `route/locate.sh` 解析。
- **宿主边界收敛**：移除项目级 `PreToolUse`（`guard.sh`）与 `Stop`（`stop.sh`）钩子，仅保留阶段提示注入（`UserPromptSubmit` / `beforeSubmitPrompt`），将权限审批与回合结束交还宿主。
