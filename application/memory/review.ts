// application/memory/review.ts — Active Memory Review (#83): Morning Note preview
// + bounded historical discovery, shared daily budget, CAS/readback writeback,
// next-session current-fact recall, and usage reporting.
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import type {
  GbrainDeps,
  GbrainErrorCode,
  GbrainMorningNote,
  GbrainPage,
} from "../../core/contracts/gbrain.ts";
import { uniqueTags } from "../../core/contracts/memory.ts";
import {
  computeEvidenceHash,
  isActionForbidden,
  isActiveLifecycleTag,
  MAX_DAILY_BUDGET,
  remainingDailyBudget,
  REVIEW_ANSWER_ACTIONS,
  sanitizeMemoryText,
  type ReviewAnswerAction,
  type ReviewCandidate,
  type ReviewCoverage,
  type ReviewEvidence,
  type ReviewLedgerV1,
} from "../../core/contracts/memory-review.ts";
import { parseMarkdown, serializeFrontmatter } from "../../core/markdown/frontmatter.ts";
import type { CmdResult } from "../commands/command.ts";
import { mapLimit } from "../concurrency.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { withReviewMutationLockAsync } from "../lock.ts";
import { stageEnvelope } from "../pending/envelope.ts";
import { localDate } from "../time.ts";
import {
  buildScannedRecords,
  deterministicId,
  deterministicUuid,
  discoverHistoricalCandidates,
  isExcludedReviewSlug,
} from "./review-discovery.ts";
import {
  addDaysToIso,
  loadReviewLedger,
  mergeAndBudgetCandidates,
  saveReviewLedger,
} from "./review-ledger.ts";

export const MORNING_NOTE_LIMIT = 5;
const REVIEW_FETCH_CONCURRENCY = 6;

const TRANSIENT_CODES = new Set<GbrainErrorCode>(["lock", "timeout", "process_error", "unknown", "write_pending"]);

export async function previewMemoryReview(gbrain: GbrainMorningNote, sourceId: string, limit: number): Promise<CmdResult> {
  const result = await gbrain.previewLearned(sourceId, limit);
  if (!result.ok) {
    const unsupported = result.rawCode === "unknown_tool" || result.rawCode === "unknown_operation";
    const code = unsupported ? "unsupported" : result.code;
    const message = unsupported ? "This GBrain installation does not expose learned."
      : code === "timeout" ? "GBrain did not respond within the read budget."
      : code === "migrations_pending" ? "The GBrain learning ledger needs a migration. Check gbrain doctor on the brain host."
      : code === "schema_error" ? "GBrain returned an incompatible Morning Note response. Check the installed version with gbrain --version and consult its Morning Note guide."
      : "Could not read the GBrain Morning Note. Check GBRAIN_BIN or PATH, the registered source, and gbrain doctor.";
    return { exitCode: 1, lines: [], errors: [`${message} Coverage is unknown.`], data: { sourceId, coverage: "unknown", code, message } };
  }

  const { since, coverage, questions } = result;
  const lines = [`GBrain Morning Note preview for ${sourceId}`];
  for (const question of questions) {
    const kind = question.kind === "conflict_found" ? "Conflicting facts" : "Possible duplicate";
    lines.push(`  Item ${question.id} · ${kind} · ${JSON.stringify(question.createdAt)}`);
    lines.push(`    ${JSON.stringify(question.text)}`);
    for (const { slug, proposalId, factId } of question.evidence) {
      const refs = [slug && `page ${JSON.stringify(slug)}`, proposalId && `proposal ${JSON.stringify(proposalId)}`, factId && `fact ${JSON.stringify(factId)}`].filter(Boolean);
      if (refs.length) lines.push(`    Evidence ${refs.join(", ")}`);
    }
  }
  if (!questions.length) lines.push("  No pending questions in the returned items.");
  if (coverage === "partial") lines.push("  Partial coverage. The note reached its item limit, has a conflict backlog, or includes a question across sources.");
  return { lines, data: { sourceId, since, coverage, questions } };
}

export interface ReviewRuntimeDeps {
  gbrain?: GbrainDeps & Partial<GbrainMorningNote>;
  nowDate?: string;
  nowIso?: string;
}

export interface DiscoverQueueOptions {
  sourceId?: string;
  limit?: number;
  scheduled?: boolean;
  entrypoint?: string;
  embeddingDegraded?: boolean;
  maxPages?: number;
  maxRows?: number;
  durationMs?: number;
  estimatedCostUsd?: number;
  json?: boolean;
}

function recordSessionMetric(
  ledger: ReviewLedgerV1,
  update: {
    date: string;
    entrypoint: string;
    coverage: ReviewCoverage;
    surfaced?: number;
    answered?: number;
    corrected?: number;
    supplemented?: number;
    archived?: number;
    deferred?: number;
    dismissed?: number;
    disputed?: number;
    duplicatesRemoved?: number;
    recallVerified?: number;
    recallTotal?: number;
    durationMs?: number;
    estimatedCostUsd?: number;
  },
): void {
  const existing = ledger.metrics.find((m) => m.date === update.date && m.entrypoint === update.entrypoint);
  if (!existing) {
    ledger.metrics.push({
      date: update.date,
      entrypoint: update.entrypoint,
      surfaced: update.surfaced ?? 0,
      answered: update.answered ?? 0,
      corrected: update.corrected ?? 0,
      supplemented: update.supplemented ?? 0,
      archived: update.archived ?? 0,
      deferred: update.deferred ?? 0,
      dismissed: update.dismissed ?? 0,
      disputed: update.disputed ?? 0,
      duplicatesRemoved: update.duplicatesRemoved ?? 0,
      recallVerified: update.recallVerified ?? 0,
      recallTotal: update.recallTotal ?? 0,
      ...(update.durationMs !== undefined ? { durationMs: update.durationMs } : {}),
      ...(update.estimatedCostUsd !== undefined ? { estimatedCostUsd: update.estimatedCostUsd } : {}),
      coverage: update.coverage,
    });
    return;
  }
  existing.surfaced += update.surfaced ?? 0;
  existing.answered += update.answered ?? 0;
  existing.corrected += update.corrected ?? 0;
  existing.supplemented += update.supplemented ?? 0;
  existing.archived += update.archived ?? 0;
  existing.deferred += update.deferred ?? 0;
  existing.dismissed += update.dismissed ?? 0;
  existing.disputed += update.disputed ?? 0;
  existing.duplicatesRemoved += update.duplicatesRemoved ?? 0;
  existing.recallVerified += update.recallVerified ?? 0;
  existing.recallTotal += update.recallTotal ?? 0;
  if (update.durationMs !== undefined) existing.durationMs = update.durationMs;
  if (update.estimatedCostUsd !== undefined) existing.estimatedCostUsd = update.estimatedCostUsd;
  if (update.coverage === "unknown" || (update.coverage === "partial" && existing.coverage === "complete")) {
    existing.coverage = update.coverage;
  }
}

export async function discoverMemoryReviewCandidates(
  root: string,
  opts: DiscoverQueueOptions = {},
  deps: ReviewRuntimeDeps = {},
): Promise<CmdResult> {
  const gbrain = deps.gbrain ?? realGbrain();
  const today = deps.nowDate ?? localDate();
  const nowIso = deps.nowIso ?? `${today}T07:30:00.000Z`;
  const entrypoint = opts.entrypoint ?? "cli";

  return withReviewMutationLockAsync(root, async () => {
    const ledger = loadReviewLedger(root, nowIso);
    if (opts.scheduled && (!ledger.config.enabled || ledger.config.paused)) {
      const reason = ledger.config.paused ? "memory-review is paused" : "memory-review opt-in is disabled";
      return {
        lines: [`Active memory review skipped (${reason}).`],
        data: {
          skipped: true,
          reason,
          coverage: ledger.scanState.lastCoverage,
          queue: [],
          newlySurfaced: [],
          budgetRemaining: remainingDailyBudget(ledger, today, "memory"),
        },
      };
    }

    const incoming: ReviewCandidate[] = [];
    let coverage: ReviewCoverage = "complete";
    let nativeStatus: string = "not_requested";
    let nativeError: string | undefined;

    if (opts.sourceId && typeof gbrain.previewLearned === "function") {
      const native = await gbrain.previewLearned(opts.sourceId, Math.min(MORNING_NOTE_LIMIT, ledger.config.maxDaily));
      if (!native.ok) {
        const unsupported = native.rawCode === "unknown_tool" || native.rawCode === "unknown_operation";
        nativeStatus = unsupported ? "unsupported" : native.code;
        nativeError = native.message;
        ledger.scanState.nativeSupported = unsupported ? false : ledger.scanState.nativeSupported;
        coverage = "partial";
      } else {
        ledger.scanState.nativeSupported = true;
        nativeStatus = native.coverage;
        if (native.coverage === "partial") coverage = "partial";
        for (const q of native.questions) {
          const kind = q.kind === "conflict_found" ? "conflict" : "duplicate";
          const ev: ReviewEvidence[] = q.evidence.map((e) => ({
            ...(e.slug ? { slug: e.slug } : {}),
            ...(e.proposalId ? { proposalId: e.proposalId } : {}),
            ...(e.factId ? { factId: e.factId } : {}),
          }));
          const primarySlug = ev.find((e) => e.slug)?.slug;
          const projMatch = primarySlug?.match(/^(?:project|records\/project)\/([^/]+)/);
          incoming.push({
            id: deterministicId("mr", `native:${q.id}`),
            dedupeKey: `native:${q.id}:${primarySlug ?? q.id}`,
            channel: "memory",
            kind,
            status: "pending",
            title: sanitizeMemoryText(`Morning Note ${kind}: ${primarySlug ?? q.id}`, 120),
            question: sanitizeMemoryText(q.text, 260),
            reason: `Native GBrain Morning Note (${q.kind})`,
            suggestedOptions: kind === "conflict" ? ["correct", "keep_disputed", "archive"] : ["archive", "dismiss"],
            evidence: ev,
            evidenceHash: computeEvidenceHash(ev),
            source: "gbrain_native",
            sourceId: opts.sourceId,
            ...(projMatch?.[1] ? { project: projMatch[1] } : {}),
            scope: projMatch?.[1] ?? "global",
            score: kind === "conflict" ? 95 : 80,
            scoreReasons: ["gbrain_native(+95)", `kind:${kind}`],
            createdAt: q.createdAt || nowIso,
            updatedAt: nowIso,
            surfacedCount: 0,
            trustPromoted: false,
          });
        }
      }
    }

    const maxPages = opts.maxPages ?? ledger.config.maxScanPages;
    const maxRows = opts.maxRows ?? ledger.config.maxScanRows;
    const inventory = await listPageInventory(gbrain, {
      maxPages,
      maxRows,
      cursor: ledger.scanState.cursor,
    });

    if (inventory.error) {
      coverage = incoming.length > 0 ? "partial" : "unknown";
      ledger.scanState.lastCoverage = coverage;
      ledger.scanState.lastScanAt = nowIso;
    } else {
      if (inventory.budgetExhausted || opts.embeddingDegraded) {
        coverage = "partial";
      }
      ledger.scanState.cursor = inventory.budgetExhausted ? inventory.nextCursor : undefined;
      ledger.scanState.lastScanAt = nowIso;

      const eligibleRows = inventory.rows.filter((row) => !isExcludedReviewSlug(row.slug));
      const fetched = await mapLimit(eligibleRows, REVIEW_FETCH_CONCURRENCY, async (row) => ({
        row,
        res: await gbrain.getPage(row.slug),
      }));
      const pages: Array<{ page: GbrainPage; updatedAt: string; sourceId?: string }> = [];
      const inspectedSlugs = new Set<string>();
      for (const { row, res } of fetched) {
        if (!res.ok) {
          coverage = "partial";
          continue;
        }
        inspectedSlugs.add(res.page.slug);
        pages.push({ page: res.page, updatedAt: res.page.updatedAt || row.updatedAt, sourceId: row.sourceId });
      }
      ledger.scanState.lastCoverage = coverage;

      const { records, supersededSet, backlinkCounts } = buildScannedRecords(pages);
      const corrections = new Map<string, number>();
      for (const c of ledger.candidates) {
        if (c.status === "resolved" && c.resolution?.action === "correct" && c.project) {
          corrections.set(c.project, (corrections.get(c.project) ?? 0) + 1);
        }
      }
      const wbState = readWorkbenchState(root);
      const activeProjectIds =
        wbState.hub.status === "ok" && wbState.hub.value.projects.length > 0
          ? new Set(wbState.hub.value.projects.filter((p) => p.status === "active").map((p) => p.id))
          : undefined;
      const scanned = discoverHistoricalCandidates({
        records,
        supersededSet,
        backlinkCounts,
        today,
        nowIso,
        correctionCountsByProject: corrections,
        ...(activeProjectIds ? { activeProjectIds } : {}),
      });
      const freshScanKeys = new Set(scanned.map((c) => c.dedupeKey));
      ledger.candidates = ledger.candidates.filter((c) => {
        if (c.channel !== "memory" || c.status !== "pending" || c.source !== "jspace_scan") return true;
        const evSlugs = c.evidence.map((e) => e.slug).filter((s): s is string => Boolean(s));
        if (evSlugs.length === 0) return true;
        if (evSlugs.some((s) => isExcludedReviewSlug(s))) return false;
        if (c.kind === "low_trust" && coverage !== "complete") return true;
        if (evSlugs.every((s) => inspectedSlugs.has(s)) && !freshScanKeys.has(c.dedupeKey)) return false;
        return true;
      });
      incoming.push(...scanned);
    }

    const merged = mergeAndBudgetCandidates(ledger, incoming, {
      channel: "memory",
      today,
      nowIso,
      ...(opts.limit !== undefined ? { maxForRun: Math.min(opts.limit, MAX_DAILY_BUDGET) } : {}),
    });

    recordSessionMetric(ledger, {
      date: today,
      entrypoint,
      coverage,
      surfaced: merged.newlySurfaced.length,
      duplicatesRemoved: merged.mergedDuplicates,
      durationMs: opts.durationMs,
      estimatedCostUsd: opts.estimatedCostUsd,
    });

    saveReviewLedger(root, ledger);

    const lines = [`Active memory review queue for ${today} (coverage: ${coverage}, budget remaining: ${merged.budgetRemainingAfter}/${ledger.config.maxDaily})`];
    if (nativeError) {
      lines.push(`  Morning Note degraded (${nativeStatus}): ${nativeError}`);
    }
    if (!merged.activeQueue.length) {
      lines.push("  No high-value questions right now.");
    } else {
      for (const cand of merged.activeQueue) {
        lines.push(`  [${cand.id}] (${cand.kind}, score=${cand.score}) ${cand.title}`);
        lines.push(`    Q: ${cand.question}`);
        lines.push(`    Why: ${cand.reason} | Options: ${cand.suggestedOptions.join(", ")}`);
        for (const ev of cand.evidence) {
          const parts = [ev.slug && `page:${ev.slug}`, ev.revision && `rev:${ev.revision}`, ev.proposalId && `proposal:${ev.proposalId}`].filter(Boolean);
          if (parts.length) lines.push(`    Evidence: ${parts.join(" ")}`);
        }
      }
    }

    return {
      lines,
      data: {
        date: today,
        coverage,
        nativeStatus,
        ...(nativeError ? { nativeError } : {}),
        newlySurfaced: merged.newlySurfaced,
        queue: merged.activeQueue,
        suppressedCooldown: merged.suppressedCooldown,
        mergedDuplicates: merged.mergedDuplicates,
        budgetRemaining: merged.budgetRemainingAfter,
      },
    };
  });
}

export interface AnswerReviewInput {
  candidateId: string;
  action: string;
  body?: string;
  targetSlug?: string;
  newSlug?: string;
  entrypoint?: string;
  actor?: string;
  deferDays?: number;
  reevaluateAt?: string;
  contentOrigin?: string;
  trustTier?: string;
  json?: boolean;
}

function slugProjectOwner(slug: string): string | undefined {
  const m = slug.match(/^(?:project|records\/project)\/([^/]+)/);
  return m?.[1];
}

function appendSection(body: string, heading: string, text: string): string {
  const clean = text.trim();
  const base = body.trimEnd();
  return `${base}\n\n## ${heading}\n${clean}\n`;
}

function buildUpdatedContent(
  existing: GbrainPage,
  updater: {
    tags?: string[];
    fields?: Record<string, string>;
    body?: string;
  },
): string {
  const parsed = parseMarkdown(existing.content);
  const nextFields = { ...parsed.fields, ...(updater.fields ?? {}) };
  const nextTags = uniqueTags(updater.tags ?? parsed.tags);
  const fm = serializeFrontmatter(nextFields, { ...parsed.lists, tags: nextTags });
  const body = (updater.body ?? parsed.body).trimStart();
  return `${fm}${body.endsWith("\n") ? body : `${body}\n`}`;
}

async function commitWithReadback(
  root: string,
  gbrain: GbrainDeps,
  write: {
    slug: string;
    content: string;
    intent: "create" | "replace";
    expectedRevision?: string;
    requestId: string;
    expectTag?: string;
    expectText?: string;
  },
): Promise<
  | { ok: true; revision: string }
  | { ok: false; status: "pending" | "partial" | "conflict"; code: string; message: string; pendingEnvelopeId?: string }
> {
  const putRes = await gbrain.putPage({
    slug: write.slug,
    content: write.content,
    requestId: write.requestId,
    contentOrigin: "user_said",
    sourceId: `jspace:memory-review:${write.requestId}`,
    ...(write.expectedRevision !== undefined ? { expectedRevision: write.expectedRevision } : {}),
  });

  let committedRevision: string | undefined;
  if (putRes.ok) {
    committedRevision = putRes.revision;
  } else if (putRes.code === "revision_conflict" || putRes.code === "idempotency_conflict") {
    return { ok: false, status: "conflict", code: putRes.code, message: putRes.message };
  } else if (TRANSIENT_CODES.has(putRes.code)) {
    const reqCheck = await gbrain.getWriteRequest(write.requestId);
    if (reqCheck.ok && reqCheck.receipt.state === "committed") {
      committedRevision = reqCheck.receipt.revision;
    } else {
      const env = stageEnvelope(root, {
        requestId: write.requestId,
        producer: "memory-review",
        slug: write.slug,
        content: write.content,
        intent: write.intent,
        contentOrigin: "user_said",
        ...(write.expectedRevision !== undefined ? { expectedRevision: write.expectedRevision } : {}),
      });
      return {
        ok: false,
        status: "pending",
        code: putRes.code,
        message: `write did not complete (${putRes.code}); staged pending envelope ${env.id}`,
        pendingEnvelopeId: env.id,
      };
    }
  } else {
    return { ok: false, status: "partial", code: putRes.code, message: putRes.message };
  }

  // Mandatory readback verification: never mark resolved if readback disagrees.
  const readback = await gbrain.getPage(write.slug);
  if (!readback.ok) {
    return {
      ok: false,
      status: "partial",
      code: readback.code,
      message: `post-write readback failed [${readback.code}]: ${readback.message}`,
    };
  }
  if (committedRevision && readback.page.revision !== committedRevision) {
    return {
      ok: false,
      status: "partial",
      code: "readback_mismatch",
      message: `readback revision ${readback.page.revision} != committed ${committedRevision}`,
    };
  }
  if (write.expectTag && !readback.page.tags.includes(write.expectTag)) {
    return {
      ok: false,
      status: "partial",
      code: "readback_mismatch",
      message: `readback missing expected tag ${write.expectTag}`,
    };
  }
  if (write.expectText && !readback.page.content.includes(write.expectText)) {
    return {
      ok: false,
      status: "partial",
      code: "readback_mismatch",
      message: `readback missing expected content update`,
    };
  }
  return { ok: true, revision: readback.page.revision };
}

export async function answerMemoryReviewItem(
  root: string,
  input: AnswerReviewInput,
  deps: ReviewRuntimeDeps = {},
): Promise<CmdResult> {
  const forbidden = isActionForbidden(input.action);
  if (forbidden.forbidden) {
    return {
      exitCode: 1,
      lines: [],
      errors: [forbidden.reason!],
      data: { status: "rejected", code: forbidden.code, candidateId: input.candidateId, action: input.action },
    };
  }
  if (input.contentOrigin === "user_confirmed" || input.trustTier === "user_confirmed") {
    const msg = "cannot promote trustTier or contentOrigin to user_confirmed outside native terminal trust confirmation";
    return {
      exitCode: 1,
      lines: [],
      errors: [msg],
      data: { status: "rejected", code: "trust_promotion_forbidden", candidateId: input.candidateId },
    };
  }
  if (!(REVIEW_ANSWER_ACTIONS as readonly string[]).includes(input.action)) {
    return {
      exitCode: 1,
      lines: [],
      errors: [`unsupported review action '${input.action}'; expected one of ${REVIEW_ANSWER_ACTIONS.join(", ")}`],
      data: { status: "rejected", code: "invalid_action", candidateId: input.candidateId },
    };
  }

  const action = input.action as ReviewAnswerAction;
  const gbrain = deps.gbrain ?? realGbrain();
  const today = deps.nowDate ?? localDate();
  const nowIso = deps.nowIso ?? `${today}T08:00:00.000Z`;
  const entrypoint = input.entrypoint ?? "cli";
  const actor = input.actor ?? "human";
  const cleanBody = input.body ? sanitizeMemoryText(input.body, 4000) : "";

  if ((action === "correct" || action === "supplement") && !cleanBody) {
    return {
      exitCode: 1,
      lines: [],
      errors: [`action '${action}' requires non-empty --body clarification`],
      data: { status: "rejected", code: "missing_body", candidateId: input.candidateId },
    };
  }

  return withReviewMutationLockAsync(root, async () => {
    const ledger = loadReviewLedger(root, nowIso);
    const cand = ledger.candidates.find((c) => c.id === input.candidateId && c.channel === "memory");
    if (!cand) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`review candidate not found: ${input.candidateId}`],
        data: { status: "not_found", code: "not_found", candidateId: input.candidateId },
      };
    }

    // Idempotency / concurrent resolution guard.
    const excerpt = sanitizeMemoryText(cleanBody || action, 200);
    if (cand.status === "resolved" || cand.status === "dismissed" || cand.status === "disputed") {
      if (cand.resolution && cand.resolution.action === action && cand.resolution.answerExcerpt === excerpt) {
        return {
          lines: [`Candidate ${cand.id} already resolved idempotently (${action}).`],
          data: {
            idempotent: true,
            status: cand.resolution.status,
            candidateId: cand.id,
            action,
            resolution: cand.resolution,
          },
        };
      }
      return {
        exitCode: 1,
        lines: [],
        errors: [`candidate ${cand.id} already finalized as ${cand.status}; reopen explicitly before applying '${action}'`],
        data: {
          status: "conflict",
          code: "already_resolved",
          candidateId: cand.id,
          currentStatus: cand.status,
          resolution: cand.resolution,
        },
      };
    }

    // Non-GBrain actions: defer, dismiss, keep_disputed.
    if (action === "defer" || action === "dismiss" || action === "keep_disputed") {
      cand.status = action === "defer" ? "deferred" : action === "dismiss" ? "dismissed" : "disputed";
      cand.updatedAt = nowIso;
      if (action === "defer") {
        cand.deferredUntil = addDaysToIso(nowIso, input.deferDays ?? ledger.config.deferDays);
        delete cand.surfacedDate;
      }
      if (input.reevaluateAt) cand.reevaluateAt = input.reevaluateAt;
      cand.trustPromoted = false;
      cand.resolution = {
        action,
        answeredAt: nowIso,
        entrypoint,
        actor,
        answerExcerpt: excerpt,
        readbackVerified: true,
        status: "recorded",
      };
      recordSessionMetric(ledger, {
        date: today,
        entrypoint,
        coverage: ledger.scanState.lastCoverage,
        answered: 1,
        ...(action === "defer" ? { deferred: 1 } : action === "dismiss" ? { dismissed: 1 } : { disputed: 1 }),
      });
      saveReviewLedger(root, ledger);
      return {
        lines: [`Recorded ${action} for ${cand.id} (status: ${cand.status}, trustPromoted: false).`],
        data: { status: cand.status, candidateId: cand.id, action, resolution: cand.resolution },
      };
    }

    // Mutating GBrain actions: correct, supplement, archive.
    const targetSlug = input.targetSlug?.trim() || cand.evidence.find((e) => e.slug)?.slug;
    if (!targetSlug) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`candidate ${cand.id} has no target page slug; pass --target <slug>`],
        data: { status: "rejected", code: "missing_target_slug", candidateId: cand.id },
      };
    }

    // Project scope isolation enforcement.
    const targetOwner = slugProjectOwner(targetSlug);
    if (cand.project && targetOwner && targetOwner !== cand.project) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`scope violation: target slug ${targetSlug} belongs to project '${targetOwner}', expected '${cand.project}'`],
        data: { status: "rejected", code: "scope_violation", candidateId: cand.id, targetSlug },
      };
    }
    if (input.newSlug) {
      const newOwner = slugProjectOwner(input.newSlug);
      if (cand.project && newOwner && newOwner !== cand.project) {
        return {
          exitCode: 1,
          lines: [],
          errors: [`scope violation: new slug ${input.newSlug} belongs to project '${newOwner}', expected '${cand.project}'`],
          data: { status: "rejected", code: "scope_violation", candidateId: cand.id, newSlug: input.newSlug },
        };
      }
    }

    const live = await gbrain.getPage(targetSlug);
    if (!live.ok) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`cannot read target page ${targetSlug} [${live.code}]: ${live.message}`],
        data: { status: "partial", code: live.code, candidateId: cand.id, targetSlug },
      };
    }

    // Live revision drift check (must not silently overwrite changed source).
    const recordedEv = cand.evidence.find((e) => e.slug === targetSlug && e.revision);
    if (recordedEv?.revision && live.page.revision !== recordedEv.revision) {
      cand.status = "conflict";
      cand.updatedAt = nowIso;
      cand.resolution = {
        action,
        answeredAt: nowIso,
        entrypoint,
        actor,
        answerExcerpt: excerpt,
        writtenSlug: targetSlug,
        readbackVerified: false,
        status: "conflict",
      };
      saveReviewLedger(root, ledger);
      return {
        exitCode: 1,
        lines: [],
        errors: [`source page ${targetSlug} changed revision (${recordedEv.revision} -> ${live.page.revision}); re-evaluate before overwriting`],
        data: {
          status: "conflict",
          code: "revision_conflict",
          candidateId: cand.id,
          expectedRevision: recordedEv.revision,
          currentRevision: live.page.revision,
        },
      };
    }

    const requestId = deterministicUuid(`${cand.id}|${action}|${targetSlug}|${cleanBody}`);
    const parsedLive = parseMarkdown(live.page.content);
    const mutablePage = parsedLive.fields.type === "project-state" || parsedLive.fields.type === "profile";
    let writtenSlug = targetSlug;
    let supersededSlug: string | undefined;
    let finalRevision: string | undefined;

    if (action === "archive") {
      const archivedContent = buildUpdatedContent(live.page, {
        tags: [...parsedLive.tags.filter((t) => !t.startsWith("status:")), "status:archived", "activity:maintenance"],
        fields: { reviewed_by: "human_review", review_id: cand.id },
      });
      const res = await commitWithReadback(root, gbrain, {
        slug: targetSlug,
        content: archivedContent,
        intent: "replace",
        expectedRevision: live.page.revision,
        requestId,
        expectTag: "status:archived",
      });
      if (!res.ok) {
        cand.status = res.status === "conflict" ? "conflict" : cand.status;
        cand.updatedAt = nowIso;
        cand.resolution = {
          action,
          answeredAt: nowIso,
          entrypoint,
          actor,
          answerExcerpt: excerpt,
          requestId,
          writtenSlug: targetSlug,
          readbackVerified: false,
          status: res.status,
          ...(res.pendingEnvelopeId ? { pendingEnvelopeId: res.pendingEnvelopeId } : {}),
        };
        saveReviewLedger(root, ledger);
        return {
          exitCode: 1,
          lines: [],
          errors: [res.message],
          data: { status: res.status, code: res.code, candidateId: cand.id, pendingEnvelopeId: res.pendingEnvelopeId },
        };
      }
      finalRevision = res.revision;
    } else if (action === "supplement" || (action === "correct" && mutablePage)) {
      const heading = action === "supplement" ? `Human Clarification (${today})` : `Human Correction (${today})`;
      const nextBody = action === "supplement" ? appendSection(parsedLive.body, heading, cleanBody) : cleanBody;
      const nextContent = buildUpdatedContent(live.page, {
        fields: {
          reviewed_by: "human_review",
          review_id: cand.id,
          review_origin: "user_said",
          ...(input.reevaluateAt ? { review_by: input.reevaluateAt.slice(0, 10) } : {}),
        },
        body: nextBody,
      });
      const res = await commitWithReadback(root, gbrain, {
        slug: targetSlug,
        content: nextContent,
        intent: "replace",
        expectedRevision: live.page.revision,
        requestId,
        expectText: cleanBody.slice(0, 48),
      });
      if (!res.ok) {
        cand.status = res.status === "conflict" ? "conflict" : cand.status;
        cand.updatedAt = nowIso;
        cand.resolution = {
          action,
          answeredAt: nowIso,
          entrypoint,
          actor,
          answerExcerpt: excerpt,
          requestId,
          writtenSlug: targetSlug,
          readbackVerified: false,
          status: res.status,
          ...(res.pendingEnvelopeId ? { pendingEnvelopeId: res.pendingEnvelopeId } : {}),
        };
        saveReviewLedger(root, ledger);
        return {
          exitCode: 1,
          lines: [],
          errors: [res.message],
          data: { status: res.status, code: res.code, candidateId: cand.id, pendingEnvelopeId: res.pendingEnvelopeId },
        };
      }
      finalRevision = res.revision;
    } else {
      // Append-only `correct`: write superseding canonical page + CAS tag old page as `status:superseded`.
      const shortHash = requestId.slice(0, 8);
      const dir = targetSlug.includes("/") ? targetSlug.slice(0, targetSlug.lastIndexOf("/")) : "knowledge/general";
      writtenSlug = input.newSlug?.trim() || `${dir}/${today}-rev-${shortHash}`;
      const newFm = serializeFrontmatter(
        {
          type: parsedLive.fields.type || "decision",
          source: "jspace-review",
          ...(cand.project || parsedLive.fields.project ? { project: cand.project || parsedLive.fields.project } : {}),
          supersedes: targetSlug,
          reviewed_by: "human_review",
          review_id: cand.id,
          epistemic_status: "decision",
        },
        { tags: uniqueTags([...parsedLive.tags.filter((t) => !t.startsWith("status:")), "source:session"]) },
      );
      const newBody = `Supersedes: [[${targetSlug}]]\n\n${cleanBody}\n`;
      const createRes = await commitWithReadback(root, gbrain, {
        slug: writtenSlug,
        content: `${newFm}${newBody}`,
        intent: "create",
        requestId,
        expectText: `Supersedes: [[${targetSlug}]]`,
      });
      if (!createRes.ok) {
        cand.status = createRes.status === "conflict" ? "conflict" : cand.status;
        cand.updatedAt = nowIso;
        cand.resolution = {
          action,
          answeredAt: nowIso,
          entrypoint,
          actor,
          answerExcerpt: excerpt,
          requestId,
          writtenSlug,
          readbackVerified: false,
          status: createRes.status,
          ...(createRes.pendingEnvelopeId ? { pendingEnvelopeId: createRes.pendingEnvelopeId } : {}),
        };
        saveReviewLedger(root, ledger);
        return {
          exitCode: 1,
          lines: [],
          errors: [createRes.message],
          data: { status: createRes.status, code: createRes.code, candidateId: cand.id, pendingEnvelopeId: createRes.pendingEnvelopeId },
        };
      }
      finalRevision = createRes.revision;

      // Mark old page superseded via CAS.
      const supReqId = deterministicUuid(`${requestId}|supersede|${targetSlug}`);
      const oldContent = buildUpdatedContent(live.page, {
        tags: [...parsedLive.tags.filter((t) => !t.startsWith("status:")), "status:superseded", "activity:maintenance"],
        fields: { superseded_by: writtenSlug },
      });
      const supRes = await commitWithReadback(root, gbrain, {
        slug: targetSlug,
        content: oldContent,
        intent: "replace",
        expectedRevision: live.page.revision,
        requestId: supReqId,
        expectTag: "status:superseded",
      });
      if (!supRes.ok) {
        cand.status = supRes.status === "conflict" ? "conflict" : cand.status;
        cand.updatedAt = nowIso;
        cand.resolution = {
          action,
          answeredAt: nowIso,
          entrypoint,
          actor,
          answerExcerpt: excerpt,
          requestId: supReqId,
          writtenSlug,
          writtenRevision: finalRevision,
          supersededSlug: targetSlug,
          readbackVerified: false,
          status: supRes.status,
          ...(supRes.pendingEnvelopeId ? { pendingEnvelopeId: supRes.pendingEnvelopeId } : {}),
        };
        saveReviewLedger(root, ledger);
        return {
          exitCode: 1,
          lines: [],
          errors: [supRes.message],
          data: {
            status: supRes.status,
            code: supRes.code,
            candidateId: cand.id,
            writtenSlug,
            pendingEnvelopeId: supRes.pendingEnvelopeId,
          },
        };
      }
      supersededSlug = targetSlug;
    }

    cand.status = "resolved";
    cand.updatedAt = nowIso;
    cand.trustPromoted = false;
    cand.resolution = {
      action,
      answeredAt: nowIso,
      entrypoint,
      actor,
      answerExcerpt: excerpt,
      requestId,
      writtenSlug,
      ...(finalRevision ? { writtenRevision: finalRevision } : {}),
      ...(supersededSlug ? { supersededSlug } : {}),
      readbackVerified: true,
      status: "committed",
    };

    recordSessionMetric(ledger, {
      date: today,
      entrypoint,
      coverage: ledger.scanState.lastCoverage,
      answered: 1,
      ...(action === "correct" ? { corrected: 1 } : action === "supplement" ? { supplemented: 1 } : { archived: 1 }),
      recallVerified: 1,
      recallTotal: 1,
    });
    saveReviewLedger(root, ledger);

    return {
      lines: [
        `Committed ${action} for ${cand.id} -> ${writtenSlug} (rev=${finalRevision ?? "ok"}, readbackVerified=true, trustPromoted=false).`,
      ],
      data: {
        status: "committed",
        candidateId: cand.id,
        action,
        writtenSlug,
        ...(supersededSlug ? { supersededSlug } : {}),
        revision: finalRevision,
        readbackVerified: true,
        trustPromoted: false,
      },
    };
  });
}

export async function reopenMemoryReviewItem(
  root: string,
  candidateId: string,
  deps: ReviewRuntimeDeps = {},
): Promise<CmdResult> {
  const today = deps.nowDate ?? localDate();
  const nowIso = deps.nowIso ?? `${today}T09:00:00.000Z`;
  return withReviewMutationLockAsync(root, async () => {
    const ledger = loadReviewLedger(root, nowIso);
    const cand = ledger.candidates.find((c) => c.id === candidateId);
    if (!cand) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`review candidate not found: ${candidateId}`],
        data: { status: "not_found", candidateId },
      };
    }
    cand.status = "pending";
    cand.updatedAt = nowIso;
    delete cand.deferredUntil;
    delete cand.surfacedDate;
    ledger.updatedAt = nowIso;
    saveReviewLedger(root, ledger);
    return {
      lines: [`Reopened review candidate ${cand.id} (${cand.kind}).`],
      data: { status: "pending", candidateId: cand.id },
    };
  });
}

export interface ReviewConfigPatch {
  enabled?: boolean;
  paused?: boolean;
  scheduleTime?: string;
  maxDaily?: number;
  maxDailyFilehub?: number;
  cooldownDays?: number;
  deferDays?: number;
  allowedSources?: string[];
  allowedProjects?: string[];
  excludedTopics?: string[];
}

export async function updateMemoryReviewConfig(
  root: string,
  patch: ReviewConfigPatch,
  deps: ReviewRuntimeDeps = {},
): Promise<CmdResult> {
  const today = deps.nowDate ?? localDate();
  const nowIso = deps.nowIso ?? `${today}T09:00:00.000Z`;
  return withReviewMutationLockAsync(root, async () => {
    const ledger = loadReviewLedger(root, nowIso);
    if (patch.enabled !== undefined) ledger.config.enabled = patch.enabled;
    if (patch.paused !== undefined) ledger.config.paused = patch.paused;
    if (patch.scheduleTime !== undefined) ledger.config.scheduleTime = patch.scheduleTime;
    if (patch.maxDaily !== undefined) {
      ledger.config.maxDaily = patch.maxDaily;
      if (patch.maxDailyFilehub === undefined && ledger.config.maxDailyFilehub > patch.maxDaily) {
        ledger.config.maxDailyFilehub = patch.maxDaily;
      }
    }
    if (patch.maxDailyFilehub !== undefined) ledger.config.maxDailyFilehub = patch.maxDailyFilehub;
    if (patch.cooldownDays !== undefined) ledger.config.cooldownDays = patch.cooldownDays;
    if (patch.deferDays !== undefined) ledger.config.deferDays = patch.deferDays;
    if (patch.allowedSources !== undefined) ledger.config.allowedSources = patch.allowedSources;
    if (patch.allowedProjects !== undefined) ledger.config.allowedProjects = patch.allowedProjects;
    if (patch.excludedTopics !== undefined) ledger.config.excludedTopics = patch.excludedTopics;
    ledger.updatedAt = nowIso;
    saveReviewLedger(root, ledger);
    return {
      lines: [
        `Updated memory-review config: enabled=${ledger.config.enabled}, paused=${ledger.config.paused}, maxDaily=${ledger.config.maxDaily}, maxDailyFilehub=${ledger.config.maxDailyFilehub}, scheduleTime=${ledger.config.scheduleTime}`,
      ],
      data: ledger.config,
    };
  });
}

/** Next-session active recall helper: excludes archived/deprecated pages and
 *  follows `getBacklinks` from superseded pages to resolve current canonical truth. */
export async function recallCurrentMemory(
  gbrain: GbrainDeps,
  slugs: string[],
): Promise<{ pages: GbrainPage[]; skippedInactive: string[]; redirected: Array<{ from: string; to: string }> }> {
  const resolved = new Map<string, GbrainPage>();
  const skippedInactive: string[] = [];
  const redirected: Array<{ from: string; to: string }> = [];

  for (const slug of slugs) {
    const res = await gbrain.getPage(slug);
    if (!res.ok) continue;
    const { page } = res;
    if (page.tags.includes("status:superseded")) {
      const bl = await gbrain.getBacklinks(slug, { limit: 20 });
      if (bl.ok) {
        let foundCurrent = false;
        for (const row of bl.rows) {
          const candidateRes = await gbrain.getPage(row.slug);
          if (!candidateRes.ok) continue;
          const cp = candidateRes.page;
          if (!isActiveLifecycleTag(cp.tags)) continue;
          const parsed = parseMarkdown(cp.content);
          if (parsed.fields.supersedes === slug || cp.content.includes(`Supersedes: [[${slug}]]`)) {
            resolved.set(cp.slug, cp);
            redirected.push({ from: slug, to: cp.slug });
            foundCurrent = true;
          }
        }
        if (!foundCurrent) skippedInactive.push(slug);
      } else {
        skippedInactive.push(slug);
      }
      continue;
    }
    if (!isActiveLifecycleTag(page.tags)) {
      skippedInactive.push(slug);
      continue;
    }
    resolved.set(page.slug, page);
  }

  return {
    pages: [...resolved.values()],
    skippedInactive,
    redirected,
  };
}

export function buildMemoryReviewReport(root: string, today = localDate()): CmdResult {
  const ledger = loadReviewLedger(root);
  const observed = (date: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today) return false;
    const d = new Date(date + "T00:00:00Z");
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === date;
  };
  // FileHub and memory share per-entrypoint metrics, even on the same day.
  // Only the channel-specific daily budget distinguishes memory admissions.
  const questionDates = new Set<string>();
  const responseDates = new Set<string>();
  let surfaced = 0;
  for (const [date, budget] of Object.entries(ledger.dailyBudgets)) {
    if (budget.date !== date || !observed(date) || budget.memory === 0) continue;
    questionDates.add(date);
    surfaced += budget.memory;
  }
  let answered = 0;
  let corrected = 0;
  let supplemented = 0;
  let archived = 0;
  let deferred = 0;
  let dismissed = 0;
  let disputed = 0;
  let duplicatesRemoved = 0;
  let recallVerified = 0;
  let recallTotal = 0;
  const durations: number[] = [];
  const costs: number[] = [];
  const entrypoints = new Set<string>();
  const coverages = new Set<ReviewCoverage>();

  for (const m of ledger.metrics) {
    if (!observed(m.date)) continue;
    // A later reply still counts as a reply. Repeated calls, deferrals and
    // empty scans do not by themselves establish a day of review activity.
    if (m.answered > m.deferred) responseDates.add(m.date);
    // Preserve shared coverage (including degraded zero-question runs).
    entrypoints.add(m.entrypoint);
    coverages.add(m.coverage);
    answered += m.answered;
    corrected += m.corrected;
    supplemented += m.supplemented;
    archived += m.archived;
    deferred += m.deferred;
    dismissed += m.dismissed;
    disputed += m.disputed;
    duplicatesRemoved += m.duplicatesRemoved;
    recallVerified += m.recallVerified;
    recallTotal += m.recallTotal;
    if (m.durationMs !== undefined) durations.push(m.durationMs);
    if (m.estimatedCostUsd !== undefined) costs.push(m.estimatedCostUsd);
  }

  durations.sort((a, b) => a - b);
  const medianDurationMs = durations.length ? durations[Math.floor(durations.length / 2)]! : undefined;
  const avgCostUsd = costs.length ? Number((costs.reduce((s, c) => s + c, 0) / costs.length).toFixed(4)) : undefined;
  const answerEventsPerAdmission = surfaced > 0 ? Number((answered / surfaced).toFixed(3)) : 0;
  const recallAccuracy = recallTotal > 0 ? Number((recallVerified / recallTotal).toFixed(3)) : 0;
  const effectiveUpdates = corrected + supplemented + archived;
  const sampleDays = [...questionDates].filter((date) => responseDates.has(date)).length;
  const verdict = sampleDays >= 14 ? "evaluated" : "inconclusive";

  const data = {
    verdict,
    targetTrialDays: 14,
    sampleDays,
    memoryQuestionDays: questionDates.size,
    responseDays: responseDates.size,
    trialAcceptance: "not_measured",
    nextSessionRecall: "not_measured",
    surfaced,
    answered,
    answerEventsPerAdmission,
    answerableRate: answerEventsPerAdmission, // Legacy key: event ratio, not a distinct-question rate.
    effectiveUpdates,
    corrected,
    supplemented,
    archived,
    deferred,
    dismissed,
    disputed,
    duplicatesRemoved,
    // The v1 ledger records immediate write readback, not later retrieval.
    // Preserve the original JSON keys as aliases for existing consumers.
    readbackVerified: recallVerified,
    readbackTotal: recallTotal,
    recallMetricScope: "immediate_readback",
    recallVerified,
    recallTotal,
    recallAccuracy,
    ...(medianDurationMs !== undefined ? { medianDurationMs } : {}),
    ...(avgCostUsd !== undefined ? { avgCostUsd } : {}),
    sessionMetadataScope: "shared_review_ledger",
    coverages: [...coverages],
    entrypoints: [...entrypoints],
  };

  const lines = [
    `Active Memory Review Report (verdict: ${verdict}, sampleDays: ${sampleDays}/14)`,
    `  Local activity only: ${questionDates.size} memory question days, ${responseDates.size} non-deferred response days; sampleDays counts dates with both.`,
    "  This is not a release gate. Morning Note baseline, human usefulness and next-session recall are not measured.",
    `  Surfaced: ${surfaced}, Answer events: ${answered} (per admission=${answerEventsPerAdmission}), Effective updates: ${effectiveUpdates} (correct=${corrected}, supplement=${supplemented}, archive=${archived})`,
    `  Shared ledger duplicates suppressed: ${duplicatesRemoved}, Deferred: ${deferred}, Dismissed: ${dismissed}, Disputed: ${disputed}`,
    `  Immediate write readback: ${recallVerified}/${recallTotal}, Shared coverages: ${[...coverages].join(", ") || "none"}, Shared entrypoints: ${[...entrypoints].join(", ") || "none"}`,
  ];

  return { lines, data };
}
