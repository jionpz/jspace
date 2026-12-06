# 无头运维清单 (Headless Ops)

- **运行边界**：`cronSpawnEnv(platform, harness)` 按 `capabilities.yaml` 显式白名单放行环境变量，绝不把全量宿主机密钥暴露给无头 AI 子进程；权限使用白名单 `--allowedTools` / `--allow`，禁用 bypass 模式。
- **防睡眠与看门狗**：macOS 下默认用 `/usr/bin/caffeinate -i` 防止空闲休眠挂断长请求（合盖休眠与缺 `caffeinate` 均有限制）；`timeoutSec`（默认 1800s）支持按任务配置并进入调度器调和键，`stallSec` 为 opt-in 无输出看门狗。
- **故障排障流**：`jspace cron failures --json`（看 open incident 与 pending）→ 查看 `.jspace/logs/cron/<id>/` 日志与 `.jspace/state/runs/<id>/` 记录 → 修复前提并 `jspace cron run --id <id>` 重试（成功后 incident 自动 resolve），或确认已人工处置后 `jspace cron ack [id]`。
- **`usage-mileage` 证据边界**：`cron run` 只是人工 rehearsal，不计入系统定时自然触发证据；真机定时与三平台语义差异见 `docs/PLATFORMS.md`（外部开发文档）。
