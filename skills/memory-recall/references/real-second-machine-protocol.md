# memory-recall — 跨机与离线降级协议 (`real-second-machine-protocol`)

在换新机器、部分目录未同步或仅拉取工作台仓库的场景下运行 `memory-recall` 遵循以下降级契约：

1. **允许 `local.json` 部分绑定缺失**：若 `jspace doctor` 提示 `local.missing` / `binding.unbound`，或某旧机绝对路径不存在，禁止猜路径或报错阻塞纯知识问答。
2. **基于 `rel_path` 重解析**：优先用 asset 页中的相对路径 `rel_path` 拼接**当前机器**已绑定的 `filehub` 根目录定位原件，不直接使用旧机器的绝对 `Pointer` 路径。
3. **诚实标出「仅记忆可读 / 原件未就绪」**：当本机暂无 filehub 本体时，可返回 gbrain 中的结构化要点，但必须在结论中明确注明「本机 filehub 路径未挂载，数字/原文未经原件核对」。
