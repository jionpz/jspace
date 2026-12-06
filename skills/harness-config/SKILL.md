---
name: harness-config
description: "机器级多-harness 全局治理:检测已装 harness,维护单一事实源 ~/.agents/AGENTS.md,把各 harness 全局入口接到它,并只读核对会话级配置。Use when 配置 harness/统一多-harness 入口/全局治理缺失。Do NOT use for 单个工作台首配(→jspace-use)或旧项目收编(→jspace-adopt)。"
triggers:
  - "configure harness"
  - "harness config"
  - "global governance"
  - "multi-harness"
  - "wire harness"
  - "agent memory setup"
---

# harness-config — 机器级多 Harness 全局治理

为本机所有已安装 AI harness 建立统一的静态全局治理入口（`~/.agents/AGENTS.md`）。本 skill 为 **`scope: global`** 机器级技能，由 `jspace workspace skills install` 同步到 `~/.agents/skills/`，不随单个工作台物化。

## 触发 / 非目标

- 用：新机器首次统一多个 harness 入口、`~/.agents/AGENTS.md` 缺失或漂移、或只读核对各 harness 全局入口。
- 不用：单个工作台的 gbrain/filehub/cron 首配 → `jspace-use`；旧目录收编 → `jspace-adopt`。

## 输入与前置

- 运行检测脚本 `bash "$SKILL_DIR/scripts/detect.sh"` 识别本机已装与仅残余配置的 harness。
- 修改全局入口或合并已有用户全局规则前，必须展示操作清单并获得用户确认。

## 权威引用

- 本 skill 内：`references/governance.md`（`~/.agents/AGENTS.md` 骨架模板与三大必填治理主题）与 `references/harnesses.md`（各 harness 全局入口路径与接线方案）。
- 工作台内按需只读核对当前工作台 `.jspace/skills/jspace-use/references/harnesses.md`（仅 cwd 处于工作台时）。

## 写集

- `~/.agents/AGENTS.md`（全局治理唯一事实源）
- 各已装 harness 的用户级入口指针（symlink、`@import` 或规则指针文件，由 `references/harnesses.md` 定义）。
- **不写**：本 skill 自身安装目录、`~/.claude.json` 等会话级 MCP/hooks 配置文件与密钥。

## 输出

- 检测清单（已装 / config-only / 未装）、执行前对比与操作后逐 harness 验证结论（`linked / imported / merged / skipped`）。

## 主流程

1. **检测**：执行 `bash "$SKILL_DIR/scripts/detect.sh"`，并运行 `jspace doctor --dir .` 查看全局 skill 或治理告警。
2. **确立单一事实源**：若 `~/.agents/AGENTS.md` 缺失，基于 `references/governance.md` 创建（含「安全与隐私红线」「决策原则」「维护约定」）；已有规则时非破坏合并，不覆盖用户个性化规则。
3. **接线全局入口**：仅对已装 harness 按 `references/harnesses.md` 建立 symlink 或引用；若原入口为非空手工文件，备份或合并后再接指针。
4. **只读核对会话级 wiring**：若当前处于 JSpace 工作台，提示可用 `jspace workspace harness wire --harness <x> --dir .` 完成项目侧 gbrain 接线，但本 skill 不代改会话级配置文件。

## 完成证据

- 读回 `~/.agents/AGENTS.md` 与所有已装 harness 入口指向一致，无悬空 symlink。

## 失败与恢复

- `skills.global_missing`：运行 `jspace workspace skills install`，禁止手工拷贝替代。
- symlink 权限受限（如 Windows 未开开发者模式）：按 `references/harnesses.md` 降级为 `@import` 或显式引用行，禁止强制覆盖。

## 转交

- 单个工作台初始化/诊断/harness MCP wiring → `jspace-use` | 旧目录整体收编 → `jspace-adopt`
