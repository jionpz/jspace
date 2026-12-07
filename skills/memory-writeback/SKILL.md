---
name: memory-writeback
description: "会话结束或阶段收口时,把持久事实分类写入 gbrain:状态卡 CAS 覆盖,决策/经验/知识追加,并在写后读回验证。Use when 收工/写回记忆/记一下本次进展。Do NOT use for 文件本体归位(→asset-ingest)、用户问句召回(→memory-recall)或周期归纳(→weekly-review)。"
triggers:
  - "收工"
  - "写回记忆"
  - "记一下本次进展"
  - "end of work"
  - "session end"
  - "writeback"
---

# memory-writeback — 会话事实写回

在会话收口或重要节点处，把真正值得跨会话保留的持久事实沉淀进 gbrain，让下次启动零成本接续。只写经得起复检的事实、决策与教训；没有持久变化则静默结束。

## 触发 / 非目标

- 用：收工、milestone 完成、核心方案拍板、踩坑教训提炼、或用户明确纠正了文件归位偏好。
- 不用：搬动/入库文件本体 → `asset-ingest`；只读问题 → `memory-recall`；每周定期巩固/周报 → `weekly-review`；代码仓库内的详尽 task/issue → 留给项目自己的任务载体。

## 输入与前置

- 本次会话产生的持久变动：项目最新状态、拍板理由、防重踩教训、跨项目可复用方法、或归位偏好。
- 默认使用会话 provenance tag：`source:session`（仅无头定时任务使用 `source:cron`）。

## 权威引用

- 本 skill 内：`references/writeback.md`（状态卡三段模板、决策/教训/知识/偏好页格式与 CAS 规则）。
- 跨 skill：`../jspace-use/references/gbrain.md` §3–7（页 envelope、唯一来源 tag、CAS 与 `pending` 暂存规范）。

## 写集

- `project/<id>/state`（CAS 覆写最新四段认知卡：`## 这个项目是什么·解决什么` / `## 现在到哪了` / `## 下一步` / `## 执行层`）
- `project/<id>/decisions/<slug>`、`project/<id>/lessons/<slug>`、`records/project/<id>/<slug>`、`knowledge/<domain>/<slug>`、`profile/<topic>`（均为 append-only 新页；纠错发新页 + `Supersedes: [[old]]` + 旧页 CAS 退场；并发任务隔离检查点可用 `--task <id>` 写入 `records/project/<id>/checkpoint-<task>`）。

## 输出

- 写入/更新的每个页 slug、operation (`create|replace`)、读回确认后的 `revision` 与 `tags`。

## 主流程

1. **筛选与分类**：剔除一次性过程输出与废话，只保留跨会话仍有价值的变更，并判定对应 namespace（现状 → state；拍板 → decision；踩坑 → lesson；归位偏好 → `profile/filing-prefs`；通识方法 → knowledge）。
2. **执行写入（优先使用 `jspace remember` CLI 或结构化 `put_page`）**：
   ```bash
   jspace remember <state|decision|lesson|record|knowledge|profile> --body "<正文或 @file.md>" [--project <id>] [--task <task-id>] [--epistemic verified|decision|recommendation|assumption|hypothesis] [--rationale "..."] [--evidence "..."] [--supersedes <old-slug>]
   ```
   - 若直接调用 `gbrain call put_page` 覆写 `state` 或旧页状态，务必先 `get_page(include_content:true)` 取最新正文与 `expected_revision`，在保留历史链路的基础上合成新正文，绝不盲覆或传无效 `source_id`。
   - 为每页附加 `project`、`source: <harness>` 与唯一来源 tag `source:session`（若合并保留了 `source:cron` 须用 `remove_tag` 清理）。
3. **写后读回验证**：`jspace remember` 自动执行 `get_page` 读回校验并在 `--supersedes` 时联动旧页加 `status:superseded`；若手工调用 `put_page`，同样必跑 `get_page(include_content:true)` 核对 revision 与关键字段一致。

## 完成证据

- 每个声称写回的页都有真实 revision 读回记录；仅 `pending stage`、提醒触发或 agent 口头总结不算写回完成。

## 失败与恢复

- gbrain 临时锁冲突/超时：`jspace remember` 会自动暂存到工作台 pending 队列，事后通过 `jspace doctor --fix` 幂等提交。
- 响应丢失：先查 `gbrain call get_write_request` 确认回执状态，再读页核对，不换新 `request_id` 盲目重发。

## 转交

- 需要把产出的文件归位 filehub → `asset-ingest` | 仅需查看记忆 → `memory-recall` | 周期归纳整理 → `weekly-review`
