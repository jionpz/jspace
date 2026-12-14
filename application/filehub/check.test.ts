// application/filehub/check.test.ts — contract tests for cross-store filehub audit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const manRel = bundleManifestRelPath("acme", "kit");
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
