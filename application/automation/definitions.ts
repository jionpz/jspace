// application/automation/definitions.ts — cron definition repository + schedule
// validation (moved from cli/cron.ts). Typed via core/contracts/cron.ts. Also
// hosts skill-target compilation/validation for cron definitions.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../../core/shared/errors.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { formatDecoderIssue } from "../../core/contracts/diagnostics.ts";
import { decodeCrons, type CronDefinition, type CronSkillTarget, type CronsFile } from "../../core/contracts/cron.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import type { SkillsManifestV1 } from "../../core/contracts/skills.ts";
import { skillRel, skillRoot } from "../fs.ts";
import { isFile } from "../fs.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { cronHarnessNames } from "../../adapters/harness/registry.ts";
import { parseSchedule, type ScheduleDict } from "../../core/shared/schedule.ts";

// Re-export schedule parsing (shared kernel — core/shared/schedule.ts).
// Existing consumers import from here.
export { parseSchedule };
export type { ScheduleDict };

export const CRON_FILE = join(CONFIG_DIR, "cron.json");

export function loadCrons(root: string): CronsFile {
  const p = join(root, CRON_FILE);
  if (!isFile(p)) return { schema_version: 1, crons: [] };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(p, "utf-8"));
  } catch (e) {
    fail(`${CRON_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  const decoded = decodeCrons(data, cronHarnessNames());
  if (!decoded.ok) {
    // version.unsupported (pre-1.0.11 cron.json) carries the repair path; other
    // decoder issues pass through unchanged.
    const msg = decoded.issues.map(formatDecoderIssue).join("; ");
    fail(msg);
  }
  return decoded.value;
}

export function saveCrons(root: string, data: CronsFile): void {
  mkdirSync(join(root, CONFIG_DIR), { recursive: true });
  writeBytesAtomic(join(root, CRON_FILE), JSON.stringify(data, null, 2) + "\n");
}

// ---- skill-target cron compilation / validation ----

/** Everything validate/compile needs about the workbench; injected by the cli
 *  layer so application never imports the generated cli/*.generated.ts and
 *  automation never imports workspace/* (breaks the workspace↔automation ring). */
export interface SkillTargetContext {
  skillsManifest: SkillsManifestV1; // which skills are required + entrypoints
  bundleManifest: DistributionManifestV1; // current bundle (diff target)
  readFile: (p: string) => string | null; // workbench file reader (null when missing)
  recorded: Record<string, { sha256: string }>; // materialization journal (applied base)
  /** Freshness diff (materialized workbench vs bundle). Injected so automation
   *  never imports workspace/manifest. */
  diffBundle: (
    root: string,
    manifest: DistributionManifestV1,
    deps: { readFile: (p: string) => string | null; recorded: Record<string, { sha256: string }> },
  ) => { rel: string; action: string }[];
}

export type SkillTargetResult = { ok: true; prompt: string } | { ok: false; fix: string };

/** Stamped at the head of every compiled skill-target prompt. A headless cron
 *  child cannot tell how it was launched — cronSpawnEnv() only copies an
 *  allowlist of EXISTING env vars, so it injects no marker — and that is exactly
 *  how the write-side skills pick their provenance tag (`source:session` in a
 *  session, `source:cron` under cron). The prompt is the one channel every cron
 *  receives regardless of which tools it was granted, so the fact belongs here.
 *  Getting it wrong silently zeroes the `source:cron` metric: on 2026-09-12 the
 *  M7 R1 rehearsal wrote records/retro/2026-09-12 as `source:session` because the
 *  agent read "cron run" as "in-session trigger". */
export const CRON_RUN_MODE_NOTICE =
  "【运行模式:无头 cron 触发(非人工会话)——本次写 gbrain 页的来源 tag 用 source:cron】";

const LEGACY_SKILL_ALIASES: Record<string, Record<string, { skill: string; entrypoint: string }>> = {
  "weekly-report": { weekly: { skill: "weekly-review", entrypoint: "report" } },
  "memory-consolidate": { weekly: { skill: "weekly-review", entrypoint: "consolidate" } },
  "workbench-retro": { weekly: { skill: "weekly-review", entrypoint: "retro" } },
};

export function canonicalSkillTarget(target: CronSkillTarget): CronSkillTarget {
  const alias = LEGACY_SKILL_ALIASES[target.skill]?.[target.entrypoint];
  return alias ? { ...target, ...alias } : target;
}

export function compileSkillTarget(target: CronSkillTarget, wbRoot: string, ctx: SkillTargetContext): SkillTargetResult {
  const resolved = canonicalSkillTarget(target);
  const entry = ctx.skillsManifest.workbench.find((s) => s.name === resolved.skill);
  if (!entry) {
    return { ok: false, fix: `run jspace update (unknown skill ${resolved.skill} in cron target)` };
  }
  const skillRootPath = skillRoot(wbRoot, resolved.skill);
  if (!ctx.readFile(join(skillRootPath, "SKILL.md"))) {
    return { ok: false, fix: `re-run jspace init or jspace workspace upgrade to restore bundled skill ${resolved.skill} (missing ${skillRel(resolved.skill)}/SKILL.md)` };
  }
  if (entry.entrypoints !== undefined && entry.entrypoints.length > 0 && !entry.entrypoints.includes(resolved.entrypoint)) {
    return { ok: false, fix: `skill ${resolved.skill} has no entrypoint ${resolved.entrypoint} (choose from: ${entry.entrypoints.join(", ")})` };
  }
  const diff = ctx.diffBundle(wbRoot, ctx.bundleManifest, { readFile: ctx.readFile, recorded: ctx.recorded });
  if (diff.some((e) => e.rel.startsWith(`${skillRel(resolved.skill)}/`) && e.action !== "no-op")) {
    return { ok: false, fix: `run jspace workspace upgrade (skill ${resolved.skill} is out of date; a local edit is preserved as conflict)` };
  }
  return {
    ok: true,
    prompt: `${CRON_RUN_MODE_NOTICE}\n在工作台 ${wbRoot} 按 AGENTS.md 路由。阅读并执行 ${join(skillRootPath, "SKILL.md")} 的 ${resolved.entrypoint} 流程：${resolved.input}`,
  };
}

/** Resolve a cron definition's headless prompt: a skill target is validated and
 *  compiled (fail() on invalid target with a fix action); a prose prompt passes
 *  through unchanged (custom escape hatch). */
export function resolveCronPrompt(cron: CronDefinition, wbRoot: string, ctx: SkillTargetContext): string {
  if (cron.target) {
    const r = compileSkillTarget(cron.target, wbRoot, ctx);
    if (!r.ok) fail(r.fix);
    return r.prompt;
  }
  return cron.prompt ?? "";
}
