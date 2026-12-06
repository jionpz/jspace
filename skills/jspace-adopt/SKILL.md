---
name: jspace-adopt
description: "把已有 skills、harness 投影、filehub 或 registry 痕迹的旧项目非破坏收编为 JSpace 工作台:只读盘点、映射、批准后调用现有 CLI、验证与恢复。Use when 老项目迁移/legacy adoption/旧目录 init --force。Do NOT use for 单份资料入库(→asset-ingest)、已是工作台的升级(→workspace upgrade)或机器级 harness 治理(→harness-config)。"
triggers:
  - "legacy adoption"
  - "adopt legacy project"
  - "migrate legacy skills"
  - "adopt legacy directory"
  - "老项目迁移"
  - "旧项目收编"
  - "已有 skill 迁移"
  - "旧目录收编"
  - "init --force"
---

# jspace-adopt — 旧项目非破坏收编

将已有历史域、自建 skills、散落资料目录或旧版配置痕迹的工作目录平滑纳入 JSpace 管理，同时完整保留用户内容、已有 filehub 数据和历史记忆。本 skill 为 **`scope: global`** 机器级技能。

## 触发 / 非目标

- 用：将未受 `.jspace/marker.json` 管理或遗留老版本目录布局的现有工作区收编为标准 JSpace 工作台。
- 不用：已是受管工作台的常规更新 → `jspace workspace upgrade`；单份文件归位 → `asset-ingest`；机器级多 harness 治理 → `harness-config`。

## 输入与前置

- 目标旧目录路径、已装 `jspace` CLI、可选既有 filehub 路径。
- 收编前必须先只读盘点并给出「保留 / 迁移 / 碰撞处理」计划清单，获用户批准后才执行写入。

## 权威引用

- 本 skill 内：`references/inventory.md`（只读盘点清单与风险分类）、`references/migration-map.md`（文件/技能/注册表映射表与所有权规则）、`references/apply-and-verify.md`（执行步骤与回滚指南）。

## 写集

- 目标目录下的受管入口（`AGENTS.md` 的 `<!-- JSPACE:START -->…<!-- JSPACE:END -->` 块、`.jspace/`、各投影软链）与必要时的安全备份 `.jspace-bak-*`。

## 输出

- 盘点报告（已有 domain / skills / hub / filehub 痕迹）、映射与冲突方案、CLI 执行日志与 `jspace doctor --deep` 验收结论。

## 主流程

1. **只读盘点**：按 `references/inventory.md` 扫描目标目录，识别是否有旧版根目录 `hub.json` / `.jspace.json`、用户自建 `skills/`、已有 `AGENTS.md`、外部/内部 filehub 与历史 `.jspace-logs/`，禁止擅自删除任何目录。
2. **制定映射方案**：依据 `references/migration-map.md` 划分所有权（`managed` / `seed` / `user`），明确同名冲突（如老版本官方 skill 遗留）如何保留或清理。
3. **批准后收编**：按 `references/apply-and-verify.md` 顺序调用标准 CLI：
   - 备份关键用户文件后，清除冲突的旧根目录标记并运行 `jspace init --dir <dir> --force`（将 JSpace 规则安全嵌入 `AGENTS.md` 受管块，保留块外原文）；
   - 通过 `jspace project domain add` / `jspace project add` / `jspace project filehub init <root> --register` 注册存量域、项目与既有 filehub；
   - 运行 `jspace workspace upgrade --dry-run` → `jspace workspace upgrade` 与 `jspace workspace skills install`。
4. **验收**：运行 `jspace doctor --deep --dir <dir>`、`jspace workspace diff --dir <dir>` 与一次真实召回检查。

## 完成证据

- 用户原文与既有资产完好；`jspace doctor --dir <dir>` 零阻断 error，registry 与 filehub 可解析，投影软链健康。

## 失败与恢复

- `init --force` 遇到未清理旧标记拒绝写入：遵循错误提示先备份移开遗留 `hub.json` / `.jspace.json` 再执行。
- 收编后发现异常：用备份还原或 `jspace workspace upgrade --rollback <id>` 回退。

## 转交

- 日常使用与定时运维 → `jspace-use` | 存量资料入库 → `asset-ingest` | 全局入口治理 → `harness-config`
