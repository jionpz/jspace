---
name: jspace-use
description: "JSpace 工作台使用入口:首次配置、域/资源路由、记忆与资产日常操作、cron、诊断、升级和退役。Use when 工作台怎么用/首次启用/jspace doctor/维护工作台。Do NOT use for 机器级 harness 治理(→harness-config)或旧目录收编(→jspace-adopt)。"
triggers:
  - "initialize jspace"
  - "setup jspace"
  - "configure jspace"
  - "first-use jspace"
  - "how to use jspace"
  - "工作台怎么用"
  - "maintain jspace"
  - "维护工作台"
  - "workspace upgrade"
  - "jspace doctor"
  - "cron failures"
  - "故障排查"
  - "workbench broken"
  - "registry broken"
  - "gbrain missing"
  - "wire gbrain"
  - "fresh environment"
---

# jspace-use — 工作台使用入口

工作台是用户拥有的本地工作控制平面：规则在 `AGENTS.md`，注册表在 `.jspace/hub.json`，持久事实在 `gbrain`，重资产本体在 `filehub`，执行交给惯用 harness，定时交给系统调度。

## 触发 / 非目标

- 用：首次启用（init / filehub / harness 接线 / cron）、日常面板与路由、故障排查、工作台升级与退役。
- 不用：单份资料归位 → `asset-ingest`；精准查记忆 → `memory-recall`；收工写回 → `memory-writeback`；周报/巩固/自省 → `weekly-review`；全局 `~/.agents/AGENTS.md` → `harness-config`；旧项目收编 → `jspace-adopt`。

## 输入与前置

- 工作台目录、已安装的 harness、`bun`/`git` 与明确的 filehub 路径选择。
- `gbrain` 按 `$GBRAIN_BIN` → PATH 解析；远程安装脚本（如 `curl -fsSL ... | bash` 或 `irm ... | iex`）**不默认执行**，必须先展示来源并经用户**显式确认**或下载到临时文件**核验**后再运行。
- 修改域、资源、项目或启用 cron 前，先按工作台 `Confirmation Rules` 征询确认。

## 权威引用

- 本 skill 内相对 `references/`：`gbrain.md`（gbrain 读写与版本契约）、`registry.md`（hub/local schema）、`governance.md`（域/资源/skill/cron 规则）、`harnesses.md`（6 harness 能力矩阵）、`headless-ops.md`（无头调度运维）、`jstack-bridge.md`（可选 Git 仓库桥接）、`usage-mileage.md` & `usage-mileage-ledger-template.md`（M7 里程碑验收）。

## 写集

- 初始化与治理：`.jspace/{hub.json,local.json,cron.json}`、`workspace/<domain>/` 与 seed/hook 文件。
- 升级：`jspace workspace upgrade` 只刷新未改动的 seed 与 `.jspace/skills/`；用户修改与数据不覆盖。

## 输出

- 必须报告真实状态码/finding/路径：`configured | already-ok | deferred | blocked`；不可将 `dry-run`、待定或降级状态冒充成功。

## 主流程

1. **首次启用与接线**：
   ```bash
   jspace init --dir <wb> [--filehub <fh>]   # 一步建工作台 + 初始化注册 filehub + 同步 global skills + 自动检测并接线 harness
   jspace doctor --dir <wb>                 # 检查 hub/local/domain/skills/harness/cron 健康度
   jspace workspace harness wire --harness <claude|grok|opencode|cursor|pi> --dir <wb>
   ```
   - 安装或确认机器级 skill：`jspace workspace skills install`（落 `~/.agents/skills/`）。
2. **日常看板与上下文**：
   - `jspace status`：一屏查看工作台状态、未决告警、inbox 积压、cron 与 pending。
   - `jspace brief [--plain|--json]`：生成/刷新工作台简报与聚焦项目摘要。
   - 领域/资源/项目运维走 `jspace project <list|add|set-status|domain|resource|filehub|inbox>`。
3. **定时任务与排障维修**：
   - 出厂 cron（`cron.json`）默认全部 `enabled: false`；启用流程为 `jspace cron enable <id>` → `jspace cron run --id <id>`（试跑验证）→ `jspace cron install`（写入 launchd/crontab/schtasks）。
   - `jspace cron failures --json` / `jspace cron status` 查看运行状态与 incident；`jspace doctor --deep --fix` 运行跨库核查并自动修复安全机械漂移（nav 块、skill 软链、global skills、可重试 pending）。
4. **安全升级与回滚**：
   - `jspace workspace diff` → `jspace workspace upgrade --dry-run` → `jspace workspace upgrade` → 异常时 `jspace workspace upgrade --rollback <id>`。

## 完成证据

- `jspace doctor --dir <wb>` 零阻断 error；如为首次启用，须另有一份真实入库（`asset-ingest`）+ 带出处召回（`memory-recall`）证据方可称 `business-verified`。

## 失败与恢复

- `gbrain` 不可用/版本未知：停留在诊断与安装步骤；禁止猜测 `~/.bun/bin/gbrain` 兜底，也不得以退出码 0 掩盖。
- upgrade 局部 conflict：保留本地编辑（`skip`），只恢复确认弃用的 seed，不删工作台重建。

## 转交

- 资料归位 → `asset-ingest` | 精准召回 → `memory-recall` | 收工写回 → `memory-writeback` | 周期回顾 → `weekly-review` | 全局治理 → `harness-config` | 旧项目收编 → `jspace-adopt`
