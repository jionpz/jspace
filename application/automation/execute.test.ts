// application/automation/execute.test.ts — headless cron execution paths via
// injected deps + a fake harness binary (no real spawn of claude/codex).
// Covers: dry-run, same-day skip, lock occupied, suspect (exit 0 no output),
// timeout. The "harness" is a real tiny script we spawn, so stdout/exit
// behavior is genuine; harnessBin routes the argv to it.
// Run: bun test application/automation/execute.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProcess } from "../../adapters/process/spawn.ts";
import { cronRun, type ExecuteDeps } from "./execute.ts";
import { localDate } from "../time.ts";
import { lastRun, writeRun } from "./runs.ts";
import { readIncidents } from "./incidents.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { weeklyPeriod } from "../../core/contracts/weekly-period.ts";
import { sha256Of } from "../../core/shared/hash.ts";
import type { SkillsManifestV1 } from "../../core/contracts/skills.ts";

const SKILLS: SkillsManifestV1 = { schema_version: 1, workbench: [], global: [] };
const BUNDLE: DistributionManifestV1 = { schema_version: 1, bundle_version: "test", files: [] };

let root: string;
let fakeHarness: string;
let silentHarness: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-exec-"));
  mkdirSync(join(root, ".jspace", "logs", "cron"), { recursive: true });
  writeFileSync(join(root, ".jspace", "cron.json"), JSON.stringify({
    schema_version: 1,
    crons: [
      { id: "weekly", schedule: "0 9 * * 1", harness: "claude", prompt: "report", enabled: true },
      { id: "inbox-tidy", schedule: "0 21 * * *", harness: "claude", target: { kind: "skill", skill: "asset-ingest", entrypoint: "batch", input: "tidy inbox" }, enabled: true },
    ],
  }));
  mkdirSync(join(root, ".jspace", "skills", "asset-ingest"), { recursive: true }); // satisfies inbox guard
  fakeHarness = join(root, "fake-harness");
  writeFileSync(fakeHarness, "#!/bin/sh\necho fake-harness-ran\nexit 0\n");
  chmodSync(fakeHarness, 0o755);
  silentHarness = join(root, "silent-harness");
  writeFileSync(silentHarness, "#!/bin/sh\nexit 0\n");
  chmodSync(silentHarness, 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (over: Partial<ExecuteDeps> = {}): ExecuteDeps => ({
  platform: "linux",
  filehubRoot: () => null,
  logDir: (r, c) => join(r, ".jspace", "logs", "cron", c),
  now: () => Date.now(),
  skillsManifest: SKILLS,
  bundleManifest: BUNDLE,
  readFile: () => null,
  diffBundle: () => [],
  readMaterializedJournal: () => null,
  harnessBin: fakeHarness,
  ...over,
});

function run(opts: { cronId: string; timeoutSec?: number; force?: boolean; dryRun?: boolean }, d = deps()) {
  return cronRun(root, { cronId: opts.cronId, timeoutSec: opts.timeoutSec ?? 10, force: opts.force ?? false, dryRun: opts.dryRun ?? false }, d);
}

/** localStamp() emits local YYYY-MM-DDTHHMMSS (no offset) — build the Date from
 *  its parts so the parse is local-time, matching how it was produced. */
function stampMs(stamp: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (m === null) throw new Error(`not a localStamp: ${stamp}`);
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

test("dry-run returns the would-run argv without executing", async () => {
  const res = await run({ cronId: "weekly", dryRun: true });
  expect(res.lines[0]).toContain("dry-run: would run");
  expect(res.lines[1]).toContain("$ ");
  expect(res.lines[1]).toContain(fakeHarness); // argv routed to the fake harness
});

test("skill-target argv carries the run-mode notice; prose prompts stay untouched", async () => {
  // The notice must reach the harness on the skill-target path (this is what
  // makes source:cron countable) and must NOT leak into the prose escape hatch.
  const skill = await cronRun(root, { cronId: "inbox-tidy", timeoutSec: 10, force: false, dryRun: true }, inboxDeps());
  expect(skill.lines[1]).toContain("source:cron");
  const prose = await run({ cronId: "weekly", dryRun: true });
  expect(prose.lines[1]).not.toContain("source:cron");
});

test("harnessOverride routes the argv to the override harness (grok probe seam)", async () => {
  // `jspace cron run <cron> --harness grok`: the cron defines claude,
  // the override forces grok's argv shape without editing cron.json. Dry-run so
  // no real grok spawn — this pins the "argv 组装" CI seam for a new harness.
  const res = await cronRun(root, { cronId: "weekly", timeoutSec: 10, force: false, dryRun: true, harnessOverride: "grok" }, deps());
  expect(res.lines[1]).toContain("$ ");
  expect(res.lines[1]).toContain(fakeHarness); // bin still resolves to the injected fake
  expect(res.lines[1]).toContain("--allow");
  expect(res.lines[1]).toContain("Bash(*)");
  // absent override keeps the cron's own harness (claude argv shape)
  const claudeRes = await run({ cronId: "weekly", dryRun: true });
  expect(claudeRes.lines[1]).toContain("--allowedTools");
});

test.skipIf(process.platform === "win32")("same-day success skip: second run is skipped without executing", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const d = deps();
  await run({ cronId: "weekly" }, d); // first run writes status: ok
  const res = await run({ cronId: "weekly" }, d);
  expect(res.lines[0]).toContain("already succeeded today");
});

test.skipIf(process.platform === "win32")("crash window: prose log says ok but RunRecord missing -> NOT skipped", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  // Simulate a crash between the prose-log write and the RunRecord write: a
  // .md says "status: ok" for today, but no structured record exists. Same-day
  // skip must NOT fire (machine truth = RunRecord, prose log is human payload).
  const logDir = join(root, ".jspace", "logs", "cron", "weekly");
  mkdirSync(logDir, { recursive: true });
  const today = localDate();
  writeFileSync(
    join(logDir, `${today}T120000-abcdef12.md`),
    `# cron weekly\nstatus: ok\n`,
    "utf-8",
  );
  const res = await run({ cronId: "weekly" });
  expect(res.lines[0]).not.toContain("already succeeded today");
  expect(res.lines[0]).toContain("(exit 0)"); // executed for real (skip path has no exit marker)
});

test("lock occupied -> skip (no execution)", async () => {
  const lock = join(root, ".jspace", "logs", "cron", "weekly.lock");
  writeFileSync(lock, "99999");
  // age = now - mtime < timeout*2000 -> treat as running
  const res = await run({ cronId: "weekly", timeoutSec: 10 }, deps({ now: () => Date.now() + 5_000 }));
  expect(res.lines[0]).toContain("already running");
});

test.skipIf(process.platform === "win32")("lock staleness: threshold is timeoutSec*2000ms, not timeoutSec*2ms", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  // Integration-level unit-conversion guard: acquireLock's staleMs is ms, so
  // timeoutSec=1800 must yield a 3_600_000ms (1h) stale threshold. A 3.6s-old
  // lock must be FRESH (skip); a >1h lock must be stale (taken over). Under the
  // old bug (timeoutSec*2 = 3.6s threshold) the first case would wrongly steal.
  const lockPath = join(root, ".jspace", "logs", "cron", "weekly.lock");
  writeFileSync(lockPath, "99999");
  const mtime = statSync(lockPath).mtimeMs;
  const fresh = await run({ cronId: "weekly", timeoutSec: 1800 }, deps({ now: () => mtime + 3_600 }));
  expect(fresh.lines[0]).toContain("already running");
  const stale = await run({ cronId: "weekly", timeoutSec: 1800 }, deps({ now: () => mtime + 3_600_001 }));
  expect(stale.lines[0]).not.toContain("already running");
  expect(stale.lines[0]).toContain("(exit 0)"); // executed for real after taking over
});

test.skipIf(process.platform === "win32")("timeout precedence: --timeout > cron.timeoutSec > DEFAULT_TIMEOUT_SEC", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  // The whole point of per-cron timeoutSec is that the SCHEDULED path (which
  // passes no --timeout) uses the cron's own budget, while a manual
  // `cron run --timeout N` still overrides it for one run. Both directions are
  // observable through the lock staleness, which is derived from the same
  // resolved value as the spawn kill.
  writeFileSync(join(root, ".jspace", "cron.json"), JSON.stringify({
    schema_version: 1,
    crons: [
      { id: "weekly", schedule: "0 9 * * 1", harness: "claude", prompt: "report", timeoutSec: 1800, enabled: true },
      { id: "budgetless", schedule: "0 9 * * 1", harness: "claude", prompt: "report", enabled: true },
    ],
  }));
  const slow = join(root, "slow-harness");
  writeFileSync(slow, "#!/bin/sh\nsleep 30\nexit 0\n");
  chmodSync(slow, 0o755);

  // (a) no --timeout, cron defines 1800 -> threshold 1800*2000ms: a 3.6s-old
  // lock is FRESH. Under the old CLI default this passed too, so the decisive
  // case is (b): a manual override BELOW the definition must shorten it.
  const lockPath = join(root, ".jspace", "logs", "cron", "weekly.lock");
  writeFileSync(lockPath, "99999");
  const mtime = statSync(lockPath).mtimeMs;
  const fromDefinition = await cronRun(root, { cronId: "weekly", force: false, dryRun: false }, deps({ harnessBin: slow, now: () => mtime + 3_600 }));
  expect(fromDefinition.lines[0]).toContain("already running"); // 1h stale window, 3.6s-old lock

  // (b) a cron with NO timeoutSec and no --timeout falls back to 1800s: a
  // 3.6s-old lock is fresh, proving the default is still 1800 and not "no
  // timeout" (a 0/undefined threshold would steal the lock immediately).
  const lockPath2 = join(root, ".jspace", "logs", "cron", "budgetless.lock");
  writeFileSync(lockPath2, "99999");
  const mtime2 = statSync(lockPath2).mtimeMs;
  const fromDefault = await cronRun(root, { cronId: "budgetless", force: false, dryRun: false }, deps({ harnessBin: slow, now: () => mtime2 + 3_600 }));
  expect(fromDefault.lines[0]).toContain("already running");

  // (c) explicit --timeout 1 against a cron that defines 1800 -> the OVERRIDE
  // wins, so the staleness window collapses to 2s and the 3.6s-old lock is
  // taken over (the run then really executes and is killed at 1s).
  const override = await cronRun(root, { cronId: "weekly", timeoutSec: 1, force: false, dryRun: false }, deps({ harnessBin: slow, now: () => mtime + 3_600 }));
  expect(override.lines[0]).not.toContain("already running");
  expect(override.lines[0]).toContain("failed");
});

test.skipIf(process.platform === "win32")("suspect: exit 0 with no output", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const d = deps({ harnessBin: silentHarness });
  const res = await run({ cronId: "weekly" }, d);
  expect(res.lines[0]).toContain("suspect");
  expect(lastRun(root, "weekly")!.reason).toBe("empty_output");
});

test.skipIf(process.platform === "win32")("timeout: harness that sleeps longer than timeout -> failed", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const slow = join(root, "slow-harness");
  writeFileSync(slow, "#!/bin/sh\nsleep 30\nexit 0\n");
  chmodSync(slow, 0o755);
  const res = await run({ cronId: "weekly", timeoutSec: 1 }, deps({ harnessBin: slow }));
  expect(res.lines[0]).toContain("failed");
  expect(res.lines[0]).toContain("[timeout]");
  const rec = lastRun(root, "weekly")!;
  expect(rec.reason).toBe("timeout");
  expect(rec.timedOut).toBe(true);
  expect(rec.durationSec).toBeGreaterThanOrEqual(1);
});

test.skipIf(process.platform === "win32")("stall watchdog: no output for stallSec -> failed [stalled], not timeout", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  writeFileSync(join(root, ".jspace", "cron.json"), JSON.stringify({
    schema_version: 1,
    crons: [{ id: "weekly", schedule: "0 9 * * 1", harness: "claude", prompt: "report", stallSec: 1, enabled: true }],
  }));
  const slow = join(root, "slow-harness");
  writeFileSync(slow, "#!/bin/sh\nsleep 30\nexit 0\n");
  chmodSync(slow, 0o755);
  const res = await run({ cronId: "weekly", timeoutSec: 10 }, deps({ harnessBin: slow }));
  expect(res.lines[0]).toContain("failed");
  expect(res.lines[0]).toContain("[stalled]");
  const rec = lastRun(root, "weekly")!;
  expect(rec.reason).toBe("stalled");
  expect(rec.timedOut).toBe(false);
  expect(rec.status).toBe("failed");
});

test.skipIf(process.platform === "win32")("failure reason: auth error is recorded and shown", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const auth = join(root, "auth-harness");
  writeFileSync(auth, "#!/bin/sh\necho 'Not logged in · Please run /login'\nexit 1\n");
  chmodSync(auth, 0o755);
  const res = await run({ cronId: "weekly" }, deps({ harnessBin: auth }));
  expect(res.lines[0]).toContain("[auth]");
  expect(lastRun(root, "weekly")!.reason).toBe("auth");
});

test.skipIf(process.platform === "win32")("lock is released after success AND failure (no stale lock left)", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const lock = join(root, ".jspace", "logs", "cron", "weekly.lock");
  await run({ cronId: "weekly" }, deps({ harnessBin: fakeHarness }));
  expect(existsSync(lock)).toBe(false); // success path releases
  const slow = join(root, "slow-harness");
  writeFileSync(slow, "#!/bin/sh\nsleep 30\nexit 0\n");
  chmodSync(slow, 0o755);
  await run({ cronId: "weekly", timeoutSec: 1 }, deps({ harnessBin: slow }));
  expect(existsSync(lock)).toBe(false); // failure/timeout path releases via finally
});

// ---- #6: inbox batch guard must not fake-success when the batch log is
// absent/unchanged (issue #8 #6) — batch-stale opens an incident, ok is only
// legitimate when the file actually changed during the run. ----

const hasBatchStaleIncident = (cronId: string) =>
  readIncidents(root).records.some((i) => i.cronId === cronId && i.failureClass === "batch-stale");

// inbox-tidy is a skill-target cron: resolveCronPrompt compiles asset-ingest's
// SKILL.md from the manifest, so the default (empty SKILLS + null readFile) fails
// at the compile gate before the batch guard. Provide the asset-ingest entry.
const ASSET_INGEST: SkillsManifestV1 = { schema_version: 1, workbench: [{ name: "asset-ingest", version: "1.0.0", scope: "workbench", entrypoints: ["batch"] }], global: [] };
const inboxDeps = (over: Partial<ExecuteDeps> = {}): ExecuteDeps => deps({
  skillsManifest: ASSET_INGEST,
  readFile: (p) => (p.endsWith("SKILL.md") ? "# asset-ingest\n" : null),
  ...over,
});

test.skipIf(process.platform === "win32")("inbox-tidy with no filehub -> batch-stale incident, not ok (issue #8 #6)", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const res = await run({ cronId: "inbox-tidy" }, inboxDeps()); // filehubRoot: () => null → batchLog === null
  expect(lastRun(root, "inbox-tidy")!.batchChanged).toBe(false);
  expect(lastRun(root, "inbox-tidy")!.status).toBe("failed");
  expect(lastRun(root, "inbox-tidy")!.reason).toBe("batch_stale");
  expect(hasBatchStaleIncident("inbox-tidy")).toBe(true);
  expect(res.exitCode).toBe(1);
  expect(res.lines[0]).toContain("batch-stale");
  expect(res.lines[0]).not.toContain("already succeeded today");
  // fake-ok would skip the rest of the day; fail-closed must re-run
  const again = await run({ cronId: "inbox-tidy" }, inboxDeps());
  expect(again.lines[0]).not.toContain("already succeeded today");
  expect(again.exitCode).toBe(1);
});

test.skipIf(process.platform === "win32")("inbox-tidy with filehub but batch log never appeared -> batch-stale (issue #8 #6)", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const fh = mkdtempSync(join(tmpdir(), "jspace-exec-fh-"));
  try {
    const res = await run({ cronId: "inbox-tidy" }, inboxDeps({ filehubRoot: () => fh }));
    expect(lastRun(root, "inbox-tidy")!.batchChanged).toBe(false);
    expect(lastRun(root, "inbox-tidy")!.status).toBe("failed");
    expect(hasBatchStaleIncident("inbox-tidy")).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.lines[0]).not.toContain("already succeeded today");
  } finally {
    rmSync(fh, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("inbox-tidy with unchanged batch log -> batch-stale (issue #8 #6)", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const fh = mkdtempSync(join(tmpdir(), "jspace-exec-fh-"));
  try {
    const batchLog = join(fh, ".jspace-logs", "inbox-batch.md");
    mkdirSync(join(batchLog, ".."), { recursive: true });
    writeFileSync(batchLog, "before\n", "utf-8");
    const res = await run({ cronId: "inbox-tidy" }, inboxDeps({ filehubRoot: () => fh })); // fakeHarness doesn't touch it
    expect(lastRun(root, "inbox-tidy")!.batchChanged).toBe(false);
    expect(lastRun(root, "inbox-tidy")!.status).toBe("failed");
    expect(hasBatchStaleIncident("inbox-tidy")).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.lines[0]).not.toContain("already succeeded today");
  } finally {
    rmSync(fh, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("inbox-tidy with batch log updated by the harness -> ok (positive control, issue #8 #6)", async () => {
  // win32 skip: the fixture harness is a POSIX /bin/sh script and deps.platform pins the linux spawn path.
  const fh = mkdtempSync(join(tmpdir(), "jspace-exec-fh-"));
  try {
    const batchLog = join(fh, ".jspace-logs", "inbox-batch.md");
    mkdirSync(join(batchLog, ".."), { recursive: true });
    writeFileSync(batchLog, "before\n", "utf-8");
    const batchHarness = join(root, "batch-harness");
    writeFileSync(batchHarness, `#!/bin/sh\necho ran >> '${batchLog}'\nexit 0\n`, "utf-8");
    chmodSync(batchHarness, 0o755);
    const res = await run({ cronId: "inbox-tidy" }, inboxDeps({ filehubRoot: () => fh, harnessBin: batchHarness }));
    expect(lastRun(root, "inbox-tidy")!.batchChanged).toBe(true);
    expect(hasBatchStaleIncident("inbox-tidy")).toBe(false);
    expect(res.lines[0]).toContain("(exit 0)");
  } finally {
    rmSync(fh, { recursive: true, force: true });
  }
});

test("cron run rejects tools on harness without tool restriction (fail loud)", async () => {
  writeFileSync(join(root, ".jspace", "cron.json"), JSON.stringify({
    schema_version: 1,
    crons: [{ id: "probe", schedule: "0 9 * * 1", harness: "opencode", prompt: "p", tools: "Read", enabled: true }],
  }));
  await expect(run({ cronId: "probe", dryRun: true })).rejects.toThrow(/does not support --tools/);
});

test.skipIf(process.platform === "win32")("run record startedAt is the START instant, not the post-spawn END (regression)", async () => {
  // spawnProcess resolves only at child exit, so a stamp taken after it records
  // the END instant as the start (09-17 evidence: `server-status` recorded
  // startedAt=09:49:56 — the timeout kill — for a run that began 09:19:56).
  // The slow harness makes start and end ~2s apart so the two are separable.
  const slow = join(root, "slow-harness");
  writeFileSync(slow, "#!/bin/sh\necho slow-ran\nsleep 2\nexit 0\n");
  chmodSync(slow, 0o755);
  const before = Date.now();
  await run({ cronId: "weekly" }, deps({ harnessBin: slow }));
  const rec = lastRun(root, "weekly")!;
  // pre-fix this was ~before+2000 (the resolve instant); must now be ~before.
  expect(stampMs(rec.startedAt) - before).toBeLessThan(1500);
  // the prose log still carries the elapsed time, so duration stays readable
  // `sleep 2` guarantees at least two elapsed seconds; CI load can delay the
  // child beyond the old one-second upper bound.
  expect(readFileSync(rec.outputLog, "utf-8")).toMatch(/^duration_sec: [2-9][0-9]*$/m);
  expect(rec.outputLog).toContain(rec.startedAt); // filename == the run's instant
});

function weeklyDeps(mode: "report" | "retro" | "consolidate", useLegacyAlias = false) {
  const now = new Date(2026, 11, 14, 8).getTime();
  const period = weeklyPeriod(new Date(now), { lastComplete: true });
  const id = `official-${mode}`, filehub = join(root, "filehub");
  const old = mode === "report" ? "weekly-report" : mode === "consolidate" ? "memory-consolidate" : "workbench-retro";
  const target = { kind: "skill", skill: useLegacyAlias ? old : "weekly-review", entrypoint: useLegacyAlias ? "weekly" : mode, input: "Review this week" };
  writeFileSync(join(root, ".jspace", "cron.json"), JSON.stringify({
    schema_version: 1, crons: [{ id, schedule: "0 9 * * 1", harness: "claude", enabled: true, preventSleep: false, target }],
  }));
  // Run a real child on every OS; keep the multiline prompt after -- so Bun
  // receives Claude's -p as data rather than evaluating it as JavaScript.
  const spawn: typeof spawnProcess = (argv, opts) => spawnProcess([
    process.execPath, "-e", String.raw`
      const prompt = process.argv[process.argv.indexOf("-p") + 1];
      const week = prompt.match(/week_start=(\d{4}-\d{2}-\d{2})/)?.[1];
      if (!week) process.exit(1);
      console.log("weekly-harness-ran:" + week);
    `, "--", ...argv.slice(1),
  ], opts);
  return {
    cronId: id, period, filehub,
    base: {
      platform: process.platform, spawn,
      now: () => now, filehubRoot: () => filehub, readFile: () => "# weekly-review",
      skillsManifest: { schema_version: 1, global: [], workbench: [{ name: "weekly-review", scope: "workbench", version: "1", entrypoints: ["report", "retro", "consolidate"] }] } as SkillsManifestV1,
    },
  };
}

test("official weekly prose-without-artifact is a failed run, not a same-day success", async () => {
  const { cronId, period, base } = weeklyDeps("report", true);
  const dep = deps({ ...base, weeklyBrain: {
    getPage: async () => ({ ok: false, code: "not_found", message: "missing" }),
    listPages: async () => ({ ok: true, rows: [] }),
  } });
  const preview = await run({ cronId, dryRun: true }, dep);
  expect(preview.lines[1]).toContain(`week_start=${period.week_start}`);
  const first = await run({ cronId }, dep);
  expect(first.exitCode).toBe(1);
  expect(first.lines.join("\n")).toContain("weekly evidence unverified");
  const record = lastRun(root, cronId)!;
  expect(record.status).toBe("failed");
  expect(record.exit).toBe(0);
  expect(readFileSync(record.outputLog, "utf-8")).toContain(`weekly-harness-ran:${period.week_start}`);
  const second = await run({ cronId }, dep);
  expect(second.exitCode).toBe(1);
  expect(second.lines.join("\n")).not.toContain("already succeeded");
});

test("weekly report requires matching file, GBrain digest and owner index", async () => {
  const { cronId, period, filehub, base } = weeklyDeps("report");
  const report = `---\nweek_start: ${period.week_start}\nobserved_through: ${period.observed_through}\ncoverage: complete\n---\n# Weekly evidence\n`;
  const basename = `${period.week_start}-周报.md`, owner = join(filehub, "areas", "周报");
  mkdirSync(owner, { recursive: true });
  writeFileSync(join(owner, basename), report);
  const dep = deps({ ...base, weeklyBrain: {
    getPage: async (slug) => ({
      ok: true, page: { slug, revision: "r1", contentHash: "unused", tags: ["asset", "weekly", "source:cron"],
        content: `---\nrel_path: areas/周报/${basename}\nsource_sha256: ${sha256Of(report)}\n---\nReport pointer\n` },
    }),
    listPages: async () => ({ ok: true, rows: [] }),
  } });
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  writeFileSync(join(owner, "index.md"), `| ${basename} | document | ${period.week_start} | assets/周报/${period.week_start} |\n`);
  expect((await run({ cronId }, dep)).lines.join("\n")).toContain("weekly evidence verified");
  writeFileSync(join(owner, basename), report + "mismatched file");
  expect((await run({ cronId, force: true }, dep)).exitCode).toBe(1);
  expect(readIncidents(root).records.some((incident) => incident.cronId === cronId && incident.status === "open")).toBe(true);
  writeFileSync(join(owner, basename), report);
  expect((await run({ cronId }, dep)).lines.join("\n")).toContain("weekly evidence verified");
  expect(readIncidents(root).records.every((incident) => incident.status === "resolved")).toBe(true);
  expect(lastRun(root, cronId)?.status).toBe("ok");
});

test("retro cannot verify a page with the wrong cutoff or session provenance", async () => {
  const { cronId, period, base } = weeklyDeps("retro");
  let observed = period.window_start, source = "source:cron", coverage = "complete";
  const dep = deps({ ...base, weeklyBrain: {
    getPage: async (slug) => ({ ok: true, page: { slug, revision: "r2", contentHash: "unused", tags: ["weekly", "retro", source],
      content: `---\nweek_start: ${period.week_start}\nobserved_through: ${observed}\ncoverage: ${coverage}\n---\nObserved note\n` } }),
    listPages: async () => ({ ok: true, rows: [] }),
  } });
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  observed = period.observed_through;
  source = "source:session";
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  source = "source:cron";
  coverage = "partial";
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  coverage = "complete";
  expect((await run({ cronId }, dep)).lines.join("\n")).toContain("weekly evidence verified");
});

test("missing consolidation is no-op only with independent empty-window evidence", async () => {
  const { cronId, period, base } = weeklyDeps("consolidate");
  let failed = true, firstUpdate = period.window_start;
  const dep = deps({ ...base, weeklyBrain: {
    getPage: async () => ({ ok: false, code: "not_found", message: "missing" }),
    listPages: async () => failed
      ? { ok: false, code: "timeout", message: "late" }
      : { ok: true, rows: [{ slug: "project/sample/state", updatedAt: firstUpdate }] },
  } });
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  failed = false;
  expect((await run({ cronId }, dep)).exitCode).toBe(1);
  firstUpdate = period.window_end_exclusive;
  expect((await run({ cronId }, dep)).lines.join("\n")).toContain("no consolidation record required");
});

test("a failed same-day repeat is retried even after the weekly artifact is repaired", async () => {
  const { cronId, period, base } = weeklyDeps("retro");
  const recorded = { schema_version: 1 as const, cronId, startedAt: `${localDate()}T120000`, exit: 0, timedOut: false, outputLog: "fixture.md", batchChanged: true };
  writeRun(root, cronId, { ...recorded, status: "ok", id: "00000000-0000-4000-8000-000000000000" });
  writeRun(root, cronId, { ...recorded, startedAt: `${localDate()}T120001`, status: "failed", id: "ffffffff-ffff-4fff-8fff-ffffffffffff" });
  expect(lastRun(root, cronId)?.status).toBe("failed");
  const dep = deps({ ...base, weeklyBrain: {
    getPage: async (slug) => ({ ok: true, page: { slug, revision: "r2", contentHash: "unused", tags: ["weekly", "source:cron"],
      content: `---\nweek_start: ${period.week_start}\nobserved_through: ${period.observed_through}\ncoverage: complete\n---\nObserved note\n` } }),
    listPages: async () => ({ ok: true, rows: [] }),
  } });
  expect((await run({ cronId }, dep)).lines.join("\n")).toContain("weekly evidence verified");
});
