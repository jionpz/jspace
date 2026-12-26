# JStack 可选集成指南

JSpace 支持在已登记的独立 Git 仓库内使用 [JStack](https://github.com/jionpz/jstack) v6 工程工作流（通过 `route` 与同目录 `here.md` 串联 `pstack` 与 `matt` 技能）。**JStack 零业务仓侵入，不在目标仓库或 JSpace 工作台根目录自动写入文件或强装插件。**

## 原则

- **工作台侧仅路由**：目标资源为已注册 Git 仓库时，AI 进入该仓库目录并遵循仓库自身的工程规范（`AGENTS.md`）；也可在原仓库按需使用 [project-start](./project-start.md) 只读预览项目上下文。工程仓交接边界见 `skills/jspace-use/references/jstack-bridge.md`；工作台内非代码仓的复杂日常任务（模糊方案理清、排障与数字核查、运维配置影响评估、方案挑刺、文稿去套话与跨会话交接）见 `skills/jspace-use/references/daily-playbook.md`（已装个人端 JStack v6 时按需只读单篇非代码剧本，未装时执行内置检查点，不在工作台根运行 Git/PR 交付流）。
- **仓库自足与个人端插件**：团队共享门禁（先问边界、独立复核分级、阻断标准、重验粒度与合并门禁）直接写进目标仓库的 `AGENTS.md`。开发者可在 JStack 克隆目录按需为个人端安装工作流插件（`./jstack install --harness <claude-code|codex|pi|omp|cursor|opencode>` 或 `./jstack install --harness generic --dest <dir>`，后续在该目录用 `./jstack update` 同步、`./jstack doctor` 检查；从 v5 升级前先在旧版克隆目录执行 `./jstack uninstall --harness <claude-code|codex|pi|omp|cursor> --plugins flow,spec,pstack`，v6.0.3+ 仅自动跳过 `claude-code`/`omp`/`codex` 中未登记的 `flow`/`spec` 历史缓存与 Codex 孤儿条目、以及 Claude Code 带 10–16 位数字 `.orphaned_at` 普通文件的卸载墓碑目录，残留 `{flow,spec}.json` 回执、`cursor`/`pi` 遗留 `flow`/`spec` 目录或未登记 `pstack` 缓存仍会阻断；在**目标业务仓库目录**下通过 `<jstack-clone>/jstack stats` 执行只读统计；注意避免命中系统/JDK 的 `/usr/bin/jstack`），独立于 JSpace `workspace upgrade`。
- **仓内文档与工作台记忆分工**：代码与测试答不出的仓内业务术语、架构决策（ADR）、领域规则与界面约定按目标仓库工作流留在仓内；跨会话的工作台项目记忆仅在获准后通过 JSpace `memory-writeback` / `jspace remember`（按实际出处显式传 `--origin`）写入对应项目的 `gbrain` 页面，不建第二套独立记忆库。
