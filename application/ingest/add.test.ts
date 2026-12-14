import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { filehubInit } from "../registry/filehub.ts";
import { projectAdd } from "../registry/project.ts";
import { initWorkbench } from "../workspace/init.ts";
import { devRoot, filehubReadme, isCompiled, materializeTree } from "../../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { resolvePath } from "../../cli/paths.ts";
import { sha256Of } from "../workspace/manifest.ts";
import { addAsset } from "./add.ts";
import { filehubCheck } from "../filehub/check.ts";
import { readJournals, writeJournal } from "./journal.ts";

let root: string;
let wb: string;
let fh: string;

function fakeGbrain(overrides: Partial<GbrainDeps> = {}): {
  deps: GbrainDeps;
  pages: Map<string, GbrainPage>;
} {
  const pages = new Map<string, GbrainPage>();
  let rev = 0;
  const deps: GbrainDeps = {
    async getPage(slug) {
      const page = pages.get(slug);
      return page ? { ok: true, page } : { ok: false, code: "not_found", message: "missing" };
    },
    async putPage(args) {
      rev += 1;
      const revision = `rev-${rev}`;
      // PGLite/GBrain can fold long manifest paths on readback as YAML `>-`.
      const content = args.content.replace(/^bundle_manifest: (.{40,})$/m, "bundle_manifest: >-\n  $1");
      const tags = parseMarkdown(content).tags;
      const page: GbrainPage = {
        slug: args.slug,
        title: args.slug,
        content,
        contentHash: sha256Of(content),
        tags,
        revision,
        updatedAt: "2026-12-07",
      };
      pages.set(args.slug, page);
      return { ok: true, requestId: args.requestId, state: "committed", revision };
    },
    async listPages() {
      return { ok: true, rows: [...pages.values()].map((page) => ({ slug: page.slug, updatedAt: page.updatedAt ?? "2026-12-07T00:00:00Z" })), total: pages.size };
    },
    async getBacklinks() {
      return { ok: false, code: "not_found", message: "missing" };
    },
    async getWriteRequest() {
      return { ok: false, code: "not_found", message: "missing" };
    },
    ...overrides,
  };
  return { deps, pages };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-add-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  initWorkbench(wb, false, {
    resolvePath,
    expandTilde: (p) => p,
    isCompiled,
    devRoot,
    materialize: materializeTree,
    manifest: BUNDLE_MANIFEST,
  });
  filehubInit(fh, true, undefined, {
    resolvePath,
    expandTilde: (p) => p,
    filehubReadme,
    devRoot,
    wbRoot: wb,
  }, false);
  projectAdd(wb, "alpha", undefined, undefined, false);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("jspace add archives an inbox file, auto-bootstraps index.md, stamps sha256, and removes inbox source", async () => {
  const src = join(fh, "_inbox", "Quote Report.pdf");
  writeFileSync(src, "pdf-bytes");
  const { deps, pages } = fakeGbrain();

  const r = await addAsset(wb, { source: src, to: "alpha", summary: "Vendor quote", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(r.exitCode).toBeUndefined();
  expect((r.data as { outcome: string; sourceRemoved: boolean }).outcome).toBe("committed");
  expect((r.data as { sourceRemoved: boolean }).sourceRemoved).toBe(true);
  expect(existsSync(src)).toBe(false);

  const index = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(index).toContain("Quote Report.pdf");
  expect(index).toContain("`assets/alpha/quote-report`");

  const page = pages.get("assets/alpha/quote-report");
  expect(page).toBeDefined();
  const parsed = parseMarkdown(page!.content);
  expect(parsed.fields.project).toBe("alpha");
  expect(parsed.fields.source_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(parsed.tags).toEqual(["asset", "source:session"]);
  expect(parsed.body).toContain("Vendor quote");
});

test("invalid filehub policy blocks dry-run and ingest before index, source, or gbrain mutation", async () => {
  const src = join(fh, "_inbox", "blocked.txt");
  writeFileSync(src, "keep");
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(join(fh, ".jspace", "policy.json"), "{broken");
  const { deps, pages } = fakeGbrain();
  await expect(addAsset(wb, { source: src, to: "alpha", dryRun: true }, { gbrain: deps })).rejects.toThrow("filehub policy invalid");
  await expect(addAsset(wb, { source: src, to: "alpha" }, { gbrain: deps, sleepMs: async () => {} })).rejects.toThrow("filehub policy invalid");
  expect(existsSync(src)).toBe(true);
  expect(existsSync(join(fh, "projects", "alpha", "index.md"))).toBe(false);
  expect(pages.size).toBe(0);
});

test("valid policy revision is shown in dry-run and policy symlinks are rejected", async () => {
  const src = join(fh, "_inbox", "policy.txt");
  writeFileSync(src, "content");
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  const policyPath = join(fh, ".jspace", "policy.json");
  writeFileSync(policyPath, JSON.stringify({ schema_version: 1, revision: 12, scope: "filehub", defaults: { governance: "manual" }, authorization: { governance_writer: null }, exceptions: [], concepts: [] }));
  const result = await addAsset(wb, { source: src, to: "alpha", dryRun: true, json: true });
  expect(result.data).toMatchObject({ policy: { status: "valid", revision: 12 } });
  rmSync(policyPath);
  symlinkSync(src, policyPath);
  await expect(addAsset(wb, { source: src, to: "alpha", dryRun: true })).rejects.toThrow("filehub policy invalid");
});

test("jspace add archives an external file while keeping the original source intact", async () => {
  const ext = join(root, "outside-spec.md");
  writeFileSync(ext, "# Spec\n");
  const { deps } = fakeGbrain();

  const r = await addAsset(wb, { source: ext, to: "alpha", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(r.exitCode).toBeUndefined();
  expect((r.data as { sourceRemoved: boolean }).sourceRemoved).toBe(false);
  expect(existsSync(ext)).toBe(true);
});

test("jspace add auto-detects directory bundle + README.md entry and retains directory source", async () => {
  const dirSrc = join(fh, "_inbox", "design-kit");
  mkdirSync(join(dirSrc, "assets"), { recursive: true });
  writeFileSync(join(dirSrc, "README.md"), "# Kit\n");
  writeFileSync(join(dirSrc, "assets", "logo.txt"), "svg");
  const { deps, pages } = fakeGbrain();

  const r = await addAsset(wb, { source: dirSrc, to: "alpha", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(r.exitCode).toBeUndefined();
  expect((r.data as { outcome: string }).outcome).toBe("committed");
  expect(existsSync(dirSrc)).toBe(true);
  expect(pages.get("assets/alpha/design-kit")?.content).toContain("asset_kind: bundle");
});

test("jspace add skips duplicate content idempotently and refuses conflicting content at same target", async () => {
  const src1 = join(fh, "_inbox", "same.txt");
  writeFileSync(src1, "identical-bytes");
  const { deps } = fakeGbrain();
  await addAsset(wb, { source: src1, to: "alpha", target: "notes.txt", slug: "notes", json: true }, { gbrain: deps, sleepMs: async () => {} });

  const srcDup = join(fh, "_inbox", "same-copy.txt");
  writeFileSync(srcDup, "identical-bytes");
  const dup = await addAsset(wb, { source: srcDup, to: "alpha", target: "notes2.txt", slug: "notes2", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((dup.data as { outcome: string }).outcome).toBe("duplicate");

  const srcDiff = join(fh, "_inbox", "different.txt");
  writeFileSync(srcDiff, "different-bytes");
  await expect(
    addAsset(wb, { source: srcDiff, to: "alpha", target: "notes.txt", slug: "notes-diff", json: true }, { gbrain: deps, sleepMs: async () => {} }),
  ).rejects.toThrow(/conflicting current ownership row/);
  expect(readFileSync(join(fh, "projects", "alpha", "notes.txt"), "utf-8")).toBe("identical-bytes");

  // Unindexed pre-existing file at target also triggers target_exists without overwriting.
  writeFileSync(join(fh, "projects", "alpha", "existing.txt"), "keep-me");
  const srcExisting = join(fh, "_inbox", "new-existing.txt");
  writeFileSync(srcExisting, "overwrite-attempt");
  const conflict = await addAsset(wb, { source: srcExisting, to: "alpha", target: "existing.txt", slug: "existing", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(conflict.exitCode).toBe(1);
  expect((conflict.data as { outcome: string }).outcome).toBe("target_exists");
  expect(readFileSync(join(fh, "projects", "alpha", "existing.txt"), "utf-8")).toBe("keep-me");
});

test("jspace add stages to pending when gbrain stays locked across retries", async () => {
  const src = join(fh, "_inbox", "locked.txt");
  writeFileSync(src, "locked-content");
  const { deps } = fakeGbrain({
    async putPage() {
      return { ok: false, code: "lock", message: "db busy" };
    },
  });

  const r = await addAsset(wb, { source: src, to: "alpha", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(r.exitCode).toBe(1);
  expect((r.data as { outcome: string }).outcome).toBe("staged_pending");
  expect(existsSync(src)).toBe(true);
});

test("jspace add resolves existing area owners and rejects unknown owners", async () => {
  mkdirSync(join(fh, "areas", "finance"), { recursive: true });
  const src = join(fh, "_inbox", "tax.csv");
  writeFileSync(src, "a,b\n1,2\n");
  const { deps } = fakeGbrain();

  const ok = await addAsset(wb, { source: src, to: "finance", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(ok.exitCode).toBeUndefined();
  expect(existsSync(join(fh, "areas", "finance", "index.md"))).toBe(true);

  const missing = join(fh, "_inbox", "other.txt");
  writeFileSync(missing, "x");
  await expect(addAsset(wb, { source: missing, to: "nobody" }, { gbrain: deps, sleepMs: async () => {} })).rejects.toThrow(
    /unknown asset owner/,
  );
});

test("resource owner accepts single file and bundle with index and GBrain readback", async () => {
  const ownerRoot = join(fh, "resources", "manuals");
  mkdirSync(ownerRoot, { recursive: true });
  writeFileSync(join(ownerRoot, "index.md"), "---\ntype: resource-index\nowner: manuals\n---\n# Manuals\n");
  const { deps, pages } = fakeGbrain();
  const single = join(fh, "_inbox", "guide.pdf");
  writeFileSync(single, "guide bytes");
  const first = await addAsset(wb, { source: single, to: "resource:manuals", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((first.data as { outcome: string }).outcome).toBe("committed");
  expect(pages.get("assets/manuals/guide")?.content).toContain("owner_kind: resource");
  expect(readFileSync(join(ownerRoot, "index.md"), "utf-8")).toContain("assets/manuals/guide");

  const bundle = join(fh, "_inbox", "robot-kit");
  mkdirSync(bundle);
  writeFileSync(join(bundle, "README.md"), "# Kit\n");
  writeFileSync(join(bundle, "diagram.txt"), "diagram");
  const second = await addAsset(wb, { source: bundle, to: "manuals", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((second.data as { outcome: string }).outcome).toBe("committed");
  expect(pages.get("assets/manuals/robot-kit")?.content).toContain("asset_kind: bundle");
  expect(pages.get("assets/manuals/robot-kit")?.content).toContain("bundle_manifest: >-\n  resources/manuals/.jspace/bundles/");
  const audit = await filehubCheck(deps, { root: fh, projects: [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }] });
  expect(audit.status).toBe("ok");
  expect(audit.coverage.files.verified_bundles).toBe(1);
  expect(audit.findings).toHaveLength(0);
});

test("owner collision and resource without index are rejected before any write", async () => {
  const src = join(fh, "_inbox", "candidate.txt");
  writeFileSync(src, "candidate");
  const { deps } = fakeGbrain();
  mkdirSync(join(fh, "resources", "alpha"), { recursive: true });
  writeFileSync(join(fh, "resources", "alpha", "index.md"), "# Alpha\n");
  await expect(addAsset(wb, { source: src, to: "alpha" }, { gbrain: deps })).rejects.toThrow(/multiple kinds/);
  await expect(addAsset(wb, { source: src, to: "resource:alpha" }, { gbrain: deps })).rejects.toThrow(/multiple kinds/);
  expect(existsSync(join(fh, "projects", "alpha", "index.md"))).toBe(false);
  mkdirSync(join(fh, "resources", "manuals"), { recursive: true });
  await expect(addAsset(wb, { source: src, to: "resource:manuals" }, { gbrain: deps })).rejects.toThrow(/resource owner index missing/);
  await expect(addAsset(wb, { source: src, to: "resource:manuals", dryRun: true }, { gbrain: deps })).rejects.toThrow(/resource owner index missing/);
  writeFileSync(join(fh, "resources", "manuals", "index.md"), "---\ntype: area-index\nowner: other\n---\n");
  await expect(addAsset(wb, { source: src, to: "resource:manuals", dryRun: true }, { gbrain: deps })).rejects.toThrow(/resource index type/);
  writeFileSync(join(fh, "resources", "manuals", "index.md"), "---\ntype: resource-index\nowner: other\n---\n");
  await expect(addAsset(wb, { source: src, to: "resource:manuals", dryRun: true }, { gbrain: deps })).rejects.toThrow(/resource index owner must be manuals/);
  expect(existsSync(src)).toBe(true);
});

test("owner IDs that fold to an existing area or resource are rejected", async () => {
  const src = join(fh, "_inbox", "candidate.txt");
  writeFileSync(src, "candidate");
  mkdirSync(join(fh, "areas", "Manuals"), { recursive: true });
  mkdirSync(join(fh, "resources", "manuals"), { recursive: true });
  writeFileSync(join(fh, "resources", "manuals", "index.md"), "# Manuals\n");
  await expect(addAsset(wb, { source: src, to: "resource:manuals", dryRun: true })).rejects.toThrow(/Unicode\/case normalization/);
  expect(existsSync(join(fh, "resources", "manuals", "candidate.txt"))).toBe(false);
});

test.skipIf(process.platform === "win32")("area and resources root symlinks are not accepted as owners", async () => {
  const areaTarget = join(fh, "areas", "real");
  mkdirSync(areaTarget, { recursive: true });
  writeFileSync(join(areaTarget, "index.md"), "# Real area\n");
  symlinkSync(areaTarget, join(fh, "areas", "linked"));
  const resourcesTarget = join(fh, "resources-target");
  mkdirSync(join(resourcesTarget, "manuals"), { recursive: true });
  writeFileSync(join(resourcesTarget, "manuals", "index.md"), "---\ntype: resource-index\nowner: manuals\n---\n");
  rmSync(join(fh, "resources"), { recursive: true, force: true });
  symlinkSync(resourcesTarget, join(fh, "resources"));
  const source = join(fh, "_inbox", "candidate.txt");
  writeFileSync(source, "candidate");
  const { deps } = fakeGbrain();
  await expect(addAsset(wb, { source, to: "area:linked" }, { gbrain: deps })).rejects.toThrow(/no existing area/);
  await expect(addAsset(wb, { source, to: "resource:manuals" }, { gbrain: deps })).rejects.toThrow(/no existing resource owner/);
});

test("jspace add retains non-inbox filehub source and rejects --entry on regular file", async () => {
  mkdirSync(join(fh, "areas", "notes"), { recursive: true });
  const fhExternal = join(fh, "areas", "notes", "ref.txt");
  writeFileSync(fhExternal, "keep-in-areas");
  const { deps } = fakeGbrain();

  await expect(
    addAsset(wb, { source: fhExternal, to: "alpha", entry: "README.md" }, { gbrain: deps, sleepMs: async () => {} }),
  ).rejects.toThrow(/--entry is only valid when source is a directory/);
  expect(existsSync(join(fh, "projects", "alpha", "index.md"))).toBe(false);

  const r = await addAsset(wb, { source: fhExternal, to: "alpha", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(r.exitCode).toBeUndefined();
  expect((r.data as { sourceRemoved: boolean }).sourceRemoved).toBe(false);
  expect(existsSync(fhExternal)).toBe(true);
});

test("jspace add supports --dry-run, --retain-source, relative _inbox path from wb, and cross-project same-bytes", async () => {
  projectAdd(wb, "beta", undefined, undefined, false);
  const src = join(fh, "_inbox", "shared-spec.md");
  writeFileSync(src, "shared-spec-bytes");
  const { deps } = fakeGbrain();

  // --dry-run does not create index.md or copy file
  const dry = await addAsset(wb, { source: "_inbox/shared-spec.md", to: "alpha", dryRun: true, json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((dry.data as { outcome: string }).outcome).toBe("dry_run");
  expect(existsSync(join(fh, "projects", "alpha", "index.md"))).toBe(false);

  // --retain-source + relative _inbox/... from wb cwd preserves inbox source
  const resAlpha = await addAsset(wb, { source: "_inbox/shared-spec.md", to: "alpha", retainSource: true, cwd: wb, json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((resAlpha.data as { outcome: string; sourceRemoved: boolean }).outcome).toBe("committed");
  expect((resAlpha.data as { sourceRemoved: boolean }).sourceRemoved).toBe(false);
  expect(existsSync(src)).toBe(true);

  // Same bytes into a DIFFERENT project beta succeeds (no cross-project false duplicate)
  const resBeta = await addAsset(wb, { source: src, to: "beta", json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect((resBeta.data as { outcome: string; sourceRemoved: boolean }).outcome).toBe("committed");
  expect((resBeta.data as { sourceRemoved: boolean }).sourceRemoved).toBe(true);
  expect(existsSync(src)).toBe(false);
});

test("jspace add recovers a cleanup-pending journal when _inbox source is already gone", async () => {
  const src = join(fh, "_inbox", "vanished.txt");
  writeFileSync(src, "vanished-bytes");
  const { deps } = fakeGbrain();
  await addAsset(wb, { source: src, to: "alpha", retainSource: true, json: true }, { gbrain: deps, sleepMs: async () => {} });
  const j = readJournals(wb).records[0]!;
  if (j.schema_version !== 2) throw new Error("expected v2");
  // Simulate crash right after unlink before writing committed.
  writeJournal(wb, { ...j, status: "failed", failedStep: "committed", failureReason: "source cleanup pending" });
  rmSync(src, { force: true });

  const recovered = await addAsset(wb, { source: "_inbox/vanished.txt", to: "alpha", cwd: wb, json: true }, { gbrain: deps, sleepMs: async () => {} });
  expect(recovered.exitCode).toBeUndefined();
  expect((recovered.data as { outcome: string }).outcome).toBe("committed");
  expect(readJournals(wb).records[0]!.status).toBe("committed");
});
