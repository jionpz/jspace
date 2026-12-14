# Pi / OMP：独立仓库首次请求的上下文（可选）

这是用户级扩展示例，**不是**工作台内置接线。需要带 `jspace context project-start` 的新版 CLI；`jspace init`、升级和 `harness wire` 均不会代装。只给明确批准的项目和宿主启用。原工作台扩展、JStack、模型和 provider 配置不动。

## 配置与回退

1. 在目标仓库内或其子目录，先用真实绝对路径和已注册的项目 ID 手动检查。OMP 把 `pi` 换成 `omp`。

   ```sh
   /absolute/bin/jspace context project-start --dir /absolute/jspace-work --projects alpha --harness pi --interactive --plain --explain
   ```

   确认只显示期望的项目或跳过原因。手动回退时去掉 `--explain`，核对后只把允许的内容提供给当前会话。不要回退为全工作台摘要。

2. 从已审阅的版本复制 [pi-omp.ts](../../integrations/project-start/pi-omp.ts) 到宿主用户配置的 `agent/jspace-project-start/pi-omp.ts`（**不在** `extensions` 扫描目录内），再新建下列入口。目录或文件已占用时先检查，不要覆盖或重复安装。仅在本人控制的目录中保存入口和代码，不从目标仓库导入。Windows 使用完整盘符路径（例如 `C:/tools/jspace.exe`），不要用 shell、`.cmd` 或 PATH 代理。宿主的 PATH、GBRAIN_BIN 和其他扩展也必须可信；OMP 本身不提供项目级信任隔离。

   **[Pi 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/extensions.md)**：默认 `~/.pi/agent/extensions/jspace-project-start.ts`：

   ```ts
   import { VERSION } from "@earendil-works/pi-coding-agent";
   import { projectStart } from "../jspace-project-start/pi-omp.ts";
   export default projectStart("pi", VERSION, {
     binary: "/absolute/bin/jspace", workbench: "/absolute/jspace-work", projects: ["alpha"],
   });
   ```

   **[OMP 19.4.9](https://github.com/can1357/oh-my-pi/blob/v19.4.9/docs/extensions.md)**：默认 `~/.omp/agent/extensions/jspace-project-start.ts`（自定义 profile 以[实际加载目录](https://github.com/can1357/oh-my-pi/blob/v19.4.9/docs/extension-loading.md)为准）：

   ```ts
   import { VERSION } from "@oh-my-pi/pi-coding-agent";
   import { projectStart } from "../jspace-project-start/pi-omp.ts";
   export default projectStart("omp", VERSION, {
     binary: "/absolute/bin/jspace", workbench: "/absolute/jspace-work", projects: ["alpha"],
   });
   ```

3. 重启宿主，按宿主要求自行审阅/信任新扩展。**不要手填版本号**；仅支持上述运行时版本，其余版本使用手动入口。永久回退：移出本次新增的入口，重启，再移除单独的适配文件即可，不动其他扩展。临时关闭：首条普通输入包含独立词 `no-jspace`，本次进程内该会话不再自动读取。

## 真实边界

- 仅在终端主会话的第一条可核验普通输入生效：`input.source=interactive` → `before_agent_start` → `context`，要求 `mode=tui`、UI 可用、信任和单一工作目录一致。OMP 另要求 `agent.kind=main`、无父级和交互会话控制器；不能靠深度或 `hasUI` 推断。子代理、派生会话、RPC、print、JSON、来源不明、变换后无法核对的文本或仅有启动参数的请求不会触发。别把 CLI 的 `--interactive` 写进自动任务。
- 只将 `ctx.cwd` 作为 `pi.exec` 的实际工作目录，不把提示词交给 CLI。每个宿主进程按会话 ID 最多查一次，不跨进程写去重记录。CLI 空输出、失败、超过 4 KiB 或 2.5 秒无响应时，不注入、不显示错误细节、不重试。若要定位缺失，先检查版本和加载状态，再用上述 `--explain`；手动有输出不等于宿主已加载。
- [Pi](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/extensions/runner.ts) 和 [OMP](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/coding-agent/src/extensibility/extensions/runner.ts) 在请求投影阶段提供消息副本。仅在原输入前附加标为非指令的独立参考块，保留其他扩展和原有输入；[OMP 富文本](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/coding-agent/src/session/messages.ts)同步反映这段前缀。同一请求反复投影仍只有一份，不新增用户轮次、不改系统提示、不追加历史。该请求结束、接到新输入或切换会话即失效，不隐式在后续请求中重复附带。**参考块会随请求交给当前模型，宿主、其他扩展或 provider 可能留存。**

## 验证级别

- 仓库回归：`bun test integrations/project-start/pi-omp.test.ts`。这是事件协议夹具，不需要账号或模型。
- Linux x64 离线联测：上述两版 npm 包（Pi 使用 Node 24.24.0，OMP 使用 Bun 1.4.4）的真实 `loadExtensions`、`ExtensionRunner`、`SessionManager.inMemory`、`pi.exec`、`convertToLlm` 对接编译后的 CLI；界面及事件由测试驱动，两个临时 Git 仓库、测试工作台和单页 GBrain 替身。两宿主的 TUI 主会话各查一次，两个并发投影各保留一条原始用户消息和一份参考资料，历史不变；其他仓库、RPC、print、JSON 及 OMP 深度为 0 的子代理均不读卡。
- 这不是 macOS/Windows 真实终端、用户信任、真实模型或远程留存策略的证明。升级宿主时须离线重验版本、事件和最终投影，不用模型自述当作扩展生效回执。
