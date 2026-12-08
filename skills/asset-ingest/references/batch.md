# asset-ingest — 批量模式细则 (`batch`)

两遍走法处理 `<filehub>/_inbox/`：第一遍确定性文件零提问入库，第二遍列短清单由人工定夺（无头模式跳过第二遍，留在 `_inbox/`）。

## 1. 预检与定位

- 读取 `jspace project inbox status --json`（排除点文件、`README.md`、`AGENTS.md`、`.skip-inbox-tidy` 标记目录及已确认的 `archived/source_retained`）。
- 只有 `freshness === "current"` 的阻塞可复用旧结论；`stale` / `unknown` 须重判。
- 先读目标 owner `index.md` 与 `gbrain call get_page '{"slug":"profile/filing-prefs","include_content":true}'` 获取历史归位偏好。

## 2. 第一遍：确定性零提问

同时满足「类型明确 + 归属唯一 + `get_page` 无重名 + 命名可定」的文件，准备 `page.md` 后逐份执行：

```bash
jspace add "<src>" --to <owner> --page-file page.md
```

`--to` 显式指定为 `project:<id>`、`area:<id>` 或 `resource:<id>`。裸 `<id>` 仅在它唯一对应一个 owner 时可用；若同一 id 对应多个 owner kind，先解决归属歧义再入库，因为 gbrain slug `assets/<owner>/...` 不包含 owner kind。`resource:<id>` 的 owner 是 `<filehub>/resources/<id>/`，且须有 `index.md`。`archive/` 是已归档资料的存放位置，不用于新入库。

- 单份原子入库；锁冲突会自动落工作台 pending 队列（不越过 checkpoint），其余文件继续处理。
- 遇归属模糊或来源未核实：立即执行 `jspace project inbox block <entry> --reason owner_ambiguous|source_unverified --missing "<gap>" [--candidates ...]`，绝不猜目标。

## 3. 第二遍与阻塞解除（仅人工会话）

- 汇总模糊清单一次让用户选：跳过 / 改归属 / 改命名 / 升版本（写 `-vN` 新页 + `Supersedes: [[old]]`）/ 跳过重复。
- 补齐证据后先 `jspace project inbox retry <entry>` 清缓存，再重新判断。

## 4. 无头批次日志（必做防 `batch_stale`）

**每次批量或无头运行结束前，必须向 `<filehub>/.jspace-logs/inbox-batch.md`（未注册 filehub 时 `.jspace/logs/inbox-batch.md`）追加一条时间戳记录**（即使 `_inbox/` 为空或 0 filed 也写 `input=0, filed=0, status=no-op`），包含成功/阻塞/跳过/失败计数、逐项结果与 `archived/source_retained` 清单。
