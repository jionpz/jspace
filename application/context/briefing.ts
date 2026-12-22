// application/context/briefing.ts — machine state for session-start briefing.
//
// `.jspace/state/briefing.json` records the last time a session-start briefing
// was emitted. It is a best-effort machine state: `jspace context session-start`
// writes it after rendering, and doctor uses it to detect "session-start hooks
// are not actually running" (issue #13).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { isFile } from "../fs.ts";

export interface HarnessBriefingReceipt {
  last_verified_at: string;
  event: string;
  count: number;
  channel?: string;
}

export interface BriefingStateV1 {
  schema_version: 1;
  last_session_start_at: string;
  session_count: number;
  /** `session_count` value the per-turn write-back nudge was last emitted for
   *  (B4). Absent = never nudged. Stays inside schema_version 1: it is an
   *  additive optional field, so an older CLI reading a newer file just ignores
   *  it (worst case one extra nudge), and no migration is needed. */
  writeback_nudge_for_session?: number;
  /** Per-harness verified session-start receipts (issue #75), so one host
   *  firing (e.g. Claude) never masks another host (e.g. OpenCode/Cursor) whose
   *  hooks are untrusted or silent. */
  harnesses?: Record<string, HarnessBriefingReceipt>;
}

export interface BriefingRead {
  state: BriefingStateV1 | null;
  issues: string[];
}

export const BRIEFING_STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function briefingPath(root: string): string {
  return join(root, CONFIG_DIR, "state", "briefing.json");
}

/** Read the briefing state; missing/unreadable degrades to null + issues. */
export function readBriefing(root: string): BriefingRead {
  const p = briefingPath(root);
  if (!isFile(p)) return { state: null, issues: [] };
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as unknown;
    if (!raw || typeof raw !== "object") {
      return { state: null, issues: [`${p} is not an object`] };
    }
    const obj = raw as Record<string, unknown>;
    if (obj.schema_version !== 1 || typeof obj.last_session_start_at !== "string" || typeof obj.session_count !== "number") {
      return { state: null, issues: [`${p} has an unsupported shape; expected schema_version=1, last_session_start_at, session_count`] };
    }
    const state: BriefingStateV1 = {
      schema_version: 1,
      last_session_start_at: obj.last_session_start_at,
      session_count: obj.session_count,
    };
    if (typeof obj.writeback_nudge_for_session === "number") {
      state.writeback_nudge_for_session = obj.writeback_nudge_for_session;
    }
    if (obj.harnesses && typeof obj.harnesses === "object" && !Array.isArray(obj.harnesses)) {
      const harnesses: Record<string, HarnessBriefingReceipt> = {};
      for (const [k, v] of Object.entries(obj.harnesses as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const r = v as Record<string, unknown>;
        if (typeof r.last_verified_at === "string" && typeof r.event === "string" && typeof r.count === "number") {
          harnesses[k] = {
            last_verified_at: r.last_verified_at,
            event: r.event,
            count: r.count,
            ...(typeof r.channel === "string" ? { channel: r.channel } : {}),
          };
        }
      }
      state.harnesses = harnesses;
    }
    return { state, issues: [] };
  } catch (e) {
    return { state: null, issues: [`${p} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

export interface TouchBriefingMeta {
  harness?: string;
  event?: string;
  channel?: string;
}

/** Best-effort record of a session-start briefing. Never blocks hooks: callers
 *  should catch and ignore failures. */
export function touchBriefing(root: string, now: Date = new Date(), meta?: TouchBriefingMeta): void {
  // read-modify-write of session_count: two concurrent session-start hooks
  // would otherwise let the later writer resurrect the earlier count.
  // Lock conflict still throws — the hook callers catch it and degrade to
  // "this session was not recorded", never "the hook failed".
  withWorkbenchMutationLock(root, () => touchBriefingImpl(root, now, meta));
}

function touchBriefingImpl(root: string, now: Date, meta?: TouchBriefingMeta): void {
  const prev = readBriefing(root);
  const iso = now.toISOString();
  const next: BriefingStateV1 = {
    schema_version: 1,
    last_session_start_at: iso,
    session_count: (prev.state?.session_count ?? 0) + 1,
  };
  // Carried over, not reset: the marker names the session it was spent on, and
  // the incremented session_count already re-arms the nudge for the new session.
  if (prev.state?.writeback_nudge_for_session !== undefined) {
    next.writeback_nudge_for_session = prev.state.writeback_nudge_for_session;
  }
  const prevHarnesses = prev.state?.harnesses ? { ...prev.state.harnesses } : undefined;
  const harnessName = meta?.harness?.trim();
  if (harnessName) {
    const existing = prevHarnesses?.[harnessName];
    next.harnesses = {
      ...(prevHarnesses ?? {}),
      [harnessName]: {
        last_verified_at: iso,
        event: meta?.event ?? "session-start",
        count: (existing?.count ?? 0) + 1,
        ...(meta?.channel ? { channel: meta.channel } : existing?.channel ? { channel: existing.channel } : {}),
      },
    };
  } else if (prevHarnesses) {
    next.harnesses = prevHarnesses;
  }
  writeBytesAtomic(briefingPath(root), JSON.stringify(next, null, 2) + "\n");
}

/** Claim the once-per-session write-back nudge (B4). Returns true exactly once
 *  per session-start, then records the claim so later turns stay silent.
 *
 *  No briefing state = no session-start hook has ever run here, so there is no
 *  session counter to dedupe against: returns false rather than nudging on
 *  every single turn. Best-effort like touchBriefing — callers catch and treat
 *  a failure as "no nudge" (a hook must never fail over machine state). */
export function claimWritebackNudge(root: string): boolean {
  // The claim must be exactly-once per session; an unlocked read→write lets two
  // turns of the same session both claim and emit the nudge twice.
  return withWorkbenchMutationLock(root, () => claimWritebackNudgeImpl(root));
}

function claimWritebackNudgeImpl(root: string): boolean {
  const prev = readBriefing(root);
  if (!prev.state) return false;
  if (prev.state.writeback_nudge_for_session === prev.state.session_count) return false;
  const next: BriefingStateV1 = { ...prev.state, writeback_nudge_for_session: prev.state.session_count };
  writeBytesAtomic(briefingPath(root), JSON.stringify(next, null, 2) + "\n");
  return true;
}

/** True when the briefing is missing, unreadable, or older than the stale
 *  threshold (doctor surfaces it as a warning). */
export function isBriefingStale(state: BriefingStateV1 | null, nowMs: number = Date.now()): boolean {
  if (!state) return true;
  const t = Date.parse(state.last_session_start_at);
  if (Number.isNaN(t)) return true;
  return nowMs - t > BRIEFING_STALE_MS;
}

/** True when `harness` has no verified session-start receipt or its receipt is stale. */
export function isHarnessBriefingStale(state: BriefingStateV1 | null, harness: string, nowMs: number = Date.now()): boolean {
  const rec = state?.harnesses?.[harness];
  if (!rec) return true;
  const t = Date.parse(rec.last_verified_at);
  if (Number.isNaN(t)) return true;
  return nowMs - t > BRIEFING_STALE_MS;
}
