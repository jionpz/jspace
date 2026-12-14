// application/memory/review-ledger.ts — persistence and shared daily attention budget
// for Active Memory Review (#83) and FileHub Governance (#90).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../../adapters/fs/workbench-state.ts";
import { formatDecoderIssue } from "../../core/contracts/diagnostics.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import {
  computeEvidenceHash,
  decodeReviewLedger,
  defaultReviewLedger,
  MAX_DAILY_BUDGET,
  MAX_DAILY_FILEHUB_BUDGET,
  remainingDailyBudget,
  type ReviewCandidate,
  type ReviewChannel,
  type ReviewLedgerV1,
} from "../../core/contracts/memory-review.ts";
import { fail } from "../../core/shared/errors.ts";

export const REVIEW_LEDGER_REL = join(CONFIG_DIR, "state", "memory-review", "ledger.json");

export function reviewLedgerPath(root: string): string {
  return join(root, REVIEW_LEDGER_REL);
}

/** Load `.jspace/state/memory-review/ledger.json`. Missing file yields default
 *  ledger; corrupt JSON or invalid schema fails loudly (never silent reset). */
export function loadReviewLedger(root: string, nowIso = new Date().toISOString()): ReviewLedgerV1 {
  const path = reviewLedgerPath(root);
  if (!existsSync(path)) return defaultReviewLedger(nowIso);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    fail(`review ledger damaged (${path}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const decoded = decodeReviewLedger(raw);
  if (!decoded.ok) {
    fail(`review ledger invalid (${path}): ${decoded.issues.map(formatDecoderIssue).join("; ")}`);
  }
  return decoded.value;
}

export function saveReviewLedger(root: string, ledger: ReviewLedgerV1): void {
  const decoded = decodeReviewLedger(ledger);
  if (!decoded.ok) {
    fail(`cannot save invalid review ledger: ${decoded.issues.map(formatDecoderIssue).join("; ")}`);
  }
  writeJsonAtomic(reviewLedgerPath(root), ledger);
}

export function addDaysToIso(baseIso: string, days: number): string {
  const baseMs = Date.parse(baseIso);
  const safeBase = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(safeBase + days * 86_400_000).toISOString();
}

export function isCandidateAllowedByScope(candidate: ReviewCandidate, ledger: ReviewLedgerV1): boolean {
  const { allowedSources, allowedProjects, excludedTopics } = ledger.config;
  if (allowedSources.length > 0 && candidate.sourceId && !allowedSources.includes(candidate.sourceId)) {
    return false;
  }
  if (allowedProjects.length > 0 && candidate.project && !allowedProjects.includes(candidate.project)) {
    return false;
  }
  if (excludedTopics.length > 0) {
    const topicLower = (candidate.topic ?? "").toLowerCase();
    const titleLower = candidate.title.toLowerCase();
    for (const ex of excludedTopics) {
      const needle = ex.trim().toLowerCase();
      if (!needle) continue;
      if (topicLower === needle || titleLower.includes(needle)) return false;
    }
  }
  return true;
}

function mergeTwoEvidenceSets(existing: ReviewCandidate, incoming: ReviewCandidate): ReviewCandidate["evidence"] {
  const seen = new Set<string>();
  const out: ReviewCandidate["evidence"] = [];
  for (const item of [...existing.evidence, ...incoming.evidence]) {
    const key = `${item.slug ?? ""}|${item.revision ?? ""}|${item.proposalId ?? ""}|${item.factId ?? ""}|${item.relPath ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function sharesTargetIdentity(a: ReviewCandidate, b: ReviewCandidate): boolean {
  if (a.dedupeKey === b.dedupeKey) return true;
  if (a.channel !== b.channel) return false;
  const slugsA = new Set(a.evidence.map((e) => e.slug).filter((s): s is string => Boolean(s)));
  const propsA = new Set(a.evidence.map((e) => e.proposalId).filter((s): s is string => Boolean(s)));
  for (const ev of b.evidence) {
    if (ev.proposalId && propsA.has(ev.proposalId)) return true;
    if (
      ev.slug &&
      slugsA.has(ev.slug) &&
      (a.kind === b.kind || a.source === "gbrain_native" || b.source === "gbrain_native")
    ) {
      return true;
    }
  }
  return false;
}

export interface MergeBudgetOptions {
  channel: ReviewChannel;
  today: string;
  nowIso: string;
  maxForRun?: number;
}

export interface MergeBudgetResult {
  /** Candidates newly admitted for attention in this run (within daily budget). */
  newlySurfaced: ReviewCandidate[];
  /** All currently active pending candidates for `today` and `channel` (newly surfaced + already surfaced today). */
  activeQueue: ReviewCandidate[];
  suppressedCooldown: number;
  mergedDuplicates: number;
  budgetRemainingAfter: number;
}

/** Merge newly discovered candidates into the ledger, honor cooldown/defer/dedupe,
 *  and admit up to the shared daily attention budget. Mutates `ledger` in place. */
export function mergeAndBudgetCandidates(
  ledger: ReviewLedgerV1,
  incoming: ReviewCandidate[],
  opts: MergeBudgetOptions,
): MergeBudgetResult {
  const { channel, today, nowIso } = opts;
  let suppressedCooldown = 0;
  let mergedDuplicates = 0;

  // Step 1: Promote any deferred candidates whose defer window has expired back to pending.
  for (const cand of ledger.candidates) {
    if (cand.status === "deferred" && (!cand.deferredUntil || nowIso >= cand.deferredUntil)) {
      cand.status = "pending";
      cand.updatedAt = nowIso;
      delete cand.deferredUntil;
    }
  }

  // Step 2: Dedupe incoming batch against itself first (e.g., native + scan overlap).
  const dedupedIncoming: ReviewCandidate[] = [];
  for (const cand of incoming) {
    if (!isCandidateAllowedByScope(cand, ledger)) continue;
    const dup = dedupedIncoming.find((item) => sharesTargetIdentity(item, cand));
    if (dup) {
      mergedDuplicates++;
      dup.evidence = mergeTwoEvidenceSets(dup, cand);
      dup.evidenceHash = computeEvidenceHash(dup.evidence);
      dup.score = Math.max(dup.score, cand.score);
      for (const r of cand.scoreReasons) if (!dup.scoreReasons.includes(r)) dup.scoreReasons.push(r);
      for (const o of cand.suggestedOptions) if (!dup.suggestedOptions.includes(o)) dup.suggestedOptions.push(o);
      if (cand.source === "gbrain_native" && dup.source !== "gbrain_native") {
        dup.source = "gbrain_native";
        dup.reason = `${cand.reason}; ${dup.reason}`;
      }
      continue;
    }
    dedupedIncoming.push({ ...cand, trustPromoted: false });
  }

  // Step 3: Merge into existing ledger candidates.
  for (const cand of dedupedIncoming) {
    const existing = ledger.candidates.find((item) => sharesTargetIdentity(item, cand));
    if (!existing) {
      ledger.candidates.push(cand);
      continue;
    }
    mergedDuplicates++;
    const hasNewEvidence = cand.evidenceHash !== existing.evidenceHash;
    const scopeChanged = cand.scope !== undefined && cand.scope !== existing.scope;
    const reevaluateDue = existing.reevaluateAt !== undefined && nowIso >= existing.reevaluateAt;

    if (existing.status === "pending") {
      existing.evidence = mergeTwoEvidenceSets(existing, cand);
      existing.evidenceHash = computeEvidenceHash(existing.evidence);
      existing.score = Math.max(existing.score, cand.score);
      existing.updatedAt = nowIso;
      for (const r of cand.scoreReasons) if (!existing.scoreReasons.includes(r)) existing.scoreReasons.push(r);
      continue;
    }

    if (existing.status === "deferred") {
      // Remain deferred until deferredUntil unless explicitly reopened or expired.
      if (!existing.deferredUntil || nowIso >= existing.deferredUntil) {
        existing.status = "pending";
        existing.updatedAt = nowIso;
        delete existing.deferredUntil;
      }
      continue;
    }

    if (existing.status === "resolved" || existing.status === "dismissed" || existing.status === "disputed") {
      const cooldownUntil = addDaysToIso(existing.updatedAt, ledger.config.cooldownDays);
      const shouldReopen =
        (existing.status === "dismissed" && nowIso >= cooldownUntil && hasNewEvidence) ||
        hasNewEvidence ||
        scopeChanged ||
        reevaluateDue;
      if (!shouldReopen) {
        suppressedCooldown++;
        continue;
      }
      existing.status = "pending";
      existing.evidence = cand.evidence;
      existing.evidenceHash = cand.evidenceHash;
      existing.question = cand.question;
      existing.reason = `${cand.reason} (re-opened due to new evidence or scope/review window)`;
      existing.score = cand.score;
      existing.scoreReasons = cand.scoreReasons;
      existing.updatedAt = nowIso;
      delete existing.surfacedDate;
      delete existing.reevaluateAt;
      continue;
    }

    if (existing.status === "conflict") {
      if (hasNewEvidence) {
        existing.status = "pending";
        existing.evidence = cand.evidence;
        existing.evidenceHash = cand.evidenceHash;
        existing.updatedAt = nowIso;
        delete existing.surfacedDate;
      }
    }
  }

  // Step 4: Enforce shared daily budget for `today` and `channel`.
  const existingRecord = ledger.dailyBudgets[today] ?? {
    date: today,
    total: 0,
    memory: 0,
    filehub: 0,
    candidateIds: [],
    runs: 0,
  };
  existingRecord.runs += 1;

  const alreadySurfacedToday = ledger.candidates
    .filter(
      (c) =>
        c.channel === channel &&
        c.status === "pending" &&
        c.surfacedDate === today &&
        isCandidateAllowedByScope(c, ledger),
    )
    .sort((a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  ledger.dailyBudgets[today] = existingRecord;
  const remaining = remainingDailyBudget(ledger, today, channel);
  const admitCap = opts.maxForRun !== undefined ? Math.max(0, Math.min(remaining, opts.maxForRun)) : remaining;

  const waitingPool = ledger.candidates
    .filter(
      (c) =>
        c.channel === channel &&
        c.status === "pending" &&
        c.surfacedDate !== today &&
        isCandidateAllowedByScope(c, ledger),
    )
    .sort((a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const newlySurfaced: ReviewCandidate[] = [];
  for (const cand of waitingPool) {
    if (newlySurfaced.length >= admitCap) break;
    if (existingRecord.total >= Math.min(MAX_DAILY_BUDGET, ledger.config.maxDaily)) break;
    if (
      channel === "filehub" &&
      existingRecord.filehub >= Math.min(MAX_DAILY_FILEHUB_BUDGET, ledger.config.maxDailyFilehub)
    ) {
      break;
    }
    cand.surfacedDate = today;
    cand.surfacedCount += 1;
    cand.updatedAt = nowIso;
    existingRecord.total += 1;
    if (channel === "memory") existingRecord.memory += 1;
    else existingRecord.filehub += 1;
    if (!existingRecord.candidateIds.includes(cand.id)) existingRecord.candidateIds.push(cand.id);
    newlySurfaced.push(cand);
  }

  ledger.dailyBudgets[today] = existingRecord;
  ledger.updatedAt = nowIso;

  const activeQueue = [...alreadySurfacedToday, ...newlySurfaced].sort(
    (a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );

  return {
    newlySurfaced,
    activeQueue,
    suppressedCooldown,
    mergedDuplicates,
    budgetRemainingAfter: remainingDailyBudget(ledger, today, channel),
  };
}
