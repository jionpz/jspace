# asset-ingest — 存量资料迁入 (`migration`)

面向历史散落目录的增量收编，**禁止无确认批量迁移**，一次只处理用户选定范围：

1. **先原地接管并诊断**：运行 `jspace project filehub init <root> --register`，通过 `jspace doctor --deep` 列出缺 `index.md` 或无指针资产；历史脚手架可写入 `support_paths:` 豁免。
2. **逐文件登记、写指针并读回**：征询用户确认「原地补 index / 搬至规范子目录 / 退场」后，用 `jspace add` 归档，确认资产页包含准确 `rel_path` 与 `Pointer` 链接，并在写入 gbrain 后**读回**验证 revision。
3. **单文件回滚**：如某份迁入错误，按原路径逐文件移回，修正 `index.md` 行，并以 `Supersedes` 或 `status:deprecated` 退场误写页，绝不影响其余已迁文件。
