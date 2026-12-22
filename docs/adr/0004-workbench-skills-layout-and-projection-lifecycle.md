# ADR-0004：工作台用户技能布局与投影生命周期收敛

## 背景

2026-12-22 线上工作台实测暴露三项结构冲突（[#153](https://github.com/jionpz/jspace/issues/153)）：

1. 模板 `AGENTS.md` 与 `governance.md §3` 要求用户自建 skill 放在工作台根 `skills/`，但多宿主实际统一发现 `.agents/skills/`；把真身移入 `.agents/skills/` 并在根 `skills/` 留兼容软链后，规范文本仍与现行布局冲突。
2. 已退役的 `Grok Build`（`.grok/skills/` 与 `.grok/hooks/jspace.json`）仍在 `capabilities.yaml` 与模板中，`workspace upgrade` 会持续重建投影；手动删除后 `doctor` 又报 `skills.projection_drift`。
3. `jspace workspace skills` 仅提供 `install`，缺少将根 `skills/` 真目录安全迁入 `.agents/skills/` 以及清理/禁用退役或删除投影的命令入口。

## 决定

1. **用户自建技能真身统一放 `.agents/skills/<name>/`**：工作台根 `skills/<name>` 仅作为可选兼容软链指向 `../.agents/skills/<name>`。`workspace export` 对该兼容软链去重（不双份导出），`workspace restore` 自动重建该兼容软链。
2. **正式退役 `Grok Build`**：从 `adapters/harness/capabilities.yaml`、模板、接线代码与文档移除 `grok`；在 `adapters/harness/registry.ts` 集中声明退役常量 `RETIRED_HARNESS_NAMES` / `RETIRED_WORKBENCH_PROJECTION_DIRS` / `RETIRED_HARNESS_SEED_RELS`，用于存量工作台的安全清理与 `materialized.json` 残余注销。
3. **投影禁用与维护入口**：在 `materialized.json`（保持 `schema_version: 2` 向后兼容）新增可选字段 `disabled_projections?: string[]`，记录被明确退役或确认删除的专属 harness 投影目录（共享 `.agents/skills` 不可禁用）。新增 `jspace workspace skills migrate` 与 `jspace workspace skills prune [--harness <name>]`，并在 `doctor --fix` 与 `workspace upgrade` 中复用同一套安全清理/迁移引擎；用户再次运行 `workspace harness init|wire --harness <name>` 时自动重新启用。

## 后果

- 存量工作台手动删除 `.grok/skills` 后，`doctor` 不再报 `skills.projection_drift`，`workspace upgrade` / `doctor --fix` 不再重建 `.grok/skills` 或 `.grok/hooks/jspace.json`。
- 仍存在 `.grok/skills` 时，`doctor` 提示 `skills.retired_projection`，且清理严格校验归属，未知用户文件一律保留并告警。
- 根 `skills/<user>` 迁移遇目标冲突（内容不同或非目录）时保留双方并报 `exit 1`，不静默覆盖；保留/官方/退役 skill 名称不会被当作用户技能迁入 `.agents/skills/`。
- `Grok Build` 的 `harness wire` 与 `cron` 枚举不再接受 `grok` 并给出明确退役提示。
