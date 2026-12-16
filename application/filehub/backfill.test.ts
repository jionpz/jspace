import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_NAV_END, ASSET_NAV_START, parseOwnerIndex } from "./index-parse.ts";
import {
  authorizeFilehubPlan,
  buildFilehubBackfillPlan,
  classifyUnindexedDirectory,
  hasExternalDependencyRisk,
  renderFilehubBackfillPreview,
  summarizeFilehubBatchOutcome,
} from "./backfill.ts";
import { filehubCheck } from "./check.ts";
import { applyFilehubPlan } from "./migrate.ts";
import { saveFilehubPlan } from "./plan.ts";
import { initWorkbench } from "../workspace/init.ts";
import { filehubInit } from "../registry/filehub.ts";
import { projectAdd } from "../registry/project.ts";
import { devRoot, filehubReadme, isCompiled, materializeTree } from "../../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { resolvePath } from "../../cli/paths.ts";
import type { GbrainDeps, GbrainPage, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { decodeFilehubGovernancePlan } from "../../core/contracts/filehub-plan.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";

let root: string;
let wb: string;
let fh: string;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function makeFakeGbrain(initial: Record<string, { content: string; tags?: string[] }> = {}) {
  const pages = new Map<string, GbrainPage>();
  let putCount = 0;
  let rev = 0;
  let transientFailSlug: string | null = null;

  for (const [slug, v] of Object.entries(initial)) {
    rev++;
    pages.set(slug, {
      slug,
      title: slug,
      content: v.content,
      contentHash: sha(v.content),
      tags: v.tags ?? parseMarkdown(v.content).tags,
      revision: `rev-${rev}`,
      updatedAt: "2026-12-10T00:00:00Z",
    });
  }

  const deps: GbrainDeps = {
    async getPage(slug): Promise<GbrainPageResult> {
      const p = pages.get(slug);
      return p ? { ok: true, page: { ...p, tags: [...p.tags] } } : { ok: false, code: "not_found", message: "missing" };
    },
    async listPages() {
      return {
        ok: true,
        rows: [...pages.values()].map((p) => ({ slug: p.slug, updatedAt: p.updatedAt ?? "2026-12-10T00:00:00Z" })),
      };
    },
    async putPage(args) {
      putCount++;
      if (transientFailSlug && args.slug === transientFailSlug) {
        return { ok: false, code: "timeout", message: "simulated transient gbrain timeout" };
      }
      const existing = pages.get(args.slug);
      if (args.expectedRevision !== undefined && (!existing || existing.revision !== args.expectedRevision)) {
        return { ok: false, code: "revision_conflict", message: `expected ${args.expectedRevision}, got ${existing?.revision ?? "none"}` };
      }
      rev++;
      const page: GbrainPage = {
        slug: args.slug,
        title: args.slug,
        content: args.content,
        contentHash: sha(args.content),
        tags: parseMarkdown(args.content).tags,
        revision: `rev-${rev}`,
        updatedAt: "2026-12-16T00:00:00Z",
      };
      pages.set(args.slug, page);
      return { ok: true, requestId: args.requestId ?? "req", state: "committed", revision: page.revision };
    },
    async getWriteRequest() {
      return { ok: false, code: "not_found", message: "not_found" };
    },
    async getBacklinks() {
      return { ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } };
    },
  };

  return {
    deps,
    pages,
    get putCount() {
      return putCount;
    },
    setTransientFailSlug(slug: string | null) {
      transientFailSlug = slug;
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-fh-backfill-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  initWorkbench(wb, false, { resolvePath, expandTilde: (p) => p, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
  filehubInit(fh, true, "files", { resolvePath, expandTilde: (p) => p, filehubReadme, devRoot, wbRoot: wb }, false);
  projectAdd(wb, "alpha", undefined, undefined, false);
  projectAdd(wb, "secret", undefined, undefined, false);
  mkdirSync(join(fh, "projects", "alpha"), { recursive: true });
  mkdirSync(join(fh, "projects", "secret"), { recursive: true });
  mkdirSync(join(fh, "areas", "ops"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("directory classifier and external dependency detector distinguish logs, toolkits, scaffolding, and CAD links", () => {
  expect(
    classifyUnindexedDirectory("areas/ops/daily-logs", [
      "areas/ops/daily-logs/2026-12-01.md",
      "areas/ops/daily-logs/2026-12-02.md",
      "areas/ops/daily-logs/2026-12-03.md",
    ]),
  ).toBe("periodic_logs");

  expect(
    classifyUnindexedDirectory("projects/alpha/toolkit", [
      "projects/alpha/toolkit/README.md",
      "projects/alpha/toolkit/run.sh",
      "projects/alpha/toolkit/helper.py",
    ]),
  ).toBe("code_bundle");

  expect(
    classifyUnindexedDirectory("projects/alpha/scripts", [
      "projects/alpha/scripts/deploy.sh",
      "projects/alpha/scripts/check.py",
    ]),
  ).toBe("scaffolding");

  expect(hasExternalDependencyRisk("projects/alpha/mech-assembly.dwg")).toContain(".dwg");
  expect(hasExternalDependencyRisk("projects/alpha/spec.pdf")).toBeNull();
});

test("FH-C03 end-to-end mixed history: read-only recovery -> preview -> scoped approval -> partial isolation -> resume -> idempotent check", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual", dedupe: "reference" },
      authorization: {
        governance_writer: "jionpz",
        allow_new_subcategories: false,
        owner_visibility: {
          "project:alpha": "work",
          "project:secret": "private",
          "area:ops": "shared",
        },
      },
      exceptions: [],
      excluded_paths: [{ path: "PrivateVault", reason: "Personal confidential vault", sensitive: true }],
      concepts: [
        { id: "quotes", owner: "project:alpha", label: "Quotes", aliases: [], purpose: "Quotes", parent_id: null, segment: "quotes", child_axis: null, status: "active", replacement_id: null },
      ],
    }),
  );

  // 1. Registered legacy assets: kickoff (no annotation -> needsManualContext; mtime must NOT become producedAt!) + spec (enrichable) + dup-a/dup-b
  const kickoffAbs = join(fh, "projects", "alpha", "2026-09-01-kickoff.pdf");
  writeFileSync(kickoffAbs, "kickoff-bytes");
  utimesSync(kickoffAbs, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
  writeFileSync(join(fh, "projects", "alpha", "2026-09-15-spec.pdf"), "spec-bytes");
  writeFileSync(join(fh, "projects", "alpha", "dup-a.txt"), "identical-bytes-different-context");
  writeFileSync(join(fh, "projects", "alpha", "dup-b.txt"), "identical-bytes-different-context");
  writeFileSync(join(fh, "projects", "alpha", "cross-doc.md"), "alpha-doc");
  writeFileSync(
    join(fh, "projects", "alpha", "index.md"),
    [
      "# Alpha",
      "| 2026-09-01-kickoff.pdf | document | 2026-12-10 | `assets/alpha/kickoff` |",
      "| 2026-09-15-spec.pdf | document | 2026-12-10 | `assets/alpha/spec` |",
      "| dup-a.txt | document | 2026-12-10 | `assets/alpha/dup-a` |",
      "| dup-b.txt | document | 2026-12-10 | `assets/alpha/dup-b` |",
      "| cross-doc.md | document | 2026-12-10 | `assets/alpha/cross-doc` |",
      "",
    ].join("\n"),
  );
  writeFileSync(join(fh, "projects", "secret", "index.md"), "# Secret\n");

  // 2. Unindexed periodic dated logs under areas/ops/daily-logs (5 files -> MUST collapse into 1 declare_support_path, 0 GBrain pages!)
  mkdirSync(join(fh, "areas", "ops", "daily-logs"), { recursive: true });
  for (let d = 1; d <= 5; d++) {
    writeFileSync(join(fh, "areas", "ops", "daily-logs", `2026-12-0${d}.md`), `day ${d} log`);
  }
  writeFileSync(join(fh, "areas", "ops", "index.md"), "# Ops\n");

  // 3. Unindexed embedded code/script suite (3 files -> 1 register_bundle, NOT split!)
  mkdirSync(join(fh, "projects", "alpha", "toolkit"), { recursive: true });
  writeFileSync(join(fh, "projects", "alpha", "toolkit", "README.md"), "# Toolkit\n");
  writeFileSync(join(fh, "projects", "alpha", "toolkit", "run.sh"), "#!/bin/sh\necho ok\n");
  writeFileSync(join(fh, "projects", "alpha", "toolkit", "lib.py"), "def ok(): return True\n");

  // 4. Unindexed owner-root single files: annotated, tampered-to-be, unannotated, CAD conservative, sibling versions
  writeFileSync(join(fh, "projects", "alpha", "new-contract.pdf"), "contract-before-tamper");
  writeFileSync(join(fh, "projects", "alpha", "mystery.bin"), "unknown-binary");
  writeFileSync(join(fh, "projects", "alpha", "board.dwg"), "cad-binary");
  writeFileSync(join(fh, "projects", "alpha", "quote-v1.pdf"), "quote-1");
  writeFileSync(join(fh, "projects", "alpha", "quote-v2.pdf"), "quote-2");

  // 5. Top-level loose file, empty dir, and excluded sensitive dir with canary
  writeFileSync(join(fh, "top-stray.txt"), "top");
  mkdirSync(join(fh, "EmptyTopDir"), { recursive: true });
  mkdirSync(join(fh, "PrivateVault", "deep"), { recursive: true });
  writeFileSync(join(fh, "PrivateVault", "deep", "canary-secret.txt"), "confidential");

  const gb = makeFakeGbrain({
    "assets/alpha/kickoff": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/2026-09-01-kickoff.pdf\nsource_sha256: ${sha("kickoff-bytes")}\ntags: [asset, source:session]\n---\n# kickoff\n\nArchived asset from alpha.\n`,
    },
    "assets/alpha/spec": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/2026-09-15-spec.pdf\nsource_sha256: ${sha("spec-bytes")}\ntags: [asset, source:session]\n---\n# spec\n\nArchived asset from alpha.\n\n- Pointer: \`projects/alpha/2026-09-15-spec.pdf\`\n`,
    },
    "assets/alpha/dup-a": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/dup-a.txt\nsource_sha256: ${sha("identical-bytes-different-context")}\ntags: [asset, source:session]\n---\n`,
    },
    "assets/alpha/dup-b": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/dup-b.txt\nsource_sha256: ${sha("identical-bytes-different-context")}\ntags: [asset, source:session]\n---\n`,
    },
    "assets/alpha/cross-doc": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/cross-doc.md\nsource_sha256: ${sha("alpha-doc")}\ntags: [asset, source:session]\n---\n`,
    },
  });

  const policyBefore = readFileSync(join(fh, ".jspace", "policy.json"), "utf-8");

  const report = await buildFilehubBackfillPlan(
    gb.deps,
    {
      root: fh,
      projects: [
        { id: "alpha", asset_rel_path: "projects/alpha", status: "active" },
        { id: "secret", asset_rel_path: "projects/secret", status: "active" },
      ],
    },
    {
      wbRoot: wb,
      annotations: [
        {
          sourcePath: "projects/alpha/2026-09-15-spec.pdf",
          context: {
            title: "Alpha Architecture Spec",
            purpose: "Core hardware & software architecture specification",
            workstream: "quotes",
            producedAt: "2026-09-15",
            evidenceSource: "Kickoff review deck",
            evidenceStatus: "user_stated",
          },
        },
        {
          sourcePath: "projects/alpha/new-contract.pdf",
          context: {
            title: "Master Supply Contract",
            purpose: "Signed supplier agreement",
            producedAt: "2026-10-01",
            evidenceStatus: "recorded_evidence",
          },
        },
        {
          sourcePath: "projects/alpha/cross-doc.md",
          action: "relocate_asset",
          targetPath: "projects/secret/cross-doc.md",
          context: {
            purpose: "Cross visibility move test",
            producedAt: "2026-10-02",
            evidenceStatus: "user_stated",
          },
        },
      ],
    },
  );

  // Strictly read-only: zero GBrain writes, policy unchanged, files unmoved
  expect(gb.putCount).toBe(0);
  expect(readFileSync(join(fh, ".jspace", "policy.json"), "utf-8")).toBe(policyBefore);
  expect(decodeFilehubGovernancePlan(report.plan).ok).toBe(true);

  // Excluded sensitive vault never traversed
  expect(report.excludedPaths.some((e) => e.path === "PrivateVault" && e.coverage === "excluded")).toBe(true);
  expect(JSON.stringify(report)).not.toContain("canary-secret.txt");

  // Unannotated legacy asset keeps producedAt != mtime and != ingest date (stays in needsManualContext!)
  const kickoffNeed = report.needsManualContext.find((n) => n.slug === "assets/alpha/kickoff");
  expect(kickoffNeed).toBeDefined();
  expect(kickoffNeed?.ingestedAt).toBe("2026-12-10");
  expect(kickoffNeed?.degradedReasons).toContain("placeholder_summary");

  // First-class routing assertions
  const dailyLogItems = report.plan.items.filter((i) => i.sourcePath === "areas/ops/daily-logs");
  expect(dailyLogItems).toHaveLength(1);
  expect(dailyLogItems[0]?.action).toBe("declare_support_path");
  expect(report.plan.items.some((i) => i.sourcePath.startsWith("areas/ops/daily-logs/2026-12-"))).toBe(false);

  const toolkitItem = report.plan.items.find((i) => i.sourcePath === "projects/alpha/toolkit")!;
  expect(toolkitItem.action).toBe("register_bundle");
  expect(report.lowRiskItemIds).toContain(toolkitItem.id);
  expect(report.lowRiskItemIds).toContain(dailyLogItems[0]!.id);

  const enrichSpecItem = report.plan.items.find((i) => i.action === "enrich_context" && i.sourcePath === "projects/alpha/2026-09-15-spec.pdf")!;
  expect(report.lowRiskItemIds).toContain(enrichSpecItem.id);

  // High-risk/ambiguous items strictly isolated out of lowRiskItemIds
  const crossVisItem = report.plan.items.find((i) => i.sourcePath === "projects/alpha/cross-doc.md")!;
  expect(crossVisItem.risk).toBe("high");
  expect(report.isolatedItemIds).toContain(crossVisItem.id);
  const mysteryItem = report.plan.items.find((i) => i.sourcePath === "projects/alpha/mystery.bin")!;
  expect(report.isolatedItemIds).toContain(mysteryItem.id);
  const dwgItem = report.plan.items.find((i) => i.sourcePath === "projects/alpha/board.dwg")!;
  expect(report.isolatedItemIds).toContain(dwgItem.id);
  expect(report.externalDependencyWarnings.some((w) => w.path === "projects/alpha/board.dwg")).toBe(true);
  const v1Item = report.plan.items.find((i) => i.sourcePath === "projects/alpha/quote-v1.pdf")!;
  expect(v1Item.evidence.join(" ")).toContain("sibling versions detected");
  const dupItem = report.plan.items.find((i) => i.action === "dedupe_reference")!;
  expect(report.isolatedItemIds).toContain(dupItem.id);

  // Preview output discloses all sections cleanly
  const preview = renderFilehubBackfillPreview(report).lines.join("\n");
  expect(preview).toContain("Low-risk batch candidates");
  expect(preview).toContain("Isolated items");
  expect(preview).toContain("Excluded paths (zero content read)");
  expect(preview).not.toContain("canary-secret.txt");

  // Authorize ONLY low-risk batch once
  const authorizedPlan = authorizeFilehubPlan(report.plan, {
    itemIds: report.lowRiskItemIds,
    approvedBy: "jionpz",
  });
  saveFilehubPlan(wb, authorizedPlan);

  // Refuse --cleanup-source against scoped plan
  const deniedCleanup = await applyFilehubPlan(wb, authorizedPlan.planId, gb.deps, { cleanupSource: true });
  expect(deniedCleanup.results.every((r) => r.outcome === "conflict" && r.message.includes("--cleanup-source"))).toBe(true);

  // Inject source tamper on new-contract.pdf + transient timeout on assets/alpha/spec -> bundle & daily logs MUST STILL commit cleanly!
  writeFileSync(join(fh, "projects", "alpha", "new-contract.pdf"), "tampered-after-plan");
  gb.setTransientFailSlug("assets/alpha/spec");

  const run1 = await applyFilehubPlan(wb, authorizedPlan.planId, gb.deps);
  expect(run1.outcome).toBe("partial");
  const rMap1 = new Map(run1.results.map((r) => [r.itemId, r]));
  expect(rMap1.get(dailyLogItems[0]!.id)?.outcome).toBe("committed");
  expect(rMap1.get(toolkitItem.id)?.outcome).toBe("committed");
  expect(rMap1.get(enrichSpecItem.id)?.outcome).toBe("partial");
  expect(rMap1.get(report.plan.items.find((i) => i.sourcePath === "projects/alpha/new-contract.pdf")!.id)?.outcome).toBe("conflict");

  // Zero GBrain log pages created for the 5 periodic daily logs!
  expect([...gb.pages.keys()].some((k) => k.includes("daily-logs") || k.includes("2026-12-0"))).toBe(false);

  // Recover GBrain timeout and re-run idempotently: spec enriches; bundle/support_paths replay without side effects.
  gb.setTransientFailSlug(null);
  const run2 = await applyFilehubPlan(wb, authorizedPlan.planId, gb.deps);
  const rMap2 = new Map(run2.results.map((r) => [r.itemId, r]));
  expect(rMap2.get(enrichSpecItem.id)?.outcome).toBe("committed");
  expect(rMap2.get(toolkitItem.id)?.message).toContain("already committed");
  expect(rMap2.get(dailyLogItems[0]!.id)?.message).toContain("already committed");

  // Restricted batch updates the authoritative page without building an owner-wide projection.
  expect(existsSync(join(fh, "projects", "alpha", "2026-09-15-spec.pdf"))).toBe(true);
  const specPage = parseMarkdown(gb.pages.get("assets/alpha/spec")!.content);
  expect(specPage.fields.purpose).toBe("Core hardware & software architecture specification");
  expect(specPage.fields.produced_at).toBe("2026-09-15");
  expect(specPage.fields.evidence_status).toBe("user_stated");
  const alphaIdxText = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(alphaIdxText).not.toContain(ASSET_NAV_START);
  expect(parseOwnerIndex(readFileSync(join(fh, "areas", "ops", "index.md"), "utf-8")).supportPaths).toEqual(["daily-logs"]);

  // Full post-backfill audit check
  const postAudit = await filehubCheck(gb.deps, {
    root: fh,
    projects: [
      { id: "alpha", asset_rel_path: "projects/alpha", status: "active" },
      { id: "secret", asset_rel_path: "projects/secret", status: "active" },
    ],
  });
  expect(postAudit.coverage.files.verified_bundles).toBe(1);
  expect(postAudit.coverage.files.inventory?.support_path_files).toBe(5);
  expect(postAudit.findings.some((f) => f.path?.startsWith("areas/ops/daily-logs"))).toBe(false);
  expect(postAudit.findings.some((f) => f.path?.startsWith("projects/alpha/toolkit"))).toBe(false);
  expect(postAudit.findings.some((f) => f.code === "asset.reference_broken")).toBe(false);

  // Full denominator status distribution summary
  const summary = summarizeFilehubBatchOutcome(report, run2);
  expect(summary.committed).toBe(2); // toolkit bundle + spec enrich
  expect(summary.exempted).toBe(1); // daily-logs support_paths
  expect(summary.failed_or_conflict).toBe(1); // tampered new-contract.pdf
  expect(summary.excluded).toBeGreaterThanOrEqual(1); // PrivateVault
  expect(summary.needs_context).toBeGreaterThanOrEqual(1); // kickoff
  expect(summary.ambiguous_or_skipped).toBe(report.isolatedItemIds.length);
});

test("backfill exclusions govern reads and approval, not just displayed coverage", async () => {
  const excludedOwner = "projects/secret";
  const excludedAsset = "projects/alpha/sibling.pdf";
  const excludedChild = "projects/alpha/toolkit/private/canary.txt";
  const allowedAsset = "projects/alpha/good.md";
  const index = (owner: string, rows: string[]) =>
    writeFileSync(join(fh, owner, "index.md"), rows.join("\n") + "\n");
  index(excludedOwner, ["| note.md | document | 2026-12-15 | `assets/secret/note` |"]);
  index("projects/alpha", [
    "| sibling.pdf | document | 2026-12-15 | `assets/alpha/sibling` |",
    "| good.md | document | 2026-12-15 | `assets/alpha/good` |",
    "",
    ASSET_NAV_START,
    "Externally reviewed navigation stays as-is.",
    ASSET_NAV_END,
  ]);
  writeFileSync(join(fh, excludedOwner, "note.md"), "outside the approved owner set");
  writeFileSync(join(fh, excludedAsset), "excluded indexed asset");
  writeFileSync(join(fh, allowedAsset), "included indexed asset");
  const toolkit = join(fh, "projects", "alpha", "toolkit");
  mkdirSync(join(toolkit, "private"), { recursive: true });
  writeFileSync(join(toolkit, "README.md"), "# Toolkit");
  writeFileSync(join(toolkit, "tool.ts"), "export const tool = 1;");
  writeFileSync(join(fh, excludedChild), "first excluded file content");

  // Use both explicit and policy exclusions. None may be weakened by an
  // annotation or by scanning an included parent directory as a bundle.
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(join(fh, ".jspace", "policy.json"), JSON.stringify({
    schema_version: 1,
    revision: 1,
    scope: "filehub",
    defaults: { governance: "manual", dedupe: "reference" },
    authorization: { governance_writer: "test", allow_new_subcategories: false, owner_visibility: {} },
    exceptions: [],
    excluded_paths: [{ path: excludedChild, reason: "fixture exclusion", sensitive: true }],
    concepts: [],
  }));
  const gb = makeFakeGbrain({
    "assets/secret/note": { content: "---\nrel_path: projects/secret/note.md\n---\n", tags: ["asset"] },
    "assets/alpha/sibling": { content: "---\nrel_path: projects/alpha/sibling.pdf\n---\n", tags: ["asset"] },
    "assets/alpha/good": { content: "---\nrel_path: projects/alpha/good.md\n---\n", tags: ["asset"] },
  });
  const reads: string[] = [];
  const deps = { ...gb.deps, getPage: async (slug: string) => {
    reads.push(slug);
    return gb.deps.getPage(slug);
  } };
  const run = () => buildFilehubBackfillPlan(deps, { root: fh, projects: [] }, {
    excludedPaths: [excludedOwner, excludedAsset],
    annotations: [excludedOwner + "/note.md", excludedAsset, allowedAsset].map((sourcePath) => ({
      sourcePath,
      context: { purpose: "A documented use", evidenceStatus: "user_stated" as const },
    })),
  });
  const first = await run();
  const approved = authorizeFilehubPlan(first.plan, { itemIds: first.lowRiskItemIds, approvedBy: "test" });
  expect(approved.items.map((item) => item.sourcePath)).toEqual([allowedAsset]);
  expect(first.excludedPaths.map((entry) => entry.path).sort()).toEqual([excludedOwner, excludedAsset, excludedChild].sort());
  expect(first.plan.items.some((item) => item.sourcePath === "projects/alpha/toolkit" && item.action === "register_bundle")).toBe(false);
  writeFileSync(join(fh, excludedChild), "only the excluded bytes have changed");
  const second = await run();
  expect(second.plan.items).toEqual(first.plan.items);
  expect(new Set(reads)).toEqual(new Set(["assets/alpha/good"]));
  expect(gb.putCount).toBe(0);

  // Keep owner nav as-is on apply; a partial page set must neither reveal
  // the excluded sibling nor overwrite the pre-existing full projection.
  const ownerIndex = join(fh, "projects", "alpha", "index.md");
  const before = readFileSync(ownerIndex, "utf-8");
  reads.length = 0;
  const tampered = { ...approved, kind: "backfill" as const };
  saveFilehubPlan(wb, tampered);
  const denied = await applyFilehubPlan(wb, tampered.planId, deps);
  expect(denied.outcome).toBe("conflict");
  expect(denied.staleReasons?.join(" ")).toContain("digest mismatch");
  expect(reads).toEqual([]);

  saveFilehubPlan(wb, approved);
  const applied = await applyFilehubPlan(wb, approved.planId, deps);
  expect(applied.outcome).toBe("committed");
  expect(new Set(reads)).toEqual(new Set(["assets/alpha/good"]));
  expect(readFileSync(ownerIndex, "utf-8")).toBe(before);
  expect(gb.putCount).toBe(1);
});

test("narrow backfill uses the containing index without reading sibling or other owner pages", async () => {
  const chosen = "projects/alpha/docs/good.md";
  const sibling = "projects/alpha/docs-other/sibling.md";
  for (const path of [chosen, sibling]) {
    mkdirSync(join(fh, path, ".."), { recursive: true });
    writeFileSync(join(fh, path), "synthetic content");
  }
  writeFileSync(join(fh, "projects", "alpha", "index.md"), [
    "| docs/good.md | document | 2026-12-15 | `assets/alpha/good` |",
    "| docs-other/sibling.md | document | 2026-12-15 | `assets/alpha/sibling` |",
  ].join("\n"));
  writeFileSync(join(fh, "projects", "secret", "private.md"), "synthetic");
  writeFileSync(join(fh, "projects", "secret", "index.md"), "| private.md | document | 2026-12-15 | `assets/secret/outside` |\n");
  const gb = makeFakeGbrain({
    "assets/alpha/good": { content: "---\nrel_path: projects/alpha/docs/good.md\n---\n", tags: ["asset"] },
    "assets/alpha/sibling": { content: "---\nrel_path: projects/alpha/docs-other/sibling.md\n---\n", tags: ["asset"] },
    "assets/secret/outside": { content: "---\nrel_path: projects/secret/private.md\n---\n", tags: ["asset"] },
  });
  const reads: string[] = [];
  const report = await buildFilehubBackfillPlan({
    ...gb.deps,
    getPage: async (slug) => { reads.push(slug); return gb.deps.getPage(slug); },
  }, { root: fh, projects: [] }, {
    scope: "projects/alpha/docs",
    annotations: [chosen, sibling].map((sourcePath) => ({
      sourcePath, context: { purpose: "Scope sanity check", evidenceStatus: "recorded_evidence" as const },
    })),
  });
  expect(report.plan.items.map((item) => item.sourcePath)).toEqual([chosen]);
  expect(report.lowRiskItemIds).toEqual([report.plan.items[0]!.id]);
  expect(new Set(reads)).toEqual(new Set(["assets/alpha/good"]));
  expect(report.coverage.memory.state).toBe("partial");
  expect(gb.putCount).toBe(0);

  const dst = "projects/alpha/docs/renamed.md";
  const relocation = await buildFilehubBackfillPlan(gb.deps, { root: fh, projects: [] }, {
    scope: "projects/alpha/docs",
    annotations: [{ action: "relocate_asset", sourcePath: chosen, targetPath: dst }],
  });
  const item = relocation.plan.items.find((candidate) => candidate.action === "relocate_asset")!;
  expect(item).toBeDefined();
  saveFilehubPlan(wb, relocation.plan);
  const result = await applyFilehubPlan(wb, relocation.plan.planId, gb.deps, { itemId: item.id });
  expect(result.results[0]?.outcome).toBe("conflict");
  expect(result.results[0]?.message).toContain("separate reviewed migration");
  expect(existsSync(join(fh, chosen))).toBe(true);
  expect(existsSync(join(fh, dst))).toBe(false);
  expect(gb.putCount).toBe(0);
});


test("saved backfill previews require scoped batch approval or a deliberate single-item apply", async () => {
  const path = "projects/alpha/unclassified.md";
  const asset = join(fh, path);
  writeFileSync(asset, "synthetic historical file");
  const gb = makeFakeGbrain();
  const report = await buildFilehubBackfillPlan(gb.deps, { root: fh, projects: [] });
  const item = report.plan.items.find((candidate) => candidate.sourcePath === path)!;
  expect(report.isolatedItemIds).toContain(item.id);
  saveFilehubPlan(wb, report.plan);
  const preview = await applyFilehubPlan(wb, report.plan.planId, gb.deps, { dryRun: true });
  expect(preview.outcome).toBe("dry_run");
  expect(gb.putCount).toBe(0);

  const refused = await applyFilehubPlan(wb, report.plan.planId, gb.deps);
  expect(refused.outcome).toBe("conflict");
  expect(refused.staleReasons?.join(" ")).toContain("--item");
  expect(gb.putCount).toBe(0);
  expect(readFileSync(asset, "utf-8")).toBe("synthetic historical file");

  const deliberate = await applyFilehubPlan(wb, report.plan.planId, gb.deps, { itemId: item.id });
  expect(deliberate.outcome).toBe("committed");
  expect(gb.putCount).toBe(1);
  expect(readFileSync(asset, "utf-8")).toBe("synthetic historical file");
});
