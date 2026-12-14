# 收编执行与恢复

1. **备份。** 按清单保存碰撞文件、用户规则、链接关系及旧标记到获批的独立位置，确认能读回。`--force` 可能以 `<name>.jspace-bak` 保存模板同名文件再替换；它不覆盖所有数据，重跑还可能覆盖旧备份。
2. **旧布局。** 若旧根 `hub.json` 或 `.jspace.json` 阻塞，只在明确同意后把它们移到保存位置并保留映射，再预览 `jspace init --dir <wb> --force --no-wire --dry-run`。检查无误再去掉 `--dry-run`。
3. **登记可选项。** 每条独立核准，先预览再按需执行。示例：
   - `jspace project domain add <id> --path <rel> --dir <wb> --dry-run`：目标必须在工作台内，可能补 README 和域元数据。
   - `jspace project add <project-id> --domain <id> --dir <wb> --dry-run`：登记逻辑身份；不生成状态卡。
   - `jspace project filehub init <root> --register --dir <wb> --dry-run`：会涉及独立 filehub 骨架、工作台资源、本机绑定及可能的新域。**仅本地收编时跳过**，不迁移资产。
4. **分开验收。** 对照原稿比对受管块外文本和替换文件。确认软链指向本工作台或记录投影降级。确有外部读取授权时再用 `jspace doctor --deep --dir <wb>` 查绑定和既有指针，不制造测试数据。实际升级还会同步机器全局技能，另需机器范围批准。
5. **失败恢复。** 按执行清单比对当前状态，恢复本次变更，遇后续用户编辑保留双方版本并报告差异。不要把升级 journal 当作初始化或外部文件的备份。
