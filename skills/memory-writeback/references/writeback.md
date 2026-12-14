# 选择写入位置

## 1. 可更新的页：先读再合并

`project/<id>/state` 只保存能让下一位执行者接手的四段正文。保留仍有效的目标、约束和来源；任务详情留在项目自己的载体。

```markdown
## 这个项目是什么·解决什么
项目目标及规范入口
## 现在到哪了
已有证据、未核实和阻塞项
## 下一步
可执行动作与完成条件
## 执行层
任务、产物和门禁的可定位路径
```

- 用实际信息替换骨架。例如工具实测的状态：`jspace remember state --project alpha --body @state.md --origin tool_output --source-harness codex --json`。并行任务另加 `--task release`，写入 `records/project/alpha/checkpoint-release` 而非项目总卡；交接读 `jspace brief alpha --task release --json`。
- `profile/<topic>`：只记明确的长期偏好。更新既有页须先读完整正文与 revision，保留未被撤销的条目，展示合并结果并获准替换后才用 `--allow-replace --expected-revision <刚才获准的 revision>`。不以一行增量替换整页；来源冲突或并发编辑未解决先停。新建不传此标志。
- “这次放乙项目”不写 `profile/filing-prefs`；“以后我更喜欢按客户找”在获准后可记偏好和理由。真正自动归位规则仅由 FileHub 政策决定，另走授权的 `persist_rule`，见 `../asset-ingest/references/filing.md`。不把规则再复制为第二份权威。

## 2. 新增或纠错：保留历史

| 内容 | 位置 | 保留的最小证据 |
|---|---|---|
| 项目决定 | `project/<id>/decisions/<leaf>` | 结论、理由与复验条件；原话未写条件时将补充推断单列 |
| 项目教训 | `project/<id>/lessons/<leaf>` | 触发情境、失败证据、下次做法 |
| 项目记录 | `records/project/<id>/<leaf>` | 可复查的输入、观察与原记录链接；不是周快照 |
| 跨项目方法 | `knowledge/<domain>/<leaf>` | 适用范围、例外和出处 |

- 默认新增。按需用 `--rationale`、`--evidence`、`--constraints`、`--alternatives`、`--reevaluate`；`--epistemic` 可取 `verified`、`decision`、`recommendation`、`assumption`、`hypothesis`，不要把未实测的建议标为已验证。
- 已存在相同结论就跳过。正式纠错先读旧页，核对对象和时间适用范围，再用不同的新 slug 加 `--supersedes <old-slug>`；勿给历史追加页传 `--allow-replace`。读回新页 `Supersedes: [[old]]` 和旧页 `status:superseded`，旧页缺失或标记失败仍属未闭环。
