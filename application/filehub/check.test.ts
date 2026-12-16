// application/filehub/check.test.ts — contract tests for cross-store filehub audit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  aggregateForMembers,
  bundleManifestRelPath,
  serializeAssetBundleManifest,
} from "../../core/contracts/asset-bundle.ts";
import type { GbrainDeps, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { filehubCheck, renderFilehubCheck, type FilehubRegistryProject } from "./check.ts";

let fh: string;
const PROJECTS: FilehubRegistryProject[] = [{ id: "acme", asset_rel_path: "projects/acme", status: "active" }];

beforeEach(() => {
  fh = mkdtempSync(join(tmpdir(), "jspace-fh-check-"));
  mkdirSync(join(fh, "projects", "acme"), { recursive: true });
});

afterEach(() => {
  rmSync(fh, { recursive: true, force: true });
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fakeGbrain(
  pages: Record<string, { content: string; tags?: string[] }>,
  listFail?: { code: "timeout"; message: string },
): GbrainDeps {
  return {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const p = pages[slug];
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: { slug, revision: "r1", contentHash: "h", content: p.content, tags: p.tags ?? ["asset", "source:session"] },
      };
    },
    listPages: async () =>
      listFail
        ? { ok: false, code: listFail.code, message: listFail.message }
        : { ok: true, rows: Object.keys(pages).map((slug) => ({ slug, updatedAt: "2026-12-07T00:00:00Z" })) },
    putPage: async () => ({ ok: false, code: "process_error", message: "read-only" }),
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };
}

test("clean filehub + matching gbrain page + sha256 + .extract.md companion passes", async () => {
  const bytes = "spec body\n";
  writeFileSync(join(fh, "projects", "acme", "2026-12-07-spec.txt"), bytes);
  writeFileSync(join(fh, "projects", "acme", "2026-12-07-spec.txt.extract.md"), "# extract\n");
  writeFileSync(
    join(fh, "projects", "acme", "index.md"),
    "| 文件 | 类型 | 日期 | gbrain slug |\n| --- | --- | --- | --- |\n| 2026-12-07-spec.txt | document | 2026-12-07 | `assets/acme/spec` |\n",
  );

  const report = await filehubCheck(
    fakeGbrain({
      "assets/acme/spec": {
        content: `---\nproject: acme\nrel_path: projects/acme/2026-12-07-spec.txt\nsource_sha256: ${sha(bytes)}\ntags: [asset, source:session]\n---\n# Spec\n`,
      },
    }),
    { root: fh, projects: PROJECTS },
  );
  expect(report.status).toBe("ok");
  expect(report.findings).toHaveLength(0);
  expect(renderFilehubCheck(report).exitCode).toBeUndefined();
});

test("filehub check reports malformed policy using the policy root cause", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(join(fh, ".jspace", "policy.json"), "{broken");
  const report = await filehubCheck(fakeGbrain({}), { root: fh, projects: PROJECTS });
  expect(report.findings.some((f) => f.code === "filehub.policy.invalid" && f.path === ".jspace/policy.json")).toBe(true);
});

test("flags missing file, missing/mismatched page, sha256 mismatch, and unindexed disk file", async () => {
  writeFileSync(join(fh, "projects", "acme", "real.txt"), "new-bytes");
  writeFileSync(join(fh, "projects", "acme", "orphan.txt"), "unindexed");
  writeFileSync(
    join(fh, "projects", "acme", "index.md"),
    [
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "| real.txt | document | 2026-12-07 | assets/acme/real |",
      "| ghost.txt | document | 2026-12-07 | assets/acme/ghost |",
    ].join("\n"),
  );

  const report = await filehubCheck(
    fakeGbrain({
      "assets/acme/real": {
        content: `---\nproject: acme\nrel_path: projects/acme/wrong.txt\nsource_sha256: ${"0".repeat(64)}\ntags: [asset, source:session]\n---\n`,
      },
      "assets/acme/orphan-page": {
        content: "---\nproject: acme\nrel_path: projects/acme/ghost.txt\ntags: [asset, source:session]\n---\n",
      },
    }),
    { root: fh, projects: PROJECTS },
  );

  expect(report.status).toBe("attention");
  const codes = report.findings.map((f) => f.code);
  expect(codes).toContain("asset.file_missing");
  expect(codes).toContain("asset.page_missing");
  expect(codes).toContain("asset.rel_path_mismatch");
  expect(codes).toContain("asset.sha256_mismatch");
  expect(codes).toContain("asset.unindexed");
  expect(codes).toContain("asset.page_unindexed");
});

test("verifies valid bundle manifest and flags tampered member hash", async () => {
  mkdirSync(join(fh, "projects", "acme", "kit"), { recursive: true });
  writeFileSync(join(fh, "projects", "acme", "kit", "README.md"), "hello bundle\n");
  writeFileSync(
    join(fh, "projects", "acme", "index.md"),
    "| kit/README.md | bundle | 2026-12-07 | assets/acme/kit |\n",
  );
  const memberSha = sha("hello bundle\n");
  const members = [{ path: "README.md", kind: "file" as const, size: 13, sha256: memberSha, executable: false }];
  const agg = aggregateForMembers(members);
  const manRel = bundleManifestRelPath("projects/acme", "assets/acme/kit");
  const manifestText = serializeAssetBundleManifest({
    schema_version: 1,
    kind: "asset-bundle",
    ownerKind: "project",
    ownerId: "acme",
    slug: "assets/acme/kit",
    rootRelPath: "projects/acme/kit",
    entry: "README.md",
    source: { label: "inbox/kit" },
    members,
    aggregateSha256: agg,
  });
  mkdirSync(dirname(join(fh, manRel)), { recursive: true });
  writeFileSync(join(fh, manRel), manifestText);
  const manSha = sha(manifestText);

  const gbrain = fakeGbrain({
    "assets/acme/kit": {
      content: [
        "---",
        "project: acme",
        "asset_kind: bundle",
        "rel_path: projects/acme/kit/README.md",
        "bundle_root: projects/acme/kit",
        `bundle_manifest: ${manRel}`,
        `bundle_sha256: ${agg}`,
        `bundle_manifest_sha256: ${manSha}`,
        "tags: [asset, source:session]",
        "---",
      ].join("\n"),
    },
  });

  const clean = await filehubCheck(gbrain, { root: fh, projects: PROJECTS });
  expect(clean.status).toBe("ok");
  expect(clean.coverage.files.verified_bundles).toBe(1);

  writeFileSync(join(fh, "projects", "acme", "kit", "README.md"), "tampered!\n");
  const tampered = await filehubCheck(gbrain, { root: fh, projects: PROJECTS });
  expect(tampered.findings.map((f) => f.code)).toContain("bundle.verify_failed");
});

test("degrades to partial when gbrain inventory fails", async () => {
  const report = await filehubCheck(
    fakeGbrain({}, { code: "timeout", message: "gbrain down" }),
    { root: fh, projects: PROJECTS },
  );
  expect(report.status).toBe("partial");
  expect(report.coverage.memory.state).toBe("unknown");
});

test.skipIf(process.platform === "win32")("symlinked resources root is partial and never scanned", async () => {
  const outside = join(fh, "outside-resources");
  mkdirSync(join(outside, "manuals"), { recursive: true });
  writeFileSync(join(outside, "manuals", "manual.txt"), "outside filehub root");
  writeFileSync(join(outside, "manuals", "index.md"), "| manual.txt | document | 2026-12-07 | assets/manuals/manual |\n");
  rmSync(join(fh, "resources"), { recursive: true, force: true });
  symlinkSync(outside, join(fh, "resources"));
  const report = await filehubCheck(fakeGbrain({}), { root: fh, projects: PROJECTS });
  expect(report.status).toBe("partial");
  expect(report.coverage.files.state).toBe("partial");
  expect(report.findings.map((finding) => finding.code)).toContain("filehub.resources_root_invalid");
  expect(report.findings.some((finding) => finding.path === "resources/manuals/manual.txt")).toBe(false);
});

test("FH-03 audits archive, broken/mismatched references, structural drift, exemptions, and bounded truncation", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual" },
      authorization: { governance_writer: "curator", allow_new_subcategories: false },
      exceptions: [{ owner: "project:acme", path: "exempt-deep/a/b/c/d", reason: "Allowed deep legacy dir" }],
      concepts: [
        {
          id: "specs",
          owner: "project:acme",
          label: "Specs",
          aliases: ["设计稿"],
          purpose: "Specs",
          parent_id: null,
          segment: "specs",
          child_axis: null,
          status: "active",
          replacement_id: null,
        },
        {
          id: "old-specs",
          owner: "project:acme",
          label: "OldSpecs",
          aliases: [],
          purpose: "Deprecated",
          parent_id: null,
          segment: "old-specs",
          child_axis: null,
          status: "deprecated",
          replacement_id: "specs",
        },
      ],
    }),
  );

  // Archive files stay cold and are NOT flagged as unindexed
  mkdirSync(join(fh, "archive", "2024"), { recursive: true });
  writeFileSync(join(fh, "archive", "2024", "old.pdf"), "archived");

  // Duplicate canonical content + broken/mismatched references + structure drift + exemptions
  writeFileSync(join(fh, "projects", "acme", "a.txt"), "dup-bytes");
  writeFileSync(join(fh, "projects", "acme", "b.txt"), "dup-bytes");
  mkdirSync(join(fh, "projects", "acme", "设计稿"), { recursive: true });
  mkdirSync(join(fh, "projects", "acme", "old-specs"), { recursive: true });
  mkdirSync(join(fh, "projects", "acme", "random-dir"), { recursive: true });
  mkdirSync(join(fh, "projects", "acme", "exempt-deep", "a", "b", "c", "d"), { recursive: true });
  writeFileSync(join(fh, "projects", "acme", "exempt-deep", "a", "b", "c", "d", "note.txt"), "exempt-bytes");
  // Extra owner without index.md
  mkdirSync(join(fh, "areas", "orphan-area"), { recursive: true });
  writeFileSync(join(fh, "areas", "orphan-area", "loose.txt"), "loose");

  writeFileSync(
    join(fh, "projects", "acme", "index.md"),
    [
      "# Acme",
      "| a.txt | document | 2026-12-14 | `assets/acme/a` |",
      "| b.txt | document | 2026-12-14 | `assets/acme/b` |",
      "| exempt-deep/a/b/c/d/note.txt | document | 2026-12-14 | `assets/acme/exempt` |",
      "<!-- JSPACE:ASSET-REFERENCES:START -->",
      `- [a.txt](a.txt) \`assets/acme/a\` \`sha256:${"f".repeat(64)}\``,
      "- [missing.pdf](missing.pdf) `assets/acme/missing`",
      "<!-- JSPACE:ASSET-REFERENCES:END -->",
      "",
    ].join("\n"),
  );

  const gbrain = fakeGbrain({
    "assets/acme/a": { content: `---\nproject: acme\nrel_path: projects/acme/a.txt\nsource_sha256: ${sha("dup-bytes")}\ntags: [asset, source:session]\n---\n` },
    "assets/acme/b": { content: `---\nproject: acme\nrel_path: projects/acme/b.txt\nsource_sha256: ${sha("dup-bytes")}\ntags: [asset, source:session]\n---\n` },
    "assets/acme/exempt": { content: `---\nproject: acme\nrel_path: projects/acme/exempt-deep/a/b/c/d/note.txt\nsource_sha256: ${sha("exempt-bytes")}\ntags: [asset, source:session]\n---\n` },
  });

  const report = await filehubCheck(gbrain, { root: fh, projects: PROJECTS });
  const codes = report.findings.map((f) => f.code);
  expect(codes).toContain("filehub.index_missing");
  expect(codes).toContain("asset.reference_broken");
  expect(codes).toContain("asset.reference_digest_mismatch");
  expect(codes).toContain("filehub.structure.duplicate_content");
  expect(codes).toContain("filehub.structure.synonym_dir");
  expect(codes).toContain("filehub.structure.deprecated_concept");
  expect(codes).toContain("filehub.structure.unapproved_dir");
  expect(codes).toContain("filehub.structure.empty_dir");
  expect(report.findings.some((f) => f.path === "archive/2024/old.pdf")).toBe(false);
  expect(report.findings.some((f) => f.path?.startsWith("projects/acme/exempt-deep"))).toBe(false);
  expect(report.coverage.domains?.archive).toBe("complete");

  // Bounded maxScanObjects forces partial status
  const bounded = await filehubCheck(gbrain, { root: fh, projects: PROJECTS }, { maxScanObjects: 2 });
  expect(bounded.status).toBe("partial");
  expect(bounded.coverage.files.state).toBe("partial");
  expect(bounded.coverage.files.truncated).toBe(true);
  expect(bounded.findings.map((f) => f.code)).toContain("filehub.files.partial");
});

test("FH-03 supports resumable bounded GBrain pagination without falsely claiming complete", async () => {
  const pages = [
    { slug: "assets/acme/one", updatedAt: "2026-12-14T00:00:01Z" },
    { slug: "assets/acme/two", updatedAt: "2026-12-14T00:00:02Z" },
  ];
  const pagedGbrain: GbrainDeps = {
    getPage: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    listPages: async (opts) => {
      const start = opts?.cursor?.updatedAfterSlug === "assets/acme/one" ? 1 : 0;
      const row = pages[start];
      return start === 0
        ? { ok: true, rows: [row!], nextCursor: { updatedAfter: row!.updatedAt, updatedAfterSlug: row!.slug } }
        : { ok: true, rows: [row!] };
    },
    putPage: async () => ({ ok: false, code: "process_error", message: "read-only" }),
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };

  const first = await filehubCheck(pagedGbrain, { root: fh, projects: PROJECTS }, { maxListPages: 1 });
  expect(first.status).toBe("partial");
  expect(first.coverage.memory.state).toBe("partial");
  expect(first.coverage.memory.nextCursor).toEqual({ updatedAfter: "2026-12-14T00:00:01Z", updatedAfterSlug: "assets/acme/one" });

  const resumed = await filehubCheck(pagedGbrain, { root: fh, projects: PROJECTS }, { cursor: first.coverage.memory.nextCursor });
  expect(resumed.coverage.memory.state).toBe("complete");
  expect(resumed.coverage.memory.nextCursor).toBeUndefined();
});

test("FH-C02 expands read-only audit coverage across top-level, archive, support_paths, and non-traversed excluded/sensitive dirs", async () => {
  // No .jspace/policy.json at start -> must stay read-only (never create policy.json)
  // 1. Registered current asset + support_paths script under projects/acme
  writeFileSync(join(fh, "projects", "acme", "spec.pdf"), "spec-bytes");
  writeFileSync(join(fh, "projects", "acme", "root-unindexed.md"), "loose-in-owner-root");
  mkdirSync(join(fh, "projects", "acme", "scripts", "nested"), { recursive: true });
  writeFileSync(join(fh, "projects", "acme", "scripts", "nested", "deploy.sh"), "echo hi");
  writeFileSync(
    join(fh, "projects", "acme", "index.md"),
    [
      "---",
      "support_paths:",
      "  - scripts",
      "---",
      "# Acme",
      "| spec.pdf | document | 2026-12-16 | `assets/acme/spec` |",
      "",
    ].join("\n"),
  );

  // 2. Archive cold files (counted in archive_files, NOT flagged as asset.unindexed)
  mkdirSync(join(fh, "archive", "2025"), { recursive: true });
  writeFileSync(join(fh, "archive", "2025", "closed.pdf"), "old");

  // 3. Top-level loose file, top-level empty dir, top-level non-empty dir
  writeFileSync(join(fh, "stray-top.txt"), "top");
  mkdirSync(join(fh, "EmptyTopDir"), { recursive: true });
  mkdirSync(join(fh, "TempStaging"), { recursive: true });
  writeFileSync(join(fh, "TempStaging", "draft.md"), "staging");

  // 4. Explicit excluded top-level sensitive dir & restricted secrets dir with canary files inside (MUST NOT traverse or report inner names)
  mkdirSync(join(fh, "PrivateVault", "deep"), { recursive: true });
  writeFileSync(join(fh, "PrivateVault", "deep", "canary-private-secret.txt"), "top-secret");
  mkdirSync(join(fh, "projects", "acme", "secrets"), { recursive: true });
  writeFileSync(join(fh, "projects", "acme", "secrets", "canary-api-token.txt"), "tok");

  let putCalled = 0;
  const gbrain: GbrainDeps = {
    ...fakeGbrain({
      "assets/acme/spec": {
        content: `---\nproject: acme\nrel_path: projects/acme/spec.pdf\nsource_sha256: ${sha("spec-bytes")}\ntags: [asset, source:session]\n---\n# spec\n`,
      },
    }),
    putPage: async () => {
      putCalled++;
      return { ok: false, code: "process_error", message: "read-only" };
    },
  };

  const report = await filehubCheck(
    gbrain,
    { root: fh, projects: PROJECTS },
    { excludedPaths: ["PrivateVault"] },
  );

  const inv = report.coverage.files.inventory!;
  expect(inv.registered_current_assets).toBe(1);
  expect(inv.owner_unindexed_files).toBe(1);
  expect(inv.owner_root_unindexed_files).toBe(1);
  expect(inv.support_paths_declared).toBe(1);
  expect(inv.support_path_files).toBe(1);
  expect(inv.archive_files).toBe(1);
  expect(inv.top_level_loose_files).toEqual(["stray-top.txt"]);
  expect(inv.top_level_nonstandard_dirs).toEqual([
    { path: "EmptyTopDir", kind: "empty", coverage: "complete" },
    {
      path: "PrivateVault",
      kind: "excluded_policy",
      coverage: "excluded",
      reason: "excluded via audit options (PrivateVault)",
    },
    { path: "TempStaging", kind: "non_empty", coverage: "complete" },
  ]);
  expect(inv.excluded_paths.some((e) => e.path === "PrivateVault" && e.coverage === "excluded")).toBe(true);
  expect(inv.excluded_paths.some((e) => e.path === "projects/acme/secrets" && e.coverage === "excluded")).toBe(true);
  expect(report.coverage.domains?.excluded).toBe("excluded");
  expect(report.coverage.files.archive_files).toBe(1);

  // Canary files inside excluded/sensitive directories MUST NEVER appear in findings or inventory
  const serialized = JSON.stringify(report);
  expect(serialized).not.toContain("canary-private-secret.txt");
  expect(serialized).not.toContain("canary-api-token.txt");
  expect(report.findings.some((f) => f.path === "projects/acme/scripts/nested/deploy.sh")).toBe(false);
  expect(report.findings.some((f) => f.path === "archive/2025/closed.pdf")).toBe(false);
  expect(report.findings.map((f) => f.code)).toEqual(
    expect.arrayContaining([
      "filehub.top_level.loose_file",
      "filehub.top_level.empty_dir",
      "filehub.top_level.nonstandard_dir",
      "asset.unindexed",
    ]),
  );

  // Read-only guarantee: policy.json not auto-created, GBrain not written, files untouched
  expect(existsSync(join(fh, ".jspace", "policy.json"))).toBe(false);
  expect(putCalled).toBe(0);
  expect(renderFilehubCheck(report).lines.some((l) => l.includes("inventory:"))).toBe(true);
});
