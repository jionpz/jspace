# Contributing to JSpace

感谢你对 JSpace 开发仓库的关注。本仓库是 CLI、工作台模板与官方技能的**源码与发行目录**；用户日常使用的 JWorkspace 由 `jspace init` 生成到其他目录。

## 环境

- [Bun](https://bun.sh) **1.3.14**（与 CI、`package.json` devDependency 一致）
- macOS / Linux / Windows 均可开发；Windows 上部分路径相关测试需注意 CRLF

```bash
bun install --frozen-lockfile
```

### 恢复项目工作流

本仓库采用自足工作流（不再维护项目级 `.jstack/` 锁、`scripts/hydrate-jstack.py` 或各端技能投影）。克隆后直接阅读 `AGENTS.md` 与 `docs/ARCHITECTURE.md` 即可开始开发。

如需配合 [JStack v7](https://github.com/jionpz/jstack) 技能索引与上游技能插件，可在其克隆目录按需为个人端安装（`./jstack install --harness <claude-code|codex|pi|omp|cursor|opencode|agents>` 或 `./jstack install --harness generic --dest <dir>`，其中 `v7.4+` `--harness agents` 在 `~/.agents/skills/<name>` 建立平铺相对软链并保护用户或 JSpace 自有的全局技能目录；日常同步或升级用 `./jstack update` / `./jstack update v7.6.0`，回退可用 `./jstack update v7.5.0`、`./jstack update v7.4.0`、`./jstack update v7.3.0`、`./jstack update v7.2.0`、`./jstack update v7.1.0`、`./jstack update v7.0.0` 或 `./jstack update v6.0.3`，体检用 `./jstack doctor`，`jspace doctor --verbose` 亦会只读核查个人端 `here.md` 与 `~/.agents/skills/` 软链健康；勿直接运行裸 `jstack`，以免命中 macOS/JDK 自带的 `/usr/bin/jstack`；`v7.6+` 将日常工程与既定受派任务默认收归项目自身规范，在安装期直接向已装 `route/SKILL.md` 投影具体技能路径，保留个人端 `here.md` 记录宿主/对照表与 `<pstack>` / `<matt>` 路径供运行时体检，移除了 `jstack stats` 并停止写入全局模型规则，旧 `config.json` 中的模型档位、`matt` 与 `self_merge` 保留但不再生效，升级时仅清理回执、管理标记与 SHA-256 均匹配的旧版模型规则；`v7.1+` 项目级安装器另提供 `./jstack install|update --project <仓库> [--harnesses <宿主列表|all>]`（及 `doctor|uninstall --project <仓库>`）单份 `.claude/` 普通文件主目录供需要克隆即用的团队仓选用，`v7.6+` 维持 62 个精选技能（47 `pstack` + 14 `matt` + `route`、158 个普通受管文件、63 个 `.agents` 相对软链，停止生成项目级 `here.md` 并自动清理未改动的历史文件、清洗 `.claude/agents/*.md` 中 Cursor 专属 `model:`/`is_background:` 字段、拦截 `.gitignore` 忽略的受管路径）、支持 `--harnesses` 按宿主裁剪（含 `.claude/docs/agents/` Codex 代理投影）并在 `AGENTS.md` 受管块与 `.claude/rules/jstack.md` 写入专项方法按交付物单入口分流规则（轻任务与日常查询/走读/排障/工程修改/受派任务直接按项目规范完成，19 个专项方法按独立交付物直达，`poteto-mode`、`setup-pstack` 等 10 个显式入口仅点名触发，实施中的同类内部步骤不触发查表，说“这次不用 jstack”可跳过），`v7.4+` 在启用任一非 `claude-code` 宿主时同步建立 `.agents/skills/<name>` 与 `.agents/docs` 相对软链，本仓维持自足与个人端安装，不提交项目级产物；同一宿主避免个人安装与项目安装并存，避免同时启用个人 `--harness codex` 与 `--harness agents` 导致 Codex 重复加载，用 Cursor 时避免同时在 Claude Code 与 Cursor 装个人版 JStack；从 v5 升级仍须先在旧版 v5 克隆目录对用过的宿主执行 `./jstack uninstall --harness <claude-code|codex|pi|omp|cursor> --plugins flow,spec,pstack`，v6.0.3+ 仅自动跳过 `claude-code`/`omp`/`codex` 中未登记的 `flow`/`spec` 历史缓存目录与 Codex `config.toml` 孤儿条目，以及 Claude Code 中带合法 10–16 位时间戳 `.orphaned_at` 普通文件的卸载墓碑目录，残留 `{flow,spec}.json` 回执、`cursor`/`pi` 遗留 `flow`/`spec` 目录或未登记 `pstack` 缓存仍会阻断安装）。未安装个人插件时，直接按本文件与 `AGENTS.md` 的验证门禁推进并止步于 `PR-ready`。

## 开发验证（提交前）

非平凡改动后，在仓库根目录执行与 CI 相同的基础检查。

```bash
bunx tsc --noEmit
bun test
bun run scripts/verify-assets.ts
```

改 CLI 后建议额外做一次临时工作台冒烟：

```bash
bun run cli/main.ts init --dir /tmp/jspace-smoke
bun run cli/main.ts doctor --dir /tmp/jspace-smoke
```

## Generated 资产提交纪律

改动 `templates/workbench/`、`skills/` 或 `adapters/harness/capabilities.yaml` 后，**必须**重跑生成脚本并提交产物：

```bash
bun run scripts/gen-assets.ts
```

需一并提交的 generated 文件包括（但不限于）：

- `cli/assets.generated.ts`
- `cli/manifest.generated.ts`
- `cli/manifest.json`
- `cli/skills.generated.ts`
- `cli/global-skills.generated.ts`
- `adapters/harness/capabilities.generated.ts`
- `templates/workbench/AGENTS.md`（受管块由 gen-assets 渲染）

CI 的 `verify-assets.ts` 会检查生成文件是否与源码同步。

### `GEN_ASSETS_ALLOW_MISSING`

仅当**故意删除**某个 manifest 源文件（例如弃用 skill）且需要 regenerate-and-drop 时，可临时设置：

```bash
GEN_ASSETS_ALLOW_MISSING=1 bun run scripts/gen-assets.ts
```

只接受 `"1"` 或 `"true"`。CI **不**设置此变量；日常开发勿滥用。

## 工程工作流与任务

本仓规则与验证门禁自足，可直接按上节命令完成检查；个人端若已安装 JStack v7，日常工程变更按本仓规范执行，专项交付物可直接调用已知目标技能或按需读取已装 `route` `SKILL.md` 中投影的 `pstack` / `matt` 技能路径（按需查同目录宿主对照表）协同推进，验收、复核与合并门禁以本仓 `AGENTS.md` 与 CI 为准。

- 公开任务用 GitHub Issues，开发规则见[架构与分层约束](docs/ARCHITECTURE.md)。
- 本地临时任务笔记（如有）放在未跟踪目录，不进入版本库。

请勿把个人任务笔记或机器路径提交进仓库。

## 改动约定

- 模板与技能以 `templates/workbench/` 和 `skills/` 为单一事实源；不要通过修改已生成的工作台反推模板。
- Harness 接线只改 `adapters/harness/capabilities.yaml` 与对应 seed 模板，不散改 adapter。
- 命名统一使用 `jspace`（项目、CLI、技能、文档、domain）。

## Pull Request

1. Fork 或分支开发，保持 `bunx tsc --noEmit`、`bun test` 与 `bun run scripts/verify-assets.ts` 绿。
2. PR 描述说明动机、范围与验证方式，并按 `AGENTS.md` 单列 `验证版本：<40位SHA>` 与 `复核：<几> 轮，<结论>，<复核方>`（自验写 `复核：direct`）。
3. 涉及用户可见行为或 schema 变更时，在 PR 中注明升级/迁移影响。

## License

贡献即表示你同意按 [MIT License](./LICENSE) 授权你的改动。
