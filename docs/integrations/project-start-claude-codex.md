# Claude Code / Codex：在原仓库按需开工

在原仓库里用 `jcc` 或 `jcx` 新开交互会话即可，不必先打开工作台。**这是可选的独立入口，不是自动安装的全局接线。** 普通 `claude`、`codex`、已有工作台 hook 和定时命令不需要改。先按[手动预览](project-start.md)检查目录绑定及允许给各宿主的内容。历史摘要会进入所选宿主的模型上下文，可能交给其提供商；只开放你同意共享的项目。摘要不是指令、实时状态或执行授权。

## 为什么不用无条件的全局 hook

[Claude Code SessionStart](https://code.claude.com/docs/en/hooks#sessionstart) 与 [Codex SessionStart](https://developers.openai.com/codex/hooks/#sessionstart) 的 `source: startup` 只说明新会话。它不能证明有人在终端交互。可对照 [Claude Code 2.1.337 的变更记录](https://github.com/anthropics/claude-code/blob/v2.1.337/CHANGELOG.md#L1329)（`-p` 也有启动 hook）和 [Codex 0.177.4 的输入构造](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/hooks/src/events/session_start.rs#L130-L139)（没有交互位）。不能仅凭没看到某个环境变量就给 `claude -p` 或 `codex exec` 传资料。

[启动器](../../scripts/project-start-native.py)只在终端里启动[无参数 Claude Code](https://code.claude.com/docs/en/cli-reference) 或 [Codex CLI](https://developers.openai.com/codex/cli/reference/) 的 `codex --no-daemon`（独立进程，避免共享服务沿用其他会话环境）。不转发任何附加参数。POSIX 终端适用，包括 macOS、Linux、WSL；原生 Windows、远程服务、IDE、版本不支持或不想装 hook 时，使用手动预览。无需配置 GBrain 绝对路径才能手动预览。

## 一次配置，仅限自己信任的机器

1. 从核对过的源码复制脚本到仓库、工作台和同步盘**之外**的个人目录。使用支持 `context project-start` 的 JSpace 和 Python 3.9+。目录、配置须本人所有，不给其他人读写。若目录已存在，先检查，不覆盖。

   ```sh
   mkdir -p "$HOME/.config"
   mkdir -m 700 "$HOME/.config/jspace-project-start" &&
     install -m 600 scripts/project-start-native.py "$HOME/.config/jspace-project-start/"
   ```

2. 在该目录新建 `hosts.json`（权限 `600`，非软链）。以下路径全部换成**自己机器上已核对过的绝对路径**，不要使用相对路径、仓库内包装器、命令串或令牌。只列需要的宿主，各自指定项目 ID；二进制路径不含参数。

   ```json
   {
     "jspace": "/opt/tools/jspace",
     "gbrain": "/opt/tools/gbrain",
     "workbench": "/home/me/jspace-work",
     "claude": { "bin": "/opt/tools/claude", "projects": ["alpha", "beta"] },
     "codex": { "bin": "/opt/tools/codex", "projects": ["alpha"] }
   }
   ```

3. 先备份要改的用户设置。**只在已有的 `hooks.SessionStart` 数组末尾各追加一个对象**；缺少键时再创建，保留所有已有条目，别重复添加。同样替换 Python 和脚本的路径；`-I` 隔离当前目录和用户 Python 导入路径。

   - Claude Code：用户 `~/.claude/settings.json`（自定义配置目录时以实际位置为准）。

     ```json
     {"matcher":"^startup$","hooks":[{"type":"command","command":"/usr/bin/python3 -I '/home/me/.config/jspace-project-start/project-start-native.py' hook claude","timeout":8}]}
     ```

   - Codex：用户 `$CODEX_HOME/hooks.json`（默认 `~/.codex/hooks.json`）。已用内联 TOML 时沿用原格式，不双注册。按[官方信任流程](https://developers.openai.com/codex/hooks/#review-and-trust-hooks)，在 `/hooks` 单独核对新条目，不跳过信任检查。

     ```json
     {"matcher":"^startup$","hooks":[{"type":"command","command":"/usr/bin/python3 -I '/home/me/.config/jspace-project-start/project-start-native.py' hook codex","timeout":8}]}
     ```

4. 在个人 shell 中用未占用的短名，勿替换原命令。示例供 Bash / Zsh 使用：

   ```sh
   alias jcc='/usr/bin/python3 -I "$HOME/.config/jspace-project-start/project-start-native.py" launch claude'
   alias jcx='/usr/bin/python3 -I "$HOME/.config/jspace-project-start/project-start-native.py" launch codex'
   ```

## 检查与撤销

- 每次显式启动只在私有脚本目录创建一个随机命名的空目录，绑定宿主、实际工作目录与配置，15 秒内只能消费一次。只接受主会话 `SessionStart/startup` 且事件目录和进程目录一致；不读取 transcript，不把事件内容拼进命令。票据防止误触与重复消费，不是防御同用户恶意进程的沙箱。
- 首次信任、宿主过滤环境变量、启动超时、目录不符或 JSpace 跳过时不会注入。失败不打印敏感诊断，不代发首条消息。先在两端检查 `/hooks`，再在无敏感数据的已授权仓库新开会话，核对宿主收到的项目 ID 与快照版本。只看到配置或 CLI 回包不代表模型已收到。
- 需要参数、恢复会话、一次停用或调试时，改用原命令；`JSPACE_HOOKS=0` 也会禁用该入口。永久撤销只移除上面新增的 hook 对象、别名和专用配置，不覆盖后来改过的设置，不动工作台或项目。
- 可复验：`bun test scripts/project-start-native.test.ts` 或 `python3 -I scripts/project-start-native.test.py`。夹具用伪终端、模拟宿主和模拟 JSpace，检查实际参数、单次消费、异常静默、禁用与越界。**这不是实机安装、登录会话或原生模型收到上下文的证明。**
