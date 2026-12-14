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
import type { GbrainDeps, GbrainPage, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { filehubCheck } from "./check.ts";
import { parseOwnerIndex } from "./index-parse.ts";
import {
  applyFilehubPlan,
  readMigrationJournals,
  registerUnindexedInPlace,
  relocateAsset,
  resumeFilehubMigration,
} from "./migrate.ts";
import { buildFilehubPlan, saveFilehubPlan } from "./plan.ts";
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
