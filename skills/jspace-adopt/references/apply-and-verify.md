# jspace-adopt — 执行、验证与回滚 (`apply-and-verify`)

## 1. 执行序列（已备份并获用户确认后）

```bash
# 1) 备份关键文件后，移除阻塞 init 的旧根布局文件 (hub.json / .jspace.json)
# 2) 非破坏初始化工作台（保留已有 AGENTS.md 与用户目录）
jspace init --dir <wb> --force [--no-wire]
# 3) 登记存量域、项目与既有 filehub（原地注册，不搬迁资产）
jspace project domain add <id> --path <rel> --dir <wb>
jspace project filehub init <existing-filehub-root> --register --dir <wb>
jspace project add <project-id> --domain <id> --dir <wb>
# 4) 升级校准与机器级 skill 同步
jspace workspace upgrade --dry-run --dir <wb>
jspace workspace upgrade --dir <wb>
jspace workspace skills install --dir <wb>
```

## 2. 验收与回滚

- **验收**：运行 `jspace doctor --deep --dir <wb>`、`jspace workspace diff --dir <wb>` 与一次真实 `memory-recall`；确认用户原文完好、filehub 绑定可解析且无 `skills.projection_drift`。
- **回滚**：若某步异常，优先使用 `jspace workspace upgrade --rollback <id>`，或用收编前备份还原 `.jspace/` 与根文档，绝不暴力清空用户资产目录。
