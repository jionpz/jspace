# 哪些事在等我决定？

在工作台根目录运行 `jspace status --attention`。先看「等你决定」，再看有没有遗漏的来源。项目负责人的复查时间到了，不代表需要你做决定。

这是一份按需生成的本地视图。它不另建任务库，不联网、不启动定时任务、不写回文档，也不追踪阅读或回答。普通 `jspace status` 仍显示工作台健康看板。

## 把一个项目接进来

1. 运行 `jspace project list`，确认项目 ID、所属域和状态。只统计 `active` 项目。下面以 `files` 域的 `alpha` 为例。
2. 在项目**已有的任务 Markdown** 中保留一个如下的 `jspace-attention` 代码块。用真实事项和时间替换示例。只写决定所需的摘要和证据位置，不复制私人对话、凭据或整份日志。

```jspace-attention
{
  "schema_version": 1,
  "items": [
    {
      "id": "orders-v2-cutover",
      "status": "needs_user",
      "title": "本次发布是否保留旧版订单接口？",
      "owner": "接口负责人",
      "impact": "两个客户端尚未升级，直接下线会中断下单。",
      "recommendation": "保留一版，等两个客户端都升级后再下线。",
      "decideBy": "2027-01-08T18:00:00+08:00",
      "evidence": "docs/orders.md#兼容性"
    },
    {
      "id": "orders-client-check",
      "status": "waiting",
      "title": "核对客户端升级回执",
      "owner": "发布负责人",
      "reviewAt": "2027-01-09T09:00:00+08:00"
    }
  ]
}
```

3. 每个项目只登记一个本地 UTF-8 普通文件（`.md` 或 `.markdown`），不用符号链接、URL 或 UNC 网络路径。资源名为 `attention-<项目 ID>`，`--domain` 与项目一致，`--type` 为 `attention`，`--path` 为现有文件的绝对路径。以下命令在工作台根目录运行；也可用 `--dir` 指定工作台。

```bash
jspace project resource add attention-alpha --domain files --type attention --path "$HOME/projects/alpha/TASKS.md"
jspace status --attention
jspace status --attention --json
```

只有登记这一步修改工作台配置，可先在登记命令末尾加 `--dry-run` 预览。预览不校验文档内容。登记后检查 `coverage.projects` 里 `alpha` 是否为 `ready`。示例中的接口决策会立即出现，升级回执只在到达复查时间后列入「到点复查」。

## 谁来维护，什么时候要找我？

由项目负责人或获授权的 Agent 在原文档中更新同一条记录。每项都要有稳定的 `id`、`status`、简短的 `title` 和负责推进的 `owner`。

文件不超过 256 KiB，块内 JSON 不超过 64 KiB、最多 100 项。文本字段用单行。ID 用小写字母、数字和连字符，不能以连字符开头，最长 64 个字符。`owner` 最长 80 个字符，`title` 最长 180 个字符，`impact`、`recommendation`、`evidence` 各最长 512 个字符。

| 状态 | 写什么 | 何时出现 |
|---|---|---|
| `needs_user` | 需要你拍板的问题、影响 `impact` 和建议 `recommendation`；有截止时间再写 `decideBy` | 立即列为待决，不等截止日 |
| `waiting` | 正在等谁或什么结果，下一次复查时间 `reviewAt` | 到点后由负责人复查 |
| `in_progress` | 正在推进什么，下一次复查时间 `reviewAt` | 到点后由负责人复查 |
| `done` | 记录已解决的事项 | 不再作为待决或复查项 |

- 时间按 RFC 3339 写明时区，如 `2027-01-09T09:00:00+08:00` 或 `2027-01-09T01:00:00Z`。时间到了也不会主动推送；下次运行时才会显示。
- 同一决定横跨多个项目时，沿用同一 `id`，保持状态、标题、影响、建议和截止时间一致；负责人和证据可以不同。不同决定不要共用 ID。来源冲突时回到各自原件核对，不按多数或更新时间替你选。决定落实后同步更新原件，再运行命令确认。
- 可选的 `evidence` 只写证据引用。命令不访问链接、不执行引用，也不验证证据是否成立。输出可能包含本机路径和摘要，对外分享前请脱敏。
- 确认本篇没有要声明的事项，可把块内正文改成 `{"schema_version":1,"items":[]}`。这不等于整个项目没有风险。没接入、文件不可读或格式错误都属于未核实，不能当作空列表。

## 核对覆盖范围

`jspace status --attention --json` 提供完整的待决项 `decisions`、到点复查 `followups`、冲突 `conflicts` 以及来源位置 `locations`。程序接入时先读 `coverage.status`，不要只检查退出码或待决项数量：

- `complete`：已核对所有活跃项目登记的来源，未发现冲突。不保证负责人已经记录了每件事。
- `partial`：检查 `coverage.projects` 中未就绪的项目和 `conflicts`，修正原件或登记后重查。
- `unknown`：工作台登记无法核实，先检查工作台目录与配置。

在另一台机器上同步了登记但路径不同，用 `jspace workspace bind set attention-alpha-path "/本机绝对路径/TASKS.md"` 绑定本机原件，不要重复登记。停止接入可运行 `jspace project resource remove attention-alpha`，不会删除任务文档；项目仍处于活跃状态时会显示为未核实。
