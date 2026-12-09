// application/automation/status.test.ts — cron status/failures/check surface
// (moved from cli/cron.test.ts). Asserts on the CmdResult return value instead
// of console.log + process.exitCode.
// Run: bun test application/automation/status.test.ts
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPendingApplies, cronFailures, cronStatus } from "./status.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";

/** ids must be uuid-shape (P2-5 run/incident/pending strictness). */
const INC_ID = "a1b2c3d4-0000-4000-8000-000000000101";
const RUN_ID = "a1b2c3d4-0000-4000-8000-000000000102";
const APPLY_A = "a1b2c3d4-0000-4000-8000-000000000103";
const APPLY_B = "a1b2c3d4-0000-4000-8000-000000000104";

/** Build a temp workbench (and optional unique filehub) for failure-surface tests.
 *  State is structured: incidents (.jspace/state/incidents) + runs (.jspace/state/runs). */
function makeWorkbench(opts: {
  crons?: string[];
  incidents?: { cron: string; failureClass: string; status?: string }[];
  runs?: Record<string, "ok" | "suspect" | "failed">;
  filehub?: boolean;
  applies?: string[];
}): string {
  const wb = mkdtempSync(join(tmpdir(), "jspace-fail-"));
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  const fh = join(wb, "filehub"); // per-workbench unique filehub → no cross-test pollution
  const resources: unknown[] = [];
  if (opts.filehub) {
    resources.push({ id: "filehub", type: "filehub", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }] });
  }
  writeFileSync(join(wb, ".jspace", "hub.json"), JSON.stringify({ schema_version: 1, domains: [{ id: "files", path: "workspace/files" }], resources, projects: [] }));
  if (opts.filehub) {
    writeFileSync(join(wb, ".jspace", "local.json"), JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: { "filehub-path": fh } }));
  }
  const crons = (opts.crons ?? []).map((id) => ({ id, schedule: "0 21 * * *", harness: "claude", prompt: "test", enabled: true }));
  writeFileSync(join(wb, ".jspace", "cron.json"), JSON.stringify({ schema_version: 1, crons }));

  // structured incidents
  for (const inc of opts.incidents ?? []) {
    const dir = join(wb, ".jspace", "state", "incidents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${inc.cron}-${inc.failureClass}.json`),
      JSON.stringify({
        schema_version: 1,
        id: INC_ID,
        cronId: inc.cron,
        failureClass: inc.failureClass,
        status: inc.status ?? "open",
        openedAt: "2026-08-03T12:00:00",
        evidence: ["run-1"],
      }),
    );
  }
  // structured runs
  for (const [id, status] of Object.entries(opts.runs ?? {})) {
    const dir = join(wb, ".jspace", "state", "runs", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "run-1.json"),
      JSON.stringify({
        schema_version: 1,
        id: RUN_ID,
        cronId: id,
        startedAt: "2026-08-03T12:00:00",
        exit: status === "ok" ? 0 : 1,
        status,
        timedOut: false,
        outputLog: "x",
        batchChanged: true,
      }),
    );
  }
  if (opts.applies?.length) {
    const dir = join(wb, ".jspace", "state", "pending");
    mkdirSync(dir, { recursive: true });
    for (const a of opts.applies) {
      writeFileSync(
        join(dir, `${a}.APPLY.json`),
        JSON.stringify({
          schema_version: 2,
          id: a,
          requestId: a,
          intent: "create",
          contentHash: "a".repeat(64),
          contentOrigin: "tool_output",
          sourceId: `test:${a}`,
          producer: "test",
          slug: `assets/${a}`,
          content: "content",
          status: "staged",
          retryCount: 0,
          createdAt: "2026-08-04T100000",
        }),
      );
    }
  }
  return wb;
}

type FailureData = {
  crons: { id: string; status: string }[];
  open_incidents: number;
  summary: { failures: number; suspect: number; never_run: number; pending_applies: number; needs_attention: number };
};

test("filehubRoot resolution: unregistered -> null; registered -> primary path", () => {
  const wb = makeWorkbench({});
  expect(resolveFilehubRoot(wb)).toBeNull();
  const wb2 = makeWorkbench({ filehub: true });
  expect(resolveFilehubRoot(wb2)).toBe(join(wb2, "filehub"));
  rmSync(wb, { recursive: true, force: true });
  rmSync(wb2, { recursive: true, force: true });
});

test("findPendingApplies: empty state is rooted at the workbench, not filehub", () => {
  const wb = makeWorkbench({});
  expect(findPendingApplies(wb)).toEqual({ root: wb, paths: [], issues: [] });
  const wb2 = makeWorkbench({ filehub: true });
  expect(findPendingApplies(wb2)).toEqual({ root: wb2, paths: [], issues: [] });
  rmSync(wb, { recursive: true, force: true });
  rmSync(wb2, { recursive: true, force: true });
});

test("findPendingApplies: lists staged envelopes without requiring a filehub", () => {
  const wb = makeWorkbench({ applies: [APPLY_A, APPLY_B] });
  const r = findPendingApplies(wb);
  expect(r.root).toBe(wb);
  expect(r.paths).toHaveLength(2);
  expect(r.paths[0]).toContain(APPLY_A);
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures: needs attention -> exit 1, data has fields", () => {
  const wb = makeWorkbench({ crons: ["a", "b"], incidents: [{ cron: "a", failureClass: "failed" }], runs: { a: "failed", b: "ok" }, filehub: true, applies: [APPLY_A] });
  const r = cronFailures(wb);
  expect(r.exitCode).toBe(1);
  const data = r.data as FailureData;
  expect(data.crons).toHaveLength(2);
  expect(data.summary.failures).toBe(1);
  expect(data.summary.pending_applies).toBe(1);
  expect(data.open_incidents).toBe(1);
  expect(data.summary.needs_attention).toBe(2); // open incident + pending
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures: clean -> exit undefined (0); never-run not counted", () => {
  const wb = makeWorkbench({ crons: ["a", "b"], runs: { a: "ok" } }); // b never run
  const r = cronFailures(wb);
  expect(r.exitCode).toBeUndefined();
  const data = r.data as FailureData;
  expect(data.summary.never_run).toBe(1);
  expect(data.open_incidents).toBe(0);
  expect(data.summary.needs_attention).toBe(0);
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures: open suspect incident alerts; human lines", () => {
  const wb = makeWorkbench({ crons: ["a"], incidents: [{ cron: "a", failureClass: "suspect" }], runs: { a: "suspect" } });
  const r = cronFailures(wb);
  expect(r.exitCode).toBe(1);
  const out = r.lines.join("\n");
  expect(out).toContain("open incidents:");
  expect(out).toContain("a [suspect]");
  expect(out).toContain("cron status:");
  expect(out).toContain("a: suspect");
  expect(out).toContain("needs_attention: 1");
  rmSync(wb, { recursive: true, force: true });
});

test("cronStatus: per-cron last run and never run", () => {
  const wb = makeWorkbench({ crons: ["a", "b"], runs: { a: "ok" } });
  const r = cronStatus(wb);
  expect(r.lines.join("\n")).toContain("a: ok (exit 0,");
  expect(r.lines.join("\n")).toContain("b: never run");
  expect(r.data).toMatchObject({ crons: [
    { id: "a", lastRun: { cronId: "a", status: "ok", exit: 0 } },
    { id: "b", lastRun: null },
  ] });
  const one = cronStatus(wb, "a");
  expect(one.lines).toHaveLength(1);
  expect(one.data).toMatchObject({ crons: [{ id: "a" }] });
  rmSync(wb, { recursive: true, force: true });
});

test("cronStatus: no crons -> ok line", () => {
  const wb = makeWorkbench({});
  expect(cronStatus(wb)).toEqual({ lines: ["jspace: ok: no crons defined"], data: { crons: [] } });
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures: damaged run record -> damaged_state diagnostics, warnings, exit 1", () => {
  const wb = makeWorkbench({ crons: ["a"], runs: { a: "ok" } });
  writeFileSync(join(wb, ".jspace", "state", "runs", "a", "run-1.json"), "{ corrupt");
  const r = cronFailures(wb);
  expect(r.exitCode).toBe(1); // damaged state is attention-worthy
  expect(r.warnings?.some((w) => w.includes("run-1.json"))).toBe(true);
  expect(r.lines.join("\n")).toContain("damaged state records: (1)");
  const data = r.data as FailureData & { damaged_state: unknown[]; summary: { damaged_state: number } };
  expect(data.damaged_state).toHaveLength(1);
  expect(data.summary.damaged_state).toBe(1);
  rmSync(wb, { recursive: true, force: true });
});

test("damaged pending envelope (.APPLY.json malformed) -> cron failures reports damaged_state (P2-6)", () => {
  const wb = makeWorkbench({ crons: ["x"] });
  const dir = join(wb, ".jspace", "state", "pending");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "corrupt.APPLY.json"), "{ not json", "utf-8");
  const r = cronFailures(wb);
  const d = r.data as FailureData & { damaged_state: { code: string; file: string }[] };
  expect(d.damaged_state.some((s) => s.file.includes("corrupt.APPLY.json"))).toBe(true);
  expect(r.exitCode).toBe(1); // needs attention
  rmSync(wb, { recursive: true, force: true });
});

test("damaged ingest journal -> cron failures reports damaged_state (symmetric with pending)", () => {
  const wb = makeWorkbench({ crons: ["x"] });
  const dir = join(wb, ".jspace", "state", "ingest");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "corrupt.json"), "{ not json", "utf-8");
  const r = cronFailures(wb);
  const d = r.data as FailureData & { damaged_state: { code: string; file: string }[]; summary: { damaged_state: number } };
  expect(d.damaged_state.some((s) => s.file === "corrupt.json")).toBe(true);
  expect(d.summary.damaged_state).toBe(1);
  expect(r.exitCode).toBe(1); // needs attention
  expect(r.lines.join("\n")).toContain("damaged state records: (1)");
  rmSync(wb, { recursive: true, force: true });
});

// ---- failure reason / duration / timeout overrun surface ----

type CronRow = {
  id: string;
  status: string;
  reason: string | null;
  duration_sec: number | null;
  timed_out: boolean;
};

function writeFailedRun(wb: string, cronId: string): void {
  const dir = join(wb, ".jspace", "state", "runs", cronId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "run-1.json"),
    JSON.stringify({
      schema_version: 1,
      id: RUN_ID,
      cronId,
      startedAt: "2026-10-25T090000",
      exit: 124,
      status: "failed",
      timedOut: true,
      outputLog: "x",
      batchChanged: true,
      reason: "timeout",
      durationSec: 3141,
    }),
  );
}

test("cronStatus: failed run shows reason, duration and timeout overrun", () => {
  const wb = makeWorkbench({ crons: ["a"] });
  writeFailedRun(wb, "a");
  const line = cronStatus(wb).lines[0];
  expect(line).toContain("a: failed [timeout]");
  expect(line).toContain("exit 124");
  expect(line).toContain("3141s");
  expect(line).toContain("over 1800s budget");
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures JSON: per-cron reason/duration/timed_out are exposed", () => {
  const wb = makeWorkbench({ crons: ["a"], incidents: [{ cron: "a", failureClass: "failed" }] });
  writeFailedRun(wb, "a");
  const r = cronFailures(wb);
  const data = r.data as { crons: CronRow[] };
  expect(data.crons[0]).toMatchObject({ id: "a", status: "failed", reason: "timeout", duration_sec: 3141, timed_out: true });
  expect(r.lines.join("\n")).toContain("a: failed [timeout]");
  rmSync(wb, { recursive: true, force: true });
});

test("cronStatus: legacy record without reason/duration keeps the old shape", () => {
  const wb = makeWorkbench({ crons: ["a"], runs: { a: "failed" } });
  const line = cronStatus(wb).lines[0];
  expect(line).toContain("a: failed (exit 1, 2026-08-03T12:00:00)");
  expect(line).not.toContain("[");
  expect(line).not.toContain(" over ");
  rmSync(wb, { recursive: true, force: true });
});

test("cronFailures distinguishes retryable staged vs terminal_failed envelopes", () => {
  const wb = makeWorkbench({ crons: ["a"], applies: [APPLY_A, APPLY_B] });
  const termPath = join(wb, ".jspace", "state", "pending", `${APPLY_B}.APPLY.json`);
  writeFileSync(
    termPath,
    JSON.stringify({
      schema_version: 2,
      id: APPLY_B,
      requestId: APPLY_B,
      intent: "replace",
      expectedRevision: "rev-1",
      contentHash: "a".repeat(64),
      contentOrigin: "user_said",
      sourceId: `test:${APPLY_B}`,
      producer: "memory-writeback",
      slug: "project/acme/state",
      content: "content",
      status: "terminal_failed",
      retryCount: 3,
      createdAt: "2026-08-04T100000",
      error: "revision_conflict",
    }),
  );

  const r = cronFailures(wb);
  expect(r.exitCode).toBe(1);
  const data = r.data as {
    pending_details: Array<{ id: string; status: string; retryable: boolean; action: string }>;
    summary: { pending_applies: number; pending_retryable: number; pending_terminal: number };
  };
  expect(data.summary.pending_applies).toBe(2);
  expect(data.summary.pending_retryable).toBe(1);
  expect(data.summary.pending_terminal).toBe(1);
  expect(data.pending_details.find((d) => d.id === APPLY_A)?.retryable).toBe(true);
  expect(data.pending_details.find((d) => d.id === APPLY_B)?.retryable).toBe(false);
  expect(data.pending_details.find((d) => d.id === APPLY_B)?.action).toContain(`jspace workspace pending ack ${APPLY_B}`);
  const out = r.lines.join("\n");
  expect(out).toContain("retryable=true -> jspace doctor --fix");
  expect(out).toContain(`retryable=false — 需人工修复而非重试: revision_conflict -> jspace workspace pending ack ${APPLY_B}`);
  rmSync(wb, { recursive: true, force: true });
});
