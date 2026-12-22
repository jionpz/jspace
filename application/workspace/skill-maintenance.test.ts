// application/workspace/skill-maintenance.test.ts — regression suite for #153:
// 1. Canonical user skill layout (`.agents/skills/<name>/` + root `skills/<name>` compat symlink)
// 2. Formal Grok Build retirement & inactive harness projection pruning (no doctor drift, no upgrade resurrection)
// 3. `workspace skills migrate|prune`, `doctor --fix`, export/restore dedup, and `harness init` re-enablement.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { parse, type CmdContext, type CmdResult, type CommandSpec } from "../commands/command.ts";
import { doctorWorkbench, type CronHealthDeps } from "../diagnostics/doctor.ts";
import { repairWorkbench } from "../diagnostics/fix.ts";
import { initWorkbench } from "./init.ts";
import { readMaterializedJournal, writeJournalProjectionState } from "./journal.ts";
import { exportWorkspace, restoreWorkspace } from "./backup.ts";
import { workspaceDiff, workspaceUpgrade } from "./workspace.ts";
import { migrateRootUserSkills, pruneSkillProjections } from "./skill-maintenance.ts";
import { skillProjections } from "./manifest.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { ASSETS } from "../../cli/assets.generated.ts";
import { SKILLS_MANIFEST } from "../../cli/skills.generated.ts";
import { COMMANDS } from "../../cli/commands/registry.ts";

const ROOT_SPEC: CommandSpec = { name: "", summary: "", children: COMMANDS };
const OFFICIAL = SKILLS_MANIFEST.workbench.map((s) => s.name);
const GLOBAL = SKILLS_MANIFEST.global.map((s) => s.name);

const initDeps = {
  resolvePath,
  expandTilde,
  isCompiled,
  devRoot,
  materialize: materializeTree,
  manifest: BUNDLE_MANIFEST,
};

const upgradeDeps = {
  manifest: BUNDLE_MANIFEST,
  assets: ASSETS,
  readFile: (p: string): string | null => {
    try { return readFileSync(p, "utf-8"); } catch { return null; }
  },
  writeFile: (p: string, c: string): void => writeBytesAtomic(p, c),
};

const stubCronDeps = (): CronHealthDeps => ({
  loadCrons: () => ({ crons: [] }),
  installedCronIds: () => [],
  linuxCronHealth: () => ({ crontab: "ok", service: "ok" }),
  officialSkillNames: () => OFFICIAL,
  globalSkillNames: () => GLOBAL,
});

function diagCodes(r: CmdResult): string[] {
  return ((r.data as { diagnostics: Array<{ code: string }> }).diagnostics).map((d) => d.code);
}

async function runCli(wb: string, argv: string[]): Promise<CmdResult> {
  const parsed = parse(argv, ROOT_SPEC);
  if (parsed.kind !== "run") throw new Error(`expected run, got ${JSON.stringify(parsed)}`);
  const p = parsed as { args: Record<string, unknown>; spec: CommandSpec };
  const ctx: CmdContext = {
    root: wb,
    json: p.args.json === true,
    dryRun: p.args.dryRun === true,
    dir: wb,
    cwd: wb,
  };
  return ((await p.spec.handler?.(ctx, p.args)) as CmdResult | undefined) ?? { lines: [] };
}

let wb: string;
let extraDirs: string[];

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-skill-maint-"));
  extraDirs = [];
  initWorkbench(wb, false, initDeps);
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
  for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(d);
  return d;
}

// ---- Item 1: Canonical user skill layout + export/restore dedup ----

test("canonical user skill in .agents/skills with root compat symlink passes diff/doctor/export/restore without duplication", () => {
  const canonical = join(wb, ".agents", "skills", "my-flow");
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, "SKILL.md"), "# my flow\n");
  mkdirSync(join(wb, "skills"), { recursive: true });
  symlinkSync(join("..", ".agents", "skills", "my-flow"), join(wb, "skills", "my-flow"), "dir");

  // AGENTS.md is no-op and doctor reports no warnings for the canonical layout
  const diff = workspaceDiff(wb, BUNDLE_MANIFEST, true, ASSETS);
  const agentsEntry = (diff.data as { entries: Array<{ rel: string; action: string }> }).entries.find((e) => e.rel === "AGENTS.md");
  expect(agentsEntry?.action).toBe("no-op");
  const doc = doctorWorkbench(wb, stubCronDeps());
  expect(diagCodes(doc)).not.toContain("skills.root_user_unmigrated");
  expect(diagCodes(doc)).not.toContain("skills.legacy_root_copy");
  expect(diagCodes(doc)).not.toContain("skills.stale_projection");

  // export deduplicates root compatibility symlink
  const backupDir = join(makeTempDir("jspace-bak-"), "out");
  exportWorkspace(wb, { outDir: backupDir, bundleVersion: BUNDLE_MANIFEST.bundle_version, json: true });
  const mf = JSON.parse(readFileSync(join(backupDir, "export-manifest.json"), "utf-8")) as {
    files: Array<{ rel: string }>;
  };
  const rels = mf.files.map((f) => f.rel);
  expect(rels).toContain("workbench/.agents/skills/my-flow/SKILL.md");
  expect(rels).not.toContain("workbench/skills/my-flow/SKILL.md");

  // restore brings back canonical dir and root compatibility symlink
  const restored = makeTempDir("jspace-restore-");
  restoreWorkspace(backupDir, { targetDir: restored }, { manifest: BUNDLE_MANIFEST });
  expect(readFileSync(join(restored, ".agents", "skills", "my-flow", "SKILL.md"), "utf-8")).toBe("# my flow\n");
  expect(lstatSync(join(restored, "skills", "my-flow")).isSymbolicLink()).toBe(true);
  expect(realpathSync(join(restored, "skills", "my-flow"))).toBe(realpathSync(join(restored, ".agents", "skills", "my-flow")));
});

// ---- Item 2: Retired Grok projections & active harness disabling ----

test("legacy .grok/skills deleted manually -> doctor reports no projection_drift and upgrade does not recreate .grok", () => {
  const j = readMaterializedJournal(wb)!;
  writeJournalProjectionState(
    wb,
    j.asset_version,
    {
      ...j.links,
      ".grok/skills/jspace-use": { target: "../../.jspace/skills/jspace-use", mode: "link" },
    },
    [],
  );

  // User already deleted .grok/skills -> doctor must NOT report projection_drift or retired_projection
  const doc = doctorWorkbench(wb, stubCronDeps());
  expect(diagCodes(doc)).not.toContain("skills.projection_drift");
  expect(diagCodes(doc)).not.toContain("skills.retired_projection");

  // Upgrade cleans stale journal keys and does NOT recreate .grok
  const upDry = workspaceUpgrade(wb, { dryRun: true, acceptConflicts: false }, upgradeDeps);
  expect(upDry.lines.join("\n")).toContain("prune-journal");
  workspaceUpgrade(wb, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(existsSync(join(wb, ".grok"))).toBe(false);
  const after = readMaterializedJournal(wb)!;
  expect(Object.keys(after.links).some((k) => k.startsWith(".grok/"))).toBe(false);
});

test("legacy .grok/skills present -> doctor warns retired_projection; prune/upgrade removes official links while preserving custom files", () => {
  mkdirSync(join(wb, ".grok", "skills"), { recursive: true });
  for (const name of OFFICIAL) {
    symlinkSync(join("..", "..", ".jspace", "skills", name), join(wb, ".grok", "skills", name), "dir");
  }
  mkdirSync(join(wb, ".grok", "skills", "user-custom"), { recursive: true });
  writeFileSync(join(wb, ".grok", "skills", "user-custom", "SKILL.md"), "keep me");
  mkdirSync(join(wb, ".grok", "hooks"), { recursive: true });
  writeFileSync(join(wb, ".grok", "hooks", "jspace.json"), "{}");

  const doc = doctorWorkbench(wb, stubCronDeps());
  expect(diagCodes(doc)).toContain("skills.retired_projection");

  const pruned = pruneSkillProjections(wb, { officialSkillNames: OFFICIAL, dryRun: false });
  expect(pruned.removedEntries.length).toBe(OFFICIAL.length);
  expect(pruned.preserved.some((p) => p.rel === ".grok/skills/user-custom")).toBe(true);
  expect(readFileSync(join(wb, ".grok", "skills", "user-custom", "SKILL.md"), "utf-8")).toBe("keep me");
  // custom entry remains -> remove it, then empty .grok/skills disappears cleanly on next prune
  rmSync(join(wb, ".grok", "skills", "user-custom"), { recursive: true, force: true });
  rmSync(join(wb, ".grok", "hooks", "jspace.json"), { force: true });
  pruneSkillProjections(wb, { officialSkillNames: OFFICIAL, dryRun: false });
  expect(existsSync(join(wb, ".grok"))).toBe(false);
});

test("retiring an active harness projection (--harness opencode) disables rebuild until harness init re-enables it", async () => {
  const res = await runCli(wb, ["workspace", "skills", "prune", "--harness", "opencode", "--dir", wb, "--json"]);
  expect(res.exitCode).toBeUndefined();
  expect(existsSync(join(wb, ".opencode", "skills"))).toBe(false);
  expect(readMaterializedJournal(wb)?.disabled_projections).toEqual([".opencode/skills"]);

  // doctor must not warn; upgrade & doctor --fix must not recreate .opencode/skills
  const doc = doctorWorkbench(wb, stubCronDeps());
  expect(diagCodes(doc)).not.toContain("skills.projection_drift");
  workspaceUpgrade(wb, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(existsSync(join(wb, ".opencode", "skills"))).toBe(false);

  await repairWorkbench(
    wb,
    {
      gbrain: () => ({} as never),
      skillNames: () => OFFICIAL,
      globalSkillNames: () => GLOBAL,
      projectionDirs: () => skillProjections(),
    },
    false,
  );
  expect(existsSync(join(wb, ".opencode", "skills"))).toBe(false);

  // Re-opting in via `workspace harness init --harness opencode` clears disabled_projections
  const hi = await runCli(wb, ["workspace", "harness", "init", "--harness", "opencode", "--dir", wb]);
  expect(hi.lines.join("\n")).toContain("re-enabled opencode skill projection(s): .opencode/skills");
  expect(readMaterializedJournal(wb)?.disabled_projections).toBeUndefined();
  workspaceUpgrade(wb, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(lstatSync(join(wb, ".opencode", "skills", "jspace-use")).isSymbolicLink()).toBe(true);
});

test("ackMissingHarnesses in workspace skills prune disables a manually deleted per-harness projection", async () => {
  rmSync(join(wb, ".claude", "skills"), { recursive: true, force: true });
  // Before prune, doctor flags projection_drift
  expect(diagCodes(doctorWorkbench(wb, stubCronDeps()))).toContain("skills.projection_drift");

  // Running prune acknowledges the removal
  await runCli(wb, ["workspace", "skills", "prune", "--dir", wb]);
  expect(readMaterializedJournal(wb)?.disabled_projections).toContain(".claude/skills");
  expect(diagCodes(doctorWorkbench(wb, stubCronDeps()))).not.toContain("skills.projection_drift");
  workspaceUpgrade(wb, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(existsSync(join(wb, ".claude", "skills"))).toBe(false);
});

// ---- Item 3: migrate root skills, conflict protection, reserved skipping, doctor --fix ----

test("migrateRootUserSkills handles dry-run, migration, identical collapse, conflict protection, and reserved names", () => {
  // 1. Fresh user skill -> migrated
  mkdirSync(join(wb, "skills", "alpha-skill"), { recursive: true });
  writeFileSync(join(wb, "skills", "alpha-skill", "SKILL.md"), "# alpha");
  // 2. Identical duplicate -> collapsed to symlink
  mkdirSync(join(wb, "skills", "dup-skill"), { recursive: true });
  writeFileSync(join(wb, "skills", "dup-skill", "SKILL.md"), "# same");
  mkdirSync(join(wb, ".agents", "skills", "dup-skill"), { recursive: true });
  writeFileSync(join(wb, ".agents", "skills", "dup-skill", "SKILL.md"), "# same");
  // 3. Divergent conflict -> preserved both
  mkdirSync(join(wb, "skills", "clash-skill"), { recursive: true });
  writeFileSync(join(wb, "skills", "clash-skill", "SKILL.md"), "# root version");
  mkdirSync(join(wb, ".agents", "skills", "clash-skill"), { recursive: true });
  writeFileSync(join(wb, ".agents", "skills", "clash-skill", "SKILL.md"), "# agents version");
  // 4. Official / retired skill in root skills/ -> skipped (never migrated into .agents/skills)
  mkdirSync(join(wb, "skills", "jspace-use"), { recursive: true });
  writeFileSync(join(wb, "skills", "jspace-use", "SKILL.md"), "# legacy official");

  const docBefore = doctorWorkbench(wb, stubCronDeps());
  expect(diagCodes(docBefore)).toContain("skills.root_user_unmigrated");
  expect(diagCodes(docBefore)).toContain("skills.legacy_root_copy");

  const dry = migrateRootUserSkills(wb, { officialSkillNames: OFFICIAL, globalSkillNames: GLOBAL, dryRun: true });
  expect(dry.migrated).toEqual(["alpha-skill"]);
  expect(dry.collapsed).toEqual(["dup-skill"]);
  expect(dry.conflicts.map((c) => c.name)).toEqual(["clash-skill"]);
  expect(dry.skippedOfficial).toEqual(["jspace-use"]);
  expect(lstatSync(join(wb, "skills", "alpha-skill")).isSymbolicLink()).toBe(false);

  const real = migrateRootUserSkills(wb, { officialSkillNames: OFFICIAL, globalSkillNames: GLOBAL, dryRun: false });
  expect(real.migrated).toEqual(["alpha-skill"]);
  expect(real.collapsed).toEqual(["dup-skill"]);
  expect(real.conflicts.map((c) => c.name)).toEqual(["clash-skill"]);
  expect(real.skippedOfficial).toEqual(["jspace-use"]);

  expect(lstatSync(join(wb, "skills", "alpha-skill")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(wb, "skills", "alpha-skill")).split("\\").join("/")).toBe("../.agents/skills/alpha-skill");
  expect(readFileSync(join(wb, ".agents", "skills", "alpha-skill", "SKILL.md"), "utf-8")).toBe("# alpha");
  expect(lstatSync(join(wb, "skills", "dup-skill")).isSymbolicLink()).toBe(true);
  // conflict preserved
  expect(lstatSync(join(wb, "skills", "clash-skill")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(wb, "skills", "clash-skill", "SKILL.md"), "utf-8")).toBe("# root version");
  expect(readFileSync(join(wb, ".agents", "skills", "clash-skill", "SKILL.md"), "utf-8")).toBe("# agents version");
  // official leftover NOT moved
  expect(lstatSync(join(wb, "skills", "jspace-use")).isSymbolicLink()).toBe(false);
});

test("doctor --fix migrates conflict-free root skills and removes dangling internal symlinks", async () => {
  mkdirSync(join(wb, "skills", "demo-user"), { recursive: true });
  writeFileSync(join(wb, "skills", "demo-user", "SKILL.md"), "# demo");
  symlinkSync(join("..", ".agents", "skills", "gone-skill"), join(wb, "skills", "gone-skill"), "dir");
  mkdirSync(join(wb, ".grok", "skills"), { recursive: true });
  symlinkSync(join("..", "..", ".jspace", "skills", "jspace-use"), join(wb, ".grok", "skills", "jspace-use"), "dir");

  const fixed = await repairWorkbench(
    wb,
    {
      gbrain: () => ({} as never),
      skillNames: () => OFFICIAL,
      globalSkillNames: () => GLOBAL,
      projectionDirs: () => skillProjections(),
    },
    false,
  );
  expect(fixed.actions.some((a) => a.kind === "root_skills_migrate" && a.status === "fixed")).toBe(true);
  expect(fixed.actions.some((a) => a.kind === "retired_projections" && a.status === "fixed")).toBe(true);
  expect(lstatSync(join(wb, "skills", "demo-user")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(wb, ".agents", "skills", "demo-user", "SKILL.md"), "utf-8")).toBe("# demo");
  expect(existsSync(join(wb, "skills", "gone-skill"))).toBe(false);
  expect(existsSync(join(wb, ".grok"))).toBe(false);
});

test("workspace skills migrate fails loudly outside an initialized workbench", async () => {
  const nonWb = makeTempDir("jspace-nonwb-");
  await expect(runCli(nonWb, ["workspace", "skills", "migrate", "--dir", nonWb])).rejects.toThrow(
    /not an initialized JSpace workbench/,
  );
});

test("workspace skills migrate returns exitCode 1 when a conflict exists", async () => {
  mkdirSync(join(wb, "skills", "dup"), { recursive: true });
  writeFileSync(join(wb, "skills", "dup", "SKILL.md"), "root");
  mkdirSync(join(wb, ".agents", "skills", "dup"), { recursive: true });
  writeFileSync(join(wb, ".agents", "skills", "dup", "SKILL.md"), "agents");
  const r = await runCli(wb, ["workspace", "skills", "migrate", "--dir", wb, "--json"]);
  expect(r.exitCode).toBe(1);
  expect((r.data as { conflicts: Array<{ name: string }> }).conflicts.map((c) => c.name)).toEqual(["dup"]);
});

test("migrateRootUserSkills never drops unique top-level or nested dotfiles on duplicate collapse", () => {
  // Top-level dotfile only in root skills/
  mkdirSync(join(wb, "skills", "dot-dup"), { recursive: true });
  writeFileSync(join(wb, "skills", "dot-dup", "SKILL.md"), "same\n");
  writeFileSync(join(wb, "skills", "dot-dup", ".secret"), "ONLY_IN_ROOT\n");
  mkdirSync(join(wb, ".agents", "skills", "dot-dup"), { recursive: true });
  writeFileSync(join(wb, ".agents", "skills", "dot-dup", "SKILL.md"), "same\n");

  // Nested dotfile only in root skills/
  mkdirSync(join(wb, "skills", "dot-nested", "sub"), { recursive: true });
  writeFileSync(join(wb, "skills", "dot-nested", "SKILL.md"), "same\n");
  writeFileSync(join(wb, "skills", "dot-nested", "sub", ".env"), "SECRET=1\n");
  mkdirSync(join(wb, ".agents", "skills", "dot-nested", "sub"), { recursive: true });
  writeFileSync(join(wb, ".agents", "skills", "dot-nested", "SKILL.md"), "same\n");

  const res = migrateRootUserSkills(wb, { officialSkillNames: OFFICIAL, globalSkillNames: GLOBAL, dryRun: false });
  expect(res.collapsed).toEqual([]);
  expect(res.conflicts.map((c) => c.name).sort()).toEqual(["dot-dup", "dot-nested"]);
  expect(lstatSync(join(wb, "skills", "dot-dup")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(wb, "skills", "dot-dup", ".secret"), "utf-8")).toBe("ONLY_IN_ROOT\n");
  expect(lstatSync(join(wb, "skills", "dot-nested")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(wb, "skills", "dot-nested", "sub", ".env"), "utf-8")).toBe("SECRET=1\n");
});

test("workspace skills prune rejects unknown --harness names loudly", async () => {
  await expect(
    runCli(wb, ["workspace", "skills", "prune", "--harness", "bogus", "--dir", wb, "--json"]),
  ).rejects.toThrow(/unsupported harness "bogus"/);
});

test("prune preserves custom dotfile inside retired .grok/skills/<official>/ dir", () => {
  mkdirSync(join(wb, ".grok", "skills", "jspace-use"), { recursive: true });
  cpSyncDir(join(wb, ".jspace", "skills", "jspace-use"), join(wb, ".grok", "skills", "jspace-use"));
  writeFileSync(join(wb, ".grok", "skills", "jspace-use", ".local-note"), "keep me\n");

  const pruned = pruneSkillProjections(wb, { officialSkillNames: OFFICIAL, dryRun: false });
  expect(pruned.preserved.some((p) => p.rel === ".grok/skills/jspace-use")).toBe(true);
  expect(readFileSync(join(wb, ".grok", "skills", "jspace-use", ".local-note"), "utf-8")).toBe("keep me\n");
});

function cpSyncDir(src: string, dst: string): void {
  const { cpSync } = require("node:fs") as typeof import("node:fs");
  cpSync(src, dst, { recursive: true });
}
