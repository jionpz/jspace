# Golden run — asset-ingest 单文件入库(`ingest run` 单命令管道 + cleanup-pending 收尾)

> 端到端范例:一份虚构 xlsx 从 inbox 到可召回。**命令 + 预期输出示意 + 断言**。中等模型照此改参即可。
> 场景为**虚构占位**(项目 `acme`、金额为示意值),不引用任何真实资料;真实入库时按 `references/filing.md` 归属/命名。gbrain 输出为**示意**(格式真实,具体值随语料)。

## 场景

`_inbox/` 有 `供应商报价明细.xlsx`(3 sheet,含单价)。归入项目 `acme`,深度抽取关键数字。

## 逐步

### 1. 识别 + 查重
```bash
gbrain call get_page '{"slug":"assets/acme/供应商报价明细","include_content":true}'
```
预期(未建页):
```
{"error":{"code":"page_not_found"}}
```
→ `page_not_found` 才继续；已存在同内容 → 报告并跳过；不同内容且无新版依据 → conflict。

### 2.(可选深入)深度抽取
对 staged/归位后目标（或先对待入库文档只读抽取）生成伴生 `.extract.md`：
```bash
python3 .jspace/skills/asset-ingest/scripts/extract.py \
  _inbox/供应商报价明细.xlsx \
  --out projects/acme/2026-08-03-供应商报价明细.extract.md
```
预期:伴生 `.extract.md`(xlsx 走零依赖 office-extract 回退:各 sheet 单元格引用 + 值,全空高空行被幻影行过滤;有 markitdown 则走增强路径)。→ 策展关键数字入页(步骤 3),全量留伴生文件。细则 `references/deep-extract.md`。

### 3. 编写资产指针页并一键入库 (`jspace ingest run`)
写 `page.md` 正文（模板见 `references/gbrain-write.md`；`source_sha256` 可省略，由 `ingest run` 自动写入）：
```markdown
---
type: spreadsheet-summary
source: claude
project: acme
owner_kind: project
tags: [asset, 报价, source:session]
rel_path: projects/acme/2026-08-03-供应商报价明细-v1.xlsx
---
# 供应商报价明细

**Source:** ~/filehub/projects/acme/2026-08-03-供应商报价明细-v1.xlsx
**Format:** excel
**Created:** 2026-08-03

## Summary
acme 项目供应商报价,3 张表,含单价与报价项。

## Key Facts
- 示例单价 12800 元/台 [Source: 报价单 sheet, 2026-08-03]

## Pointer
~/filehub/projects/acme/2026-08-03-供应商报价明细-v1.xlsx
抽取: projects/acme/2026-08-03-供应商报价明细.extract.md
```
```bash
jspace ingest run _inbox/供应商报价明细.xlsx \
  --target projects/acme/2026-08-03-供应商报价明细-v1.xlsx \
  --slug assets/acme/供应商报价明细 \
  --owner-kind project --owner-id acme \
  --index-line "| projects/acme/2026-08-03-供应商报价明细-v1.xlsx | sheet | 2026-08-03 | assets/acme/供应商报价明细 |" \
  --page-file page.md \
  --origin inferred
```
预期:
```
jspace: ok: ingest <journal-id> -> committed (source removed)
```
**gbrain 锁冲突 / 超时** → CLI 短重试耗尽后自动暂存 pending envelope（journal 停在 `staged`，返回 exit 1，`_inbox/` 原件保留）；锁空闲后直接重跑同一条 `jspace ingest run` 命令即可自动排空 pending 并完成 `index.md` 登记与提交。
断言:`_inbox/供应商报价明细.xlsx` **已移除**;`projects/acme/index.md` 已含精确登记行;`ingest list` 中该 journal 为 `committed`。

### 4. 召回自检(必做)
```bash
gbrain query "acme 供应商 单价"
```
预期 top-1:
```
1. assets/acme/供应商报价明细  (score …)
```
断言:top-1 == 目标页;`grep 12800 <extract 或本体>` ≥1。

## cleanup-pending 收尾(最易错路径)

若步骤 5 `--complete` 时 source 删除未证明完成(unlink 失败/中断):
```bash
jspace ingest list
# 显示: <journal-id>  failed/cleanup-pending
jspace ingest advance <journal-id> --complete    # 同一命令幂等收尾
```
- source 仍在 → 重试删除;已删除 → 直接收敛 committed。
- **不要** `--fail` / `--rollback`(会拒绝)。这不是普通失败,是收尾入口。

## 断言清单(照此判"做完没")
- [ ] `jspace ingest list` 无该 id 的 in-progress(committed 或已 fail)
- [ ] `gbrain call get_page '{"slug":"assets/acme/供应商报价明细","include_content":true}'` 页在，frontmatter project/owner_kind/tags/rel_path/source_sha256 齐，且 source_sha256（64 位小写 hex，不带尖括号/注释）等于 journal targetHash
- [ ] `gbrain query "<关键数字措辞>"` top-1 == 目标页
- [ ] `_inbox/` 该文件已移除(committed 后)
