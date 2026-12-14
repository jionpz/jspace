# JStack 可选集成指南

JSpace 支持在已登记的独立 Git 仓库内使用 [JStack](https://github.com/jionpz/jstack) 工程工作流（spec / issues / verify）。**JStack 作用域停留在目标代码仓库，不在 JSpace 工作台根目录自动安装或强装插件。**

## 原则

- **工作台侧仅路由**：当工作台存在可选桥接文件 `.jspace/skills/jspace-jstack/SKILL.md` 且资源为已注册 Git 仓库时，AI 进入该仓库目录并遵循仓库自身的工程规范（`route`）。
- **无自动远端下载与独立版本锁**：JStack 插件、hooks 与本地任务目录（`.jstack-local/`）各自保留在项目仓库中管理，独立于 JSpace `workspace upgrade`。
- 若仓库与工作台共享记忆：仓库里程碑结论可在获准后通过 `jspace remember`（按实际出处显式传 `--origin`）沉淀到对应项目的 `gbrain` 状态卡或决策页。
