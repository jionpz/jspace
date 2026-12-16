# 存量资料迁入与批量回填（V9 续篇）

## 1. 先区分对象与只读边界

- 把**旧工作目录**收编为工作台 → `jspace-adopt`；尚未绑定 FileHub → `jspace-use`。
- 存量盘点与预览**全程只读**：绝不自动调用 `init`、写入 `.jspace/policy.json`、移动原件、拆散原生 bundle 或写 GBrain 记忆。
- **尚未入库但明确独立的新外部资料**：小规模确认归属后按 `jspace add` 主流程入库并补齐业务上下文；成片混杂历史优先走下方 `--backfill` 盘点与批次计划。
- **显式排除 / 敏感目录**（`.jspace/policy.json` `excluded_paths`、`--exclude-path <PATH>` 与系统受限目录 `secrets/`、`credentials/`）：扫描器在 `readdir` 前短路跳过，绝不遍历或读取内部文件名与内容，并在覆盖度中诚实标注 `excluded`。

## 2. 多源上下文恢复与一等公民路由

在 `jspace project filehub plan --backfill` 阶段，只依据已授权本地来源（工作台绑定、`owner/index.md`、ingest journal、原件属性/内容与既有 GBrain 页）恢复元数据：

- **证据诚实度**：明确区分 `user_stated` / `recorded_evidence` / `ai_inferred` / `unknown`；**严禁用文件 `mtime` 或入库日期冒充产出时间 `produced_at`**。证据不足时保持 `unknown` 或仅在原地补上下文/导航，绝不编造背景或强行搬运。
- **一等公民目录路由**：
  - **周期性按日日志序列与脚手架脚本目录**：优先路由为 `declare_support_path`（写入 owner `index.md` frontmatter `support_paths:`），**禁止逐文件建 GBrain 资产页**。
  - **嵌入式代码 / 脚本工程套件目录**：优先路由为 `register_bundle`（整包原位登记，保留目录结构与 manifest），不拆散内部文件。
  - **已登记但缺少业务摘要/元数据的资产**：优先生成 `enrich_context`，仅在 GBrain 与派生 `JSPACE:ASSET-NAV` 块中原地补齐摘要、用途与产出时间，**不移动物理原件**。

## 3. 从逐项审批到不可变范围一次授权

禁止无确认批量迁移或默认清理源件；对比旧版仅支持 `--item <id>` 逐条触发，新版继续支持逐项操作，同时支持对**不可变低风险子集**进行一次审查与授权：

1. **生成只读预览**（不写盘，默认仅看）：
   ```bash
   jspace project filehub plan --backfill --exclude-path PrivateVault --json
   ```
   预览明确区分「可一次性批准的低风险批次（`lowRiskItemIds`）」与「须人工隔离处理的高风险/歧义项（`isolatedItemIds`）」，逐项呈现源/目标路径、动作、证据来源、`policyRevision`、既有引用影响与排除路径。
2. **可选：注入人工标注并冻结不可变低风险范围**（仅在用户审查预览并明确授权后）：
   ```bash
   jspace project filehub plan --backfill --annotations ./backfill.json --exclude-path PrivateVault \
     --save --approve-low-risk --approved-by <operator> --json
   ```
   `--approve-low-risk` 仅将低风险确定性条目写入受 `planDigest` SHA-256 保护的不可变 `authorization` 范围（精确限定 `allowedOwners` / `allowedPaths` / `allowedActions`），**默认禁止 `--cleanup-source`、跨可见性移动、改写 `.jspace/policy.json`，也绝不将新发现文件纳入已批范围**。
3. **预览执行与备份预检**：
   ```bash
   jspace project filehub apply <plan-id> --dry-run --json
   jspace project filehub apply <plan-id> --backup-dir <exported-backup> --require-backup --json
   ```
   执行前校验导出备份完整性并显式披露 GBrain 是否包含在备份中；未传 `--backup-dir` 时明确披露备份未验证与 `UNVERIFIED_BOUNDARIES`。

## 4. 保守边界、局部隔离与回退策略

- **外部依赖保守保护（`UNVERIFIED_BOUNDARIES`）**：CLI **不能**自动扫描 CAD / EDA / 设计软件 / Office / OS 链接等非 Markdown 外部路径引用；对高外部引用风险文件（如 `.dwg`、`.step`、`.pcbdoc` 等）与原生 bundle 默认保留原位，未显式授权不迁移、不清理源件。
- **同内容不等于同语义**：哈希重复候选（`dedupe_reference`）与同源跨可见性候选一律隔离，禁止未经人工确认自动合并或删除。
- **单项隔离与断点续做**：批内前项更新 `index.md` 会顺延记录 `updatedIndexShas`，不会互相触发假 `indexSha256` 冲突；但任一项源变化、目标冲突或 GBrain 不可用仅隔离该项，其余无关安全项继续执行。清理旧路径前强制通过目标哈希、owner 索引 `current`/`history`、GBrain `Pointer`/`rel_path` 指针及 `revision` 与已知相对引用 4 项读回校验。
- **退出、重跑与单项回退**：可随时通过 `jspace project filehub apply <plan-id>` 幂等重跑，或用 `jspace project filehub apply --resume <OP_ID>` 续做中断条目。**CLI 不提供跨存储原子事务或整批自动回滚**；回退仅按单个操作号、经人工核准源/目标与读回证据后独立处理。

## 5. 公私边界

- 真实工作台盘点、原始文件名、业务背景、标注文件与试用观察只留在本机授权目录，不写入开发仓库、官方模板或公开 issue。
