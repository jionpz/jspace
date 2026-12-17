// application/workspace/backup.test.ts — tests for machine-independent export,
// SHA-256 verification, tamper rejection, and clean-environment DR restore.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { HUB_FILE, LOCAL_FILE } from "../../core/contracts/files.ts";
import { isAbsolutePath } from "../../core/contracts/paths.ts";
import { projectAdd } from "../registry/project.ts";
import { addAsset } from "../ingest/add.ts";
import { initWorkbench } from "./init.ts";
import { EXPORT_MANIFEST_FILE, exportWorkspace, restoreWorkspace, verifyBackup, type ExportManifestV1 } from "./backup.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { createHash } from "node:crypto";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };
const created: string[] = [];

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  created.push(d);
  return d;
}

afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true });
});

function setupSourceWorkbench(): { wb: string; fh: string } {
  const base = mkTmp("jspace-bk-src-");
  const wb = join(base, "wb");
  const fh = join(base, "fh");
  initWorkbench(wb, false, initDeps);
  mkdirSync(join(fh, "_inbox"), { recursive: true });
  mkdirSync(join(wb, "workspace", "files"), { recursive: true });
  writeFileSync(join(wb, "workspace", "files", "README.md"), "# Files\n");
  writeFileSync(
    join(wb, HUB_FILE),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [{ id: "filehub", type: "filehub", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }] }],
      projects: [],
    }),
  );
  writeFileSync(
    join(wb, LOCAL_FILE),
    JSON.stringify({ schema_version: 1, installation_id: "source-inst-1", bindings: { "filehub-path": fh } }),
  );
  return { wb, fh };
}

function fakeGbrain(): GbrainDeps {
  const pages = new Map<string, string>();
  return {
    getPage: async (slug) => {
      const c = pages.get(slug);
      return c
        ? { ok: true, page: { slug, revision: "r1", contentHash: createHash("sha256").update(c).digest("hex"), content: c, tags: ["asset", "source:session"] } }
        : { ok: false, code: "not_found", message: "not_found" };
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (i) => {
      pages.set(i.slug, i.content);
      return { ok: true, requestId: i.requestId, state: "committed", revision: "r1" };
    },
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };
}

test("exportWorkspace creates portable manifest without absolute paths or local.json, verifyBackup passes, and restore recovers cleanly", async () => {
  const { wb, fh } = setupSourceWorkbench();
  projectAdd(wb, "alpha", undefined, undefined, false);
  const resourceRoot = join(fh, "resources", "manuals");
  mkdirSync(resourceRoot, { recursive: true });
  writeFileSync(join(resourceRoot, "index.md"), "---\ntype: resource-index\nowner: manuals\n---\n# Manuals\n");
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  const policyBytes = Buffer.from('{\n  "schema_version": 1,\n  "revision": 1,\n  "scope": "filehub",\n  "defaults": { "governance": "manual" },\n  "authorization": { "governance_writer": null },\n  "exceptions": [],\n  "concepts": []\n}\n');
  writeFileSync(join(fh, ".jspace", "policy.json"), policyBytes);
  const inboxFile = join(fh, "_inbox", "spec.bin");
  const binBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
  writeFileSync(inboxFile, binBytes);
  const addRes = await addAsset(wb, { source: inboxFile, to: "alpha", json: true }, { gbrain: fakeGbrain(), sleepMs: async () => {} });
  const ingestedTarget = (addRes.data as { target: string }).target;
  const relInFh = relative(realpathSync(fh), realpathSync(ingestedTarget));

  const resourceSingle = join(fh, "_inbox", "reference.txt");
  const resourceSingleBytes = Buffer.from("resource reference\0\xff");
  writeFileSync(resourceSingle, resourceSingleBytes);
  const resourceSingleRes = await addAsset(wb, { source: resourceSingle, to: "resource:manuals", json: true }, { gbrain: fakeGbrain(), sleepMs: async () => {} });
  const relResourceSingle = relative(realpathSync(fh), realpathSync((resourceSingleRes.data as { target: string }).target));
  const bundleSource = join(fh, "_inbox", "manual-kit");
  mkdirSync(bundleSource);
  const bundleEntryBytes = Buffer.from("# Manual kit\n");
  const bundleMemberBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff]);
  writeFileSync(join(bundleSource, "README.md"), bundleEntryBytes);
  writeFileSync(join(bundleSource, "diagram.bin"), bundleMemberBytes);
  const bundleRes = await addAsset(wb, { source: bundleSource, to: "resource:manuals", json: true }, { gbrain: fakeGbrain(), sleepMs: async () => {} });
  const bundleTarget = (bundleRes.data as { target: string }).target;
  const relBundleRoot = relative(realpathSync(fh), realpathSync(bundleTarget)).replace(/\\/g, "/");
  const indexBytes = readFileSync(join(resourceRoot, "index.md"));

  const outDir = join(mkTmp("jspace-bk-out-"), "backup");
  const exp = exportWorkspace(wb, { outDir, bundleVersion: BUNDLE_MANIFEST.bundle_version, json: true });
  const expData = exp.data as { filehub_included: boolean; memory_status: string; files: number };
  expect(expData.filehub_included).toBe(true);
  expect(expData.memory_status).toBe("external_not_included");
  expect(expData.files).toBeGreaterThan(0);

  const mf = JSON.parse(readFileSync(join(outDir, EXPORT_MANIFEST_FILE), "utf-8")) as ExportManifestV1;
  expect(mf.files.every((f) => !isAbsolutePath(f.rel) && !f.rel.includes("\\"))).toBe(true);
  expect(mf.files.some((f) => f.rel === "workbench/.jspace/local.json")).toBe(false);
  expect(mf.files.some((f) => f.rel.startsWith("filehub/projects/alpha/"))).toBe(true);
  expect(mf.files.some((f) => f.rel === "filehub/.jspace/policy.json")).toBe(true);
  expect(mf.files.some((f) => f.rel === "filehub/resources/manuals/index.md")).toBe(true);
  expect(mf.files.some((f) => f.rel.startsWith("filehub/resources/manuals/.jspace/bundles/"))).toBe(true);
  expect(mf.files.some((f) => f.rel === `filehub/${relBundleRoot}/README.md`)).toBe(true);

  const ver = verifyBackup(outDir, true);
  expect(ver.exitCode).toBeUndefined();
  expect((ver.data as { ok: boolean }).ok).toBe(true);

  // Restore into a completely fresh target location
  const cleanRoot = mkTmp("jspace-bk-restore-");
  const targetWb = join(cleanRoot, "wb-restored");
  const targetFh = join(cleanRoot, "fh-restored");
  const rest = restoreWorkspace(outDir, { targetDir: targetWb, filehubDir: targetFh, json: true }, { manifest: BUNDLE_MANIFEST });
  const restData = rest.data as { installation_id: string; filehub_dir: string; restored_files: number; rto_ms: number; memory_status: string };
  expect(restData.installation_id).not.toBe("source-inst-1");
  expect(restData.memory_status).toBe("external_not_included");
  expect(rest.warnings?.some((w) => w.includes("NOT included"))).toBe(true);
  const local = JSON.parse(readFileSync(join(targetWb, LOCAL_FILE), "utf-8")) as { installation_id: string; bindings: Record<string, string> };
  expect(local.installation_id).toBe(restData.installation_id);
  expect(local.bindings["filehub-path"]).toBe(realpathSync(targetFh));
  expect(readFileSync(join(targetFh, relInFh))).toEqual(binBytes);
  expect(readFileSync(join(targetFh, ".jspace", "policy.json")).equals(policyBytes)).toBe(true);
  expect(readFileSync(join(targetFh, "resources", "manuals", "index.md")).equals(indexBytes)).toBe(true);
  expect(readFileSync(join(targetFh, relResourceSingle))).toEqual(resourceSingleBytes);
  expect(readFileSync(join(targetFh, relBundleRoot, "README.md"))).toEqual(bundleEntryBytes);
  expect(readFileSync(join(targetFh, relBundleRoot, "diagram.bin"))).toEqual(bundleMemberBytes);
  const bundleManifestRel = mf.files.find((f) => f.rel.startsWith("filehub/resources/manuals/.jspace/bundles/"))!.rel.slice("filehub/".length);
  expect(readFileSync(join(targetFh, bundleManifestRel))).toEqual(readFileSync(join(fh, bundleManifestRel)));
  // Thin-link skill projections rebuilt on restore
  expect(existsSync(join(targetWb, ".claude", "skills", "jspace-use", "SKILL.md"))).toBe(true);
});

test("export omits recognized sensitive paths in every section without changing sources", () => {
  const { wb, fh } = setupSourceWorkbench();
  const gb = mkTmp("jspace-bk-gbrain-");
  const synthetic = "SYNTHETIC_BACKUP_CANARY";
  const skipped = [
    ["workbench", wb, "workspace/files/.env"],
    ["filehub", fh, "_inbox/credentials/internal.txt"],
    ["gbrain", gb, "connector.key"],
  ] as const;
  for (const [, root, path] of skipped) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), synthetic);
  }
  writeFileSync(join(gb, "readme.txt"), "ordinary memory");
  writeFileSync(join(fh, "_inbox", "普通资产.txt"), "ordinary asset");
  const outDir = join(mkTmp("jspace-bk-private-"), "backup");
  const result = exportWorkspace(wb, { outDir, includeGbrain: true, gbrainDataDir: gb, bundleVersion: BUNDLE_MANIFEST.bundle_version, json: true });
  expect(result.data).toMatchObject({ sensitive_entries_skipped: 3 });
  const manifestBytes = readFileSync(join(outDir, EXPORT_MANIFEST_FILE), "utf-8");
  expect(manifestBytes).not.toContain(synthetic);
  for (const [section, root, path] of skipped) {
    expect(existsSync(join(outDir, section, path))).toBe(false);
    expect(manifestBytes).not.toContain(path);
    expect(readFileSync(join(root, path), "utf-8")).toBe(synthetic);
  }
  expect(readFileSync(join(outDir, "filehub", "_inbox", "普通资产.txt"), "utf-8")).toBe("ordinary asset");
  expect(readFileSync(join(outDir, "gbrain", "readme.txt"), "utf-8")).toBe("ordinary memory");
  const manifest = JSON.parse(manifestBytes) as ExportManifestV1;
  for (const entry of manifest.files) expect(readFileSync(join(outDir, entry.rel)).includes(synthetic)).toBe(false);
  expect(verifyBackup(outDir, true).data).toMatchObject({ ok: true, sensitive_entries_skipped: 3 });
  const dest = mkTmp("jspace-bk-private-restore-");
  const restore = restoreWorkspace(outDir, {
    targetDir: join(dest, "workbench"), filehubDir: join(dest, "filehub"),
    restoreGbrain: true, gbrainTargetDir: join(dest, "gbrain"), json: true,
  }, { manifest: BUNDLE_MANIFEST });
  expect(restore.warnings?.join("\n")).toContain("3 sensitive entries were not backed up");
  for (const [section, , path] of skipped) expect(existsSync(join(dest, section, path))).toBe(false);
  expect(readFileSync(join(dest, "filehub", "_inbox", "普通资产.txt"), "utf-8")).toBe("ordinary asset");
});

test("tampered backup fails verifyBackup and aborts restore before touching target", () => {
  const { wb } = setupSourceWorkbench();
  const outDir = join(mkTmp("jspace-bk-tamper-"), "backup");
  exportWorkspace(wb, { outDir, bundleVersion: BUNDLE_MANIFEST.bundle_version, json: true });

  // Corrupt one byte in exported AGENTS.md
  writeFileSync(join(outDir, "workbench", "AGENTS.md"), "# tampered\n");
  const bad = verifyBackup(outDir, true);
  expect(bad.exitCode).toBe(1);
  expect((bad.data as { ok: boolean; issues: string[] }).issues.some((i) => i.includes("checksum mismatch") || i.includes("size mismatch"))).toBe(true);

  const targetWb = join(mkTmp("jspace-bk-refuse-"), "wb-new");
  const targetFh = join(mkTmp("jspace-bk-refuse-fh-"), "fh-new");
  expect(() =>
    restoreWorkspace(outDir, { targetDir: targetWb, filehubDir: targetFh }, { manifest: BUNDLE_MANIFEST }),
  ).toThrow(/invalid backup/);
  expect(existsSync(targetWb)).toBe(false);
});

test("export rejects escaping symlinks and restore refuses --restore-gbrain if backup omitted gbrain", () => {
  const { wb } = setupSourceWorkbench();
  const outside = join(mkTmp("jspace-bk-outside-"), "secret.txt");
  writeFileSync(outside, "top-secret");
  symlinkSync(outside, join(wb, "escape.txt"));

  const outDir = join(mkTmp("jspace-bk-esc-"), "backup");
  expect(() => exportWorkspace(wb, { outDir, bundleVersion: BUNDLE_MANIFEST.bundle_version })).toThrow(/escaping workbench/);

  rmSync(join(wb, "escape.txt"));
  exportWorkspace(wb, { outDir, bundleVersion: BUNDLE_MANIFEST.bundle_version });
  const targetWb = join(mkTmp("jspace-bk-nogb-"), "wb");
  const targetFh = join(mkTmp("jspace-bk-nogb-fh-"), "fh");
  const targetGb = join(mkTmp("jspace-bk-nogb-gb-"), "gb");
  expect(() =>
    restoreWorkspace(outDir, { targetDir: targetWb, filehubDir: targetFh, restoreGbrain: true, gbrainTargetDir: targetGb }, { manifest: BUNDLE_MANIFEST }),
  ).toThrow(/external_not_included/);
});
