// application/registry/bind.test.ts — tests for `jspace workspace bind <list|set|prune>`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB_FILE, LOCAL_FILE, MARKER_FILE } from "../../core/contracts/files.ts";
import { bindList, bindPrune, bindSet } from "./bind.ts";

let wb: string;
let fh: string;

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-bind-"));
  fh = join(wb, "fh");
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  mkdirSync(fh, { recursive: true });
  writeFileSync(
    join(wb, MARKER_FILE),
    JSON.stringify({ schema_version: 1, product: "JSpace", workbench_id: "wb-1", template_version: "1.1.0", created_at: "2026-12-08" }),
  );
  writeFileSync(
    join(wb, HUB_FILE),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [
        { id: "filehub", type: "filehub", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }] },
        { id: "notes", type: "folder", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "notes-dir", primary: true }] },
      ],
      projects: [],
    }),
  );
  writeFileSync(
    join(wb, LOCAL_FILE),
    JSON.stringify({ schema_version: 1, installation_id: "inst-1", bindings: { "filehub-path": fh, "legacy-stale": "/tmp/gone" } }),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

test("bindList reports bound, unbound, and orphan keys", () => {
  const res = bindList(wb, true);
  const data = res.data as { bindings: Array<{ key: string; declared: boolean; path: string | null; exists: boolean }> };
  expect(data.bindings.find((b) => b.key === "filehub-path")).toMatchObject({ declared: true, path: fh, exists: true });
  expect(data.bindings.find((b) => b.key === "notes-dir")).toMatchObject({ declared: true, path: null, exists: false });
  expect(data.bindings.find((b) => b.key === "legacy-stale")).toMatchObject({ declared: false, path: "/tmp/gone" });
});

test("bindSet updates declared bindings, honors --dry-run, and rejects undeclared keys", () => {
  const notesDir = join(wb, "notes-real");
  mkdirSync(notesDir, { recursive: true });

  expect(() => bindSet(wb, "unknown-key", notesDir, false, true)).toThrow(/not declared/);

  const dry = bindSet(wb, "notes-dir", notesDir, true, true);
  expect((dry.data as { dry_run: boolean }).dry_run).toBe(true);
  expect((bindList(wb, true).data as { bindings: Array<{ key: string; path: string | null }> }).bindings.find((b) => b.key === "notes-dir")?.path).toBeNull();

  const real = bindSet(wb, "notes-dir", notesDir, false, true);
  expect((real.data as { path: string }).path).toBe(realpathSync(notesDir));
  expect((bindList(wb, true).data as { bindings: Array<{ key: string; exists: boolean }> }).bindings.find((b) => b.key === "notes-dir")?.exists).toBe(true);
});

test("bindPrune removes undeclared bindings and respects --dry-run", () => {
  const dry = bindPrune(wb, true, true);
  expect((dry.data as { pruned: string[] }).pruned).toEqual(["legacy-stale"]);
  expect((bindList(wb, true).data as { bindings: Array<{ key: string }> }).bindings.some((b) => b.key === "legacy-stale")).toBe(true);

  const real = bindPrune(wb, false, true);
  expect((real.data as { pruned: string[] }).pruned).toEqual(["legacy-stale"]);
  expect((bindList(wb, true).data as { bindings: Array<{ key: string }> }).bindings.some((b) => b.key === "legacy-stale")).toBe(false);
});
