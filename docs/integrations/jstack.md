# JStack 可选集成指南

JSpace 支持在已登记的独立 Git 仓库内使用 [JStack](https://github.com/jionpz/jstack) 工程工作流（spec / issues / verify）。**JStack 作用域停留在目标代码仓库，不在 JSpace 工作台根目录自动安装或强装插件。**

## 原则

- **工作台侧仅路由**：当工作台存在可选桥接文件 `.jspace/skills/jspace-jstack/SKILL.md` 且资源为已注册 Git 仓库时，AI 进入该仓库目录并遵循仓库自身的工程规范（`AGENTS.md`）。
- **仓库自足与个人按需插件**：仓库规则自足，开发者按需使用个人级安装的 JStack 插件；不强装进工作台根，且独立于 JSpace `workspace upgrade`。
- 若仓库与工作台共享记忆：仓库里程碑结论可在获准后通过 `jspace remember`（按实际出处显式传 `--origin`）沉淀到对应项目的 `gbrain` 状态卡或决策页。
