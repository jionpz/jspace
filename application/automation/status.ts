// application/automation/status.ts — cron status / failures / check surface
// (moved from cli/cron.ts). Returns CmdResult so the CLI layer never prints
// directly; the "needs attention" exit rides the exitCode field (the workbench
// SessionStart hook probes `jspace cron failures`' exit 1).
import { join } from "node:path";
import type { CmdResult } from "../commands/command.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { DEFAULT_TIMEOUT_SEC } from "../../core/contracts/cron.ts";
import type { ContractIssue } from "../../core/contracts/diagnostics.ts";
import type { RunRecord } from "./runs.ts";
import { loadCrons } from "./definitions.ts";
import { lastRun, readRuns } from "./runs.ts";
import { readIncidents } from "./incidents.ts";
import { readEnvelopes, envelopePath } from "../pending/envelope.ts";
import { readJournals } from "../ingest/journal.ts";

export function cronLogDir(root: string, id: string): string {
  return join(root, CONFIG_DIR, "logs", "cron", id);
}

/** Find actionable pending gbrain writes: staged (needs apply) or
 *  terminal_failed (needs ack) envelopes in
 *  <workbench>/.jspace/state/pending/*.APPLY.json.
 *  Applied/acked envelopes no longer alert. Damaged envelope files are surfaced
 *  via issues (like damaged incidents/runs), never silently dropped. */
export function findPendingApplies(root: string): { root: string; paths: string[]; issues: ContractIssue[] } {
  const { records, issues } = readEnvelopes(root);
  const actionable = records.filter((e) => e.status === "staged" || e.status === "terminal_failed");
  return { root, paths: actionable.map((e) => envelopePath(root, e.id)), issues };
}

/** The only reason whose fix is NOT on the provider side, so it carries its own
 *  hint — otherwise a reader sees `[system_sleep]` next to `[api_stall]` and
 *  concludes they need the same fix. */
const SYSTEM_SLEEP_HINT = " — host slept mid-run; check pmset/closed lid, not the provider";

/** Quota exhaustion is not fixed by a rerun, unlike `api_stall`. */
const QUOTA_HINT = " — provider quota/rate limit exhausted; rerun won't help, switch provider or wait for reset";

/** One human line per cron. Reason/duration/overrun are shown only when the
 *  record has them (legacy records keep the old shape). */
function formatLastRun(id: string, last: RunRecord, timeoutSec: number): string {
  const hint = last.reason === "system_sleep" ? SYSTEM_SLEEP_HINT
    : last.reason === "quota" ? QUOTA_HINT
    : "";
  const reason = last.reason === undefined ? "" : ` [${last.reason}${hint}]`;
  const duration = last.durationSec === undefined ? "" : `, ${last.durationSec}s`;
  const overrun = last.timedOut && last.durationSec !== undefined && last.durationSec > timeoutSec
    ? ` over ${timeoutSec}s budget`
    : "";
  return `${id}: ${last.status}${reason} (exit ${last.exit ?? "?"}${duration}${overrun}, ${last.startedAt}) log ${last.outputLog}`;
}

/** `jspace cron status` — last run result per cron (all, or one). */
export function cronStatus(root: string, id?: string): CmdResult {
  const data = loadCrons(root);
  const ids = id ? [id] : data.crons.map((c) => c.id);
  if (ids.length === 0) return { lines: ["jspace: ok: no crons defined"] };
  const timeoutById = new Map(data.crons.map((c) => [c.id, c.timeoutSec ?? DEFAULT_TIMEOUT_SEC]));
  const lines = ids.map((cid) => {
    const last = lastRun(root, cid);
    if (!last) return `${cid}: never run`;
    return formatLastRun(cid, last, timeoutById.get(cid) ?? DEFAULT_TIMEOUT_SEC);
  });
  return { lines };
}

/**
 * `jspace cron failures [--json]` — one-place
 * session-start surface: recent failures + pending staged gbrain writes +
 * per-cron status. exitCode 1 when anything needs attention (for hooks/scripts).
 */
export function cronFailures(root: string): CmdResult {
  const ids = loadCrons(root).crons.map((c) => c.id);

  const { records: incidents, issues: incidentIssues } = readIncidents(root);
  const open = incidents.filter((i) => i.status === "open");
  const acknowledged = incidents.filter((i) => i.status === "acknowledged");
  const { records: envRecords, issues: envIssues } = readEnvelopes(root);
  const actionableEnvs = envRecords.filter((e) => e.status === "staged" || e.status === "terminal_failed");
  const pendingPaths = actionableEnvs.map((e) => envelopePath(root, e.id));
  const pendingDetails = actionableEnvs.map((e) => ({
    id: e.id,
    path: envelopePath(root, e.id),
    slug: e.slug,
    status: e.status,
    retryable: e.status === "staged",
    ...(e.error !== undefined ? { error: e.error } : {}),
    action:
      e.status === "staged"
        ? "jspace doctor --fix"
        : `manual repair required (do not retry); jspace workspace pending ack ${e.id}`,
  }));
  const pendingRetryable = pendingDetails.filter((d) => d.retryable).length;
  const pendingTerminal = pendingDetails.filter((d) => !d.retryable).length;
  const runIssues: ContractIssue[] = [];
  const crons = ids.map((id) => {
    const runs = readRuns(root, id);
    runIssues.push(...runs.issues);
    const last = runs.records.length > 0 ? runs.records[runs.records.length - 1] : null;
    return {
      id,
      status: last === null ? "never run" : last.status,
      reason: last?.reason ?? null,
      duration_sec: last?.durationSec ?? null,
      timed_out: last?.timedOut ?? false,
    };
  });
  const failed = crons.filter((c) => c.status === "failed").length;
  const suspect = crons.filter((c) => c.status === "suspect").length;
  const neverRun = crons.filter((c) => c.status === "never run").length;
  // damaged state records are attention-worthy, never silently dropped. ingest
  // journal decode issues aggregate here too (symmetric with run/incident/pending).
  const ingestIssues = readJournals(root).issues;
  const stateIssues = [...runIssues, ...incidentIssues, ...envIssues, ...ingestIssues];
  // alert only on open (unacknowledged) incidents, actionable pending writes,
  // or damaged machine-state records
  const needsAttention = open.length + pendingPaths.length + stateIssues.length;

  const data = {
    incidents: incidents.map((i) => ({
      cron: i.cronId,
      failure_class: i.failureClass,
      status: i.status,
      opened_at: i.openedAt,
      acknowledged_at: i.acknowledgedAt,
      resolved_at: i.resolvedAt,
      evidence: i.evidence,
    })),
    open_incidents: open.length,
    acknowledged_incidents: acknowledged.length,
    pending_applies: pendingPaths,
    pending_details: pendingDetails,
    damaged_state: stateIssues.map((s) => ({ code: s.code, file: s.path, message: s.message })),
    crons,
    summary: {
      failures: failed,
      suspect,
      never_run: neverRun,
      pending_applies: pendingPaths.length,
      pending_retryable: pendingRetryable,
      pending_terminal: pendingTerminal,
      open_incidents: open.length,
      damaged_state: stateIssues.length,
      needs_attention: needsAttention,
    },
  };
  const lines = [
    "jspace: cron failures",
    `open incidents: (${open.length})`,
    ...open.map((i) => `  ${i.cronId} [${i.failureClass}] ${i.openedAt} evidence: ${i.evidence.join(", ")}`),
    ...(acknowledged.length > 0
      ? [
          `acknowledged incidents (unfixed): (${acknowledged.length})`,
          ...acknowledged.map((i) => `  ${i.cronId} [${i.failureClass}] acked ${i.acknowledgedAt ?? "?"} (still unresolved until a healthy run succeeds)`),
        ]
      : []),
    `pending gbrain writes: (${pendingDetails.length})`,
    ...pendingDetails.map((d) =>
      d.retryable
        ? `  ${d.path} [staged, retryable=true -> jspace doctor --fix]`
        : `  ${d.path} [terminal_failed, retryable=false — 需人工修复而非重试${d.error ? `: ${d.error}` : ""} -> jspace workspace pending ack ${d.id}]`,
    ),
    ...(stateIssues.length > 0
      ? [`damaged state records: (${stateIssues.length})`, ...stateIssues.map((s) => `  ${s.path}: ${s.message}`)]
      : []),
    "cron status:",
    ...crons.map((c) => `  ${c.id}: ${c.status}${c.reason === null ? "" : ` [${c.reason}]`}`),
    `needs_attention: ${needsAttention}`,
  ];
  return {
    exitCode: needsAttention > 0 ? 1 : undefined,
    lines,
    data,
    warnings: stateIssues.map((s) => `${s.path}: ${s.message}`),
  };
}
