# 从公开锁源恢复开发仓的 JStack 工作流

> 状态：已被 JStack v5+（现行 v6）自足仓库与个人端插件工作流取代（本仓不再维护 `.jstack/` 锁或 `scripts/hydrate-jstack.py`）。

JSpace 将工作流版本与恢复工具版本分别固定。旧工作流已通过五端验证，但它发布时还没有 `hydrate` 命令。上游同一提交保存了完整的工作流，固定的新版工具可从那里构建只读缓存，使新检出恢复原来的 603 个文件及其执行权限。[原决定](https://github.com/jionpz/jspace/pull/57) · [冷恢复复验](https://github.com/jionpz/jspace/issues/101#issuecomment-7556354157)

开发仓只跟踪锁和项目入口。首次恢复依赖公开源码可用；将来调整锁定版本时，需要从空缓存重新验证内容和五端路由（双提交桥接已由 [ADR-0002](./0002-jstack-v3-upgrade.md) 升级为单提交直水合）。[恢复步骤](../../CONTRIBUTING.md#恢复项目工作流)
