// application/diagnostics/doctor.ts — `jspace doctor` use case (aggregate entry).
// Business logic moved out of cli/cmds.ts cmdDoctor; cron checks are injected.
// Focused check modules live under checks/; this file orchestrates + aggregates
// severity. JSON output carries the full diagnostics (code/severity/path) so
// scripts can classify errors.
import { existsSync, readFileSync } from "node:fs";
import type { CmdResult } from "../commands/command.ts";
import type { RegistryDiagnostic } from "../../core/contracts/diagnostics.ts";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { inspectWorkbench, INVALID_JSON, type InspectEnv } from "../../core/registry/inspect.ts";
import { isFile } from "../fs.ts";
import { checkInbox, checkInboxBlockers, checkFilehubContract, checkPending, checkIngest, checkDomains } from "./checks/inbox.ts";
import { checkSkills } from "./checks/skills.ts";
import { checkJstack } from "./checks/jstack.ts";
import { checkCrons } from "./checks/crons.ts";
import { checkGBrain, checkCursorSkills } from "./checks/gbrain.ts";
import { checkHarness } from "./checks/harness.ts";
import { checkGovernance } from "./checks/governance.ts";
import { checkSessionStartHooks } from "./checks/session-hooks.ts";
import { checkWritebackHabit } from "./checks/writeback.ts";
import { checkUsageMileageLedger } from "./checks/usage-mileage.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { deepAuditWorkbench } from "./deep-audit.ts";
import { repairWorkbench, type DoctorFixDeps, type DoctorFixResult } from "./fix.ts";
import type { CronHealthDeps } from "./deps.ts";

export type { CronHealthDeps, CronLike } from "./deps.ts";
export type { DoctorFixDeps, DoctorFixResult };

/** `jspace doctor` — orchestrate the read-only checks and aggregate by severity.
 *  `verbose` prints info-level diagnostics in human mode (default: only counted). */
export function doctorWorkbench(root: string, cron: CronHealthDeps, verbose = false): CmdResult {
  const reads = readWorkbenchState(root);
  const env: InspectEnv = {
    root,
    hub: reads.hub,
    marker: reads.marker,
    local: reads.local,
    pathExists: existsSync,
    isFile,
    readJson: (p) => {
      try {
        return JSON.parse(readFileSync(p, "utf-8"));
      } catch {
        return INVALID_JSON;
      }
    },
  };
  const diags: RegistryDiagnostic[] = [
    ...inspectWorkbench(env),
    ...checkInbox(reads),
    ...checkInboxBlockers(root),
    ...checkFilehubContract(reads),
    ...checkPending(root),
    ...checkIngest(root),
    ...checkSkills(root, cron),
    ...checkJstack(root, cron),
    ...checkDomains(root, reads.hub.status === "ok" ? reads.hub.value : null),
    ...checkGBrain(root, cron),
    ...checkCursorSkills(cron),
    ...checkCrons(root, cron),
    ...checkHarness(root, cron),
    ...checkGovernance(root, cron),
    ...checkSessionStartHooks(root, cron),
    ...checkWritebackHabit(root),
    ...checkUsageMileageLedger(root),
  ];

  const errors = diags.filter((d) => d.severity === "error").map((d) => d.message);
  const warnings = diags.filter((d) => d.severity === "warning").map((d) => d.message);
  const infos = diags.filter((d) => d.severity === "info").map((d) => d.message);
  const summary = `jspace: doctor ${errors.length > 0 ? "failed" : "ok"}: ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info`;
  return {
    exitCode: errors.length > 0 ? 1 : undefined,
    lines: verbose ? [summary, ...infos] : [summary],
    data: { diagnostics: diags, errors, warnings, infos },
    errors,
    warnings,
  };
}

export interface DoctorCommandOpts {
  verbose?: boolean;
  deep?: boolean;
  fix?: boolean;
  dryRun?: boolean;
}

export interface DoctorCommandDeps {
  gbrain?: () => GbrainDeps;
  fix?: DoctorFixDeps;
}

export async function doctorCommandRun(
  root: string,
  cron: CronHealthDeps,
  opts: DoctorCommandOpts,
  deps: DoctorCommandDeps = {},
): Promise<CmdResult> {
  let fixResult: DoctorFixResult | undefined;
  if (opts.fix) {
    if (!deps.fix) throw new Error("doctor --fix requires fix dependencies");
    fixResult = await repairWorkbench(root, deps.fix, opts.dryRun === true);
  }

  const base = doctorWorkbench(root, cron, opts.verbose === true);
  const baseData = base.data as { diagnostics: RegistryDiagnostic[]; errors: string[]; warnings: string[]; infos: string[] };
  const diagnostics = [...baseData.diagnostics];
  const errors = [...baseData.errors, ...(fixResult?.errors ?? [])];
  const warnings = [...baseData.warnings, ...(fixResult?.warnings ?? [])];
  const infos = [...baseData.infos];

  let deepReport: { filehub: unknown; memory: unknown } | undefined;
  let deepUnhealthy = false;
  if (opts.deep && deps.gbrain) {
    const deep = await deepAuditWorkbench(root, deps.gbrain());
    deepReport = { filehub: deep.filehub, memory: deep.memory };
    if (deep.filehub.status !== "ok" || deep.memory.status !== "ok") deepUnhealthy = true;
    for (const d of deep.diagnostics) {
      diagnostics.push(d);
      if (d.severity === "error") errors.push(d.message);
      else if (d.severity === "warning") warnings.push(d.message);
      else infos.push(d.message);
    }
  }

  const summary = `jspace: doctor ${errors.length > 0 ? "failed" : "ok"}: ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info`;
  const lines = [
    ...(fixResult ? [`jspace: fix${opts.dryRun ? " (dry-run)" : ""}:`, ...fixResult.lines] : []),
    summary,
    ...(opts.verbose ? infos : []),
  ];

  return {
    ...(errors.length > 0 || fixResult?.exitCode === 1 || deepUnhealthy ? { exitCode: 1 } : {}),
    lines,
    errors,
    warnings,
    data: {
      diagnostics,
      errors,
      warnings,
      infos,
      ...(fixResult ? { fix: fixResult.actions } : {}),
      ...(deepReport ? { deep: deepReport } : {}),
    },
  };
}
