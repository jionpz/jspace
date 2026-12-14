// application/automation/execute.ts — headless cron execution, RunRecord, incidents, inbox batch guard.
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnessArgv } from "../../adapters/harness/argv.ts";
import { assertHarnessSupportsModel, assertHarnessSupportsTools } from "../../adapters/harness/registry.ts";
import { cronSpawnEnv, spawnProcess, type PreventSleepOutcome } from "../../adapters/process/spawn.ts";
import { DEFAULT_TIMEOUT_SEC, type CronDefinition } from "../../core/contracts/cron.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import type { RunFailureReason, RunStatus } from "../../core/contracts/run-record.ts";
import type { SkillsManifestV1 } from "../../core/contracts/skills.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { weeklyPeriod } from "../../core/contracts/weekly-period.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { isFile, skillRel, skillRoot } from "../fs.ts";
import { acquireLockWithClock } from "../lock.ts";
import { localDate, localStamp } from "../time.ts";
import { canonicalSkillTarget, loadCrons, resolveCronPrompt, type SkillTargetContext } from "./definitions.ts";
import { classifyFailure } from "./failure.ts";
import { openOrUpdate, readIncidents, resolveIncidents } from "./incidents.ts";
import { lastRun, writeRun } from "./runs.ts";
import { verifyWeeklyEvidence, type WeeklyMode } from "./weekly-evidence.ts";

const LOG_TRUNCATE_BYTES = 64_000, LOG_KEEP = 30, LOCK_STALE_MS_PER_TIMEOUT_SEC = 2000;

export interface RunTiming { startedAt: string; durationSec: number; }
interface RunOutcome {
  exit: number; status: RunStatus; timedOut: boolean; stalled: boolean; forced: boolean;
  batchChanged: boolean; reason?: RunFailureReason; verification?: string; preventSleep?: PreventSleepOutcome; output: string; timing: RunTiming;
}
export interface ExecuteDeps {
  platform: string;
  filehubRoot: (root: string) => string | null;
  logDir: (root: string, cronId: string) => string;
  now: () => number;
  skillsManifest: SkillsManifestV1;
  bundleManifest: DistributionManifestV1;
  readFile: (p: string) => string | null;
  diffBundle: (root: string, manifest: DistributionManifestV1, deps: { readFile: (p: string) => string | null; recorded: Record<string, { sha256: string }> }) => { rel: string; action: string }[];
  readMaterializedJournal: (root: string) => { files: Record<string, { sha256: string }> } | null;
  harnessBin?: string;
  spawn?: typeof spawnProcess;
  weeklyBrain?: Pick<GbrainDeps, "getPage" | "listPages">;
}
export interface CronRunOptions { cronId: string; dryRun: boolean; timeoutSec?: number; force: boolean; harnessOverride?: string; }

function todaySuccess(root: string, cronId: string): boolean {
  const last = lastRun(root, cronId);
  return !!last && last.startedAt.startsWith(localDate()) && last.status === "ok" && !last.timedOut && last.batchChanged;
}

function validateInboxGuard(cron: CronDefinition, root: string, fhRoot: string | null) {
  const isInboxTask = cron.id === "inbox-tidy" || cron.target?.skill === "asset-ingest";
  const batchLog = fhRoot !== null ? join(fhRoot, ".jspace-logs", "inbox-batch.md") : null;
  let batchBefore = { mtime: 0, size: -1 };
  if (isInboxTask) {
    if (!existsSync(skillRoot(root, "asset-ingest"))) {
      openOrUpdate(root, cron.id, "batch-stale", crypto.randomUUID());
      fail(`cron ${cron.id}: ${skillRel("asset-ingest")} not found in ${root}; refusing to run`);
    }
    if (batchLog && isFile(batchLog)) { const st = statSync(batchLog); batchBefore = { mtime: st.mtimeMs, size: st.size }; }
  }
  return { isInboxTask, batchLog, batchBefore };
}

function recordRun(root: string, opts: CronRunOptions, argv: string[], o: RunOutcome, deps: ExecuteDeps): { runId: string; logPath: string } {
  const dir = deps.logDir(root, opts.cronId), runId = crypto.randomUUID(), logPath = join(dir, `${o.timing.startedAt}-${runId.slice(0, 8)}.md`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(logPath, [
    `# cron ${opts.cronId}`, `time: ${o.timing.startedAt}`, `duration_sec: ${o.timing.durationSec}`, `command: ${argv.join(" ")}`,
    `exit: ${o.exit}`, `status: ${o.status}`, `timed_out: ${o.timedOut}`, `stalled: ${o.stalled}`, `forced_resolve: ${o.forced}`,
    ...(o.preventSleep === "unavailable" ? ["prevent_sleep: unavailable (guard binary missing — run was NOT protected from idle sleep)"] : []),
    ...(o.verification ? [`weekly_verification: ${o.verification}`] : []),
    `reason: ${o.reason ?? "none"}`, `batch_log_changed: ${o.batchChanged}`, "---", o.output.slice(0, LOG_TRUNCATE_BYTES),
  ].join("\n"), "utf-8");
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".md")).sort() : [];
  while (files.length > LOG_KEEP) unlinkSync(join(dir, files.shift()!));
  writeRun(root, opts.cronId, {
    schema_version: 1, id: runId, cronId: opts.cronId, startedAt: o.timing.startedAt, exit: o.exit, status: o.status,
    timedOut: o.timedOut, outputLog: logPath, batchChanged: o.batchChanged, ...(o.reason !== undefined ? { reason: o.reason } : {}), durationSec: o.timing.durationSec,
  });
  return { runId, logPath };
}

export async function cronRun(root: string, opts: CronRunOptions, deps: ExecuteDeps): Promise<CmdResult> {
  const cron = loadCrons(root).crons.find((c) => c.id === opts.cronId);
  if (!cron) fail(`no such cron: ${opts.cronId}`);
  if (!cron.enabled) return { lines: [`jspace: ok: cron ${opts.cronId} is disabled, skipping`] };

  const timeoutSec = opts.timeoutSec ?? cron.timeoutSec ?? DEFAULT_TIMEOUT_SEC, stallSec = cron.stallSec ?? 0;
  const skillCtx: SkillTargetContext = {
    skillsManifest: deps.skillsManifest, bundleManifest: deps.bundleManifest, readFile: deps.readFile,
    recorded: deps.readMaterializedJournal(root)?.files ?? {}, diffBundle: deps.diffBundle,
  };
  const harness = opts.harnessOverride ?? cron.harness;
  assertHarnessSupportsTools(harness, cron.tools);
  assertHarnessSupportsModel(harness, cron.model);
  const target = cron.target ? canonicalSkillTarget(cron.target) : undefined;
  const weeklyMode = target?.skill === "weekly-review" &&
    (target.entrypoint === "report" || target.entrypoint === "consolidate" || target.entrypoint === "retro")
    ? target.entrypoint satisfies WeeklyMode : undefined;
  const period = weeklyMode ? weeklyPeriod(new Date(deps.now()), { lastComplete: true }) : undefined;
  const prompt = resolveCronPrompt(cron, root, skillCtx) + (period
    ? `\n本次只处理 ${weeklyMode}，固定 week_start=${period.week_start}、observed_through=${period.observed_through}。进程输出不是完成凭据，按该入口的产物与读回契约验收。`
    : "");
  const argv = harnessArgv(harness, prompt, deps.platform, deps.harnessBin, cron.tools, cron.model);
  if (opts.dryRun) return { lines: [`jspace: dry-run: would run in ${root}:`, `  $ ${argv.join(" ")}`] };
  if (!opts.force && todaySuccess(root, opts.cronId)) {
    // Revalidate before treating older same-day records as authoritative.
    const unresolved = weeklyMode && readIncidents(root).records.some((incident) => incident.cronId === opts.cronId && incident.status !== "resolved");
    if (!weeklyMode || !period || (!unresolved && (await verifyWeeklyEvidence(weeklyMode, period, deps.filehubRoot(root), deps.weeklyBrain)).verified)) {
      return { lines: [`jspace: ok: cron ${opts.cronId} already succeeded today, skipping`] };
    }
  }

  const lockPath = join(root, ".jspace", "logs", "cron", `${opts.cronId}.lock`);
  mkdirSync(join(lockPath, ".."), { recursive: true });
  const lock = acquireLockWithClock(lockPath, `${process.pid}:${crypto.randomUUID()}`, timeoutSec * LOCK_STALE_MS_PER_TIMEOUT_SEC, deps.now);
  if (!lock) return { lines: [`jspace: skip: cron ${opts.cronId} already running (lock ${lockPath})`] };
  try {
    const { isInboxTask, batchLog, batchBefore } = validateInboxGuard(cron, root, deps.filehubRoot(root));
    const startedAt = localStamp(), startedAtMs = Date.now();
    const spawned = await (deps.spawn ?? spawnProcess)(argv, {
      cwd: root, platform: deps.platform, timeoutMs: timeoutSec * 1000, stallMs: stallSec > 0 ? stallSec * 1000 : undefined,
      env: cronSpawnEnv(deps.platform, harness), preventSleep: cron.preventSleep !== false,
    });
    const timing: RunTiming = { startedAt, durationSec: Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)) };
    const exitOk = spawned.exit === 0 && !spawned.timedOut && !spawned.stalled;
    let batchChanged = true;
    if (isInboxTask) {
      if (batchLog && isFile(batchLog)) { const st = statSync(batchLog); batchChanged = st.mtimeMs !== batchBefore.mtime || st.size !== batchBefore.size; }
      else batchChanged = false;
    }
    const batchStale = isInboxTask && !batchChanged;
    const weeklyEvidence = exitOk && weeklyMode && period
      ? await verifyWeeklyEvidence(weeklyMode, period, deps.filehubRoot(root), deps.weeklyBrain)
      : undefined;
    const weeklyUnverified = weeklyEvidence?.verified === false;
    const status: RunStatus = !exitOk || batchStale || weeklyUnverified ? "failed"
      : !weeklyEvidence && !spawned.output.trim() ? "suspect" : "ok";
    const reason = classifyFailure({ exit: spawned.exit, timedOut: spawned.timedOut, stalled: spawned.stalled, batchStale, output: spawned.output });
    const { runId, logPath } = recordRun(root, opts, argv, {
      exit: spawned.exit, status, timedOut: spawned.timedOut, stalled: spawned.stalled, forced: spawned.forced,
      ...(spawned.preventSleep !== undefined ? { preventSleep: spawned.preventSleep } : {}),
      batchChanged, ...(reason !== undefined && !weeklyEvidence?.verified ? { reason } : {}),
      ...(weeklyEvidence ? { verification: `${weeklyEvidence.verified ? "verified" : "unverified"}: ${weeklyEvidence.detail}` } : {}),
      output: spawned.output, timing,
    }, deps);

    if (status !== "ok") {
      const failureClass = !exitOk || weeklyUnverified ? "failed" : batchStale ? "batch-stale" : "suspect";
      openOrUpdate(root, opts.cronId, failureClass, runId);
      return { exitCode: status === "failed" ? 1 : 0, lines: [`jspace: ${failureClass}${reason ? ` [${reason}]` : ""}: cron ${opts.cronId} (exit ${spawned.exit}); log ${logPath}`, ...(weeklyUnverified ? [`weekly evidence unverified: ${weeklyEvidence.detail}`] : [])] };
    }
    resolveIncidents(root, opts.cronId);
    return { lines: [`jspace: ok: cron ${opts.cronId} (exit ${spawned.exit}); log ${logPath}`, ...(weeklyEvidence?.verified ? [`weekly evidence verified: ${weeklyEvidence.detail}`] : [])] };
  } finally {
    lock.release();
  }
}
