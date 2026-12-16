# asset-ingest — 归档与命名规范 (`filing`)

## 1. 目录职责

- `_inbox/`：待处理入口；点文件、契约常驻文档与含 `.skip-inbox-tidy` 标记的目录跳过且不搬动。
- `projects/<项目>/`：具体进行中的项目资产（须有 `index.md`）。
- `areas/<领域>/`：长期主题/跨周期资产（含 `areas/周报/`，须有 `index.md`）。
- `resources/<资源>/`：可复用资源的归属 owner（须有 `index.md`）；这是文件中心内的 owner 目录，不是工作台 resource registry。
- `archive/<年>/`：已明确归档的冷资料存放位置，不是新入库 owner。

新入库用 `jspace add <src> --to project:<id>`、`--to area:<id>` 或 `--to resource:<id>` 显式选择 owner kind。裸 `--to <id>` 仅在该 id 唯一对应一个 owner 时可用；若多个 kind 有同名 owner，先解决归属歧义再入库，因为 gbrain slug `assets/<owner>/...` 不包含 owner kind。资源 owner 对应 `resources/<id>/`，并须有 `index.md`。

## 2. 命名与组织原则

- 目录按「所属项目/领域 → 稳定工作流阶段」组织，**不按格式**建顶层目录；旧 `layout: flat | workstream | period` 字段仅作说明。
- 文件名推荐 `YYYY-MM-DD-语义名-vN.ext`（原生工程包保留内部结构与自身相对路径）。
- 若成套工程或资料集合需保持完整结构，整体走 bundle 入库：入口为包内常规文档，manifest 由 CLI 自动维护，禁止手工修改 `.jspace/bundles/*.json`；遇 symlink 或超过预算直接拒绝。

## 3. Owner `index.md` 与历史/引用块

- 当前资产登记于 `index.md` 主表（`| 文件 | 类型 | 日期 | gbrain slug |`）；支持型脚手架（不单独建 gbrain 页）可列在 `support_paths:`。
- `index.md` 可包含只读派生的 `<!-- JSPACE:ASSET-NAV:START -->…<!-- JSPACE:ASSET-NAV:END -->` 块，按业务事项展示可读标题、用途、产出/入库日期、来源与版本关系，供 Finder/Obsidian 直接浏览；权威业务语义仍唯一存于 GBrain 资产页。`jspace add`、`jspace project filehub refresh` 与 `jspace doctor --fix` 在 GBrain 可用时同步更新该块，GBrain 离线时保留已有导航原样不清空。
- 退场资产移入 `<!-- JSPACE:ASSET-HISTORY:START -->` 块并配 `status:superseded|deprecated|archived`；跨项目外部借鉴放入 `<!-- JSPACE:ASSET-REFERENCES:START -->`，不混入当前拥有表。
- 阻塞或 `sourcePolicy: retain` 的源件仍留 `_inbox/`，已提交项由 `jspace project inbox status` 标记 `archived/source_retained`（不可重入 `begin/block/retry`，待用户常规清理）。

## 4. 可选 FileHub policy

FileHub 可选在 `<filehub>/.jspace/policy.json` 声明治理约定。该文件归**本机绑定的 FileHub**所有；`jspace project filehub upgrade` 不会生成或覆盖它，文件缺失时继续走原有入库流程。损坏或不支持的配置会由 `jspace doctor` 报错，并拒绝新的 `jspace add`；使用不认识此策略的旧 CLI 前，应先升级 CLI，再向配置策略的根目录写入。

用户指定“本次放这里”只约束本次；`profile/filing-prefs` 等记忆仅可解释偏好，不创建规则、不覆盖已确认的政策。持久分类须单独确认适用范围、匹配条件和写入者，按下方反馈入口更新政策；普通归档不运行治理周期。

政策驱动分类与单资产多引用（`jspace add`）：
- 优先级：硬约束/授权 > 用户 `--target` / `--category` > `rules` 中已确认（`confirmed: true`）且同范围的最高优先级规则 > 已有概念/别名（`--candidate`）> owner 根目录。同级冲突、歧义、未批准子目录或 `defaults.governance: "paused"` 自动分类均会显式阻塞（退出码 1），不建空目录。
- `defaults.dedupe` 为 `"reference"` 时，同内容、同授权可见性（`authorization.owner_visibility`：`private` / `work` / `shared`）的跨 owner 复用会在目标 `index.md` 的 `ASSET-REFERENCES` 块登记引用，不复制原件；传 `--slug` 或 `--no-reuse` 可显式保留独立副本。
- 可用选项：`--category <NAME>`、`--topic <TOPIC>`（可重复）、`--candidate <NAME>`（可重复）、`--workstream <NAME>`（复用匹配概念或作事项标签）、`--no-reuse`。
- 稳定业务事项直接映射为 `.jspace/policy.json` 的 `concepts`（不另建平行政体分类层）：可用 `jspace project filehub concept list` 查现有概念，用 `jspace project filehub concept add --init-policy`（或 CAS）复用优先地引导新建；无 `policy.json` 时允许安全回退到 `owner_root` 并显式标出降级原因，缺失上下文只作为审计发现而不进入 GBrain 写失败 `pending` 队列。

下面是可复制的 JSON 样例。`scope` 固定为 `filehub`；概念命名在同一 `owner` 与 `parent_id` 下唯一，`label`/`aliases` 是人读标签，`segment` 是单独指定的一个物理目录名，标签不会自动变成目录段；`child_axis` 描述允许子概念按何种维度组织。`defaults.governance: manual` 表示由人工管理治理决策。`governance_writer` 只是逻辑 writer 声明，不代表 CLI 会鉴权该身份。

```json
{
  "schema_version": 1,
  "revision": 1,
  "scope": "filehub",
  "defaults": { "governance": "manual", "dedupe": "reference" },
  "authorization": { "governance_writer": "curator", "allow_new_subcategories": false },
  "exceptions": [],
  "concepts": [
    {
      "id": "research",
      "owner": "area:research",
      "label": "研究",
      "aliases": ["调研"],
      "purpose": "研究资料",
      "parent_id": null,
      "segment": "研究",
      "child_axis": "topic",
      "status": "active",
      "replacement_id": null
    }
  ],
  "rules": []
}
```

`owner` 使用 `project:<id>`、`area:<id>` 或 `resource:<id>`；子概念必须与父概念同 owner，并以 `parent_id` 引用父概念。`exceptions` 可记录 owner 或相对路径范围内的明确例外。配置只表达逻辑治理约定，不提供操作系统 ACL，也不解决多设备同时写入互斥；请由文件中心的实际管理者维护策略，并通过备份携带该文件。

## 周期自治治理与人工反馈（FH-05）

- `jspace project filehub govern --cadence <daily|weekly|monthly>` 复用工作台既有治理/cron 周期与 `#83` 每日审查预算（默认 FileHub 最多 3 题/日，且总问题数共享 `#83` 上限 `<= 5/日`）：
  - `daily`：刷新过时导航（零变动时零写入），有界巡检 `_inbox`/未入库文件；仅当显式开启 `--allow-auto-register` 时低风险补录未建索引资产，默认**不自动迁移存量**、不执行未授权删除或跨可见性移动。
  - `weekly`：有界结构与生命周期巡检（明确披露 `complete` / `partial` / `unknown` 覆盖度），单项歧义或异常隔离处理，不阻塞整批。
  - `monthly`：仅在已有多次人工决定或废弃概念引用等真实证据时生成政策复审候选；无证据不打扰。
- `jspace project filehub feedback --id <id> --decision <approve_once|persist_rule|defer|dismiss|keep_disputed>` 严格区分单次决定与长期规则：
  - `approve_once` / `defer` / `dismiss` / `keep_disputed` **不改动** `.jspace/policy.json`。
  - `persist_rule` 携带 `--expected-policy-rev` 与 `--writer` 用 CAS 校验权限（`authorization.governance_writer`）、`defaults.governance !== "paused"` 及规则冲突检查后写入 `.jspace/policy.json` 并递增 `revision`；理由与历史记录到 GBrain（仅作 `user_said` 说明页，不另建规则权威，不伪造 `user_confirmed`）。
  - 入口为 CLI 与已验证的工作台会话队列，不宣称未接线的 BOT 推送。
