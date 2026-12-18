# 连接凭据服务
JSpace 只做入口，不接收、保存或回显 1Password 条目和值。没有现成且经过确认的连接时，不把 JSpace 路由成功说成登录或授权成功。

1. 确认是个人环境，并且用户指定 1Password。不要把公司任务、账号或凭据带到个人后端，也不因能力不可用改用另一条路。
2. 查一条固定路由：`jspace secret route 1password manage`（在应用管理条目）、`jspace secret route 1password browser`（支持的浏览器代填）或 `jspace secret route 1password task`（编码宿主或自动化的官方集成）。不把秘密、真实库条目、密码或 token 当参数。
3. 如果当前宿主已有可验证的、用户授权的官方 1Password skill 或集成，只为所需动作转交。不自行调用通用 shell 去读取或显示凭据，不读取挂载的环境文件，不给整个 Agent 注入密钥。连接、选条目、批准或解锁由用户在官方界面完成。若集成缺失、不可判定或没有满足边界的能力，给出上一步的官方入口，停在未连接；不要自行安装、改配置或枚举密码库。
4. 完成只按原工具的确认结果说明。聊天、FileHub、GBrain、运行日志均不记录凭据值或具体密码库路径。

## 本地模式（macOS）

只有确认当前环境允许使用 macOS 钥匙串，才选本地模式。不存在从 1Password 到本地的自动回退；Windows/Linux 目前不执行本地写入。JSpace 只登记非敏感项目别名和结果状态，值由系统的交互提示接收和保存。没有显示明文、通用命令注入或无头执行入口。

- 用 `jspace secret local list <project>` 看本机别名登记；`saved` 表示上次操作得到了系统确认，不表示凭据仍有效或已经给任何 Agent 授权。
- 添加、替换、删除由用户在本机交互终端明确执行：`jspace secret local add <project> <alias> --apply`、`jspace secret local rotate <project> <alias> --apply`、`jspace secret local remove <project> <alias> --apply`。项目、别名只用非敏感标识；绝不把值放入命令行、聊天或工作台。删除前核定精确别名；如需让旧令牌真正失效，还要在签发服务吊销它。
- 若系统未确认，别名显示 `pending`；在钥匙串访问中查看对应的 JSpace 项目/别名，或明确重试替换。不自动重试，不接管用户已有的其他钥匙串条目。
- 本地别名登记不进版本库或普通备份；恢复工作台后需重新登记。能操作同一系统账号的任意程序不是隔离的执行者，不能把终端确认、工作台别名或提示词当成防御这类权限的安全边界；Agent 仅能协助解释入口或列出用户指定项目的元数据，不替用户输入或维护值。
