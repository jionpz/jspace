import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, type CmdContext, type CommandSpec } from "../../application/commands/command.ts";
import { doctorWorkbench } from "../../application/diagnostics/doctor.ts";
import { enableJstack, preflightInitJstack } from "../../application/integrations/jstack.ts";
import { filehubInit } from "../../application/registry/filehub.ts";
import { initWorkbench } from "../../application/workspace/init.ts";
import { devRoot, filehubReadme, isCompiled, materializeTree } from "../embed.ts";
import { BUNDLE_MANIFEST } from "../manifest.generated.ts";
import { resolvePath } from "../paths.ts";
import { cronDeps } from "./helpers.ts";
import { detectInstalledHarnesses, initHandler, initSpec, type OneStepInitDeps } from "./init.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-init-cmd-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function stubDeps(overrides: Partial<OneStepInitDeps> = {}): OneStepInitDeps {
  return {
    initWorkbench,
    filehubInit,
    enableJstack,
    preflightInitJstack,
    installGlobalSkills: (names) => [`stub: global skills (${names.join(", ")})`],
    detectHarnesses: () => ["claude", "cursor"],
    wireOneHarness: (h, wb) => ({ ok: true, line: `stub: wired ${h} -> ${wb}` }),
    resolvePath,
    expandTilde: (p) => p,
    isCompiled,
    devRoot,
    materialize: materializeTree,
    filehubReadme,
    manifest: BUNDLE_MANIFEST,
    globalSkillNames: () => ["harness-config", "jspace-adopt"],
    bundledBridge: () => "bridge",
    ...overrides,
  };
}

const ROOT: CommandSpec = { name: "", summary: "", children: [initSpec] };
const ctx = (wb: string, dryRun = false): CmdContext => ({
  root: wb,
  dir: wb,
  cwd: wb,
  dryRun,
  json: false,
});

test("initSpec parses --filehub, --no-wire, --dry-run, and --force", () => {
  const parsed = parse(["init", "--dir", root, "--filehub", join(root, "fh"), "--no-wire", "--dry-run", "--force"], ROOT, { prog: "jspace" });
  expect(parsed.kind).toBe("run");
  if (parsed.kind !== "run") return;
  expect(parsed.args.filehub).toBe(join(root, "fh"));
  expect(parsed.args.noWire).toBe(true);
  expect(parsed.args.dryRun).toBe(true);
  expect(parsed.args.force).toBe(true);
});

test("initHandler --dry-run previews workbench, filehub, global skills, and harnesses without writing", () => {
  const wb = join(root, "wb");
  const fh = join(root, "fh");
  const r = initHandler(
    ctx(wb, true),
    { dryRun: true, filehub: fh },
    stubDeps(),
  );
  expect(existsSync(wb)).toBe(false);
  expect(existsSync(fh)).toBe(false);
  const out = r.lines.join("\n");
  expect(out).toContain(`would initialize workbench at ${resolvePath(wb)}`);
  expect(out).toContain(`would initialize & register filehub at ${resolvePath(fh)}`);
  expect(out).toContain("would sync global skills (harness-config, jspace-adopt)");
  expect(out).toContain("would auto-wire detected harness(es): claude, cursor");
});

test("initHandler --filehub --no-wire creates a workbench + registered filehub with 0 doctor errors", () => {
  const wb = join(root, "wb");
  const fh = join(root, "fh");
  let installed = false;
  let wired = false;
  const r = initHandler(
    ctx(wb),
    { filehub: fh, noWire: true },
    stubDeps({
      installGlobalSkills: () => {
        installed = true;
        return [];
      },
      wireOneHarness: (h) => {
        wired = true;
        return { ok: true, line: h };
      },
    }),
  );
  expect(installed).toBe(false);
  expect(wired).toBe(false);
  expect(existsSync(join(wb, ".jspace", "marker.json"))).toBe(true);
  expect(existsSync(join(fh, "_inbox"))).toBe(true);
  expect(r.lines.join("\n")).toContain("registered filehub resource");

  const doc = doctorWorkbench(wb, {
    ...cronDeps,
    globalSkills: () => [],
    readHarnessConfig: () => null,
    harnessBinOnPath: () => false,
  });
  expect(doc.errors ?? []).toEqual([]);
  expect(doc.exitCode).toBeUndefined();
});

test("initHandler defaults to syncing global skills and wiring detected harnesses, degrading gracefully", () => {
  const wb = join(root, "wb");
  const wired: string[] = [];
  const r = initHandler(
    ctx(wb),
    {},
    stubDeps({
      detectHarnesses: () => ["claude", "pi"],
      wireOneHarness: (h) => {
        wired.push(h);
        if (h === "pi") {
          return { ok: false, line: "jspace: info: pi detected, skipped auto-wire (no gbrain)" };
        }
        return { ok: true, line: `jspace: ok: wired ${h}` };
      },
    }),
  );
  expect(wired).toEqual(["claude", "pi"]);
  expect(r.lines.join("\n")).toContain("stub: global skills (harness-config, jspace-adopt)");
  expect(r.lines.join("\n")).toContain("jspace: ok: wired claude");
  expect(r.lines.join("\n")).toContain("pi detected, skipped auto-wire");
  const hub = JSON.parse(readFileSync(join(wb, ".jspace", "hub.json"), "utf-8"));
  expect(hub.schema_version).toBe(1);
});

test("detectInstalledHarnesses checks PATH binaries and machine config dirs without touching real HOME", () => {
  const fakeHome = join(root, "home");
  mkdirSync(join(fakeHome, ".cursor"), { recursive: true });
  const detected = detectInstalledHarnesses({
    homedir: () => fakeHome,
    exists: existsSync,
    binInstalled: (cmd) => cmd === "claude",
  });
  expect(detected).toContain("claude");
  expect(detected).toContain("cursor");
  expect(detected).not.toContain("opencode");
});
