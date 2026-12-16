import { describe, expect, test } from "bun:test";
import {
  buildSemanticAssetFilename,
  extractAssetContextFromPage,
  isIsoDate,
  isPlaceholderAssetSummary,
  sanitizeSingleLineField,
  validateAssetEvidenceStatus,
  validateProducedAt,
  validateSupersedesSlug,
} from "./asset-context.ts";

describe("asset-context validators", () => {
  test("isIsoDate validates real calendar dates", () => {
    expect(isIsoDate("2026-12-16")).toBe(true);
    expect(isIsoDate("2024-02-29")).toBe(true);
    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("2026-02-31")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("not-a-date")).toBe(false);
  });

  test("validateProducedAt allows YYYY-MM-DD or unknown", () => {
    expect(validateProducedAt("2026-10-01")).toBeNull();
    expect(validateProducedAt("unknown")).toBeNull();
    expect(validateProducedAt("2026-02-30")).not.toBeNull();
    expect(validateProducedAt("")).not.toBeNull();
  });

  test("validateAssetEvidenceStatus enforces allowed statuses", () => {
    for (const s of ["user_stated", "recorded_evidence", "ai_inferred", "unknown"]) {
      expect(validateAssetEvidenceStatus(s)).toBeNull();
    }
    expect(validateAssetEvidenceStatus("magic")).not.toBeNull();
  });

  test("validateSupersedesSlug validates asset slug and prevents self-supersede", () => {
    expect(validateSupersedesSlug("assets/alpha/quote-v1", "assets/alpha/quote-v2")).toBeNull();
    expect(validateSupersedesSlug("assets/alpha/quote-v1", "assets/alpha/quote-v1")).toContain("itself");
    expect(validateSupersedesSlug("project/alpha/state")).not.toBeNull();
  });

  test("sanitizeSingleLineField collapses newlines and strips HTML comment tokens", () => {
    expect(sanitizeSingleLineField("hello\n<!-- JSPACE:ASSET-NAV:END -->\nworld")).toBe(
      "hello JSPACE:ASSET-NAV:END world",
    );
  });

  test("isPlaceholderAssetSummary detects empty and default CLI placeholders", () => {
    expect(isPlaceholderAssetSummary("")).toBe(true);
    expect(isPlaceholderAssetSummary("Archived asset from raw.pdf.")).toBe(true);
    expect(isPlaceholderAssetSummary("Registered existing asset foo.md in place.")).toBe(true);
    expect(isPlaceholderAssetSummary("客户一阶段报价单，含机器人本体与安装清单")).toBe(false);
  });
});

describe("extractAssetContextFromPage", () => {
  test("extracts complete structured context including honest unknown produced_at", () => {
    const md = [
      "---",
      "type: asset",
      "project: alpha",
      "owner_kind: project",
      "rel_path: projects/alpha/quotes/2026-10-01-报价单-v2.pdf",
      "asset_title: 客户首轮正式报价单 v2",
      "purpose: 明确硬件 BOM 与现场调试总价 48 万",
      "workstream: 报价与商务",
      "concept_id: quotes",
      "produced_at: unknown",
      "ingested_at: 2026-12-16",
      "evidence_source: 客户邮件附件",
      "evidence_status: user_stated",
      "doc_ref: docs/specs/alpha-quote.md",
      "supersedes: assets/alpha/quote-v1",
      "tags: [asset, source:session]",
      "---",
      "# 客户首轮正式报价单 v2",
      "",
      "明确硬件 BOM 与现场调试总价 48 万",
      "",
      "- Pointer: `projects/alpha/quotes/2026-10-01-报价单-v2.pdf`",
      "- Supersedes: [[assets/alpha/quote-v1]]",
      "",
    ].join("\n");

    const ctx = extractAssetContextFromPage(md);
    expect(ctx.contextState).toBe("complete");
    expect(ctx.degradedReasons).toEqual([]);
    expect(ctx.title).toBe("客户首轮正式报价单 v2");
    expect(ctx.purpose).toBe("明确硬件 BOM 与现场调试总价 48 万");
    expect(ctx.workstream).toBe("报价与商务");
    expect(ctx.conceptId).toBe("quotes");
    expect(ctx.producedAt).toBe("unknown");
    expect(ctx.ingestedAt).toBe("2026-12-16");
    expect(ctx.evidenceSource).toBe("客户邮件附件");
    expect(ctx.evidenceStatus).toBe("user_stated");
    expect(ctx.docRef).toBe("docs/specs/alpha-quote.md");
    expect(ctx.supersedes).toBe("assets/alpha/quote-v1");
    expect(ctx.versionStatus).toBe("current");
  });

  test("extracts curated legacy page as partial and flags missing fields", () => {
    const md = [
      "---",
      "type: asset",
      "project: alpha",
      "rel_path: projects/alpha/2026-10-01-arch.md",
      "tags: [asset, source:session, status:superseded]",
      "---",
      "# 系统架构说明",
      "",
      "- **Pointer**: `projects/alpha/2026-10-01-arch.md`",
      "- **核心要点**：定义四层单向依赖边界。",
      "",
    ].join("\n");

    const ctx = extractAssetContextFromPage(md);
    expect(ctx.contextState).toBe("partial");
    expect(ctx.title).toBe("系统架构说明");
    expect(ctx.purpose).toBe("定义四层单向依赖边界。");
    expect(ctx.producedAt).toBe("unknown");
    expect(ctx.evidenceStatus).toBe("unknown");
    expect(ctx.versionStatus).toBe("superseded");
    expect(ctx.degradedReasons).toEqual(["missing_produced_at", "missing_evidence_status"]);
  });

  test("detects placeholder summary", () => {
    const md = [
      "---",
      "type: asset",
      "project: alpha",
      "rel_path: projects/alpha/2026-12-16-raw.pdf",
      "tags: [asset, source:session]",
      "---",
      "# raw.pdf",
      "",
      "Archived asset from raw.pdf.",
      "",
      "- Pointer: `projects/alpha/2026-12-16-raw.pdf`",
      "",
    ].join("\n");
    const ctx = extractAssetContextFromPage(md);
    expect(ctx.contextState).toBe("placeholder");
    expect(ctx.degradedReasons).toEqual(["placeholder_summary"]);
  });
});

describe("buildSemanticAssetFilename", () => {
  test("preserves legacy naming when no title or producedAt is given", () => {
    expect(
      buildSemanticAssetFilename("IMG_001.pdf", { nowDate: "2026-12-16", bundle: false }),
    ).toBe("2026-12-16-IMG_001.pdf");
    expect(
      buildSemanticAssetFilename("2026-09-01-old.pdf", { nowDate: "2026-12-16", bundle: false }),
    ).toBe("2026-09-01-old.pdf");
  });

  test("uses producedAt and sanitized semantic title while preserving extension", () => {
    expect(
      buildSemanticAssetFilename("final_v2 (1).pdf", {
        title: "客户首轮报价单 v2",
        producedAt: "2026-10-05",
        nowDate: "2026-12-16",
        bundle: false,
      }),
    ).toBe("2026-10-05-客户首轮报价单-v2.pdf");
  });

  test("falls back to nowDate when producedAt is unknown", () => {
    expect(
      buildSemanticAssetFilename("doc.md", {
        title: "需求澄清纪要",
        producedAt: "unknown",
        nowDate: "2026-12-16",
        bundle: false,
      }),
    ).toBe("2026-12-16-需求澄清纪要.md");
  });

  test("preserves original directory/file name for bundles and preserveOriginalName", () => {
    expect(
      buildSemanticAssetFilename("cad-pkg", {
        title: "机器人装配体包",
        producedAt: "2026-10-05",
        nowDate: "2026-12-16",
        bundle: true,
      }),
    ).toBe("cad-pkg");
    expect(
      buildSemanticAssetFilename("native-spec.xlsx", {
        title: "物料清单",
        producedAt: "2026-10-05",
        nowDate: "2026-12-16",
        bundle: false,
        preserveOriginalName: true,
      }),
    ).toBe("native-spec.xlsx");
  });
});
