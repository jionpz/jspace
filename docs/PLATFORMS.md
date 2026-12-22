# JSpace 跨平台支持与调度契约

JSpace 支持 **macOS / Linux / Windows** 三平台编译产物，以及 **5 个 AI harness**：会话端 **Claude Code / OpenCode / Pi / Cursor** + headless cron 端 **Codex**（Grok Build 已退役；能力单一来源：`adapters/harness/capabilities.yaml`；会话生命周期分级见 `skills/jspace-use/references/harnesses.md`）。

## 1. 三平台系统调度契约

| 平台 | `jspace cron install` 后端 | 任务隔离标识 | 错过窗口补跑语义 | 运行上下文与限制 |
|---|---|---|---|---|
| macOS | `launchd` (`~/Library/LaunchAgents/*.plist`) | `com.jspace.cron.<tag>.<id>` | 睡眠错过 → **下次唤醒合并补跑一次**；合盖休眠期间流会挂起 | 仅已登录会话；执行默认 `/usr/bin/caffeinate -i` 防空闲休眠（不防合盖，`preventSleep: false` 可关） |
| Linux | `crontab`（托管注释块） | `# jspace crons <tag> (managed)` | **无补跑**（错过即跳过） | 最小 env；单行上限 **1000 字符**；缺失 `crond`/`crontab` 由 `doctor` 报 warning |
| Windows | Task Scheduler (`schtasks`, `/it`) | `JSpaceCron_<tag>_<id>` | **无补跑** | **仅已登录交互会话**；MVP 只支持能映射到 `DAILY` / `WEEKLY` (`month=*`) 的规则；`/tr` 上限 **260 字符** |

## 2. 通用调度边界（B6 / issue #50）

- **有界 PATH 闭包（`cli/scheduler.ts::schedulerPath`）**：永不复制调用者 shell 的 `process.env.PATH`；只收录 `gbrain`、各 harness、`jspace` 与其 shebang 解释器所在目录（节点上限 16）∪ 系统目录，防 crontab 超长与环境漂移。
- **调和键（Reconciliation Key）**：`schedule`、`argv`（含 `--timeout <timeoutSec>`）、`envPath`（macOS/Linux；Windows 忽略）。`stallSec`（无输出看门狗，opt-in）与 `preventSleep` 只在 `cron run` 运行期生效，不触发重装。
- **子进程隔离与超时**：`cronSpawnEnv` 按白名单过滤环境变量（仅基础 env、`GBRAIN_*` 及该 harness `cron_env.allow_*`），无头工具调用默认白名单 `--allowedTools`/`--allow`。超时依次走 SIGTERM → 宽限期 SIGKILL → 合成 exit 124 强制 settle，避免死锁占位。
- **结构化状态与 `fail-closed`**：每次运行写入 `.jspace/state/runs/<id>/<run-id>.json`，失败或 `inbox-tidy` 未检测到批次日志变化（`batch_stale`）即打开 `.jspace/state/incidents/`，`jspace cron failures` 在下次会话显露。

## 3. 二进制构建与自更新边界

- `bun run build`（或 CI `build.yml` `build:all` 矩阵）产出 `macos-arm64`、`macos-x64`、`linux-x64`、`linux-arm64`、`windows-x64`（需 AVX2 baseline 支持）。
- `jspace update` 仅下载 GitHub Releases 正式 tag (`vX.Y.Z`)，校验 `checksums.txt` SHA-256 并先跑 `--version` 探针验证后才原子替换当前二进制（支持 `JSPACE_BASE_URL` 覆盖与 `--check` / `--version` 回滚）。

## 4. FileHub V9 升级、单写端与灾备边界

- **纯文件系统可读与零锁死退出**：FileHub 始终保持纯目录 + Markdown 索引，卸载 JSpace 后仍可由文件管理器或 Obsidian 直接打开。
- **备份与恢复范围**：`jspace workspace export` / `verify-backup` / `restore` 携带 V8/V9 资产、`.jspace/policy.json`、迁移/审查记录与相对索引，但 GBrain 默认属外部记忆库（`memory_status: external_not_included`），需单独备份或显式包含 GBrain 目录。
- **并发与外链边界**：FileHub `.jspace/policy.json` 与迁移日志仅在本机写锁下安全；网盘跨机同期双写会导致冲突。非 Markdown 外链（CAD/Office/OS 路径）标为未验证边界，迁移前不会静默删除源副本。

### 开发者如何复现 FileHub 验收

在仓库根目录运行以下命令。两项都使用临时目录、合成数据和模拟 GBrain，无需接入个人工作台、迁移历史文件或开启调度。

- `bun test application/filehub/evolution-verify.test.ts`：覆盖千份资产、万份资产的模拟年度演化、扫描截断、迁移故障与备份恢复。恢复到空目录后，核对 V8/V9 原件及索引、升级前后的完整政策、审查状态和原迁移凭据。旧路径放入新文件后重试已完成的清理，新文件和迁移目标都必须原样保留。
- `bun run scripts/bench-filehub-scale.ts`：检查 10 万个普通文件在两档扫描预算下的 `scannedObjects`、`coverageState` 和 `truncated`，区分截断与完整扫描。`rssMb` 是扫描结束时的进程内存，不是峰值。结果不代表真实 GBrain 吞吐、多机同步或用户归类准确率。

反馈问题时，只需提供系统、版本、最小合成复现步骤、预期和实际结果。不要上传真实文件、目录清单、备份或原始日志。
