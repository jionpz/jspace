# JStack 可选集成指南

JSpace 支持在已登记的独立 Git 仓库内使用 [JStack](https://github.com/jionpz/jstack) 工程工作流（spec / issues / verify）。**JStack 作用域停留在目标代码仓库，不在 JSpace 工作台根目录自动安装或强装插件。**

## 原则

- **工作台侧仅路由**：目标资源为已注册 Git 仓库时，AI 进入该仓库目录并遵循仓库自身的工程规范（`AGENTS.md`）；也可在原仓库按需使用 [project-start](./project-start.md) 只读预览项目上下文。工作台交接边界见 `skills/jspace-use/references/jstack-bridge.md`。
- **仓库自足与个人按需插件**：仓库规则自足，开发者可在 JStack 克隆目录按需为个人端安装插件（`./jstack install --harness <harness>`，注意避免命中系统/JDK 的 `/usr/bin/jstack`）；不强装进工作台根，且独立于 JSpace `workspace upgrade`。
- 若仓库与工作台共享记忆：仓库里程碑结论可在获准后通过 `jspace remember`（按实际出处显式传 `--origin`）沉淀到对应项目的 `gbrain` 状态卡或决策页。
