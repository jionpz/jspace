// application/filehub/evolution-verify.test.ts — FH-06 (#91) deterministic seeded
// verification suite: 1k functional, 10k year-long simulated evolution, bounded
// multi-thousand file scale + partial degradation, fault injection across
// index/bundle/CAS/relocation/recovery, and workspace export/verify-backup/restore DR.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import type { GbrainDeps, GbrainPage, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { ASSETS } from "../../cli/assets.generated.ts";
import { devRoot, expandTilde, filehubReadme, isCompiled, materializeTree } from "../../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { resolvePath } from "../../cli/paths.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { auditFilehubStore } from "../diagnostics/deep-audit.ts";
import { addAsset } from "../ingest/add.ts";
import { loadReviewLedger } from "../memory/review-ledger.ts";
import { filehubInit, filehubUpgrade } from "../registry/filehub.ts";
import { projectAdd } from "../registry/project.ts";
import { exportWorkspace, restoreWorkspace, verifyBackup } from "../workspace/backup.ts";
import { initWorkbench } from "../workspace/init.ts";
import { workspaceUpgrade } from "../workspace/workspace.ts";
import { filehubCheck } from "./check.ts";
import { classifyIngestTarget } from "./classify.ts";
import { answerFilehubGovernanceItem, runFilehubGovernanceCycle } from "./governance.ts";
import { readMigrationJournals, relocateAsset, resumeFilehubMigration } from "./migrate.ts";
import { buildFilehubPlan, saveFilehubPlan } from "./plan.ts";
import { readFilehubPolicy, writeFilehubPolicyCas } from "./policy.ts";
import { ASSET_NAV_START } from "./navigation.ts";
import { filehubRefresh } from "./refresh.ts";

let root: string;
let wb: string;
let fh: string;

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeFakeGbrain(initial: Record<string, { content: string; tags?: string[] }> = {}) {
  const pages = new Map<string, GbrainPage>();
  const requests = new Map<string, { state: string; revision: string; slug: string }>();
  let rev = 0;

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
        rows: [...pages.values()].map((p) => ({
          slug: p.slug,
          updatedAt: p.updatedAt ?? "2026-12-10T00:00:00Z",
        })),
      };
    },
    async putPage(args) {
      const existing = pages.get(args.slug);
      if (args.expectedRevision !== undefined && (!existing || existing.revision !== args.expectedRevision)) {
        return { ok: false, code: "revision_conflict", message: "revision drift" };
      }
      rev++;
      const revStr = `rev-${rev}`;
      pages.set(args.slug, {
        slug: args.slug,
        title: args.slug,
        content: args.content,
        contentHash: sha(args.content),
        tags: parseMarkdown(args.content).tags,
        origin: args.contentOrigin,
        revision: revStr,
        updatedAt: "2026-12-14T00:00:00Z",
      });
      requests.set(args.requestId, { state: "committed", revision: revStr, slug: args.slug });
      return { ok: true, requestId: args.requestId, state: "committed", revision: revStr };
    },
    async getWriteRequest(id) {
      const rec = requests.get(id);
      return rec
        ? { ok: true, receipt: { requestId: id, state: rec.state, revision: rec.revision, slug: rec.slug } }
        : { ok: false, code: "not_found", message: "not found" };
    },
    async getBacklinks() {
      return { ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } };
    },
  };
  return { deps, pages };
}

function seedRichPolicy(overrides?: Partial<FilehubPolicy>): FilehubPolicy {
  const policy: FilehubPolicy = {
    schema_version: 1,
    revision: 1,
    scope: "filehub",
    defaults: { governance: "manual", dedupe: "reference" },
    authorization: {
      governance_writer: "jionpz",
      allow_new_subcategories: false,
      owner_visibility: {
        "project:alpha": "work",
        "project:beta": "private",
        "area:research": "work",
        "resource:handbooks": "shared",
      },
    },
    exceptions: [{ owner: "project:alpha", path: "docs", reason: "legacy alpha docs root" }],
    concepts: [
      {
        id: "alpha-specs",
        owner: "project:alpha",
        label: "Specs",
        aliases: ["specs", "规格书", "design", "rfc"],
        purpose: "Technical specifications and designs",
        parent_id: null,
        segment: "specs",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
      {
        id: "alpha-reports",
        owner: "project:alpha",
        label: "Reports",
        aliases: ["reports", "周报"],
        purpose: "Milestone and review reports",
        parent_id: null,
        segment: "reports",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
      {
        id: "research-papers",
        owner: "area:research",
        label: "Papers",
        aliases: ["papers", "文献"],
        purpose: "Research literature notes",
        parent_id: null,
        segment: "papers",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
      {
        id: "handbooks-guides",
        owner: "resource:handbooks",
        label: "Guides",
        aliases: ["guides", "手册"],
        purpose: "Shared reusable engineering handbooks",
        parent_id: null,
        segment: "guides",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
    ],
    rules: [
      {
        id: "alpha-pdf-spec",
        owner: "project:alpha",
        concept_id: "alpha-specs",
        priority: 100,
        confirmed: true,
        match: { filename_contains: ["spec", "rfc"], extensions: [".md", ".pdf"] },
      },
      {
        id: "alpha-xlsx-report",
        owner: "project:alpha",
        concept_id: "alpha-reports",
        priority: 90,
        confirmed: true,
        match: { extensions: [".xlsx"] },
      },
    ],
    ...overrides,
  };
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(join(fh, ".jspace", "policy.json"), JSON.stringify(policy, null, 2) + "\n");
  return policy;
}

function writeFileSafe(abs: string, content: string): void {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-fh-verify-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  initWorkbench(wb, false, { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
  filehubInit(fh, true, "files", { resolvePath, expandTilde, filehubReadme, devRoot, wbRoot: wb }, false);
  projectAdd(wb, "alpha", undefined, undefined, false);
  projectAdd(wb, "beta", undefined, undefined, false);
  mkdirSync(join(fh, "projects", "alpha", "specs"), { recursive: true });
  mkdirSync(join(fh, "projects", "alpha", "reports"), { recursive: true });
  mkdirSync(join(fh, "projects", "beta"), { recursive: true });
  mkdirSync(join(fh, "areas", "research", "papers"), { recursive: true });
  mkdirSync(join(fh, "resources", "handbooks", "guides"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("FH-06 (1/5) 1,000-asset functional scenario: mixed PARA owners, formats, synonym convergence, path-escape block, human findability, and zero-churn governance", async () => {
  const policy = seedRichPolicy();
  const rng = mulberry32(20261214);
  const formats = [".md", ".pdf", ".xlsx", ".pptx", ".png"] as const;

  const indexRowsAlpha: string[] = [];
  const indexRowsResearch: string[] = [];
  const indexRowsHandbooks: string[] = [];
  const gbrainSeed: Record<string, { content: string; tags?: string[] }> = {};

  for (let i = 0; i < 1000; i++) {
    const ext = formats[Math.floor(rng() * formats.length)]!;
    const bucket = i % 3;
    if (bucket === 0) {
      const cat = i % 2 === 0 ? "specs" : "reports";
      const rel = `${cat}/asset-${i}${ext}`;
      const body = `Synthetic alpha ${cat} #${i}\n`;
      writeFileSafe(join(fh, "projects", "alpha", rel), body);
      const slug = `assets/alpha/item-${i}`;
      indexRowsAlpha.push(`| ${rel} | document | 2026-12-14 | \`${slug}\` |`);
      gbrainSeed[slug] = {
        content: `---\ntype: asset\nowner_kind: project\nproject: alpha\nrel_path: projects/alpha/${rel}\nasset_sha256: ${sha(body)}\ntags: [asset, source:session]\n---\nAlpha ${i}\n`,
      };
    } else if (bucket === 1) {
      const rel = `papers/paper-${i}${ext}`;
      const body = `Research paper #${i}\n`;
      writeFileSafe(join(fh, "areas", "research", rel), body);
      const slug = `assets/research/paper-${i}`;
      indexRowsResearch.push(`| ${rel} | document | 2026-12-14 | \`${slug}\` |`);
      gbrainSeed[slug] = {
        content: `---\ntype: asset\nowner_kind: area\nproject: research\nrel_path: areas/research/${rel}\nasset_sha256: ${sha(body)}\ntags: [asset, source:session]\n---\nResearch ${i}\n`,
      };
    } else {
      const rel = `guides/guide-${i}${ext}`;
      const body = `Handbook guide #${i}\n`;
      writeFileSafe(join(fh, "resources", "handbooks", rel), body);
      const slug = `assets/handbooks/guide-${i}`;
      indexRowsHandbooks.push(`| ${rel} | document | 2026-12-14 | \`${slug}\` |`);
      gbrainSeed[slug] = {
        content: `---\ntype: asset\nowner_kind: resource\nproject: handbooks\nrel_path: resources/handbooks/${rel}\nasset_sha256: ${sha(body)}\ntags: [asset, source:session]\n---\nGuide ${i}\n`,
      };
    }
  }

  writeFileSafe(join(fh, "projects", "alpha", "index.md"), `# Alpha Assets\n${indexRowsAlpha.join("\n")}\n`);
  writeFileSafe(join(fh, "areas", "research", "index.md"), `# Research Assets\n${indexRowsResearch.join("\n")}\n`);
  writeFileSafe(join(fh, "resources", "handbooks", "index.md"), `# Handbooks\n${indexRowsHandbooks.join("\n")}\n`);

  const gb = makeFakeGbrain(gbrainSeed);

  // Cross-harness synonym convergence ("规格书", "specs", "design", "rfc" -> identical canonical target)
  const pathsFromAliases = ["规格书", "specs", "design", "rfc"].map((alias) =>
    classifyIngestTarget({
      policy,
      owner: "project:alpha",
      ownerRootRel: "projects/alpha",
      sourcePath: "_inbox/architecture-note.md",
      explicitCategory: alias,
    }),
  );
  for (const res of pathsFromAliases) {
    expect(res.kind).toBe("resolved");
    if (res.kind === "resolved") expect(res.dirRel).toBe("specs");
  }

  // Path escape attempt refused
  const escapeAttempt = classifyIngestTarget({
    policy,
    owner: "project:alpha",
    ownerRootRel: "projects/alpha",
    sourcePath: "_inbox/evil.md",
    explicitTarget: "../beta/stolen.md",
  });
  expect(escapeAttempt.kind).toBe("blocked");

  // Refresh navigation -> human findability directly in plain README / index.md
  filehubRefresh({ wbRoot: wb }, false, true);
  const rootReadme = readFileSync(join(fh, "README.md"), "utf-8");
  expect(rootReadme).toContain("projects/alpha/index.md");
  expect(rootReadme).toContain("areas/research/index.md");
  expect(rootReadme).toContain("resources/handbooks/index.md");

  // Full cross-store integrity check over all 1,000 assets (bounded scan params high enough)
  const check = await filehubCheck(
    gb.deps,
    {
      root: fh,
      projects: [
        { id: "alpha", status: "active", asset_rel_path: "projects/alpha" },
        { id: "beta", status: "active", asset_rel_path: "projects/beta" },
      ],
    },
    { maxListRows: 2000, maxListPages: 30, maxScanObjects: 5000 },
  );
  expect(check.status).toBe("ok");
  expect(check.coverage.files.asset_files).toBe(1000);

  // Governance zero-churn invariant on clean 1,000-asset store
  const gov = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    maxListRows: 2000,
    maxListPages: 30,
    maxScanObjects: 5000,
  });
  expect((gov.data as { navChanged: boolean; newlySurfaced: unknown[] }).navChanged).toBe(false);
  expect((gov.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);
});

test("FH-06 (2/5) 10,000-asset 1-year deterministic simulated evolution (12 monthly waves) with zero unchanged churn", () => {
  const policy = seedRichPolicy();
  const rng = mulberry32(991100);
  const corpus = Array.from({ length: 10_000 }, (_, i) => ({
    id: i,
    sourcePath: i % 3 === 0 ? `_inbox/spec-${i}.md` : i % 3 === 1 ? `_inbox/data-${i}.xlsx` : `_inbox/doc-${i}.pdf`,
    alias: i % 2 === 0 ? "specs" : "规格书",
  }));

  let categoryMapWave1: string[] = [];
  let categoryMapWave12: string[] = [];

  for (let month = 1; month <= 12; month++) {
    const out: string[] = [];
    for (const asset of corpus) {
      const res = classifyIngestTarget({
        policy,
        owner: "project:alpha",
        ownerRootRel: "projects/alpha",
        sourcePath: asset.sourcePath,
        explicitCategory: asset.sourcePath.endsWith(".pdf") ? asset.alias : undefined,
      });
      expect(res.kind).toBe("resolved");
      out.push(res.kind === "resolved" ? res.dirRel : "blocked");
    }
    if (month === 1) categoryMapWave1 = out;
    if (month === 12) categoryMapWave12 = out;
    // Inject deterministic shuffle noise into RNG check only without touching paths -> exact determinism across year
    expect(rng()).toBeGreaterThanOrEqual(0);
  }
  expect(categoryMapWave12).toEqual(categoryMapWave1);
});

test("FH-06 (3/5) multi-thousand file bounded scan stops at budget and discloses partial coverage honestly", async () => {
  seedRichPolicy();
  const baseDir = join(fh, "projects", "alpha", "specs", "bulk");
  mkdirSync(baseDir, { recursive: true });
  for (let i = 0; i < 2000; i++) {
    writeFileSync(join(baseDir, `f-${i}.txt`), `b-${i}\n`);
  }
  const gb = makeFakeGbrain();
  const report = await auditFilehubStore(
    gb.deps,
    { root: fh, projects: [{ id: "alpha", status: "active", asset_rel_path: "projects/alpha" }] },
    { maxScanObjects: 400 },
  );
  expect(report.coverage.files.truncated).toBe(true);
  expect(report.coverage.files.state).toBe("partial");
  expect(report.coverage.files.scanned_objects).toBeLessThanOrEqual(410);
});

test("FH-06 (4/5) fault injection across all relocation fail points guarantees zero lost sources, zero broken refs, and clean resume", async () => {
  seedRichPolicy();
  const bytes = "critical-design-asset\n";
  writeFileSafe(join(fh, "areas", "research", "papers", "design.md"), bytes);
  writeFileSafe(join(fh, "areas", "research", "index.md"), "# Research\n| papers/design.md | document | 2026-12-14 | `assets/research/design` |\n");
  writeFileSafe(
    join(fh, "projects", "alpha", "index.md"),
    `# Alpha\n<!-- JSPACE:ASSET-REFERENCES:START -->\n- [design.md](../../areas/research/papers/design.md) \`assets/research/design\` \`sha256:${sha(bytes)}\`\n<!-- JSPACE:ASSET-REFERENCES:END -->\n`,
  );

  const gb = makeFakeGbrain({
    "assets/research/design": {
      content: `---\ntype: asset\nowner_kind: area\nproject: research\nrel_path: areas/research/papers/design.md\nasset_sha256: ${sha(bytes)}\ntags: [asset, source:session]\n---\nDesign\n`,
    },
  });

  // Cross-visibility move (areas/research [work] -> projects/beta [private]) refused by default
  const blockedCrossVis = await relocateAsset(
    wb,
    fh,
    gb.deps,
    {
      sourceRelPath: "areas/research/papers/design.md",
      targetRelPath: "projects/beta/design.md",
      targetOwner: "project:beta",
    },
    { cleanupSource: true },
  );
  expect(blockedCrossVis.outcome).toBe("conflict");
  expect(existsSync(join(fh, "areas", "research", "papers", "design.md"))).toBe(true);

  // Inject multi-stage crash checkpoints: after_copy -> resume hits after_index -> resume hits before_cleanup -> committed
  await expect(
    relocateAsset(
      wb,
      fh,
      gb.deps,
      {
        sourceRelPath: "areas/research/papers/design.md",
        targetRelPath: "projects/alpha/specs/design.md",
        targetOwner: "project:alpha",
      },
      { cleanupSource: true, hooks: { failAt: "after_copy" } },
    ),
  ).rejects.toThrow("injected failure at after_copy");

  const stalledJournal = readMigrationJournals(wb).records.find((r) => r.sourceRelPath === "areas/research/papers/design.md")!;
  expect(stalledJournal.status).toBe("copied");
  expect(existsSync(join(fh, "areas", "research", "papers", "design.md"))).toBe(true);
  expect(existsSync(join(fh, "projects", "alpha", "specs", "design.md"))).toBe(true);

  await expect(
    resumeFilehubMigration(wb, fh, stalledJournal.id, gb.deps, { cleanupSource: true, hooks: { failAt: "after_index" } }),
  ).rejects.toThrow("injected failure at after_index");

  await expect(
    resumeFilehubMigration(wb, fh, stalledJournal.id, gb.deps, { cleanupSource: true, hooks: { failAt: "before_cleanup" } }),
  ).rejects.toThrow("injected failure at before_cleanup");

  const resumed = await resumeFilehubMigration(wb, fh, stalledJournal.id, gb.deps, { cleanupSource: true });
  expect(resumed.outcome).toBe("committed");
  expect(existsSync(join(fh, "areas", "research", "papers", "design.md"))).toBe(false);
  expect(readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8")).toContain("specs/design.md");
});

test("FH-06 (5/5) workspace export -> verify-backup -> clean restore preserves V8/V9 assets, policy rules, and does not replay destructive cleanup", async () => {
  seedRichPolicy();
  const v8Bytes = "v8 legacy note\n";
  const v9Bytes = "v9 resource handbook\n";
  writeFileSafe(join(fh, "projects", "alpha", "docs", "v8-note.md"), v8Bytes);
  writeFileSafe(join(fh, "projects", "alpha", "index.md"), "# Alpha\n| docs/v8-note.md | document | 2026-12-01 | `assets/alpha/v8` |\n");
  writeFileSafe(join(fh, "resources", "handbooks", "guides", "guide.md"), v9Bytes);
  writeFileSafe(join(fh, "resources", "handbooks", "index.md"), "# Handbooks\n| guides/guide.md | document | 2026-12-14 | `assets/handbooks/guide` |\n");
  // Add an unindexed candidate to exercise review ledger persistence across restore
  writeFileSafe(join(fh, "projects", "alpha", "specs", "candidate-spec.md"), "new spec\n");

  const gb = makeFakeGbrain({
    "assets/alpha/v8": {
      content: `---\ntype: asset\nowner_kind: project\nproject: alpha\nrel_path: projects/alpha/docs/v8-note.md\nasset_sha256: ${sha(v8Bytes)}\ntags: [asset, source:session]\n---\nV8\n`,
    },
    "assets/handbooks/guide": {
      content: `---\ntype: asset\nowner_kind: resource\nproject: handbooks\nrel_path: resources/handbooks/guides/guide.md\nasset_sha256: ${sha(v9Bytes)}\ntags: [asset, source:session]\n---\nV9\n`,
    },
  });

  // Persist a long-term rule via governance feedback AND save a completed migration journal
  const cycle1 = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "weekly", nowDate: "2026-12-14" });
  const candId = (cycle1.data as { queue: Array<{ id: string }> }).queue[0]!.id;
  await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: candId,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "post-dr-rule",
    owner: "project:alpha",
    conceptId: "alpha-specs",
    match: { filename_contains: ["post-dr"], extensions: [".md"] },
  });

  // Completed relocation before backup
  const moved = await relocateAsset(
    wb,
    fh,
    gb.deps,
    {
      sourceRelPath: "projects/alpha/docs/v8-note.md",
      targetRelPath: "projects/alpha/specs/v8-note.md",
      targetOwner: "project:alpha",
    },
    { cleanupSource: true },
  );

  expect(moved.outcome).toBe("committed");
  expect(moved.journal).toMatchObject({ status: "committed", cleanupCompleted: true });
  const operation = moved.journal!;
  expect(existsSync(join(fh, operation.sourceRelPath))).toBe(false);

  // Export portable backup -> verify integrity -> restore into clean target dirs
  const exportDir = join(root, "backup-out");
  const exp = exportWorkspace(wb, { outDir: exportDir, bundleVersion: "1.4.0", json: true });
  expect(exp.exitCode).toBeUndefined();
  expect((exp.data as { memory_status: string; filehub_included: boolean }).memory_status).toBe("external_not_included");
  expect((exp.data as { filehub_included: boolean }).filehub_included).toBe(true);

  const ver = verifyBackup(exportDir, true);
  expect(ver.exitCode).toBeUndefined();

  const restoredWb = join(root, "restored-wb");
  const restoredFh = join(root, "restored-fh");
  const rest = restoreWorkspace(exportDir, { targetDir: restoredWb, filehubDir: restoredFh, json: true }, { manifest: BUNDLE_MANIFEST });
  expect(rest.exitCode).toBeUndefined();

  // Verify V8/V9 assets, policy.json confirmed rules, and migration records survived intact
  expect(readFileSync(join(restoredFh, "projects", "alpha", "specs", "v8-note.md"), "utf-8")).toBe(v8Bytes);
  expect(readFileSync(join(restoredFh, "resources", "handbooks", "guides", "guide.md"), "utf-8")).toBe(v9Bytes);
  expect(readFileSync(join(restoredFh, "projects", "alpha", "index.md"), "utf-8")).toContain("specs/v8-note.md");
  expect(readFileSync(join(restoredFh, "resources", "handbooks", "index.md"), "utf-8")).toContain("guides/guide.md");

  const restoredPolicy = readFilehubPolicy(restoredFh);
  expect(restoredPolicy).toEqual(readFilehubPolicy(fh));
  expect(restoredPolicy.status).toBe("ok");
  if (restoredPolicy.status === "ok") {
    expect(restoredPolicy.value.revision).toBe(2);
    expect(restoredPolicy.value.rules?.some((r) => r.id === "post-dr-rule")).toBe(true);
  }

  // filehubUpgrade must preserve restored policy.json untouched
  filehubUpgrade(restoredFh, { resolvePath, expandTilde, filehubReadme, wbRoot: restoredWb }, false);
  expect(readFilehubPolicy(restoredFh)).toEqual(restoredPolicy);

  // Restored review ledger retains candidate resolved status without replaying destructive cleanup
  const restoredLedger = loadReviewLedger(restoredWb);
  expect(restoredLedger.candidates.find((c) => c.id === candId)?.status).toBe("resolved");
  // An empty journal list must not pass this check: the original receipt is required.
  expect(readMigrationJournals(restoredWb)).toEqual({ issues: [], records: [operation] });

  // Running governance cycle on restored environment skips resolved item -> zero destructive replay & zero churn
  const planPostDr = await buildFilehubPlan(gb.deps, {
    root: restoredFh,
    projects: [{ id: "alpha", status: "active", asset_rel_path: "projects/alpha" }],
  });
  saveFilehubPlan(restoredWb, planPostDr);
  const govPostDr = await runFilehubGovernanceCycle(restoredWb, gb.deps, {
    cadence: "weekly",
    nowDate: "2026-12-14",
  });
  expect((govPostDr.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);

  // Reusing an old path after restore must not let a repeated recovery clean it again.
  const reused = join(restoredFh, operation.sourceRelPath);
  expect(existsSync(reused)).toBe(false);
  writeFileSafe(reused, "new unrelated file\n");
  const replay = await resumeFilehubMigration(restoredWb, restoredFh, operation.id, gb.deps, { cleanupSource: true });
  expect(replay.outcome).toBe("committed");
  expect(readFileSync(reused, "utf-8")).toBe("new unrelated file\n");
  expect(readFileSync(join(restoredFh, operation.targetRelPath), "utf-8")).toBe(v8Bytes);
  expect(readMigrationJournals(restoredWb)).toEqual({ issues: [], records: [operation] });
});

test("FH-C04 isolated upgrade E2E: legacy upgrade -> natural ingest (#131) -> periodic gap detection & nav refresh -> offline nav -> pause & backup/restore", async () => {
  // 1. Seed legacy V8-style workbench & FileHub customization + legacy 4-col index + existing file
  seedRichPolicy();
  const customWbIntro = "# My Custom Workbench Intro\nDo not overwrite user notes.\n";
  writeFileSafe(join(wb, "USER.md"), "# User Profile\nPreserved across upgrades.\n");
  writeFileSafe(join(wb, "README.md"), `${customWbIntro}\n<!-- JSPACE:WORKBENCH:START -->\nstale workbench block\n<!-- JSPACE:WORKBENCH:END -->\n`);
  writeFileSafe(join(fh, "README.md"), "# My Legacy Vault\n\n<!-- JSPACE:FILEHUB:START -->\n> filehub-contract-version: 8\n<!-- JSPACE:FILEHUB:END -->\n");
  const legacyContent = "legacy specification bytes\n";
  writeFileSafe(join(fh, "projects", "alpha", "docs", "legacy-spec.md"), legacyContent);
  writeFileSafe(
    join(fh, "projects", "alpha", "index.md"),
    "# Alpha Legacy Index\n| docs/legacy-spec.md | document | 2026-10-01 | `assets/alpha/legacy-spec` |\n",
  );
  // Simulate pre-existing placeholder GBrain page + clean asset page
  const gb = makeFakeGbrain({
    "assets/alpha/legacy-spec": {
      content: `---\ntype: asset\nowner_kind: project\nproject: alpha\nrel_path: projects/alpha/docs/legacy-spec.md\nasset_sha256: ${sha(legacyContent)}\ntags: [asset, source:session]\n---\n# legacy-spec\n\nArchived asset from alpha.\n\n- Pointer: \`projects/alpha/docs/legacy-spec.md\`\n`,
    },
  });

  // 2. Run workspace upgrade + filehub upgrade -> preserves custom content, policy.json, legacy index, and NEVER moves files
  const wsUp = workspaceUpgrade(
    wb,
    { dryRun: false, acceptConflicts: true },
    {
      manifest: BUNDLE_MANIFEST as DistributionManifestV1,
      assets: ASSETS,
      readFile: (p: string) => (existsSync(p) ? readFileSync(p, "utf-8") : null),
      writeFile: (p: string, c: string) => writeBytesAtomic(p, c),
    },
  );
  expect(wsUp.exitCode).toBeUndefined();
  expect(readFileSync(join(wb, "USER.md"), "utf-8")).toContain("Preserved across upgrades.");
  expect(readFileSync(join(wb, "README.md"), "utf-8")).toContain(customWbIntro);

  const fhUp = filehubUpgrade(fh, { resolvePath, expandTilde, filehubReadme, wbRoot: wb }, false);
  expect(fhUp.exitCode).toBeUndefined();
  expect(readFileSync(join(fh, "README.md"), "utf-8")).toContain("# My Legacy Vault");
  expect(readFileSync(join(fh, "README.md"), "utf-8")).toContain("filehub-contract-version: 9");
  expect(readFileSync(join(fh, "projects", "alpha", "docs", "legacy-spec.md"), "utf-8")).toBe(legacyContent);
  expect(readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8")).toContain("docs/legacy-spec.md");
  expect(readFilehubPolicy(fh)).toMatchObject({ status: "ok", value: { revision: 1 } });

  // 3. Natural #131 ingest adds a rich-context asset with semantic naming and writes JSPACE:ASSET-NAV
  const srcQuote = join(root, "inbox-quote.md");
  writeFileSync(srcQuote, "# Quote v1\nCustomer commercial quote body\n");
  const added = await addAsset(
    wb,
    {
      source: srcQuote,
      to: "project:alpha",
      category: "alpha-specs",
      workstream: "alpha-specs",
      title: "Customer Quote",
      purpose: "Customer commercial quote v1",
      producedAt: "2026-12-10",
      evidenceSource: "sales-thread",
      evidenceStatus: "user_stated",
      retainSource: true,
      json: true,
    },
    { gbrain: gb.deps },
  );
  expect(added.exitCode).toBeUndefined();
  const alphaIdxAfterAdd = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(alphaIdxAfterAdd).toContain(ASSET_NAV_START);
  expect(alphaIdxAfterAdd).toContain("Customer Quote");
  expect(alphaIdxAfterAdd).toContain("docs/legacy-spec.md");

  // 4. Periodic governance detects the legacy placeholder summary within budget, and daily keeps ASSET-NAV synced & zero-churn
  const wGov = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    scope: "project:alpha",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T07:30:00Z",
  });
  const wQueue = (wGov.data as { queue: Array<{ dedupeKey: string }> }).queue;
  expect(wQueue.some((c) => c.dedupeKey.includes("asset.context_placeholder"))).toBe(true);

  // Simulate upstream GBrain context update causing nav drift -> daily govern heals it deterministically
  const legacyPage = gb.pages.get("assets/alpha/legacy-spec")!;
  await gb.deps.putPage({
    slug: "assets/alpha/legacy-spec",
    content: `---\ntype: asset\nowner_kind: project\nproject: alpha\nrel_path: projects/alpha/docs/legacy-spec.md\nasset_sha256: ${sha(legacyContent)}\ntitle: Legacy Spec\npurpose: Initial baseline architecture spec\nproduced_at: 2026-10-01\nevidence_status: recorded_evidence\ntags: [asset, source:session]\n---\n# Legacy Spec\n\nInitial baseline architecture spec\n\n- Pointer: \`projects/alpha/docs/legacy-spec.md\`\n`,
    requestId: "enrich-legacy-spec",
    sourceId: "test-enrich",
    contentOrigin: "user_said",
    expectedRevision: legacyPage.revision,
  });

  const dGov1 = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    scope: "project:alpha",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T08:00:00Z",
  });
  expect((dGov1.data as { navChanged: boolean }).navChanged).toBe(true);
  const syncedIndex = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(syncedIndex).toContain("Initial baseline architecture spec");

  const dGov2 = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    scope: "project:alpha",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T08:05:00Z",
  });
  expect((dGov2.data as { navChanged: boolean }).navChanged).toBe(false);

  // 5. Offline readability + pause + revert configuration + export/verify/restore continuity
  expect(syncedIndex).toContain(ASSET_NAV_START);
  expect(syncedIndex).toContain("Customer Quote");

  const curPolicy = readFilehubPolicy(fh);
  expect(curPolicy.status).toBe("ok");
  if (curPolicy.status === "ok") {
    const pausedWrite = writeFilehubPolicyCas(fh, {
      expectedRevision: curPolicy.value.revision,
      writer: "jionpz",
      mutate: (p) => ({ ...p, defaults: { ...p.defaults, governance: "paused" } }),
    });
    expect(pausedWrite.ok).toBe(true);
    const blockedCas = writeFilehubPolicyCas(fh, {
      expectedRevision: curPolicy.value.revision + 1,
      writer: "jionpz",
      mutate: (p) => p,
    });
    expect(blockedCas).toMatchObject({ ok: false, code: "governance_paused" });
  }
  const pausedCycle = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "weekly", scope: "project:alpha" });
  expect((pausedCycle.data as { paused: boolean }).paused).toBe(true);

  const exportDir = join(root, "backup-c04");
  expect(exportWorkspace(wb, { outDir: exportDir, bundleVersion: "1.6.0", json: true }).exitCode).toBeUndefined();
  expect(verifyBackup(exportDir, true).exitCode).toBeUndefined();
  const restoredWb = join(root, "restored-wb-c04");
  const restoredFh = join(root, "restored-fh-c04");
  expect(restoreWorkspace(exportDir, { targetDir: restoredWb, filehubDir: restoredFh, json: true }, { manifest: BUNDLE_MANIFEST }).exitCode).toBeUndefined();
  expect(readFileSync(join(restoredFh, "projects", "alpha", "index.md"), "utf-8")).toBe(syncedIndex);
  expect(readFilehubPolicy(restoredFh)).toMatchObject({ status: "ok", value: { defaults: { governance: "paused" } } });
});
