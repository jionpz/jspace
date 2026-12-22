# JSpace CLI Architecture

本仓库以**四层单向依赖**组织 TypeScript/Bun 源码（依赖检查由 `import-boundary.test.ts` 在 `bun test` 中强制守护）：

```text
cli/  ──▶  application/  ──▶  adapters/  ──▶  core/
```

## 1. 分层职责与边界

| 目录 | 职责 | 约束 |
|---|---|---|
| `core/` | 纯领域契约与无 I/O 核心：`contracts/`（`hub`, `local`, `cron`, `ingest`, `memory`, `asset-bundle`, `weekly-period`, `diagnostics` 等严格 decoder）、`registry/`（有效视图解析与工作台检查）、`markdown/`、`shared/` | **零副作用**，不导入 `application/` / `adapters/` / `cli/`，decoder 错误通过 `IssueCollector` 批量收集并返回 `DecodeResult<T>` |
| `application/` | 领域用例编排：`diagnostics/`（`status` / `doctor` / `deep-audit` / `--fix` / `usage-mileage`）、`ingest/`（`jspace add` 原子入库、bundle、journal）、`memory/`（`remember`）、`context/`（`brief` & hooks payload/gate/envelope）、`automation/`（cron 调度服务与 headless 执行）、`workspace/`（`init` / `diff` / `upgrade` / `backup`）、`registry/`（`domain` / `resource` / `project` / `filehub` / `inbox` / `bind`）、`harness/`（`wire` / `status`）、`skills/` | 各业务子模块之间保持无环（`context/` 作为只读聚合层可消费状态，禁止被其他子模块反向导入） |
| `adapters/` | 外部系统与 OS 适配：`harness/`（从 `capabilities.yaml` 驱动 argv、能力校验）、`scheduler/`（macOS `launchd` / Linux `crontab` / Windows `schtasks`）、`gbrain/`（结构化 `gbrain call` 封装 + 超时控制）、`process/`（带 watchdog/防睡眠/强制 settle 的 `spawnProcess`）、`fs/`（原子写 `writeBytesAtomic` 与 hub/local 补偿写） | 所有 OS 原语与子进程 spawn 收敛在此层；禁用散落直调 |
| `cli/` | `CommandSpec` 声明式解析器、`commands/`（`init`, `status`, `brief`, `add`, `remember`, `project`, `cron`, `doctor`, `workspace`, `context`, `update` 与退役命令迁移报错）、嵌入式静态资产 `*.generated.ts` | 只做参数解析、依赖装配与退出码映射（0 成功 / 1 业务或健康检查未通过 / 2 参数错误） |

## 2. 单一事实源与资产编译流水线

- **`adapters/harness/capabilities.yaml`**：支持集（Claude Code / OpenCode / Pi / Cursor + Codex headless；Grok Build 已退役）、headless argv、hook 路径与 lifecycle 分级的唯一事实源。
- **`skills-manifest.json` + `skills/` + `templates/`**：5 个 workbench 技能与 2 个 global 技能 + 工作台/文件中心模板源码。
- 修改上述任一资产后运行 `bun run scripts/gen-assets.ts` 生成嵌入 `cli/*.generated.ts` 与 `capabilities.generated.ts`（故意删减技能时用 `GEN_ASSETS_ALLOW_MISSING=1 bun run scripts/gen-assets.ts && bun run scripts/gen-assets.ts`）。
- 统一门禁 `bun run scripts/verify-assets.ts` 一次性校验 manifest git 跟踪、skill 章节与内部引用、generated 新鲜度、harness 一致性与全局治理字段。

## 3. 错误契约与质量验证

- 用户与配置错误统一使用 `core/shared/errors.ts::fail`（`CliError`）暴露可行动建议；解析/hook 输出不吞错伪成功，hooks 自身故障降级为 warning + exit 0 以免阻塞用户会话。
- 每次代码改动必跑：
  - `bunx tsc --noEmit`
  - `bun test`
  - `bun run scripts/verify-assets.ts`
