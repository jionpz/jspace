// application/diagnostics/fix.ts — zero-ambiguity mechanical self-healing (`jspace doctor --fix`).
// Repairs:
// 1. filehub README / projects README managed navigation blocks (`filehubRefresh`)
// 2. workbench official skill directory symlinks (creates/relinks broken/missing links,
//    NEVER deletes or overwrites user-modified divergent copies — preserves with warning)
// 3. machine-global skills sync (`harness-config`, `jspace-adopt`) via injected sync helper
// 4. retryable `pending` gbrain write envelopes (`applyPending`)
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { filehubRefresh, filehubRefreshAll, type OwnerNavRefreshResult } from "../filehub/refresh.ts";
import { applyPending } from "../pending/apply.ts";
import { readEnvelope, readEnvelopes } from "../pending/envelope.ts";
import { reconcileIngestBySlug } from "../ingest/use-cases.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { planProjectionLinks } from "../workspace/projections.ts";
import { effectiveSkillProjections } from "../workspace/journal.ts";
import { migrateRootUserSkills, pruneSkillProjections } from "../workspace/skill-maintenance.ts";

export interface FixActionRecord {
  target: string;
  kind: "filehub_nav" | "filehub_owner_nav" | "skill_links" | "retired_projections" | "root_skills_migrate" | "global_skills" | "pending_replay";
  status: "fixed" | "would_fix" | "unchanged" | "skipped" | "failed";
  detail: string;
}

export interface DoctorFixDeps {
  gbrain: () => GbrainDeps;
  skillNames: () => string[];
  globalSkillNames?: () => string[];
  projectionDirs: () => readonly string[];
  syncGlobalSkills?: (dryRun: boolean) => { lines: string[]; warnings?: string[]; errors?: string[]; exitCode?: number };
}

export interface DoctorFixResult {
  actions: FixActionRecord[];
  lines: string[];
  warnings: string[];
  errors: string[];
  exitCode?: number;
}

export async function repairWorkbench(
  root: string,
  deps: DoctorFixDeps,
  dryRun = false,
): Promise<DoctorFixResult> {
  const actions: FixActionRecord[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  // 1. Rebuild filehub managed navigation blocks (safe on symlinks & malformed markers).
  const fhRoot = resolveFilehubRoot(root);
  if (fhRoot && existsSync(fhRoot)) {
    try {
      const ref = filehubRefresh({ wbRoot: root }, dryRun, true);
      if (ref.exitCode === 1) {
        const msg = ref.errors?.[0] ?? "filehub README conflict; preserved user content";
        warnings.push(`fix: filehub navigation skipped (${msg})`);
        actions.push({ target: "filehub", kind: "filehub_nav", status: "skipped", detail: msg });
      } else {
        const changed = (ref.data as { changed?: boolean } | undefined)?.changed === true;
        actions.push({
          target: "filehub",
          kind: "filehub_nav",
          status: !changed ? "unchanged" : dryRun ? "would_fix" : "fixed",
          detail: changed ? (dryRun ? "would refresh filehub navigation" : "refreshed filehub navigation") : "already current",
        });
      }
    } catch (e) {
      const msg = (e as Error).message;
      warnings.push(`fix: filehub navigation skipped (${msg})`);
      actions.push({ target: "filehub", kind: "filehub_nav", status: "skipped", detail: msg });
    }
  }

  // 2. Repair workbench skill directory symlinks without clobbering user-modified copies.
  //    Respect disabled per-harness projections recorded in materialized.json.
  const skillNames = deps.skillNames();
  const activeSet = new Set(effectiveSkillProjections(root));
  const projectionDirs = deps.projectionDirs().filter((d) => activeSet.has(d));
  const ops = planProjectionLinks(root, { skillNames, projectionDirs });
  let repairedLinks = 0;
  let wouldRepairLinks = 0;
  let skippedUserLinks = 0;

  for (const op of ops) {
    if (op.action === "no-op") continue;
    if (op.action === "converge") {
      // User-modified directory with divergent content: read-only warning, never overwrite.
      skippedUserLinks += 1;
      const msg = `preserved divergent user directory at ${op.rel} (never auto-overwritten)`;
      warnings.push(`fix: ${msg}`);
      actions.push({ target: op.rel, kind: "skill_links", status: "skipped", detail: msg });
      continue;
    }
    if (dryRun) {
      wouldRepairLinks += 1;
      continue;
    }
    const entryAbs = join(root, op.rel);
    mkdirSync(dirname(entryAbs), { recursive: true });
    try {
      lstatSync(entryAbs);
      rmSync(entryAbs, { recursive: true, force: true });
    } catch {
      /* absent */
    }
    const ssotAbs = resolve(dirname(entryAbs), op.target);
    try {
      symlinkSync(op.target, entryAbs, "dir");
      repairedLinks += 1;
    } catch {
      try {
        if (process.platform === "win32") {
          symlinkSync(ssotAbs, entryAbs, "junction");
          repairedLinks += 1;
        } else {
          throw new Error(`symlink failed for ${op.rel}`);
        }
      } catch (e) {
        const msg = (e as Error).message;
        errors.push(`fix: failed repairing link ${op.rel}: ${msg}`);
        actions.push({ target: op.rel, kind: "skill_links", status: "failed", detail: msg });
      }
    }
    void CONFIG_DIR;
  }

  if (wouldRepairLinks > 0) {
    actions.push({
      target: "skills",
      kind: "skill_links",
      status: "would_fix",
      detail: `would repair ${wouldRepairLinks} skill projection link(s)`,
    });
  } else if (repairedLinks > 0) {
    actions.push({
      target: "skills",
      kind: "skill_links",
      status: "fixed",
      detail: `repaired ${repairedLinks} skill projection link(s)`,
    });
  } else if (skippedUserLinks === 0 && ops.length > 0) {
    actions.push({
      target: "skills",
      kind: "skill_links",
      status: "unchanged",
      detail: "skill projections already current",
    });
  }

  // 2b. Prune retired harness projections (e.g. .grok/skills) and internal dangling symlinks.
  const pruned = pruneSkillProjections(root, { officialSkillNames: skillNames, dryRun });
  for (const p of pruned.preserved) warnings.push(`fix: preserved ${p.rel} (${p.reason})`);
  if (pruned.changed) {
    const count = pruned.removedEntries.length + pruned.removedDangling.length;
    actions.push({
      target: "skills/projections",
      kind: "retired_projections",
      status: dryRun ? "would_fix" : "fixed",
      detail: dryRun
        ? `would prune ${count} retired/dangling item(s) and ${pruned.cleanedJournalKeys.length} stale journal key(s)`
        : `pruned ${count} retired/dangling item(s) and ${pruned.cleanedJournalKeys.length} stale journal key(s)`,
    });
  } else if (pruned.preserved.length > 0) {
    actions.push({
      target: "skills/projections",
      kind: "retired_projections",
      status: "skipped",
      detail: `preserved ${pruned.preserved.length} custom or external entry/entries`,
    });
  }

  // 2c. Migrate conflict-free user skills from root `skills/<name>` -> `.agents/skills/<name>`.
  const mig = migrateRootUserSkills(root, {
    officialSkillNames: skillNames,
    globalSkillNames: deps.globalSkillNames?.() ?? [],
    dryRun,
  });
  for (const c of mig.conflicts) warnings.push(`fix: skipped skills/${c.name}: ${c.reason}`);
  for (const s of mig.skippedOfficial) warnings.push(`fix: skipped reserved skills/${s} (official/global/retired)`);
  const migCount = mig.migrated.length + mig.collapsed.length;
  if (migCount > 0) {
    actions.push({
      target: "skills",
      kind: "root_skills_migrate",
      status: dryRun ? "would_fix" : "fixed",
      detail: dryRun
        ? `would migrate ${mig.migrated.length} and symlink-collapse ${mig.collapsed.length} user skill(s)`
        : `migrated ${mig.migrated.length} and symlink-collapsed ${mig.collapsed.length} user skill(s)`,
    });
  } else if (mig.conflicts.length > 0 || mig.skippedOfficial.length > 0) {
    actions.push({
      target: "skills",
      kind: "root_skills_migrate",
      status: "skipped",
      detail: `skipped ${mig.conflicts.length} conflict(s) and ${mig.skippedOfficial.length} reserved dir(s)`,
    });
  }

  // 3. Machine-global skills sync (fill missing/unmodified only; never overwrites user edits).
  if (deps.syncGlobalSkills) {
    const gs = deps.syncGlobalSkills(dryRun);
    for (const w of gs.warnings ?? []) warnings.push(w);
    for (const e of gs.errors ?? []) errors.push(e);
    if (gs.exitCode === 1) {
      actions.push({
        target: "~/.agents/skills",
        kind: "global_skills",
        status: "failed",
        detail: gs.errors?.[0] ?? "global skills sync failed",
      });
    } else {
      const changed = gs.lines.some(
        (l) =>
          l.includes("created=") ||
          l.includes("refreshed=") ||
          l.includes("dir link ->") ||
          l.includes("REPLACED by dir link"),
      );
      actions.push({
        target: "~/.agents/skills",
        kind: "global_skills",
        status: !changed ? "unchanged" : dryRun ? "would_fix" : "fixed",
        detail: gs.lines[0] ?? "global skills synced",
      });
    }
  }

  // 4. Replay retryable `pending` gbrain writes (and reconcile owning ingest journals).
  const staged = readEnvelopes(root).records.filter((e) => e.status === "staged");
  if (staged.length > 0) {
    if (dryRun) {
      actions.push({
        target: "pending",
        kind: "pending_replay",
        status: "would_fix",
        detail: `would replay ${staged.length} retryable pending envelope(s)`,
      });
    } else {
      const gbrain = deps.gbrain();
      const applied = await applyPending(root, gbrain);
      const okIds = [...applied.applied, ...applied.recovered];
      let reconciledIngests = 0;
      for (const id of okIds) {
        try {
          const env = readEnvelope(root, id);
          if (env.producer === "asset-ingest") {
            const rec = await reconcileIngestBySlug(root, env.slug, gbrain);
            reconciledIngests += rec.reconciled;
            for (const w of rec.warnings) warnings.push(`fix: ${w}`);
          }
        } catch {
          /* ignore */
        }
      }
      const okCount = okIds.length;
      if (applied.terminal.length > 0) {
        errors.push(`fix: ${applied.terminal.length} pending envelope(s) reached terminal_failed (inspect with jspace workspace pending list)`);
      }
      if (applied.failed.length > 0) {
        warnings.push(`fix: ${applied.failed.length} pending envelope(s) still locked/transient; retry later`);
      }
      actions.push({
        target: "pending",
        kind: "pending_replay",
        status: applied.terminal.length > 0 ? "failed" : okCount > 0 ? "fixed" : "unchanged",
        detail: `applied=${applied.applied.length} recovered=${applied.recovered.length} retry=${applied.failed.length} terminal=${applied.terminal.length}${reconciledIngests > 0 ? ` reconciled_ingest=${reconciledIngests}` : ""}`,
      });
    }
  } else {
    actions.push({
      target: "pending",
      kind: "pending_replay",
      status: "unchanged",
      detail: "0 retryable pending writes",
    });
  }

  // 5. Refresh derived per-owner ASSET-NAV blocks when GBrain is reachable (degrades cleanly offline).
  if (fhRoot && existsSync(fhRoot)) {
    try {
      const ownerNav = await filehubRefreshAll({ wbRoot: root, gbrain: deps.gbrain(), skipRootNav: true }, dryRun, true);
      const ownerData = (ownerNav.data ?? {}) as {
        degraded?: boolean;
        owners?: OwnerNavRefreshResult[];
      };
      const owners = ownerData.owners ?? [];
      const changedCount = owners.filter((o) => o.changed).length;
      const conflictCount = owners.filter((o) => o.status === "conflict").length;
      const degradedCount = owners.filter((o) => o.status === "degraded").length;
      for (const w of ownerNav.warnings ?? []) warnings.push(`fix: ${w}`);
      for (const e of ownerNav.errors ?? []) warnings.push(`fix: owner nav conflict (${e})`);
      if (owners.length > 0) {
        actions.push({
          target: "filehub/owners",
          kind: "filehub_owner_nav",
          status: conflictCount > 0 || (degradedCount > 0 && changedCount === 0)
            ? "skipped"
            : changedCount === 0
              ? "unchanged"
              : dryRun
                ? "would_fix"
                : "fixed",
          detail: `owners=${owners.length} changed=${changedCount} degraded=${degradedCount} conflict=${conflictCount}`,
        });
      }
    } catch (e) {
      const msg = (e as Error).message;
      warnings.push(`fix: owner asset navigation skipped (${msg})`);
      actions.push({ target: "filehub/owners", kind: "filehub_owner_nav", status: "skipped", detail: msg });
    }
  }

  const lines = actions.map(
    (a) => `  fix[${a.status}] ${a.kind} (${a.target}): ${a.detail}`,
  );
  return {
    actions,
    lines,
    warnings,
    errors,
    ...(errors.length > 0 ? { exitCode: 1 } : {}),
  };
}
