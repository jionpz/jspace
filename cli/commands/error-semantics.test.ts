// cli/commands/error-semantics.test.ts — issue #8 #9: skills/harness/gbrain
// handlers must surface business/IO failures as errors + exit 1 (never a silent
// exit 0 warning), and error text belongs in `errors` (stderr) not stdout `lines`.
// Deps are injected so a real home/fs is never touched.
// Run: bun test cli/commands/error-semantics.test.ts
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ArgError, parse, type CmdContext, type CommandSpec } from "../../application/commands/command.ts";
import type { InstallDeps } from "../../application/skills/install.ts";
import type { HarnessWireDeps } from "../../application/harness/wire.ts";
import { COMMANDS } from "./registry.ts";
import { installHandler } from "./skills.ts";
import { runHarnessWire } from "./harness.ts";

const ROOT: CommandSpec = { name: "", summary: "", children: COMMANDS };
const tmp = "/tmp/jspace-error-semantics"; // never written to — deps are stubbed
const ctx = (over: Partial<CmdContext> = {}): CmdContext => ({ json: false, dryRun: false, dir: undefined, root: tmp, cwd: tmp, ...over });

test("memory-review rejects ambiguous sources and an overridden limit before calling GBrain", () => {
  expect(() => parse(["memory-review", "--source", "default", "--source=private-test"], ROOT))
    .toThrow("argument --source: provide only once");
  expect(() => parse(["memory-review", "--source", "default", "--limit", "0", "--limit", "1"], ROOT))
    .toThrow("argument --limit: provide only once");
});

test("skills install: write failure -> errors + exit 1, not a silent warning", () => {
  // handler iterates the REAL machine-global names (SKILLS_MANIFEST.global), so
  // the injected asset key must match one of them for installSkills to reach writeFile.
  const deps: InstallDeps = {
    assetKeys: () => ["skills/harness-config/SKILL.md"],
    assetContent: () => "# test",
    userSkillsRoot: () => join(tmp, ".agents", "skills"),
    exists: () => false,
    readFile: () => null,
    writeFile: () => {
      throw new Error("EACCES: permission denied");
    },
    dryRun: false,
  };
  const r = installHandler(ctx(), { refresh: false }, deps);
  expect(r.exitCode).toBe(1);
  expect(r.errors?.[0]).toContain("skills install: EACCES");
  expect(r.warnings ?? []).toHaveLength(0);
  expect(r.lines).toHaveLength(0);
});

test("skills install: dry-run success path has no errors/warnings", () => {
  const deps: InstallDeps = {
    assetKeys: () => ["skills/harness-config/SKILL.md"],
    assetContent: () => "# test",
    userSkillsRoot: () => join(tmp, ".agents", "skills"),
    exists: () => false,
    readFile: () => null,
    writeFile: () => {
      throw new Error("must not write in dry-run");
    },
    dryRun: true,
  };
  const r = installHandler(ctx({ dryRun: true }), { refresh: false }, deps);
  expect(r.exitCode).toBeUndefined();
  expect(r.errors ?? []).toHaveLength(0);
  expect(r.warnings ?? []).toHaveLength(0);
  expect(r.lines.join("\n")).toContain("(dry-run)");
});

test("skills install: covers machine-global skills (manifest.global, issue #37)", () => {
  // The handler must request workbench AND global names; with a union key set
  // (ASSETS ∪ GLOBAL_SKILLS, as wired by embeddedSkillAssets), every
  // manifest.global file lands under ~/.agents/skills/ like any official skill.
  const written = new Map<string, string>();
  const deps: InstallDeps = {
    assetKeys: () => [
      "skills/jspace-use/SKILL.md",
      "skills/harness-config/SKILL.md",
      "skills/harness-config/scripts/detect.sh",
      "skills/jspace-adopt/SKILL.md",
      "skills/jspace-adopt/references/inventory.md",
    ],
    assetContent: () => "# test",
    userSkillsRoot: () => join(tmp, ".agents", "skills"),
    exists: () => false,
    readFile: () => null,
    // installSkills builds abs paths with join() -> backslashes on Windows.
    writeFile: (p, c) => void written.set(p.replace(/\\/g, "/"), c),
    dryRun: false,
  };
  const r = installHandler(ctx(), { refresh: false }, deps);
  expect(r.exitCode).toBeUndefined();
  expect(r.errors ?? []).toHaveLength(0);
  expect([...written.keys()].some((k) => k.endsWith("harness-config/SKILL.md"))).toBe(true);
  expect([...written.keys()].some((k) => k.endsWith("jspace-adopt/SKILL.md"))).toBe(true);
  expect([...written.keys()].some((k) => k.endsWith("jspace-adopt/references/inventory.md"))).toBe(true);
  expect(r.lines.join("\n")).toContain("harness-config@");
  expect(r.lines.join("\n")).toContain("jspace-adopt@");
});

test("harness wire claude: write failure -> errors + exit 1, not a silent warning", () => {
  const deps: HarnessWireDeps = {
    readFile: () => JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", env: {} } } }),
    writeFile: () => {
      throw new Error("EACCES: permission denied");
    },
    backup: () => ({ ok: true, path: null }),
    homedir: () => tmp,
    resolveWorkbenchSkillsDir: (root) => join(root, ".jspace", "skills"),
    ensureResolverFile: () => true,
    resolveGbrainBin: () => "/usr/local/bin/gbrain",
    dryRun: false,
  };
  const r = runHarnessWire(ctx(), "claude", { deps });
  expect(r.exitCode).toBe(1);
  expect(r.errors?.[0]).toContain("harness wire claude: EACCES");
  expect(r.warnings ?? []).toHaveLength(0);
  expect(r.lines).toHaveLength(0);
});

test("harness wire claude: no-claude-json status -> errors (not stdout lines) + exit 1", () => {
  const deps: HarnessWireDeps = {
    readFile: () => null,
    writeFile: () => {
      throw new Error("unreachable");
    },
    backup: () => ({ ok: true, path: null }),
    homedir: () => tmp,
    resolveWorkbenchSkillsDir: (root) => join(root, ".jspace", "skills"),
    ensureResolverFile: () => true,
    resolveGbrainBin: () => "/usr/local/bin/gbrain",
    dryRun: false,
  };
  const r = runHarnessWire(ctx(), "claude", { deps });
  expect(r.exitCode).toBe(1);
  expect(r.errors?.length).toBeGreaterThan(0);
  expect(r.lines).toHaveLength(0); // error text never on stdout
});

test("harness wire grok: write failure -> errors + exit 1, not a silent warning", () => {
  const deps: HarnessWireDeps = {
    readFile: () => "[mcp_servers.gbrain]\ncommand = 'gbrain'\n",
    writeFile: () => {
      throw new Error("EACCES: permission denied");
    },
    backup: () => ({ ok: true, path: null }),
    homedir: () => tmp,
    resolveWorkbenchSkillsDir: (root) => join(root, ".jspace", "skills"),
    ensureResolverFile: () => true,
    resolveGbrainBin: () => "/usr/local/bin/gbrain",
    dryRun: false,
  };
  const r = runHarnessWire(ctx(), "grok", { deps });
  expect(r.exitCode).toBe(1);
  expect(r.errors?.[0]).toContain("harness wire grok: EACCES");
  expect(r.warnings ?? []).toHaveLength(0);
  expect(r.lines).toHaveLength(0);
});

test("harness wire grok: missing config status -> errors (not stdout lines) + exit 1", () => {
  const deps: HarnessWireDeps = {
    readFile: () => null,
    writeFile: () => {
      throw new Error("unreachable");
    },
    backup: () => ({ ok: true, path: null }),
    homedir: () => tmp,
    resolveWorkbenchSkillsDir: (root) => join(root, ".jspace", "skills"),
    ensureResolverFile: () => true,
    resolveGbrainBin: () => "/usr/local/bin/gbrain",
    dryRun: false,
  };
  const r = runHarnessWire(ctx(), "grok", { deps });
  expect(r.exitCode).toBe(1);
  expect(r.errors?.length).toBeGreaterThan(0);
  expect(r.lines).toHaveLength(0);
});

test("harness wire claude: backup failure -> errors + exit 1, no write (fail-closed, AC6)", () => {
  const written: string[] = [];
  const deps: HarnessWireDeps = {
    readFile: () => JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", args: ["serve"] } } }),
    writeFile: (p) => void written.push(p),
    backup: () => ({ ok: false, reason: "EACCES: backup denied" }),
    homedir: () => tmp,
    resolveWorkbenchSkillsDir: (root) => join(root, ".jspace", "skills"),
    ensureResolverFile: () => true,
    resolveGbrainBin: () => "/usr/local/bin/gbrain",
    dryRun: false,
  };
  const r = runHarnessWire(ctx(), "claude", { deps });
  expect(r.exitCode).toBe(1);
  expect(r.errors?.[0]).toContain("backup failed");
  expect(r.errors?.[0]).toContain("EACCES");
  expect(written).toHaveLength(0);
  expect(r.lines).toHaveLength(0);
});

test("workspace harness wire: unsupported --harness value is an argument error (ArgError exit 2)", () => {
  let caught: ArgError | undefined;
  try {
    parse(["workspace", "harness", "wire", "--harness", "codex"], ROOT);
  } catch (e) {
    caught = e instanceof ArgError ? e : undefined;
  }
  expect(caught).toBeDefined();
  expect(caught!.message).toContain("codex has no JSpace-managed MCP config");
});

test("workspace harness wire: missing --harness stays an argument error (exit 2)", () => {
  expect(() => parse(["workspace", "harness", "wire"], ROOT)).toThrow(ArgError);
});
