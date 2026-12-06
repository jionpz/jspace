---
name: memory-recall
description: "读侧精准召回:用户问一句、找文件或核实某个数时,从 gbrain 指针和 filehub 原件返回有出处、可复检的答案。Use when 问一句/找那个文件/精准召回。Do NOT use for 资料入库(→asset-ingest)、会话写回(→memory-writeback)或周期归纳(→weekly-review)。"
triggers:
  - "找那个文件"
  - "查记忆"
  - "记忆里有没有"
  - "精准召回"
  - "recall"
  - "find the file"
---

# memory-recall — 精准召回（读侧）

将问题还原为「可复检的 gbrain 源页 + 本机 filehub 文件原件 + 显式可信度标签」。本 skill **纯只读**，绝不顺手修改记忆库或移动文件。

## 触发 / 非目标

- 用：找某个历史文件、核实某个项目/数字/决定依据、回答工作台历史现状问题。
- 不用：资料归位入库 → `asset-ingest`；会话写回 → `memory-writeback`；周期汇总 → `weekly-review`。

## 输入与前置

- 用户查询词或待核对的问题、所在工作台 `.jspace/hub.json`（用于解析本机 filehub 绝对根）。
- 按需先跑 `jspace brief` 或 `jspace status --json` 把握工作台聚焦上下文。

## 权威引用

- 本 skill 内：`references/discipline.md`（回源与不乱猜规则）、`references/memory-acceptance.md`（读侧验收清单）、`references/real-second-machine-protocol.md`（跨机降级协议）。
- 跨 skill：`../jspace-use/references/gbrain.md` §9（canonical vs derived/inactive 分类与现行链追踪）。

## 写集

- 无写入（Strictly Read-Only）。发现缺页、取代链断裂或索引失同步时只向用户报告并转交对应写侧。

## 输出

- 结论正文 + 权威出处列表（gbrain slug、revision / 更新时间、filehub 本机文件相对路径与关键页码/表段）。
- 若存在证据不足、命中仅来自 `atoms/*`/`extracts/*` 无法回源、或 `embed_skip`/filehub 离线降级，必须明确标注「不确定 + 缺什么证据」。

## 主流程

1. **多路检索定位**：结合 `gbrain query`、`gbrain search` 或按 `project/<id>/...` / `knowledge/` / `assets/` 遍历候选页。
2. **现行性判别**：对所有候选调用 `gbrain call get_page '{"slug":"...","include_content":true}'`（列表行不算正文证据）：
   - 忽略或追源 `atoms/*` / `extracts/*`（读取 `source_slug` 回溯源页）；
   - 遇到 `status:superseded` 时追踪 `get_backlinks` 与 `Supersedes` 声明直到找到现行页；
   - 默认过滤 `status:deprecated` / `status:archived` 与 `weekly` 周期投影页（除非用户明确询问历史版本）。
3. **打开原件核对（针对资产类问题）**：按 asset 页的 `rel_path` 经本机 `.jspace/local.json` 解析出 filehub 路径，打开实际文档/表格/代码原件核对具体数字或条款，绝不只复述摘要页。

## 完成证据

- 答案中每一处关键断言均可回溯至具体现行 slug 与本地原件；找不到直接诚实声明「不确定」。

## 失败与恢复

- `embedding` 不可用：显式提示关键词降级检索（命中率可能偏低），补充扩大关键词 / `list_pages` 扫库。
- `filehub` 绑定缺失或断链：仅返回已验证的 gbrain 摘要，并注明「原件本机路径未解析，关键数字尚未开文件核实」。

## 转交

- 需要补充/纠偏记忆 → `memory-writeback` | 需要归档/修复资产索引 → `asset-ingest` | 需要修指针或绑定 → `jspace-use`
