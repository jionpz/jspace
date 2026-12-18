import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { macosKeychain, type LocalKeychain } from "../../adapters/secret/macos-keychain.ts";
import { domainAdd } from "../registry/domain.ts";
import { projectAdd } from "../registry/project.ts";
import { initWorkbench } from "../workspace/init.ts";
import { exportWorkspace, restoreWorkspace } from "../workspace/backup.ts";
import { changeLocalSecret, listLocalSecrets } from "./local.ts";

const scratch: string[] = [];
afterEach(() => { while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true }); });

function workbench() {
  const tmp = mkdtempSync(join(tmpdir(), "jspace-local-fixture-"));
  scratch.push(tmp);
  const wb = join(tmp, "source");
  initWorkbench(wb, false, { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
  domainAdd(wb, "files", undefined, undefined, undefined, false);
  projectAdd(wb, "alpha", undefined, undefined, false);
  projectAdd(wb, "beta", undefined, undefined, false);
  return { tmp, wb };
}

test("local project lifecycle passes only scoped labels and receives no values", () => {
  const { tmp, wb } = workbench();
  const calls: string[][] = [];
  const fake = macosKeychain("darwin", true, (argv) => { calls.push([...argv]); return true; });
  changeLocalSecret(wb, "alpha", "repo-read", "add", fake);
  expect(() => changeLocalSecret(wb, "alpha", "repo-read", "add", fake)).toThrow(/already registered/);
  expect(() => changeLocalSecret(wb, "beta", "repo-read", "remove", fake)).toThrow(/not registered/);
  changeLocalSecret(wb, "alpha", "repo-read", "rotate", fake);
  changeLocalSecret(wb, "beta", "repo-read", "add", fake);
  expect(calls.length).toBe(3);
  const account = (call: string[]) => call[call.indexOf("-a") + 1];
  expect(account(calls[0]!)).toBe(account(calls[1]!));
  expect(account(calls[0]!)).not.toBe(account(calls[2]!));
  expect(calls[0]!.at(-1)).toBe("-w");
  expect(calls[0]!).not.toContain("-U");
  expect(calls[1]!).toContain("-U");
  expect(calls[1]![calls[1]!.indexOf("-T") + 1]).toBe("");
  expect(listLocalSecrets(wb, "alpha", fake, true).data).toMatchObject({ entries: [{ alias: "repo-read", status: "saved" }] });
  const metadata = join(wb, ".jspace", "secrets", "index.json");
  expect(readFileSync(metadata, "utf-8")).not.toContain(account(calls[0]!)!);

  const outDir = join(tmp, "backup");
  exportWorkspace(wb, { outDir, bundleVersion: BUNDLE_MANIFEST.bundle_version });
  expect(existsSync(join(outDir, "workbench", ".jspace", "secrets"))).toBe(false);
  const restored = join(tmp, "restored");
  restoreWorkspace(outDir, { targetDir: restored }, { manifest: BUNDLE_MANIFEST });
  expect(listLocalSecrets(restored, "alpha", fake, true).data).toMatchObject({ entries: [] });
  changeLocalSecret(restored, "alpha", "repo-read", "add", fake);
  expect(account(calls[3]!)).not.toBe(account(calls[0]!));
  changeLocalSecret(wb, "alpha", "repo-read", "remove", fake);
  expect(calls[4]![0]).toBe("delete-generic-password");
  expect(account(calls[4]!)).toBe(account(calls[0]!));
  expect(listLocalSecrets(wb, "alpha", fake, true).data).toMatchObject({ entries: [] });
  expect(listLocalSecrets(wb, "beta", fake, true).data).toMatchObject({ entries: [{ alias: "repo-read", status: "saved" }] });
});

test("unavailable/noninteractive backends fail before opening a store or creating metadata", () => {
  const { wb } = workbench();
  const forbidden = () => { throw new Error("provider unexpectedly invoked"); };
  expect(() => changeLocalSecret(wb, "alpha", "api", "add", macosKeychain("linux", true, forbidden))).toThrow(/requires macOS/);
  expect(() => changeLocalSecret(wb, "alpha", "api", "add", macosKeychain("darwin", false, forbidden))).toThrow(/interactive terminal/);
  expect(existsSync(join(wb, ".jspace", "secrets"))).toBe(false);
});

test("a failed local operation stays pending without exposing backend details and can be retried", () => {
  const { wb } = workbench();
  const fake: LocalKeychain = macosKeychain("darwin", true, () => { throw new Error("SYNTHETIC_NOT_FOR_OUTPUT"); });
  expect(() => changeLocalSecret(wb, "alpha", "api", "add", fake)).toThrow(/alias is pending/);
  expect(listLocalSecrets(wb, "alpha", fake, true).data).toMatchObject({ entries: [{ alias: "api", status: "pending" }] });
  changeLocalSecret(wb, "alpha", "api", "rotate", macosKeychain("darwin", true, () => true));
  expect(listLocalSecrets(wb, "alpha", fake, true).data).toMatchObject({ entries: [{ alias: "api", status: "saved" }] });
});
