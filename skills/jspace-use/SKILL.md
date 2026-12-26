---
name: jspace-use
description: "为一个 JSpace 工作台做首配、定位域和资源、生成项目交接简报，或排查接线、调度、升级和已明确选择的 1Password 凭据入口。查旧决定、存资料、写记忆、生成周产物各有专用入口；不接管机器全局规则。"
triggers:
  - "新建 JSpace 工作台"
  - "set up this JSpace workbench"
  - "diagnose JSpace cron"
  - "工作台怎么用"
  - "定位工作台资源"
  - "生成项目交接简报"
  - "检查工作台 gbrain 接线"
  - "jspace doctor"
  - "jspace cron failures"
  - "jspace workspace upgrade"
  - "JSpace 连接 1Password"
  - "jspace secret route"
  - "jspace secret local list"
---

# jspace-use：一个工作台的入口与运维

## 触发 / 非目标

用户要找的是**工作入口或工作台故障**，不是业务答案。例如“周报任务为什么没跑”查运行记录，不补写周报；“这个仓库在哪”解析注册表，不在工作台根启动开发。

## 输入与前置

确认目标工作台和要查或改的对象。现有工作台从根 `AGENTS.md`、`.jspace/hub.json` 和本机 `.jspace/local.json` 定位；多处匹配不猜。下文命令在目标工作台运行，或传 `--dir <wb>`。

## 权威引用

按问题选读，不预载整套文档：

- 定位与变更：`references/registry.md`、`references/governance.md`；工作台非平凡日常任务提质按需读 `references/daily-playbook.md`；已注册的工程仓库按需读 `references/jstack-bridge.md`。
- 宿主与记忆后端：`references/harnesses.md`、`references/gbrain.md`；调度故障：`references/headless-ops.md`。
- 凭据入口：`references/access-routing.md`，只路由，不请求或读取密钥。
- 仅验收 M7 时读 `references/usage-mileage.md`、`references/usage-mileage-ledger-template.md`。

## 写集

诊断、路由和预览只读。变更前按工作台 Confirmation Rules 确认对象、范围和副作用。**把握再高也只能提议**，不能自行增删域、资源、自建 skill 或改资源资料。初始化、接线、升级和调度安装可能写工作台以外的位置，分别核准。

## 输出

回答用户问的对象、可复查的路径或检查结果、未完成项和下一步。区分只做了预览、配置已写入、宿主已加载、真实业务已验证。

## 主流程

选择最小分支，不把下表当安装顺序。

| 目标 | 从这里开始 | 停止条件或获批后的操作 |
|---|---|---|
| 看现状、交接 | `jspace status --json` 或 `jspace brief <project> --json` | 任务接续加 `--task <id>`，带上未提交检查点和覆盖缺口；简报不替代项目任务记录。 |
| 找域、项目或资源 | `jspace project domain list`、`jspace project list` 或 `jspace project resource list` | 按注册路径读域说明；缺绑定不改共享身份，缺域先提案。 |
| 空目录首配 | `jspace init --dir <wb> --no-wire --dry-run` | 仅获准本地初始化就只去掉 `--dry-run`；去掉 `--no-wire` 会同步全局技能并尝试宿主接线。`--filehub <root>` 还会初始化并注册独立目录。 |
| 工作台接线 | `jspace workspace harness status` | 仅对获批且支持的宿主用 `jspace workspace harness wire --harness <name>`；会改用户级 MCP 配置。Codex 用显式简报。 |
| 排障或升级 | `jspace doctor --json`；需要跨库时加 `--deep` | `jspace workspace diff` → `jspace workspace upgrade --dry-run`。实际升级还会刷新全局技能、清理可识别的旧投影；迁移根 `skills/` 真目录用 `jspace workspace skills migrate`，清理退役/失效投影用 `jspace workspace skills prune`；仅限本目录时停在预览。 |
| 个人工作台使用 1Password | 显式选择 `jspace secret route 1password <用途>`，按凭据入口说明转交已授权的官方能力 | 未确认宿主能力时只给官方入口，不读取、安装或宣告已连接。 |
| 公司环境用本地凭据 | 先确认允许使用 macOS 系统钥匙串；只读 `jspace secret local list <project>` | 实际新增、替换、删除必须用户在本机终端明确操作，不用 1Password，不接受值。 |
| 查定时任务 | `jspace cron status <id> --json`、`jspace cron failures --json` | 查 incident 与目标产物。手动重跑会消耗额度且可能写业务数据，不是诊断步骤。 |

## 完成证据

定位要能打开对应入口；变更需读回实际目标，复跑相关检查。`doctor` 无阻断只证明所查配置；入库再从原件召回才是业务证据，未获授权不造样本。

## 失败与恢复

- `gbrain` 按 `$GBRAIN_BIN` → PATH 解析。缺失时报告受影响的能力；远程安装（如 `curl … | bash`）不默认执行，先核验来源并获显式确认。
- 升级冲突保留用户编辑；只对明确的升级日志用 `jspace workspace upgrade --rollback <id>`，不承诺回退全局副作用。单条未提交写入按 `references/gbrain.md` §4 处理。

## 转交

既有目录整体收编 → `jspace-adopt`；全局规则 → `harness-config`；找证据 → `memory-recall`；归档文件 → `asset-ingest`；保存事实 → `memory-writeback`；指定周产物 → `weekly-review`。转交不扩大权限。
