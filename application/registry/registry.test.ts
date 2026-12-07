// application/registry/registry.test.ts — registry use-case JSON schema + dry-run.
// Run: bun test application/registry/registry.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initWorkbench } from "../workspace/init.ts";
import { mutationLockPath } from "../lock.ts";
import { loadHub } from "../workspace/state.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { domainAdd, domainList, domainRemove } from "./domain.ts";
import { inboxStatus } from "./inbox.ts";
import { resourceAdd, resourceList, resourceRemove } from "./resource.ts";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };

function holdMutationLock(root: string): string {
  const lockPath = mutationLockPath(root);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, "other-process");
  return lockPath;
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-reg-"));
  initWorkbench(root, false, initDeps);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("domain list --json schema is stable", () => {
  domainAdd(root, "sales", undefined, ["crm"], "CRM", false);
  const { data } = domainList(root, true);
  expect(data).toEqual({ domains: [{ id: "sales", path: "workspace/sales", tags: ["crm"] }] });
});

test("resource list --json schema includes binding resolution", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  resourceAdd(root, "demo", "sales", undefined, "/tmp/fh", undefined, undefined, "a note", false);
  const { data } = resourceList(root, true);
  const r = data as {
    resources: { id: string; type: string; domain: string; tags: string[]; entrypoints: unknown[] }[];
  };
  expect(r.resources).toHaveLength(1);
  expect(r.resources[0]).toMatchObject({
    id: "demo",
    type: "project",
    domain: "sales",
    tags: [],
    notes: "a note",
  });
  expect(r.resources[0].entrypoints[0]).toMatchObject({
    kind: "path",
    binding: "demo-path",
    resolution: "missing", // bound but path does not exist yet
  });
});

test("inbox status --json schema (no filehub -> inbox null)", () => {
  const { data } = inboxStatus(root, true, []);
  expect(data).toEqual({ inbox: null, count: 0, files: [] });
});

test("domain add --dry-run leaves hub.json unchanged", () => {
  domainAdd(root, "a", undefined, undefined, undefined, false);
  const before = JSON.stringify(loadHub(root));
  domainAdd(root, "b", undefined, undefined, undefined, true);
  expect(JSON.stringify(loadHub(root))).toBe(before);
  expect(existsSync(mutationLockPath(root))).toBe(false);
  // the real add still works after the dry-run
  domainAdd(root, "b", undefined, undefined, undefined, false);
  expect(loadHub(root).domains.map((d) => d.id)).toEqual(["a", "b"]);
});

test("resource add/remove --dry-run leaves hub+local unchanged", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  resourceAdd(root, "x", "sales", undefined, "/tmp/fh", undefined, undefined, undefined, false);
  const before = JSON.stringify(loadHub(root));
  resourceAdd(root, "y", "sales", undefined, "/tmp/fh", undefined, undefined, undefined, true);
  resourceRemove(root, "x", true);
  expect(JSON.stringify(loadHub(root))).toBe(before);
  expect(existsSync(mutationLockPath(root))).toBe(false);
});

test("domain remove --dry-run reports plan without mutating", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  const before = JSON.stringify(loadHub(root));
  const { lines } = domainRemove(root, "sales", false, true);
  expect(lines[0]).toContain("would remove domain: sales");
  expect(JSON.stringify(loadHub(root))).toBe(before);
});

test.skipIf(process.platform === "win32")("domain add rolls back the skeleton when the hub write fails (issue #8 #13)", () => {
  // win32 skip: chmod-based write failure differs on Windows (ACL semantics).
  // Pre-create the lock directory, then make .jspace unwritable: the lock lives
  // in a writable child dir, while writeHubAtomic still fails creating its temp
  // sibling directly under .jspace. This keeps testing the hub-write rollback
  // instead of accidentally failing at lock creation.
  mkdirSync(join(root, ".jspace", "state", "locks"), { recursive: true });
  chmodSync(join(root, ".jspace"), 0o555);
  try {
    expect(() => domainAdd(root, "work", undefined, ["t"], undefined, false)).toThrow();
  } finally {
    chmodSync(join(root, ".jspace"), 0o755); // restore so afterEach can clean up
  }
  expect(existsSync(join(root, "workspace", "work"))).toBe(false); // skeleton rolled back, no orphan
});

test("resource add rejects a second filehub resource (issue #8 #10)", () => {
  domainAdd(root, "files", undefined, undefined, undefined, false);
  resourceAdd(root, "fh", "files", "filehub", "/tmp/fh", undefined, undefined, undefined, false);
  expect(() => resourceAdd(root, "fh2", "files", "filehub", "/tmp/fh2", undefined, undefined, undefined, false)).toThrow(/filehub resource is already registered/);
});


test("resource add fails fast when another process holds the mutation lock", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  const lockPath = holdMutationLock(root);
  expect(() => resourceAdd(root, "x", "sales", undefined, "/tmp/fh", undefined, undefined, undefined, false))
    .toThrow(/another jspace process is modifying this workbench/);
  expect(loadHub(root).resources).toEqual([]);
  expect(readFileSync(lockPath, "utf-8")).toBe("other-process");
});

// ---- purge: lock-held section stays O(1), delete happens outside ----

test("domain remove --purge deletes the tree and leaves no trash residue", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  const dir = join(root, "workspace", "sales");
  writeFileSync(join(dir, "bundle.txt"), "x".repeat(512));

  const { lines } = domainRemove(root, "sales", true, false);
  expect(lines[0]).toContain("removed domain: sales");
  expect(existsSync(dir)).toBe(false);
  expect(loadHub(root).domains.map((d) => d.id)).toEqual([]);
  const trash = join(root, ".jspace", "state", "trash");
  expect(existsSync(trash) ? readdirSync(trash) : []).toEqual([]);
  expect(existsSync(mutationLockPath(root))).toBe(false);
});

test("purge reclaims stale trash but never a fresh entry another process may still be deleting", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  const trash = join(root, ".jspace", "state", "trash");
  const stale = join(trash, "stale-from-crash");
  const fresh = join(trash, "fresh-in-flight-delete");
  mkdirSync(stale, { recursive: true });
  mkdirSync(fresh, { recursive: true });
  const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(stale, twoDaysAgo, twoDaysAgo);

  domainRemove(root, "sales", true, false);

  expect(existsSync(stale)).toBe(false);  // crash residue reclaimed
  expect(existsSync(fresh)).toBe(true);   // too young to safely touch
});

test("purge refuses while another process holds the lock, leaving hub and dir intact", () => {
  domainAdd(root, "sales", undefined, undefined, undefined, false);
  const dir = join(root, "workspace", "sales");
  const before = JSON.stringify(loadHub(root));
  holdMutationLock(root);

  expect(() => domainRemove(root, "sales", true, false)).toThrow(/modifying this workbench/);
  expect(JSON.stringify(loadHub(root))).toBe(before);
  expect(existsSync(dir)).toBe(true);
});

test("domain remove --purge refuses when another registered domain nests inside or shares its directory", () => {
  domainAdd(root, "design", "workspace/design", undefined, undefined, false);
  domainAdd(root, "design-notes", "workspace/design/notes", undefined, undefined, false);
  const noteFile = join(root, "workspace", "design", "notes", "keep.md");
  writeFileSync(noteFile, "important notes\n", "utf-8");
  const before = JSON.stringify(loadHub(root));

  expect(() => domainRemove(root, "design", true, true)).toThrow(/design-notes \(workspace\/design\/notes\)/);
  expect(() => domainRemove(root, "design", true, false)).toThrow(/design-notes \(workspace\/design\/notes\)/);
  expect(JSON.stringify(loadHub(root))).toBe(before);
  expect(existsSync(noteFile)).toBe(true);

  // Removing without --purge still works and keeps the directory intact for the child domain.
  const kept = domainRemove(root, "design", false, false);
  expect(kept.lines[0]).toContain("removed domain: design");
  expect(existsSync(noteFile)).toBe(true);
  expect(loadHub(root).domains.map((d) => d.id)).toEqual(["design-notes"]);
});

test("domain remove --purge refuses when another domain shares the exact same path", () => {
  domainAdd(root, "alpha", "workspace/shared", undefined, undefined, false);
  domainAdd(root, "beta", "workspace/shared", undefined, undefined, false);
  const sharedFile = join(root, "workspace", "shared", "data.txt");
  writeFileSync(sharedFile, "shared\n", "utf-8");
  const before = JSON.stringify(loadHub(root));

  expect(() => domainRemove(root, "alpha", true, true)).toThrow(/beta \(workspace\/shared\)/);
  expect(() => domainRemove(root, "alpha", true, false)).toThrow(/beta \(workspace\/shared\)/);
  expect(JSON.stringify(loadHub(root))).toBe(before);
  expect(existsSync(sharedFile)).toBe(true);
});

test("domainRemove fails before dry-run ok when referenced by projects; resourceAdd --url skips local.json", () => {
  domainAdd(root, "work", undefined, undefined, undefined, false);
  const hub = loadHub(root);
  hub.projects.push({ id: "alpha", domain: "work", asset_rel_path: "projects/alpha", status: "active" });
  writeFileSync(join(root, ".jspace", "hub.json"), JSON.stringify(hub, null, 2));

  expect(() => domainRemove(root, "work", false, true)).toThrow(/referenced by projects: alpha/);
  expect(() => domainRemove(root, "work", false, false)).toThrow(/referenced by projects: alpha/);

  // resourceAdd --url does not create local.json when absent
  rmSync(join(root, ".jspace", "local.json"), { force: true });
  const r = resourceAdd(root, "docs", "work", "url", undefined, "https://example.com", undefined, undefined, false);
  expect(r.lines[0]).toContain("added resource: docs");
  expect(existsSync(join(root, ".jspace", "local.json"))).toBe(false);
});
