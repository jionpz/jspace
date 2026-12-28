# 工作台怎样使用 JStack

JSpace 决定查哪些原件、何时停下、谁能写入和如何验收。[日常剧本](../../skills/jspace-use/references/daily-playbook.md)可独立使用。只有需要补充方法或用户点名时才读[可选接入说明](../../skills/jspace-use/references/jstack-bridge.md)。缺少插件或某项技能时保留相同的检查标准。

| 你怎么说 | 工作台主动做什么 | 在哪里停下 |
|---|---|---|
| 今天有哪些事等我拍板 | 用 [attention](../attention.md) 区分待决、复查、冲突与未核实项目，核对相关承诺 | 给出排序和依据，不改任务 |
| 对比这两份账单，只说为什么涨 | 核原件、窗口、单价、用量和未解释差额 | 给出可复算的依据，不归档、不切换服务 |
| 把纪要整理成行动项 | 区分建议与承诺，给出负责人和日期的原文位置 | 未明确的留空，不发消息、不建单 |
| 写一份上周周报草稿 | 查原始记录并标明覆盖缺口 | 只在会话里交付。明确要求保存正式周报时才走相应写入与读回 |
| 把这个决定记到甲项目 | 用 `memory-writeback` 核对原话、归属和已有记录 | 只保存获准的增量，不把建议也记成决定 |

**用户可以直接说目标。** 核实事实无需先选技能。只有上游限定用户调用的技能才要求点名。例如“交接一下”可给 JSpace 项目简报，“工作台周自省”走 `weekly-review` 的 `retro`，两者都不会自动调用 Matt 的同名或近义入口。即使点名，也要遵守本次读写限制和工作台确认规则。

## 连接与维护

- **日常工作**使用个人版。已安装可在 [JStack 克隆目录](https://github.com/jionpz/jstack)运行 `./jstack doctor`。需要新装时选一种宿主，例如 `./jstack install --harness agents`。用 `./jstack` 避开同名的 JDK 工具。不要在工作台根执行 `jstack install --project`。
- **避免重复发现**。Codex 避免同时启用个人 `agents` 和 `codex`。Cursor 留意其对 Claude Code 扩展的复用，不重复安装或导入。已使用项目级安装的仓库优先使用仓内规则。
- **两边独立更新**。在工作台用 `jspace workspace diff`、`jspace workspace upgrade --dry-run` 查看变化。升级会保留本地改写的种子文件，遇到跳过项先比较差异。个人版 JStack 用它自己的 `./jstack update`。从 v5 迁移前先在旧克隆按原宿主卸载 `flow,spec,pstack`，其他版本及宿主差异参照 [JStack 安装说明](https://github.com/jionpz/jstack#安装)。
- **验证**。用[路由与写入用例](../skill-routing-evals.md)分别在无插件和有插件的隔离工作台复查。插件可发现仅证明文件可用。核对实际动作、原件和交付物，不能把“有插件”当作执行证据。

## 工程交接

在注册的独立 Git 仓库中，可用 [project-start](./project-start.md) 只读预览上下文。按目标仓库的 `AGENTS.md`、测试和 CI 推进。团队可在工程仓库使用 JStack 项目级安装。工作台不复制工程流程、技能清单或版本锁。

代码和测试可以回答的实现问题直接查工程。有长期价值的业务口径、架构取舍和 UI 约定留在仓内的权威位置。确需跨会话复用且已获准时，通过 JSpace 记下适用条件和出处。
