# 批量整理收件箱（batch）

## 第一遍：逐项判定

1. 从 `jspace project inbox status --json` 的实际清单取输入数。忽略点文件、常驻 `README.md` / `AGENTS.md` 和带 `.skip-inbox-tidy` 的目录。对 `archived/source_retained` 只列为保留，不重新归档、阻塞或清理。旧阻塞仅当 `freshness` 为 `current` 才能沿用，其他情况重新核实。
2. 类型、来源、可见范围与 owner 唯一时按主流程预览、入库、逐项核验。无头示例：`jspace add ./报价.pdf --to project:alpha --retain-source --cron --origin inferred --json`。用实际源路径；需要保留源件又无法保证时停止该项。
3. 只有在获准写阻塞记录、且确属 inbox 顶层条目时，才用 `jspace project inbox block <entry> --reason owner_ambiguous --missing "需要确认项目"`；来源无法确认时原因用 `source_unverified`。有 pending 则记下 id，别把它计作已归档；独立条目可以继续。

## 第二遍：只处理未决项

人工会话合并列出有歧义的文件和可选归属。无头不提问，保留原件并记缺口，不设永久规则。新证据解决了阻塞，获准后用 `jspace project inbox retry <entry>` 清除该项旧记录再重判。

## 结束：核对批次日志

实际批次（非只读预览）每次都向 `<filehub>/.jspace-logs/inbox-batch.md` 追加带时间戳的结果；未注册时记录失败到工作台 `.jspace/logs/inbox-batch.md`，不代为创建或注册 filehub。缺少新日志可能触发 `batch_stale`。

每个输入只记一个结果，分别统计 filed、referenced、duplicate、blocked、pending、skipped、failed，标明逐项原因与源件留存。真空收件箱才是 `input=0, filed=0, status=no-op`；三件全跳过是 `input=3, filed=0, skipped=3`；读不到清单就写 `input=unknown` 和失败原因，不能填零。
