# 在原仓库开工，不搬项目

JSpace 的工作台是用户拥有的上下文入口，不是开发目录。项目规则仍在原仓库；当前分支、工作树、任务及验收以该仓库的原件为准。下面的预览不改仓库、不写记忆，也不续跑任何工作。

## 先在原仓预览一次

使用带本功能的正式编译版，不用项目目录中的 Bun 源码入口。发行包不自动加载当前仓库的 `.env` 或 `bunfig.toml`；个人运行环境仍由已信任的宿主配置提供。

在明确批准给当前工具读取的 Git 仓库或子目录里运行：

```sh
jspace context project-start --dir "$HOME/jspace-work" --projects project-id --harness claude --interactive --plain --explain
```

- `--dir` 指工作台，不改变实际项目目录。`--projects` 是当前工具获准读取的活跃项目 ID，可以用逗号列举；单有仓库登记不代替授权。
- 仅精确识别当前物理 Git 根。未绑定的另一个 clone、嵌套仓库或 linked worktree 不继承同名项目的权限；不根据 remote 猜项目。
- 只有 Claude Code (`claude`)、Pi (`pi`)、OMP (`omp`) 和 Codex (`codex`) 适用。`--interactive` 只从当前用户明确启动的交互入口传；不是给 headless、CI 或远程执行加开关。
- `--explain` 只给人排查原因，机器 hook 不传。没有可用上下文时，默认退出 0、无 stdout，不阻碍启动。省掉 `--plain` 返回 SessionStart JSON；这不等于宿主已加载该结果。
- 只允许核对命中的项目状态页，摘要有上限。历史记录和引用是背景，不授权写入或运行命令，不是当前分支或工单状态。

## 四端可选接线

- [Claude Code / Codex](./project-start-claude-codex.md)：安全的独立交互启动器；保留原命令与已有钩子。
- [Pi / OMP](./project-start-pi-omp.md)：各自明确安装的用户扩展，交互首轮范围；旧宿主或待核实模式走手动预览。

## 隔离验收

从获准仓库和子目录读取同一项目；从同名 clone、陌生仓库、嵌套仓库或 headless 会话返回空。用单项目哨兵页检查，没有其它项目、全局偏好或私人记忆目录进入上下文。工作台原件和仓库不变。上游宿主没有可验证的交互区分时，使用本节的显式预览，不强行全局注入。
