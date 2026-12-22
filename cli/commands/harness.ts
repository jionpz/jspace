import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CommandSpec, OptionSpec, CmdContext, CmdResult } from "../../application/commands/command.ts";
import { wireHarness, describeCapability, defaultGbrainBin, type BackupResult, type HarnessWireDeps } from "../../application/harness/wire.ts";
import { harnessStatusCommand } from "../../application/harness/status.ts";
import { loadCapabilities, wireHarnessNames } from "../../adapters/harness/registry.ts";
import { resolveHarnessBin, isExecutableFile } from "../../adapters/harness/bin.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { reEnableHarnessProjections } from "../../application/workspace/skill-maintenance.ts";
import { BUNDLE_MANIFEST } from "../manifest.generated.ts";
import { SKILLS_MANIFEST } from "../skills.generated.ts";
import { b, s } from "./helpers.ts";

const WIRE_HARNESSES = wireHarnessNames();
const CONFIG_BACKUP_KEEP = 3;

const readFileOrNull = (p: string): string | null => { try { return readFileSync(p, "utf-8"); } catch { return null; } };

function pruneConfigBackups(configPath: string): void {
  const dir = dirname(configPath), prefix = `${basename(configPath)}.jspace-bak-`;
  try {
    const backups = readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
    while (backups.length > CONFIG_BACKUP_KEEP) unlinkSync(join(dir, backups.shift()!));
  } catch { /* best-effort prune */ }
}

export function backupConfig(p: string): BackupResult {
  const backup = `${p}.jspace-bak-${Date.now()}`;
  try { copyFileSync(p, backup); pruneConfigBackups(p); return { ok: true, path: backup }; }
  catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
}

function ensureResolverFile(skillsDir: string): boolean {
  const p = join(skillsDir, "RESOLVER.md");
  if (existsSync(p)) return false;
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(p, "", "utf-8");
  return true;
}

export function writeConfigAtomic(p: string, content: string): void {
  let mode: number | undefined;
  try { mode = statSync(p).mode & 0o777; } catch { mode = undefined; }
  writeBytesAtomic(p, content, mode);
}

function harnessWireDeps(dryRun: boolean): HarnessWireDeps {
  return {
    readFile: readFileOrNull, writeFile: writeConfigAtomic, backup: backupConfig, homedir,
    resolveWorkbenchSkillsDir: (r) => join(r, ".jspace", "skills"), ensureResolverFile,
    resolveGbrainBin: () => defaultGbrainBin(process.env.GBRAIN_BIN, (n) => resolveHarnessBin(n, process.platform), (p) => isExecutableFile(p, process.platform)),
    dryRun,
  };
}

export interface RunHarnessWireOptions { deps?: HarnessWireDeps; }

export function runHarnessWire(ctx: CmdContext, harness: string, opts: RunHarnessWireOptions = {}): CmdResult {
  const label = `harness wire ${harness}`, deps = opts.deps ?? harnessWireDeps(ctx.dryRun);
  let r: ReturnType<typeof wireHarness>;
  try { r = wireHarness(harness, deps, ctx.root); }
  catch (e) { return { lines: [], errors: [`${label}: ${e instanceof Error ? e.message : String(e)}`], exitCode: 1 }; }
  if (!r.ok) return { lines: [], errors: [`${label}: ${r.reason}`], exitCode: 1 };

  const lines: string[] = [];
  if (!ctx.dryRun) {
    const reEnabled = reEnableHarnessProjections(ctx.root, harness, BUNDLE_MANIFEST.bundle_version);
    if (reEnabled.changed) {
      lines.push(`jspace: ok: re-enabled ${harness} skill projection(s): ${reEnabled.reEnabled.join(", ")}`);
    }
  }
  if (r.status === "already-wired") lines.push(`jspace: ok: ${harness} gbrain already wired → ${r.skillsDir}`);
  else if (ctx.dryRun) {
    lines.push(`jspace: (dry-run) would wire ${harness} gbrain → ${r.skillsDir}`);
    for (const plan of r.plans) { lines.push(`  write ${plan.path}:`); for (const l of plan.content.trimEnd().split("\n")) lines.push(`    ${l}`); }
    lines.push("  (nothing written)");
  } else {
    lines.push(`jspace: ok: wired ${harness} gbrain → ${r.skillsDir}`);
    for (const plan of r.plans) lines.push(`  wrote ${plan.path}`);
    lines.push(`restart the ${harness} session (MCP reconnect) so gbrain serve starts with the new env`);
  }
  if (r.sessionStart) {
    for (const note of r.sessionStart.notes) lines.push(`  session-start: ${note}`);
    for (const plan of r.sessionStart.plans) {
      lines.push(ctx.dryRun ? `  session-start: (dry-run) write ${plan.path}:` : `  session-start: wrote ${plan.path}`);
      if (ctx.dryRun) for (const l of plan.content.trimEnd().split("\n")) lines.push(`    ${l}`);
    }
  }
  lines.push(...describeCapability(harness));
  return { lines };
}

function initHandler(ctx: CmdContext, args: Record<string, unknown>): CmdResult {
  const harness = s(args.harness), caps = loadCapabilities(), cap = caps.harnesses[harness];
  const official = SKILLS_MANIFEST.workbench.map((x) => x.name);
  const projections = [...new Set([...(cap?.workbench_projection ?? []), ...caps.shared_workbench_projection])];
  const lines: string[] = [], missing: string[] = [];
  if (!ctx.dryRun) {
    const reEnabled = reEnableHarnessProjections(ctx.root, harness, BUNDLE_MANIFEST.bundle_version);
    if (reEnabled.changed) {
      lines.push(`jspace: ok: re-enabled ${harness} skill projection(s): ${reEnabled.reEnabled.join(", ")}`);
    }
  }
  for (const dir of projections) for (const name of official) {
    const rel = `${dir}/${name}`;
    if (existsSync(join(ctx.root, rel))) lines.push(`ok: ${rel}`);
    else missing.push(rel);
  }
  if (missing.length > 0) return { lines: [...lines, `missing: ${missing.join(", ")}`, `run 'jspace workspace upgrade --dir ${ctx.root}' to materialize ${harness} skill projections`] };
  lines.push(`jspace: ok: ${harness} skill projections up to date (${projections.length === 0 ? "no harness-specific projection; shared .agents/skills covered" : projections.join(", ")})`);
  return { lines };
}

function validateHarness(v: string): string | null {
  if (WIRE_HARNESSES.includes(v)) return null;
  if (v === "grok") return `unsupported harness for harness wire: grok (Grok Build is retired; supported: ${WIRE_HARNESSES.join(", ")})`;
  if (v === "codex") return `unsupported harness for harness wire: ${v} (supported: ${WIRE_HARNESSES.join(", ")}; codex has no JSpace-managed MCP config — see skills/jspace-use/references/harnesses.md)`;
  return `unsupported harness for harness wire: ${v} (supported: ${WIRE_HARNESSES.join(", ")})`;
}

const harnessOption = (): OptionSpec => ({ name: "--harness", takesValue: true, required: true, validate: validateHarness, help: `harness to init/wire (${WIRE_HARNESSES.join("|")})` });

export const harnessSpec: CommandSpec = {
  name: "harness", summary: "initialize/wire a session harness's gbrain MCP + skill routing",
  description: "Per-harness init + wire (Trellis init --<platform> equivalent). Four session harnesses: claude/opencode/cursor/pi. Machine-level configs are merged + backed up, never rewritten.",
  features: { dir: true },
  children: [
    { name: "init", summary: "ensure the harness's skill projections exist in the workbench (read-only; gap → workspace upgrade)", features: { dir: true, dryRun: true }, options: [harnessOption()], handler: (ctx, args) => initHandler(ctx, args as Record<string, unknown>) },
    { name: "wire", summary: "inject GBRAIN_SKILLS_DIR + GBRAIN_SURFACE into a harness's gbrain MCP server env (idempotent, merge + backup)", features: { dir: true, dryRun: true }, options: [harnessOption()], handler: (ctx, args) => runHarnessWire(ctx, s((args as Record<string, unknown>).harness)) },
    { name: "status", summary: "inspect per-harness hook/MCP config wiring and runtime execution trust matrix", features: { dir: true, json: true }, handler: (ctx, args) => harnessStatusCommand(ctx.root, b((args as Record<string, unknown>).json)) },
  ],
};
