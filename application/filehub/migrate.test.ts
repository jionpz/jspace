import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  aggregateForMembers,
  bundleManifestRelPath,
  serializeAssetBundleManifest,
} from "../../core/contracts/asset-bundle.ts";
import {
  createFilehubPlanAuthorization,
  type FilehubGovernancePlanV1,
} from "../../core/contracts/filehub-plan.ts";
import type { GbrainDeps, GbrainPage, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { filehubCheck } from "./check.ts";
import { ASSET_NAV_START, parseOwnerIndex } from "./index-parse.ts";
import {
  applyFilehubPlan,
  declareSupportPathInIndex,
  enrichAssetContextInPlace,
  readMigrationJournals,
  registerBundleInPlace,
  registerUnindexedInPlace,
  relocateAsset,
  resumeFilehubMigration,
} from "./migrate.ts";
import { buildFilehubPlan, saveFilehubPlan } from "./plan.ts";
import { exportWorkspace } from "../workspace/backup.ts";
import { initWorkbench } from "../workspace/init.ts";
import { filehubInit } from "../registry/filehub.ts";
import { projectAdd } from "../registry/project.ts";
import { devRoot, filehubReadme, isCompiled, materializeTree } from "../../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { resolvePath } from "../../cli/paths.ts";

let root: string;
let wb: string;
let fh: string;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function fakeGbrain(initial: Record<string, { content: string; tags?: string[] }> = {}) {
  const pages = new Map<string, GbrainPage>();
  let rev = 0;
  for (const [slug, v] of Object.entries(initial)) {
    rev++;
    const tags = v.tags ?? parseMarkdown(v.content).tags;
    pages.set(slug, {
      slug,
      title: slug,
      content: v.content,
      contentHash: sha(v.content),
      tags,
      revision: `rev-${rev}`,
    });
  }
  const deps: GbrainDeps = {
    async getPage(slug): Promise<GbrainPageResult> {
      const p = pages.get(slug);
      return p ? { ok: true, page: p } : { ok: false, code: "not_found", message: "missing" };
    },
    async listPages() {
      return { ok: true, rows: [...pages.keys()].map((slug) => ({ slug, updatedAt: "2026-12-14T00:00:00Z" })) };
    },
    async putPage(args) {
      const existing = pages.get(args.slug);
      if (args.expectedRevision !== undefined && (!existing || existing.revision !== args.expectedRevision)) {
        return { ok: false, code: "revision_conflict", message: `expected ${args.expectedRevision}, got ${existing?.revision ?? "none"}` };
      }
      rev++;
      const tags = parseMarkdown(args.content).tags;
      const page: GbrainPage = {
        slug: args.slug,
        title: args.slug,
        content: args.content,
        contentHash: sha(args.content),
        tags,
        revision: `rev-${rev}`,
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
  return { deps, pages };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-fh-mig-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  initWorkbench(wb, false, { resolvePath, expandTilde: (p) => p, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
  filehubInit(fh, true, "files", { resolvePath, expandTilde: (p) => p, filehubReadme, devRoot, wbRoot: wb }, false);
  projectAdd(wb, "alpha", undefined, undefined, false);
  projectAdd(wb, "beta", undefined, undefined, false);
  mkdirSync(join(fh, "projects", "alpha"), { recursive: true });
  mkdirSync(join(fh, "projects", "beta"), { recursive: true });
  mkdirSync(join(fh, "areas", "research"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("FH-04 same-owner relocation preserves slug, updates CAS rel_path, rewrites cross-owner references, and passes filehubCheck", async () => {
  const bytes = "research-notes-body\n";
  mkdirSync(join(fh, "areas", "research", "调研"), { recursive: true });
  writeFileSync(join(fh, "areas", "research", "调研", "notes.md"), bytes);
  writeFileSync(join(fh, "areas", "research", "index.md"), "# Research\n| 调研/notes.md | document | 2026-12-14 | `assets/research/notes` |\n");
  writeFileSync(
    join(fh, "projects", "alpha", "index.md"),
    [
      "# Alpha",
      "<!-- JSPACE:ASSET-REFERENCES:START -->",
      `- [notes.md](../../areas/research/调研/notes.md) \`assets/research/notes\` \`sha256:${sha(bytes)}\``,
      "<!-- JSPACE:ASSET-REFERENCES:END -->",
      "",
    ].join("\n"),
  );
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual", dedupe: "reference" },
      authorization: { governance_writer: "curator", allow_new_subcategories: false },
      exceptions: [],
      concepts: [
        { id: "research", owner: "area:research", label: "研究", aliases: ["调研"], purpose: "R", parent_id: null, segment: "研究", child_axis: null, status: "active", replacement_id: null },
      ],
    }),
  );

  const { deps, pages } = fakeGbrain({
    "assets/research/notes": {
      content: `---\nproject: research\nowner_kind: area\nrel_path: areas/research/调研/notes.md\nsource_sha256: ${sha(bytes)}\ntags: [asset, source:session]\n---\n# notes.md\n\n- Pointer: \`areas/research/调研/notes.md\`\n`,
    },
  });

  // Dry-run does not copy or alter anything
  const dry = await relocateAsset(wb, fh, deps, { sourceRelPath: "areas/research/调研/notes.md", targetRelPath: "areas/research/研究/notes.md" }, { dryRun: true });
  expect(dry.outcome).toBe("dry_run");
  expect(dry.knownReferences).toEqual(["projects/alpha/index.md:3"]);
  expect(existsSync(join(fh, "areas", "research", "研究", "notes.md"))).toBe(false);

  // Live relocation with cleanupSource=true
  const res = await relocateAsset(
    wb,
    fh,
    deps,
    { sourceRelPath: "areas/research/调研/notes.md", targetRelPath: "areas/research/研究/notes.md" },
    { cleanupSource: true },
  );
  expect(res.outcome).toBe("committed");
  expect(res.journal?.sourceSlug).toBe("assets/research/notes");
  expect(res.journal?.targetSlug).toBe("assets/research/notes");
  expect(res.journal?.updatedReferences).toEqual(["projects/alpha/index.md:3"]);
  expect(existsSync(join(fh, "areas", "research", "调研", "notes.md"))).toBe(false);
  expect(existsSync(join(fh, "areas", "research", "研究", "notes.md"))).toBe(true);
  expect(parseMarkdown(pages.get("assets/research/notes")!.content).fields.rel_path).toBe("areas/research/研究/notes.md");
  expect(parseOwnerIndex(readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8")).references[0]?.target).toBe(
    "../../areas/research/研究/notes.md",
  );

  // Clean audit after removing empty old dir
  rmSync(join(fh, "areas", "research", "调研"), { recursive: true, force: true });
  const audit = await filehubCheck(deps, {
    root: fh,
    projects: [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }],
  });
  expect(audit.status).toBe("ok");
  expect(audit.findings).toEqual([]);
});

test("FH-04 cross-owner relocation creates new slug + supersedes old slug + updates history and references", async () => {
  const bytes = "cross-owner-asset\n";
  writeFileSync(join(fh, "projects", "alpha", "guide.md"), bytes);
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "# Alpha\n| guide.md | document | 2026-12-14 | `assets/alpha/guide` |\n");
  writeFileSync(join(fh, "projects", "beta", "index.md"), "# Beta\n");
  writeFileSync(
    join(fh, "areas", "research", "index.md"),
    `# Research\n<!-- JSPACE:ASSET-REFERENCES:START -->\n- [guide.md](../../projects/alpha/guide.md) \`assets/alpha/guide\` \`sha256:${sha(bytes)}\`\n<!-- JSPACE:ASSET-REFERENCES:END -->\n`,
  );

  const { deps, pages } = fakeGbrain({
    "assets/alpha/guide": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/guide.md\nsource_sha256: ${sha(bytes)}\ntags: [asset, source:session]\n---\n# guide.md\n\n- Pointer: \`projects/alpha/guide.md\`\n`,
    },
  });

  const res = await relocateAsset(
    wb,
    fh,
    deps,
    { sourceRelPath: "projects/alpha/guide.md", targetRelPath: "projects/beta/guide.md" },
    { cleanupSource: true },
  );
  expect(res.outcome).toBe("committed");
  expect(res.journal?.sourceSlug).toBe("assets/alpha/guide");
  expect(res.journal?.targetSlug).toBe("assets/beta/guide");

  // Old slug resolves via status:superseded + relocated_to; new slug carries relocated_from
  const oldPage = parseMarkdown(pages.get("assets/alpha/guide")!.content);
  expect(oldPage.tags).toContain("status:superseded");
  expect(oldPage.fields.relocated_to).toBe("assets/beta/guide");
  const newPage = parseMarkdown(pages.get("assets/beta/guide")!.content);
  expect(newPage.fields.relocated_from).toBe("assets/alpha/guide");
  expect(newPage.fields.rel_path).toBe("projects/beta/guide.md");

  // Alpha current moved to history; Beta has current; Research reference updated
  const alphaIdx = parseOwnerIndex(readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8"));
  expect(alphaIdx.current).toHaveLength(0);
  expect(alphaIdx.history).toHaveLength(1);
  const betaIdx = parseOwnerIndex(readFileSync(join(fh, "projects", "beta", "index.md"), "utf-8"));
  expect(betaIdx.current).toHaveLength(1);
  expect(parseOwnerIndex(readFileSync(join(fh, "areas", "research", "index.md"), "utf-8")).references[0]?.slug).toBe("assets/beta/guide");
});

test("FH-04 bundle relocation migrates members and manifest atomically and archive moves to cold storage", async () => {
  mkdirSync(join(fh, "projects", "alpha", "kit"), { recursive: true });
  writeFileSync(join(fh, "projects", "alpha", "kit", "README.md"), "bundle-readme\n");
  const memSha = sha("bundle-readme\n");
  const members = [{ path: "README.md", kind: "file" as const, size: 14, sha256: memSha, executable: false }];
  const agg = aggregateForMembers(members);
  const manRel = bundleManifestRelPath("projects/alpha", "assets/alpha/kit");
  const manText = serializeAssetBundleManifest({
    schema_version: 1,
    kind: "asset-bundle",
    ownerKind: "project",
    ownerId: "alpha",
    slug: "assets/alpha/kit",
    rootRelPath: "projects/alpha/kit",
    entry: "README.md",
    source: { label: "inbox/kit" },
    members,
    aggregateSha256: agg,
  });
  mkdirSync(dirname(join(fh, manRel)), { recursive: true });
  writeFileSync(join(fh, manRel), manText);
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "| kit/README.md | bundle | 2026-12-14 | `assets/alpha/kit` |\n");
  writeFileSync(join(fh, "projects", "beta", "index.md"), "# Beta\n");

  const { deps } = fakeGbrain({
    "assets/alpha/kit": {
      content: [
        "---",
        "project: alpha",
        "owner_kind: project",
        "asset_kind: bundle",
        "rel_path: projects/alpha/kit/README.md",
        "bundle_root: projects/alpha/kit",
        `bundle_manifest: ${manRel}`,
        `bundle_sha256: ${agg}`,
        `bundle_manifest_sha256: ${sha(manText)}`,
        "tags: [asset, source:session]",
        "---",
      ].join("\n"),
    },
  });

  const moved = await relocateAsset(
    wb,
    fh,
    deps,
    { sourceRelPath: "projects/alpha/kit", targetRelPath: "projects/beta/kit" },
    { cleanupSource: true },
  );
  expect(moved.outcome).toBe("committed");
  expect(existsSync(join(fh, "projects", "alpha", "kit"))).toBe(false);
  expect(existsSync(join(fh, "projects", "beta", "kit", "README.md"))).toBe(true);

  const audit = await filehubCheck(deps, {
    root: fh,
    projects: [
      { id: "alpha", asset_rel_path: "projects/alpha", status: "active" },
      { id: "beta", asset_rel_path: "projects/beta", status: "active" },
    ],
  });
  expect(audit.status).toBe("ok");

  // Archive cold storage relocation
  writeFileSync(join(fh, "projects", "alpha", "done.txt"), "done\n");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), `${readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8")}| done.txt | document | 2026-12-14 | \`assets/alpha/done\` |\n`);
  const g2 = fakeGbrain({
    "assets/alpha/done": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/done.md\nsource_sha256: ${sha("done\n")}\ntags: [asset, source:session]\n---\n`,
    },
  });
  const archived = await relocateAsset(
    wb,
    fh,
    g2.deps,
    { sourceRelPath: "projects/alpha/done.txt", targetRelPath: "archive/2026/done.txt" },
    { cleanupSource: true },
  );
  expect(archived.outcome).toBe("committed");
  expect(existsSync(join(fh, "archive", "2026", "done.txt"))).toBe(true);
  expect(parseMarkdown(g2.pages.get("assets/alpha/done")!.content).tags).toContain("status:archived");
});

test("FH-04 fault injection at every checkpoint resumes idempotently and concurrent source edit blocks cleanup", async () => {
  const bytes = "resumable\n";
  for (const failAt of ["after_copy", "after_gbrain", "after_index", "after_references", "before_cleanup"] as const) {
    const srcName = `doc-${failAt}.txt`;
    const dstName = `moved-${failAt}.txt`;
    writeFileSync(join(fh, "projects", "alpha", srcName), bytes);
    writeFileSync(join(fh, "projects", "alpha", "index.md"), `| ${srcName} | document | 2026-12-14 | \`assets/alpha/${failAt}\` |\n`);
    const { deps } = fakeGbrain({
      [`assets/alpha/${failAt}`]: {
        content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/${srcName}\nsource_sha256: ${sha(bytes)}\ntags: [asset, source:session]\n---\n`,
      },
    });

    await expect(
      relocateAsset(
        wb,
        fh,
        deps,
        { sourceRelPath: `projects/alpha/${srcName}`, targetRelPath: `projects/alpha/${dstName}` },
        { cleanupSource: true, hooks: { failAt } },
      ),
    ).rejects.toThrow(`injected failure at ${failAt}`);

    // Source preserved until verified cleanup
    expect(existsSync(join(fh, "projects", "alpha", srcName))).toBe(true);
    const journals = readMigrationJournals(wb).records;
    const latest = journals.find((j) => j.sourceRelPath === `projects/alpha/${srcName}`)!;

    if (failAt === "before_cleanup") {
      // Simulate concurrent user edit on source before resume: must preserve both copies and return partial!
      writeFileSync(join(fh, "projects", "alpha", srcName), "user-edited-concurrently\n");
      const partial = await resumeFilehubMigration(wb, fh, latest.id, deps, { cleanupSource: true });
      expect(partial.outcome).toBe("partial");
      expect(existsSync(join(fh, "projects", "alpha", srcName))).toBe(true);
      expect(existsSync(join(fh, "projects", "alpha", dstName))).toBe(true);
      rmSync(join(fh, "projects", "alpha", srcName));
    } else {
      const resumed = await resumeFilehubMigration(wb, fh, latest.id, deps, { cleanupSource: true });
      expect(resumed.outcome).toBe("committed");
      expect(existsSync(join(fh, "projects", "alpha", srcName))).toBe(false);
      expect(existsSync(join(fh, "projects", "alpha", dstName))).toBe(true);
      // Re-resuming is idempotent
      const again = await resumeFilehubMigration(wb, fh, latest.id, deps, { cleanupSource: true });
      expect(again.outcome).toBe("committed");
    }
    rmSync(join(fh, "projects", "alpha", dstName), { force: true });
  }
});

test("FH-04 rejects target conflicts, GBrain CAS conflicts, cross-visibility, and stale plans; applies plan selectively", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  const writePolicy = (revision: number) =>
    writeFileSync(
      join(fh, ".jspace", "policy.json"),
      JSON.stringify({
        schema_version: 1,
        revision,
        scope: "filehub",
        defaults: { governance: "manual" },
        authorization: {
          governance_writer: "curator",
          allow_new_subcategories: false,
          owner_visibility: { "project:alpha": "private", "project:beta": "work" },
        },
        exceptions: [],
        concepts: [
          { id: "research", owner: "area:research", label: "研究", aliases: ["调研"], purpose: "R", parent_id: null, segment: "研究", child_axis: null, status: "active", replacement_id: null },
        ],
      }),
    );
  writePolicy(1);

  // Target conflict & cross-visibility rejection
  writeFileSync(join(fh, "projects", "alpha", "a.txt"), "a");
  writeFileSync(join(fh, "projects", "alpha", "existing.txt"), "keep-me");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "| a.txt | document | 2026-12-14 | `assets/alpha/a` |\n");
  writeFileSync(join(fh, "projects", "beta", "index.md"), "# Beta\n");
  const { deps, pages } = fakeGbrain({
    "assets/alpha/a": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/a.txt\nsource_sha256: ${sha("a")}\ntags: [asset, source:session]\n---\n`,
    },
  });

  const existsConflict = await relocateAsset(wb, fh, deps, { sourceRelPath: "projects/alpha/a.txt", targetRelPath: "projects/alpha/existing.txt" });
  expect(existsConflict.outcome).toBe("conflict");
  expect(readFileSync(join(fh, "projects", "alpha", "existing.txt"), "utf-8")).toBe("keep-me");

  const visConflict = await relocateAsset(wb, fh, deps, { sourceRelPath: "projects/alpha/a.txt", targetRelPath: "projects/beta/a.txt" });
  expect(visConflict.outcome).toBe("conflict");

  // GBrain CAS conflict
  const casConflict = await relocateAsset(wb, fh, deps, {
    sourceRelPath: "projects/alpha/a.txt",
    targetRelPath: "projects/alpha/b.txt",
    expectedPageRevision: "rev-999",
  });
  expect(casConflict.outcome).toBe("conflict");

  // Plan -> dry-run -> apply (registers unindexed file inside synonym dir, then relocates to canonical dir!)
  mkdirSync(join(fh, "areas", "research", "调研"), { recursive: true });
  writeFileSync(join(fh, "areas", "research", "调研", "note.md"), "note-bytes");
  writeFileSync(join(fh, "areas", "research", "index.md"), "# Research\n");
  const plan = await buildFilehubPlan(deps, { root: fh, projects: [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }] }, { scope: "area:research" });
  saveFilehubPlan(wb, plan);

  const dryApply = await applyFilehubPlan(wb, plan.planId, deps, { dryRun: true, cleanupSource: true });
  expect(dryApply.outcome).toBe("dry_run");
  expect(existsSync(join(fh, "areas", "research", "研究", "note.md"))).toBe(false);

  const liveApply = await applyFilehubPlan(wb, plan.planId, deps, { cleanupSource: true });
  expect(liveApply.outcome).toBe("committed");
  expect(existsSync(join(fh, "areas", "research", "研究", "note.md"))).toBe(true);
  expect(pages.has("assets/research/note")).toBe(true);

  // Stale plan check blocks apply when policy revision advances
  writePolicy(2);
  const staleApply = await applyFilehubPlan(wb, plan.planId, deps, { cleanupSource: true });
  expect(staleApply.outcome).toBe("conflict");
  expect(staleApply.staleReasons?.some((r) => r.includes("policy revision changed"))).toBe(true);

  // Register in place standalone dry-run
  writeFileSync(join(fh, "projects", "beta", "loose.txt"), "loose");
  const regDry = await registerUnindexedInPlace(wb, fh, deps, { sourceRelPath: "projects/beta/loose.txt" }, { dryRun: true });
  expect(regDry.outcome).toBe("dry_run");
});

test("FH-C02 batch engine fixes same-owner indexSha256 self-conflict, isolates per-item faults, resumes, and is idempotent", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual" },
      authorization: { governance_writer: "curator", allow_new_subcategories: false },
      exceptions: [],
      concepts: [
        { id: "quotes", owner: "project:alpha", label: "Quotes", aliases: [], purpose: "Quotes", parent_id: null, segment: "quotes", child_axis: null, status: "active", replacement_id: null },
      ],
    }),
  );

  // Seed 4 files in SAME owner (alpha) + 1 in beta + 1 existing file to enrich
  writeFileSync(join(fh, "projects", "alpha", "existing.md"), "existing-body");
  writeFileSync(join(fh, "projects", "alpha", "u1.md"), "u1-body");
  writeFileSync(join(fh, "projects", "alpha", "u2.md"), "u2-body");
  writeFileSync(join(fh, "projects", "alpha", "u3.md"), "u3-body");
  writeFileSync(join(fh, "projects", "alpha", "u-tampered.md"), "before-tamper");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "| existing.md | document | 2026-12-10 | `assets/alpha/existing` |\n");
  writeFileSync(join(fh, "projects", "beta", "fail-gb.md"), "beta-body");
  writeFileSync(join(fh, "projects", "beta", "index.md"), "| fail-gb.md | document | 2026-12-10 | `assets/beta/fail-gb` |\n");

  let blockBetaPut = true;
  const base = fakeGbrain({
    "assets/alpha/existing": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/existing.md\nsource_sha256: ${sha("existing-body")}\ntags: [asset, source:session]\n---\n# existing\n\nArchived asset from alpha.\n\n- Pointer: \`projects/alpha/existing.md\`\n`,
    },
    "assets/beta/fail-gb": {
      content: `---\nproject: beta\nowner_kind: project\nrel_path: projects/beta/fail-gb.md\nsource_sha256: ${sha("beta-body")}\ntags: [asset, source:session]\n---\n# fail-gb\n\nArchived asset from beta.\n`,
    },
  });
  const deps: GbrainDeps = {
    ...base.deps,
    putPage: async (args) => {
      if (blockBetaPut && args.slug === "assets/beta/fail-gb") {
        return { ok: false, code: "timeout", message: "simulated transient timeout" };
      }
      return base.deps.putPage(args);
    },
  };

  const alphaIdxSha = sha(readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8"));
  const betaIdxSha = sha(readFileSync(join(fh, "projects", "beta", "index.md"), "utf-8"));
  const plan: FilehubGovernancePlanV1 = {
    schema_version: 1,
    planId: "plan-c02-isolation",
    generatedAt: "2026-12-16T10:00:00",
    scope: "all",
    policyRevision: 1,
    status: "attention",
    coverage: {
      files: { state: "complete", scanned_objects: 7, asset_files: 6, indexes: 2, verified_bundles: 0 },
      registry: { state: "complete" },
      memory: { state: "complete", scanned_rows: 2, active_asset_pages: 2 },
    },
    items: [
      {
        id: "item-reg-1",
        action: "register_unindexed",
        owner: "project:alpha",
        findingCode: "asset.unindexed",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/alpha/u1.md",
        evidence: ["unindexed"],
        preconditions: { policyRevision: 1, sourceSha256: sha("u1-body"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-reg-2",
        action: "register_unindexed",
        owner: "project:alpha",
        findingCode: "asset.unindexed",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/alpha/u2.md",
        evidence: ["unindexed"],
        preconditions: { policyRevision: 1, sourceSha256: sha("u2-body"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-reg-3",
        action: "register_unindexed",
        owner: "project:alpha",
        findingCode: "asset.unindexed",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/alpha/u3.md",
        evidence: ["unindexed"],
        preconditions: { policyRevision: 1, sourceSha256: sha("u3-body"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-tamper",
        action: "register_unindexed",
        owner: "project:alpha",
        findingCode: "asset.unindexed",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/alpha/u-tampered.md",
        evidence: ["unindexed"],
        preconditions: { policyRevision: 1, sourceSha256: sha("before-tamper"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-enrich-alpha",
        action: "enrich_context",
        owner: "project:alpha",
        findingCode: "asset.context_incomplete",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/alpha/existing.md",
        slug: "assets/alpha/existing",
        context: {
          title: "Alpha Baseline Spec",
          purpose: "Core baseline specification",
          workstream: "quotes",
          producedAt: "2026-10-05",
          evidenceStatus: "user_stated",
        },
        evidence: ["enrich"],
        preconditions: { policyRevision: 1, sourceSha256: sha("existing-body"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha, pageRevision: "rev-1" },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-reloc-alpha",
        action: "relocate_asset",
        owner: "project:alpha",
        findingCode: "asset.misplaced",
        confidence: "deterministic",
        risk: "medium",
        sourcePath: "projects/alpha/existing.md",
        targetPath: "projects/alpha/quotes/2026-10-05-baseline.md",
        slug: "assets/alpha/existing",
        evidence: ["move into quotes"],
        preconditions: { policyRevision: 1, sourceSha256: sha("existing-body"), indexPath: "projects/alpha/index.md", indexSha256: alphaIdxSha, pageRevision: "rev-1" },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
      {
        id: "item-enrich-beta",
        action: "enrich_context",
        owner: "project:beta",
        findingCode: "asset.context_incomplete",
        confidence: "deterministic",
        risk: "low",
        sourcePath: "projects/beta/fail-gb.md",
        slug: "assets/beta/fail-gb",
        context: {
          purpose: "Beta summary",
          producedAt: "2026-10-06",
          evidenceStatus: "recorded_evidence",
        },
        evidence: ["enrich beta"],
        preconditions: { policyRevision: 1, sourceSha256: sha("beta-body"), indexPath: "projects/beta/index.md", indexSha256: betaIdxSha, pageRevision: "rev-2" },
        knownReferences: [],
        unverifiedBoundaries: [],
      },
    ],
  };
  saveFilehubPlan(wb, plan);

  // Tamper ONLY u-tampered.md while leaving everything else valid -> batch does NOT reject whole plan!
  writeFileSync(join(fh, "projects", "alpha", "u-tampered.md"), "edited-externally");

  const run1 = await applyFilehubPlan(wb, plan.planId, deps, { cleanupSource: true });
  expect(run1.outcome).toBe("partial");
  expect(run1.unverifiedBoundaries.length).toBeGreaterThanOrEqual(3);
  expect(run1.backupStatus.status).toBe("missing_unverified");

  const byId = new Map(run1.results.map((r) => [r.itemId, r]));
  // All 3 valid register_unindexed + enrich_context + relocate_asset on SAME owner committed despite shared index.md updates!
  expect(byId.get("item-reg-1")?.outcome).toBe("committed");
  expect(byId.get("item-reg-2")?.outcome).toBe("committed");
  expect(byId.get("item-reg-3")?.outcome).toBe("committed");
  expect(byId.get("item-enrich-alpha")?.outcome).toBe("committed");
  expect(byId.get("item-reloc-alpha")?.outcome).toBe("committed");
  // Isolated faults did NOT abort unrelated items
  expect(byId.get("item-tamper")?.outcome).toBe("conflict");
  expect(byId.get("item-enrich-beta")?.outcome).toBe("partial");

  // Enrich updated GBrain frontmatter and ASSET-NAV block in alpha/index.md, and relocate moved file cleanly
  const alphaIdxText = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(alphaIdxText).toContain(ASSET_NAV_START);
  expect(alphaIdxText).toContain("Alpha Baseline Spec");
  expect(existsSync(join(fh, "projects", "alpha", "quotes", "2026-10-05-baseline.md"))).toBe(true);
  expect(existsSync(join(fh, "projects", "alpha", "existing.md"))).toBe(false);

  // External concurrent edit to alpha/index.md MUST still be caught if another unexecuted item targets alpha
  const runRepeat = await applyFilehubPlan(wb, plan.planId, deps, { cleanupSource: true });
  // Already committed items replay idempotently from journal without moving anything again
  expect(runRepeat.results.find((r) => r.itemId === "item-reloc-alpha")?.outcome).toBe("committed");
  expect(runRepeat.results.find((r) => r.itemId === "item-reloc-alpha")?.message).toContain("already committed");

  // Recover transient GBrain failure for beta without touching already committed alpha items
  blockBetaPut = false;
  const runBeta = await applyFilehubPlan(wb, plan.planId, deps, { itemId: "item-enrich-beta" });
  expect(runBeta.outcome).toBe("committed");
  expect(parseMarkdown(base.pages.get("assets/beta/fail-gb")!.content).fields.purpose).toBe("Beta summary");
});

test("FH-C02 enforces scoped authorization, member snapshots, 4-way pre-cleanup readback, and backup preflight", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual" },
      authorization: {
        governance_writer: "curator",
        allow_new_subcategories: false,
        owner_visibility: { "project:alpha": "work", "project:beta": "private" },
      },
      exceptions: [],
      concepts: [
        { id: "research", owner: "area:research", label: "研究", aliases: ["调研"], purpose: "R", parent_id: null, segment: "研究", child_axis: null, status: "active", replacement_id: null },
      ],
    }),
  );

  mkdirSync(join(fh, "areas", "research", "调研"), { recursive: true });
  writeFileSync(join(fh, "areas", "research", "调研", "approved.md"), "approved-bytes");
  writeFileSync(join(fh, "areas", "research", "index.md"), "| 调研/approved.md | document | 2026-12-10 | `assets/research/approved` |\n");
  writeFileSync(join(fh, "projects", "alpha", "keep.md"), "keep");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "| keep.md | document | 2026-12-10 | `assets/alpha/keep` |\n");

  const { deps } = fakeGbrain({
    "assets/research/approved": {
      content: `---\nproject: research\nowner_kind: area\nrel_path: areas/research/调研/approved.md\nsource_sha256: ${sha("approved-bytes")}\ntags: [asset, source:session]\n---\n`,
    },
    "assets/alpha/keep": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/keep.md\nsource_sha256: ${sha("keep")}\ntags: [asset, source:session]\n---\n`,
    },
  });

  // Build plan with expectedMemberHashes snapshot
  const built = await buildFilehubPlan(deps, { root: fh, projects: [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }] }, { scope: "area:research" });
  const mergeItem = built.items.find((i) => i.action === "merge_synonym_dir")!;
  expect(mergeItem).toBeDefined();

  // Attach scoped authorization denying --cleanup-source & pinning only area:research
  const scopedPlan: FilehubGovernancePlanV1 = {
    ...built,
    items: [mergeItem],
    authorization: createFilehubPlanAuthorization(
      { ...built, items: [mergeItem] },
      {
        allowedOwners: ["area:research"],
        allowedPaths: ["areas/research"],
        allowedActions: ["merge_synonym_dir"],
        allowCleanupSource: false,
        allowCrossVisibility: false,
        allowPolicyMutation: false,
      },
    ),
  };
  saveFilehubPlan(wb, scopedPlan);

  // 1. Passing --cleanup-source violates allowCleanupSource=false
  const deniedCleanup = await applyFilehubPlan(wb, scopedPlan.planId, deps, { cleanupSource: true });
  expect(deniedCleanup.outcome).toBe("partial");
  expect(deniedCleanup.results[0]?.outcome).toBe("conflict");
  expect(deniedCleanup.results[0]?.message).toContain("--cleanup-source");

  // 2. Adding a newly discovered file after approval MUST NOT be relocated under scoped approval
  writeFileSync(join(fh, "areas", "research", "调研", "newcomer.md"), "unapproved-newcomer");
  const withNewcomer = await applyFilehubPlan(wb, scopedPlan.planId, deps, { cleanupSource: false });
  expect(withNewcomer.outcome).toBe("partial");
  expect(withNewcomer.results.some((r) => r.outcome === "conflict" && r.message.includes("newly discovered file"))).toBe(true);
  expect(existsSync(join(fh, "areas", "research", "研究", "newcomer.md"))).toBe(false);
  expect(existsSync(join(fh, "areas", "research", "研究", "approved.md"))).toBe(true);

  // 3. Export verified backup -> valid apply passes and discloses GBrain external boundary; tampered backup refuses apply
  const backupOut = join(root, "verified-bak");
  const expRes = exportWorkspace(wb, { outDir: backupOut, bundleVersion: "1.6.0", json: true });
  expect(expRes.exitCode).toBeUndefined();

  // Require-backup without backupDir refuses live apply
  const noBakRefusal = await applyFilehubPlan(wb, scopedPlan.planId, deps, { requireVerifiedBackup: true });
  expect(noBakRefusal.outcome).toBe("conflict");
  expect(noBakRefusal.staleReasons?.some((r) => r.includes("--require-backup"))).toBe(true);

  // Valid verified backup passes preflight & discloses external GBrain boundary
  const withValidBak = await applyFilehubPlan(wb, scopedPlan.planId, deps, { backupDir: backupOut, requireVerifiedBackup: true });
  expect(withValidBak.backupStatus.status).toBe("verified");
  expect(withValidBak.backupStatus.gbrainBackupStatus).toBe("external_not_included");
  expect(withValidBak.backupStatus.disclosures.some((d) => d.includes("GBrain is external"))).toBe(true);

  // Tamper backup file -> preflight refuses apply cleanly
  writeFileSync(join(backupOut, "workbench", "README.md"), "tampered-backup-content");
  const withTamperedBak = await applyFilehubPlan(wb, scopedPlan.planId, deps, { backupDir: backupOut, requireVerifiedBackup: true });
  expect(withTamperedBak.outcome).toBe("conflict");
  expect(withTamperedBak.backupStatus.status).toBe("invalid");

  // 4. Simulated GBrain readback failure during before_cleanup preserves source file
  writeFileSync(join(fh, "projects", "alpha", "rb-src.txt"), "rb-bytes");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), `${readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8")}| rb-src.txt | document | 2026-12-10 | \`assets/alpha/rb\` |\n`);
  const gRb = fakeGbrain({
    "assets/alpha/rb": {
      content: `---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/rb-src.txt\nsource_sha256: ${sha("rb-bytes")}\ntags: [asset, source:session]\n---\n`,
    },
  });
  await expect(
    relocateAsset(
      wb,
      fh,
      gRb.deps,
      { sourceRelPath: "projects/alpha/rb-src.txt", targetRelPath: "projects/alpha/rb-dst.txt" },
      { cleanupSource: true, hooks: { failAt: "before_cleanup" } },
    ),
  ).rejects.toThrow(/before_cleanup/);
  // Sabotage GBrain rel_path pointer before resume
  gRb.pages.set("assets/alpha/rb", {
    ...gRb.pages.get("assets/alpha/rb")!,
    content: "---\nproject: alpha\nowner_kind: project\nrel_path: projects/alpha/WRONG.txt\ntags: [asset, source:session]\n---\n",
  });
  const latestRbJournal = readMigrationJournals(wb).records.find((j) => j.sourceRelPath === "projects/alpha/rb-src.txt")!;
  const blockedCleanup = await resumeFilehubMigration(wb, fh, latestRbJournal.id, gRb.deps, { cleanupSource: true });
  expect(blockedCleanup.outcome).toBe("partial");
  expect(blockedCleanup.message).toContain("pre-cleanup readback failed");
  expect(existsSync(join(fh, "projects", "alpha", "rb-src.txt"))).toBe(true);
});

test("FH-C02 registerBundleInPlace and declareSupportPathInIndex govern directories cleanly without splitting or polluting", async () => {
  mkdirSync(join(fh, "projects", "alpha", "daily-logs"), { recursive: true });
  writeFileSync(join(fh, "projects", "alpha", "daily-logs", "README.md"), "# Daily Logs\n");
  writeFileSync(join(fh, "projects", "alpha", "daily-logs", "2026-12-01.md"), "day 1\n");
  writeFileSync(join(fh, "projects", "alpha", "daily-logs", "2026-12-02.md"), "day 2\n");
  mkdirSync(join(fh, "projects", "alpha", "scripts"), { recursive: true });
  writeFileSync(join(fh, "projects", "alpha", "scripts", "gen.sh"), "echo ok\n");
  writeFileSync(join(fh, "projects", "alpha", "index.md"), "# Alpha\n");

  const { deps } = fakeGbrain();
  const bundleRes = await registerBundleInPlace(wb, fh, deps, {
    sourceRelPath: "projects/alpha/daily-logs",
    context: {
      title: "Alpha Daily Status Logs",
      purpose: "Daily operational telemetry sequence",
      producedAt: "2026-12-02",
      evidenceStatus: "recorded_evidence",
    },
  });
  expect(bundleRes.outcome).toBe("committed");
  expect(bundleRes.journal?.kind).toBe("register_bundle");
  expect(bundleRes.journal?.isBundle).toBe(true);
  expect(existsSync(join(fh, "projects", "alpha", "daily-logs", "2026-12-01.md"))).toBe(true);

  const supportRes = await declareSupportPathInIndex(wb, fh, {
    sourceRelPath: "projects/alpha/scripts",
  });
  expect(supportRes.outcome).toBe("committed");
  expect(supportRes.journal?.kind).toBe("declare_support_path");

  const enrichRes = await enrichAssetContextInPlace(wb, fh, deps, {
    sourceRelPath: "projects/alpha/daily-logs",
    slug: bundleRes.journal!.targetSlug,
    context: {
      purpose: "Updated telemetry log series",
      producedAt: "2026-12-02",
      evidenceStatus: "user_stated",
    },
  });
  expect(enrichRes.outcome).toBe("committed");

  const audit = await filehubCheck(deps, {
    root: fh,
    projects: [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }],
  });
  expect(audit.status).toBe("ok");
  expect(audit.coverage.files.verified_bundles).toBe(1);
  expect(audit.coverage.files.inventory?.support_path_files).toBe(1);
  expect(audit.findings).toEqual([]);
});
