// application/diagnostics/deps.ts — injected dependencies for doctor checks.
import type { LinuxCronHealth } from "../../adapters/scheduler/types.ts";
import type { MisplacedEntryClass } from "../workspace/projections.ts";

/** Minimal cron view consumed by doctor; full cron surface lives in the scheduler. */
export interface CronLike {
  id: string;
  schedule: string;
  harness?: string; // read by checkHarness (active harness set)
  enabled: boolean;
  /** Present when the cron drives a bundled skill instead of an inline prose
   *  prompt. Read by the legacy-inline-prompt migration check: a contract kept
   *  in cron.json (user data, never overwritten by upgrade) is frozen forever,
   *  while a skill target keeps it in the upgrade-managed skill layer. */
  target?: { skill: string };
  /** Per-cron headless tools override; read by checkCrons for harness support. */
  tools?: string;
}

export interface CronsDeps {
  loadCrons: (root: string) => { crons: CronLike[] };
  installedCronIds: (root: string) => string[];
  /** Linux cron health tri-state. `unverifiable` = detection failed in a way
   *  that may be environmental (sandbox / namespace isolation) rather than a
   *  real fault — doctor maps it to info, never warning (issue #10). */
  linuxCronHealth: () => LinuxCronHealth;
  officialSkillNames: () => string[];
  platform?: string;
}

export interface SkillsDeps {
  officialSkillNames: () => string[];
  /** Cron definitions of the workbench: the harness-range input for the claude
   *  seed checks (issue #52) — a finding about a harness this workbench does not
   *  schedule is info, never a warning. */
  loadCrons: (root: string) => { crons: CronLike[] };
  /** Skill names whose materialized copy differs from the running bundle.
   *  Injected from cli for the same reason as officialSkillNames (diffBundle
   *  needs BUNDLE_MANIFEST). Omitted => the check is skipped silently. */
  bundleStaleSkills?: (root: string) => string[];
  /** Machine-global skills (manifest.global) with their per-machine install
   *  target (tilde already expanded at the cli wiring). Injected for the
   *  skills.global_missing check (issue #37); omitted => check skipped. */
  globalSkills?: () => Array<{ name: string; installPath: string }>;
  /** Machine-global skill NAMES (manifest.global). Injected for the scope
   *  checks — a global skill materialized inside a workbench, and the broken
   *  user-level link range; omitted => those checks skipped. */
  globalSkillNames?: () => string[];
  /** User-level skills root (~/.agents/skills, tilde expanded at the cli
   *  wiring). Injected for the user-level scope checks (issue #39); omitted =>
   *  checks skipped. */
  userSkillsRoot?: () => string;
  /** Classify `~/.agents/skills/<name>` for a workbench name (provenance needs
   *  the embedded bundle, so this is injected from cli). Omitted => the
   *  misplacement findings are skipped; dangling links are still detected. */
  classifyUserSkill?: (workbenchRoot: string, name: string) => MisplacedEntryClass;
  /** Machine-global skills whose installed copy differs from the running
   *  bundle. Omitted => skills.global_stale skipped. */
  globalStaleSkills?: () => string[];
}

export interface GbrainDeps {
  /** Raw text of a harness's machine config (~/.claude.json / ~/.config/opencode/opencode.json),
   *  or null when missing. Used by the multi-harness gbrain wiring check
   *  (issue #8 #16). */
  readHarnessConfig?: (path: string) => string | null;
}

export interface CursorSkillsDeps {
  officialSkillNames: () => string[];
  /** Official skill names still present in Cursor's RETIRED user-level skills
   *  dir (`~/.cursor/skills/<name>`). Injected from cli (homedir); doctor reports
   *  them as info-only leftovers — Cursor reads the workbench `.agents/skills`
   *  projection, and a user-level entry can only ever name one workbench. */
  cursorLegacySkillLinks?: () => string[];
}

export interface HarnessCheckDeps {
  loadCrons: (root: string) => { crons: CronLike[] };
  /** Active-harness binary presence (injectable so tests stay deterministic on
   *  machines without the harness CLI installed). Defaults to a real PATH check. */
  harnessBinOnPath?: (name: string) => boolean;
  platform?: string;
}

export interface SessionHooksDeps {
  loadCrons: (root: string) => { crons: CronLike[] };
  readHarnessConfig?: (path: string) => string | null;
}

export interface GovernanceDeps {
  /** Expanded user home used to resolve global_governance/global_context paths.
   *  Omitted => the machine-global governance check is skipped silently. */
  globalGovernanceHome?: () => string;
}

export interface JstackDeps {
  officialSkillNames: () => string[];
  globalSkillNames?: () => string[];
  userSkillsRoot?: () => string;
  /** Expanded user home for optional personal JStack health checks; omitted in hermetic tests. */
  jstackHome?: () => string;
}

/** Combined cron-health injection surface for doctorWorkbench. */
export interface CronHealthDeps extends CronsDeps, SkillsDeps, JstackDeps, GbrainDeps, CursorSkillsDeps, HarnessCheckDeps, SessionHooksDeps, GovernanceDeps {}
