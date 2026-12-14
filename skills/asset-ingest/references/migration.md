# 存量资料迁入：先区分对象

- 要把**旧工作目录**变成工作台 → `jspace-adopt`；没有 filehub 绑定 → `jspace-use`。迁移盘点不调用初始化、注册或升级。
- **尚未入库**的外部资料：只列指定范围的归属、冲突、保留源件方案；核准后逐项按主流程 `jspace add`，不批量移动历史目录。
- **已入库**的历史结构：用 `jspace project filehub plan --scope project:alpha --json` 查看指定 owner 的候选、前置条件和覆盖度。默认止于计划。`--save` 将写快照；只有对保存和迁移均明确授权后才保存，核对计划与条目 id，用 `jspace project filehub apply <plan-id> --item <item-id> --dry-run --json` 预览，匹配后再去掉 `--dry-run`。
- 不默认清理源件或跨可见性迁移。核实摘要、引用与指针读回；条件变化或局部失败保留现状和操作号，不手工改路径、改 index 或假设整批可回滚。

迁移或回滚按单项处理：禁止无确认批量迁移。恢复前先让用户核准来源与目标，查该项日志、原件摘要与引用；恢复后核对 GBrain 页的 `Pointer`、`rel_path` 及 revision 读回，并核对对应 owner 索引。无法验证时不删原件、不宣称回滚完成。
