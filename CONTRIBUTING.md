# Contributing to JSpace

感谢你对 JSpace 开发仓库的关注。本仓库是 CLI、工作台模板与官方技能的**源码与发行目录**；用户日常使用的 JWorkspace 由 `jspace init` 生成到其他目录。

## 环境

- [Bun](https://bun.sh) **1.3.14**（与 CI、`package.json` devDependency 一致）
- macOS / Linux / Windows 均可开发；Windows 上部分路径相关测试需注意 CRLF

```bash
bun install --frozen-lockfile
```

### 恢复项目工作流

首次克隆或新建 worktree 后，在打开 AI 客户端前，从开发仓根目录运行：

```sh
python3 scripts/hydrate-jstack.py
```

需要 Git、Bash、Python 3.9+ 以及支持符号链接和执行权限的文件系统。Windows 请在 WSL 的 Linux 文件系统中克隆并运行。脚本每次运行都会从公开的 [JStack 仓库](https://github.com/jionpz/jstack) 拉取固定提交。

脚本按 `.jstack/lock.json` 的 `jstack.commit` 检出对应版本的 JStack，运行 `jstack hydrate --repo .`（冷缓存时从该提交内置的 `plugins/` 构建只读 CAS 缓存并水合 `.jstack/vendor/`），随后用隔离临时 `HOME` 运行 `jstack doctor --repo .` 核验同一缓存与项目接线。各端项目插件的 `LOCK` 均显示 `ok` 且命令退出 0，表示恢复成功。

本仓采用最小入口模式（`entry_mode: minimal`）：锁为 Claude Code 登记了 `.claude/skills/route`，为 Pi、OMP、Cursor、Codex 登记了 `.agents/skills/route`。两条路径指向同一目录，其余阶段与快路径协议在 `.jstack/vendor/plugins/flow/protocols/` 下按需读取；在仓库根运行 `.agents/skills/route/locate.sh`，输出的提供者路径应全部位于本仓的 `.jstack/vendor/` 下。[CI 逐端检查命令](.github/workflows/verify.yml)

从仓库根打开客户端。首次出现项目信任提示时，审阅仓库指令与钩子后再确认。用 Pi 做非交互验证时，`pi --approve --mode rpc` 允许本次进程发现项目技能。发送一行 `{"type":"get_commands"}`，响应应列出 `skill:route`。Codex 加载项目钩子时还需单独确认钩子信任。

恢复的 `.jstack/vendor/` 是只读本地副本。JStack 将其加入 Git 公共目录的 `info/exclude`。缓存默认位于 `${XDG_CACHE_HOME:-$HOME/.cache}/jstack/cas`，可通过 `JSTACK_CAS_DIR` 指定空目录复验。若本机安装的 `jstack` 版本与 `.jstack/lock.json` 锁定的提交不同，空缓存下直接运行 `jstack hydrate` 会因树摘要不匹配而拒绝覆盖；请使用上面的 `python3 scripts/hydrate-jstack.py` 按锁恢复。

## 开发验证（提交前）

非平凡改动后，在仓库根目录执行与 CI 相同的基础检查。

```bash
bunx tsc --noEmit
bun test
bun run scripts/verify-assets.ts
```

改 CLI 后建议额外做一次临时工作台冒烟：

```bash
bun run cli/main.ts init --dir /tmp/jspace-smoke
bun run cli/main.ts doctor --dir /tmp/jspace-smoke
```

## Generated 资产提交纪律

改动 `templates/workbench/`、`skills/` 或 `adapters/harness/capabilities.yaml` 后，**必须**重跑生成脚本并提交产物：

```bash
bun run scripts/gen-assets.ts
```

需一并提交的 generated 文件包括（但不限于）：

- `cli/assets.generated.ts`
- `cli/manifest.generated.ts`
- `cli/manifest.json`
- `cli/skills.generated.ts`
- `adapters/harness/capabilities.generated.ts`
- `templates/workbench/AGENTS.md`（受管块由 gen-assets 渲染）

CI 的 `verify-assets.ts` 会检查生成文件是否与源码同步。

### `GEN_ASSETS_ALLOW_MISSING`

仅当**故意删除**某个 manifest 源文件（例如弃用 skill）且需要 regenerate-and-drop 时，可临时设置：

```bash
GEN_ASSETS_ALLOW_MISSING=1 bun run scripts/gen-assets.ts
```

只接受 `"1"` 或 `"true"`。CI **不**设置此变量；日常开发勿滥用。

## 工程工作流与任务

恢复完成后，工程任务先调用 JStack `route`，按仓库级 `verify.command` 执行基础验证。

- 公开任务用 GitHub Issues，开发规则见[后端开发约定](docs/agents/conventions/backend/index.md)。
- 本地临时任务笔记（如有）放在未跟踪目录，不进入版本库。

请勿把个人任务笔记或机器路径提交进仓库。

## 改动约定

- 模板与技能以 `templates/workbench/` 和 `skills/` 为单一事实源；不要通过修改已生成的工作台反推模板。
- Harness 接线只改 `adapters/harness/capabilities.yaml` 与对应 seed 模板，不散改 adapter。
- 命名统一使用 `jspace`（项目、CLI、技能、文档、domain）。

## Pull Request

1. Fork 或分支开发，保持 `bunx tsc --noEmit` 与 `bun test` 绿。
2. PR 描述说明动机、范围与验证方式。
3. 涉及用户可见行为或 schema 变更时，在 PR 中注明升级/迁移影响。

## License

贡献即表示你同意按 [MIT License](./LICENSE) 授权你的改动。
