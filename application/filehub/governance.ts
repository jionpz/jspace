// application/filehub/governance.ts — FileHub V9 autonomous governance cycles
// (#90) sharing #83's daily attention budget and low-attention human feedback.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readWorkbenchState, writeJsonAtomic } from "../../adapters/fs/workbench-state.ts";
import type { FilehubGovernancePlanV1, FilehubPlanItem } from "../../core/contracts/filehub-plan.ts";
import type { FilehubOwner, FilehubRuleMatch } from "../../core/contracts/filehub-policy.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import type { GbrainDeps, GbrainErrorCode } from "../../core/contracts/gbrain.ts";
import { type FilehubRegistryProject } from "./check.ts";
import {
  computeEvidenceHash,
  isActionForbidden,
  MAX_DAILY_FILEHUB_BUDGET,
  remainingDailyBudget,
  sanitizeMemoryText,
  type FilehubReviewKind,
  type ReviewCandidate,
  type ReviewCoverage,
} from "../../core/contracts/memory-review.ts";
import type { CmdResult } from "../commands/command.ts";
import { withReviewMutationLockAsync } from "../lock.ts";
import { deterministicId, deterministicUuid } from "../memory/review-discovery.ts";
import { addDaysToIso, loadReviewLedger, mergeAndBudgetCandidates, saveReviewLedger } from "../memory/review-ledger.ts";
import { stageEnvelope } from "../pending/envelope.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { localDate } from "../time.ts";
import { applyFilehubPlan } from "./migrate.ts";
import { filehubScopePrefix } from "./path-policy.ts";
import { buildFilehubPlan, saveFilehubPlan } from "./plan.ts";
import { readFilehubPolicy, writeFilehubPolicyCas } from "./policy.ts";
import { filehubRefresh, filehubRefreshAll } from "./refresh.ts";

export const FILEHUB_GOVERNANCE_CADENCES = ["daily", "weekly", "monthly"] as const;
export type FilehubGovernanceCadence = (typeof FILEHUB_GOVERNANCE_CADENCES)[number];

export const FILEHUB_FEEDBACK_DECISIONS = [
  "approve_once",
  "persist_rule",
  "defer",
  "dismiss",
  "keep_disputed",
] as const;
export type FilehubFeedbackDecision = (typeof FILEHUB_FEEDBACK_DECISIONS)[number];

export const FILEHUB_GOVERNANCE_STATE_REL = join(CONFIG_DIR, "state", "filehub-governance.json");

export interface GovernanceCadenceRun {
  date: string;
  ranAt: string;
  coverage: ReviewCoverage;
  navChanged: boolean;
  autoRegistered: number;
  surfaced: number;
  itemErrors: string[];
}

export interface FilehubGovernanceStateV1 {
  schema_version: 1;
  runs: Partial<Record<FilehubGovernanceCadence, GovernanceCadenceRun>>;
  updatedAt: string;
}

const TRANSIENT_CODES = new Set<GbrainErrorCode>(["lock", "timeout", "process_error", "unknown", "write_pending"]);

export function governanceStatePath(wbRoot: string): string {
  return join(wbRoot, FILEHUB_GOVERNANCE_STATE_REL);
}

export function loadGovernanceState(wbRoot: string): FilehubGovernanceStateV1 {
  const path = governanceStatePath(wbRoot);
  if (!existsSync(path)) {
    return { schema_version: 1, runs: {}, updatedAt: "1970-01-01T00:00:00.000Z" };
  }
  return JSON.parse(readFileSync(path, "utf-8")) as FilehubGovernanceStateV1;
}

function registrySnapshotFromWorkbench(wbRoot: string): {
  projects: readonly FilehubRegistryProject[] | null;
  issue?: string;
} {
  const state = readWorkbenchState(wbRoot);
  if (state.hub.status === "ok") return { projects: state.hub.value.projects };
  if (state.hub.status === "missing") {
    return { projects: null, issue: ".jspace/hub.json is missing; project ownership and asset roots are unverified" };
  }
  return {
    projects: null,
    issue: state.hub.issues.map((e) => `${e.path}: ${e.message} (${e.code})`).join("; "),
  };
}

function planCoverage(plan: FilehubGovernancePlanV1): ReviewCoverage {
  const states = [plan.coverage.files.state, plan.coverage.memory.state, plan.coverage.registry.state];
  if (states.some((s) => s === "unknown")) return "unknown";
  if (states.some((s) => s === "partial") || plan.coverage.files.truncated) return "partial";
  return "complete";
}

function kindForPlanItem(item: FilehubPlanItem): FilehubReviewKind {
  switch (item.action) {
    case "register_unindexed":
    case "enrich_context":
    case "register_bundle":
      return "filehub_classify";
    case "merge_synonym_dir":
      return "filehub_merge";
    case "relocate_concept":
    case "relocate_asset":
    case "repair_reference":
    case "dedupe_reference":
      return "filehub_relocate";
    case "declare_support_path":
    case "declare_exception":
      return "filehub_policy_rule";
    case "review_empty_dir":
    case "review_structure":
      return "filehub_topology";
  }
}

function scorePlanItem(item: FilehubPlanItem): { score: number; scoreReasons: string[] } {
  const base: Record<FilehubReviewKind, number> = {
    filehub_merge: 85,
    filehub_relocate: 78,
    filehub_classify: 72,
    filehub_policy_rule: 68,
    filehub_topology: 58,
  };
  const kind = kindForPlanItem(item);
  let score = base[kind];
  const scoreReasons = [`kind:${kind}(${score})`];
  if (item.confidence === "deterministic") {
    score += 8;
    scoreReasons.push("deterministic(+8)");
  }
  if (item.knownReferences.length > 0) {
    score += 6;
    scoreReasons.push(`refs(${item.knownReferences.length},+6)`);
  }
  return { score, scoreReasons };
}

function projectIdFromOwner(owner: string): string | undefined {
  return owner.startsWith("project:") ? owner.slice("project:".length) : undefined;
}

function toReviewCandidate(item: FilehubPlanItem, plan: FilehubGovernancePlanV1, nowIso: string): ReviewCandidate {
  const kind = kindForPlanItem(item);
  const { score, scoreReasons } = scorePlanItem(item);
  const dedupeKey = `fh:${item.findingCode}:${item.owner}:${item.sourcePath}:${item.targetPath ?? ""}`;
  const id = deterministicId("fh", dedupeKey);
  const evidence = [
    {
      relPath: item.sourcePath,
      ownerId: item.owner,
      ...(item.slug ? { slug: item.slug } : {}),
      ...(item.preconditions.pageRevision ? { revision: item.preconditions.pageRevision } : {}),
      snippet: item.evidence[0] ?? item.findingCode,
    },
  ];
  const targetHint = item.targetPath ? ` -> ${item.targetPath}` : "";
  const refNote = item.knownReferences.length ? `${item.knownReferences.length} known reference(s)` : "no known external references";
  return {
    id,
    dedupeKey,
    channel: "filehub",
    kind,
    status: "pending",
    title: sanitizeMemoryText(`[FileHub ${item.action}] ${item.owner}: ${item.sourcePath}${targetHint}`, 120),
    question: sanitizeMemoryText(
      `${item.action} for ${item.sourcePath}${targetHint} (${item.evidence[0] ?? item.findingCode}; ${refNote}). Approve once, persist a classification rule, or defer/dismiss?`,
      260,
    ),
    reason: sanitizeMemoryText(`${item.findingCode}: ${item.evidence[0] ?? item.sourcePath}`, 220),
    suggestedOptions: ["approve_once", "persist_rule", "defer", "dismiss"],
    evidence,
    evidenceHash: computeEvidenceHash(evidence),
    source: "filehub_audit",
    ...(projectIdFromOwner(item.owner) ? { project: projectIdFromOwner(item.owner) } : {}),
    scope: item.owner,
    score,
    scoreReasons,
    createdAt: nowIso,
    updatedAt: nowIso,
    surfacedCount: 0,
    trustPromoted: false,
    filehub: {
      scope: item.owner,
      ...(plan.policyRevision !== null ? { policyRevision: plan.policyRevision } : {}),
      impact: refNote,
      risk: item.risk,
      ...(item.targetPath ? { targetRelPath: item.targetPath } : {}),
      targetOwner: item.owner,
      ...(item.conceptId ? { targetCategory: item.conceptId } : {}),
    },
  };
}

export interface GovernanceCycleOptions {
  cadence: FilehubGovernanceCadence;
  scope?: string;
  scheduled?: boolean;
  allowAutoRegister?: boolean;
  dryRun?: boolean;
  maxListRows?: number;
  maxListPages?: number;
  maxScanObjects?: number;
  entrypoint?: string;
  nowDate?: string;
  nowIso?: string;
  json?: boolean;
}

export async function runFilehubGovernanceCycle(
  wbRoot: string,
  gbrain: GbrainDeps,
  opts: GovernanceCycleOptions,
): Promise<CmdResult> {
  const filehubRoot = resolveFilehubRoot(wbRoot);
  if (!filehubRoot) {
    return {
      exitCode: 1,
      lines: [],
      errors: ["no registered filehub found; bind or init a filehub before running governance"],
      data: { code: "filehub_missing", cadence: opts.cadence },
    };
  }

  const today = opts.nowDate ?? localDate();
  const nowIso = opts.nowIso ?? `${today}T07:30:00.000Z`;
  const entrypoint = opts.entrypoint ?? "cli";
  const policyRead = readFilehubPolicy(filehubRoot);
  if (policyRead.status === "invalid") {
    return {
      exitCode: 1,
      lines: [],
      errors: policyRead.issues.map((i) => `${i.path}: ${i.message}`),
      data: { code: "policy_invalid", cadence: opts.cadence },
    };
  }
  if (policyRead.status === "ok" && policyRead.value.defaults.governance === "paused") {
    return {
      lines: [`FileHub ${opts.cadence} governance paused by .jspace/policy.json (defaults.governance=paused).`],
      data: {
        paused: true,
        cadence: opts.cadence,
        navChanged: false,
        autoRegistered: 0,
        surfaced: 0,
        queue: [],
        coverage: "complete",
        itemErrors: [],
      },
    };
  }

  const ledgerPreCheck = loadReviewLedger(wbRoot, nowIso);
  if (opts.scheduled && (!ledgerPreCheck.config.enabled || ledgerPreCheck.config.paused)) {
    const reason = ledgerPreCheck.config.paused ? "review queue is paused" : "scheduled review opt-in is disabled";
    return {
      lines: [`FileHub ${opts.cadence} governance skipped (${reason}).`],
      data: {
        skipped: true,
        reason,
        cadence: opts.cadence,
        navChanged: false,
        autoRegistered: 0,
        surfaced: 0,
        queue: [],
      },
    };
  }

  let navChanged = false;
  let autoRegistered = 0;
  const itemErrors: string[] = [];

  if (opts.cadence === "daily") {
    const navDry = filehubRefresh({ wbRoot }, true, true);
    const navDryData = navDry.data as { changed?: boolean } | undefined;
    if (navDry.exitCode === undefined && navDryData?.changed) {
      if (!opts.dryRun) {
        const navApply = filehubRefresh({ wbRoot }, false, true);
        if (navApply.exitCode) {
          itemErrors.push(...(navApply.errors ?? ["navigation refresh failed"]));
        } else {
          navChanged = true;
        }
      }
    }
  }

  const reg = registrySnapshotFromWorkbench(wbRoot);
  const readScopePrefix = filehubScopePrefix(opts.scope);
  const plan = await buildFilehubPlan(
    gbrain,
    { root: filehubRoot, projects: reg.projects, ...(reg.issue !== undefined ? { registryIssue: reg.issue } : {}) },
    {
      includeGovernanceRules: true,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(readScopePrefix ? { readScopePrefix } : {}),
      ...(opts.maxListRows !== undefined ? { maxListRows: opts.maxListRows } : {}),
      ...(opts.maxListPages !== undefined ? { maxListPages: opts.maxListPages } : {}),
      ...(opts.maxScanObjects !== undefined ? { maxScanObjects: opts.maxScanObjects } : {}),
    },
  );
  const coverage = planCoverage(plan);

  const handledItemIds = new Set<string>();
  if (opts.cadence === "daily" && !opts.dryRun) {
    const staleNavItems = plan.items.filter((item) => item.findingCode === "filehub.owner_nav_stale");
    for (const item of staleNavItems) {
      const ownerScope = item.owner !== "filehub" ? item.owner : undefined;
      if (!ownerScope) continue;
      try {
        const ownerNavRes = await filehubRefreshAll(
          { wbRoot, gbrain, scope: ownerScope, skipRootNav: true },
          false,
          true,
        );
        if (ownerNavRes.errors?.length) {
          itemErrors.push(...ownerNavRes.errors);
        }
        const ownerNavData = ownerNavRes.data as { changed?: boolean } | undefined;
        if (ownerNavData?.changed) {
          navChanged = true;
          handledItemIds.add(item.id);
        }
      } catch (err) {
        itemErrors.push(`${item.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const autoCandidates =
    opts.cadence === "daily" && opts.allowAutoRegister && !opts.dryRun
      ? plan.items.filter(
          (item) => item.action === "register_unindexed" && item.confidence === "deterministic" && item.risk === "low",
        )
      : [];
  if (autoCandidates.length > 0) {
    saveFilehubPlan(wbRoot, plan);
    for (const item of autoCandidates) {
      try {
        const res = await applyFilehubPlan(wbRoot, plan.planId, gbrain, { itemId: item.id, dryRun: false });
        const committed = res.results.filter((r) => r.outcome === "committed");
        const failed = res.results.filter((r) => r.outcome !== "committed");
        if (failed.length > 0 || res.outcome !== "committed") {
          itemErrors.push(...failed.map((r) => `${r.itemId}: ${r.message}`));
          if (!failed.length) itemErrors.push(`${item.id}: outcome=${res.outcome}`);
        } else {
          autoRegistered += committed.length;
          handledItemIds.add(item.id);
        }
      } catch (err) {
        itemErrors.push(`${item.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  let incoming: ReviewCandidate[] = [];
  if (opts.cadence === "daily" || opts.cadence === "weekly") {
    incoming = plan.items
      .filter((item) => !handledItemIds.has(item.id))
      .map((item) => toReviewCandidate(item, plan, nowIso));
  } else {
    // Monthly policy review: ONLY surface when concrete evidence exists in feedback history or policy drift.
    const approveOnceCountByOwner = new Map<string, number>();
    for (const c of ledgerPreCheck.candidates) {
      if (c.channel === "filehub" && c.status === "resolved" && c.resolution?.action === "correct" && c.resolution.rulePersistedRevision === undefined && c.scope) {
        approveOnceCountByOwner.set(c.scope, (approveOnceCountByOwner.get(c.scope) ?? 0) + 1);
      }
    }
    const policyRev = policyRead.status === "ok" ? policyRead.value.revision : undefined;
    for (const [owner, count] of approveOnceCountByOwner) {
      if (count < 2) continue;
      const evidence = [{ ownerId: owner, snippet: `${count} manual approve_once filehub decisions without persisted rule` }];
      const dedupeKey = `fh-monthly:policy-review:${owner}`;
      incoming.push({
        id: deterministicId("fh", dedupeKey),
        dedupeKey,
        channel: "filehub",
        kind: "filehub_policy_rule",
        status: "pending",
        title: sanitizeMemoryText(`[FileHub Policy Review] Promote recurring rule for ${owner}?`, 120),
        question: sanitizeMemoryText(
          `${owner} had ${count} one-off FileHub classifications. Confirm a long-term rule in .jspace/policy.json?`,
          260,
        ),
        reason: `Evidence-backed monthly check: ${count} prior manual approvals on ${owner}`,
        suggestedOptions: ["persist_rule", "defer", "dismiss"],
        evidence,
        evidenceHash: computeEvidenceHash(evidence),
        source: "filehub_audit",
        ...(projectIdFromOwner(owner) ? { project: projectIdFromOwner(owner) } : {}),
        scope: owner,
        score: 76,
        scoreReasons: [`repeated_approvals(${count})`],
        createdAt: nowIso,
        updatedAt: nowIso,
        surfacedCount: 0,
        trustPromoted: false,
        filehub: {
          scope: owner,
          ...(policyRev !== undefined ? { policyRevision: policyRev } : {}),
          impact: `${count} prior decisions`,
          risk: "low",
          targetOwner: owner,
        },
      });
    }
    const deprecatedDrift = plan.items.filter((item) => item.findingCode.includes("deprecated"));
    if (deprecatedDrift.length > 0) {
      const owner = deprecatedDrift[0]!.owner;
      const evidence = deprecatedDrift.map((i) => ({ relPath: i.sourcePath, ownerId: i.owner, snippet: i.evidence[0] }));
      const dedupeKey = `fh-monthly:deprecated:${owner}`;
      incoming.push({
        id: deterministicId("fh", dedupeKey),
        dedupeKey,
        channel: "filehub",
        kind: "filehub_policy_rule",
        status: "pending",
        title: sanitizeMemoryText(`[FileHub Policy Review] Retire/remap deprecated concepts for ${owner}`, 120),
        question: sanitizeMemoryText(
          `${deprecatedDrift.length} asset(s) still reference deprecated concepts under ${owner}. Review policy mappings?`,
          260,
        ),
        reason: "Evidence-backed monthly check: deprecated concept references detected in audit",
        suggestedOptions: ["approve_once", "defer", "dismiss"],
        evidence,
        evidenceHash: computeEvidenceHash(evidence),
        source: "filehub_audit",
        ...(projectIdFromOwner(owner) ? { project: projectIdFromOwner(owner) } : {}),
        scope: owner,
        score: 74,
        scoreReasons: [`deprecated_refs(${deprecatedDrift.length})`],
        createdAt: nowIso,
        updatedAt: nowIso,
        surfacedCount: 0,
        trustPromoted: false,
        filehub: {
          scope: owner,
          ...(policyRev !== undefined ? { policyRevision: policyRev } : {}),
          impact: `${deprecatedDrift.length} deprecated concept ref(s)`,
          risk: "low",
          targetOwner: owner,
        },
      });
    }
  }

  if (opts.dryRun) {
    return {
      lines: [
        `FileHub ${opts.cadence} governance preview (dry-run, coverage: ${coverage}, items=${incoming.length})`,
        ...incoming.map((c) => `  [${c.id}] (${c.kind}, score=${c.score}) ${c.title}`),
      ],
      data: {
        dryRun: true,
        cadence: opts.cadence,
        coverage,
        navChanged: false,
        autoRegistered: 0,
        newlySurfaced: [],
        queue: incoming,
        itemErrors,
      },
    };
  }

  return withReviewMutationLockAsync(wbRoot, async () => {
    const ledger = loadReviewLedger(wbRoot, nowIso);
    const merged = mergeAndBudgetCandidates(ledger, incoming, {
      channel: "filehub",
      today,
      nowIso,
      maxForRun: Math.min(MAX_DAILY_FILEHUB_BUDGET, ledger.config.maxDailyFilehub),
    });

    const existingMetric = ledger.metrics.find((m) => m.date === today && m.entrypoint === entrypoint);
    if (!existingMetric) {
      ledger.metrics.push({
        date: today,
        entrypoint,
        surfaced: merged.newlySurfaced.length,
        answered: 0,
        corrected: 0,
        supplemented: 0,
        archived: 0,
        deferred: 0,
        dismissed: 0,
        disputed: 0,
        duplicatesRemoved: merged.mergedDuplicates,
        recallVerified: 0,
        recallTotal: 0,
        coverage,
      });
    } else {
      existingMetric.surfaced += merged.newlySurfaced.length;
      existingMetric.duplicatesRemoved += merged.mergedDuplicates;
      if (coverage === "unknown" || (coverage === "partial" && existingMetric.coverage === "complete")) {
        existingMetric.coverage = coverage;
      }
    }
    saveReviewLedger(wbRoot, ledger);

    const govState = loadGovernanceState(wbRoot);
    govState.runs[opts.cadence] = {
      date: today,
      ranAt: nowIso,
      coverage,
      navChanged,
      autoRegistered,
      surfaced: merged.newlySurfaced.length,
      itemErrors,
    };
    govState.updatedAt = nowIso;
    writeJsonAtomic(governanceStatePath(wbRoot), govState);

    const remTotal = remainingDailyBudget(ledger, today, "memory");
    const remFh = remainingDailyBudget(ledger, today, "filehub");
    const lines = [
      `FileHub ${opts.cadence} governance (${today}, coverage=${coverage}, navChanged=${navChanged}, autoRegistered=${autoRegistered}, newlySurfaced=${merged.newlySurfaced.length}, filehubRemaining=${remFh}/${ledger.config.maxDailyFilehub}, totalRemaining=${remTotal}/${ledger.config.maxDaily})`,
    ];
    for (const c of merged.activeQueue) {
      lines.push(`  [${c.id}] (${c.kind}, rev=${c.filehub?.policyRevision ?? "none"}, risk=${c.filehub?.risk ?? "low"}) ${c.title}`);
    }
    if (itemErrors.length) {
      lines.push(`  Isolated item errors (${itemErrors.length}): ${itemErrors.join("; ")}`);
    }

    return {
      lines,
      data: {
        cadence: opts.cadence,
        date: today,
        coverage,
        navChanged,
        autoRegistered,
        newlySurfaced: merged.newlySurfaced,
        queue: merged.activeQueue,
        suppressedCooldown: merged.suppressedCooldown,
        mergedDuplicates: merged.mergedDuplicates,
        filehubBudgetRemaining: remFh,
        totalBudgetRemaining: remTotal,
        itemErrors,
      },
    };
  });
}

export interface AnswerFilehubFeedbackInput {
  candidateId: string;
  decision: string;
  writer?: string;
  ruleId?: string;
  owner?: FilehubOwner;
  conceptId?: string;
  match?: FilehubRuleMatch;
  priority?: number;
  note?: string;
  expectedPolicyRevision?: number;
  deferDays?: number;
  entrypoint?: string;
  actor?: string;
  trustTier?: string;
  contentOrigin?: string;
  nowDate?: string;
  nowIso?: string;
  json?: boolean;
}

async function writeRationaleToGbrain(
  wbRoot: string,
  gbrain: GbrainDeps,
  input: { slug: string; content: string; requestId: string; expectText: string },
): Promise<
  | { ok: true; revision: string }
  | { ok: false; status: "pending" | "partial"; code: string; message: string; pendingEnvelopeId?: string }
> {
  const pre = await gbrain.getPage(input.slug);
  const expectedRevision = pre.ok ? pre.page.revision : undefined;
  const intent = pre.ok ? "replace" : "create";
  const put = await gbrain.putPage({
    slug: input.slug,
    content: input.content,
    requestId: input.requestId,
    contentOrigin: "user_said",
    sourceId: `jspace:filehub-governance:${input.requestId}`,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });

  let committedRev: string | undefined;
  if (put.ok) {
    committedRev = put.revision;
  } else if (TRANSIENT_CODES.has(put.code)) {
    const check = await gbrain.getWriteRequest(input.requestId);
    if (check.ok && check.receipt.state === "committed") {
      committedRev = check.receipt.revision;
    } else {
      const env = stageEnvelope(wbRoot, {
        requestId: input.requestId,
        producer: "filehub-governance",
        slug: input.slug,
        content: input.content,
        intent,
        contentOrigin: "user_said",
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      });
      return {
        ok: false,
        status: "pending",
        code: put.code,
        message: `gbrain rationale write deferred to pending envelope ${env.id} (${put.code})`,
        pendingEnvelopeId: env.id,
      };
    }
  } else {
    return { ok: false, status: "partial", code: put.code, message: put.message };
  }

  const rb = await gbrain.getPage(input.slug);
  if (!rb.ok || (committedRev && rb.page.revision !== committedRev) || !rb.page.content.includes(input.expectText)) {
    return {
      ok: false,
      status: "partial",
      code: "readback_mismatch",
      message: "gbrain rationale post-write readback failed verification",
    };
  }
  return { ok: true, revision: rb.page.revision };
}

export async function answerFilehubGovernanceItem(
  wbRoot: string,
  gbrain: GbrainDeps,
  input: AnswerFilehubFeedbackInput,
): Promise<CmdResult> {
  const forbidden = isActionForbidden(input.decision);
  if (forbidden.forbidden) {
    return {
      exitCode: 1,
      lines: [],
      errors: [forbidden.reason!],
      data: { status: "rejected", code: forbidden.code, candidateId: input.candidateId },
    };
  }
  if (input.contentOrigin === "user_confirmed" || input.trustTier === "user_confirmed") {
    return {
      exitCode: 1,
      lines: [],
      errors: ["cannot forge GBrain user_confirmed trust from FileHub feedback"],
      data: { status: "rejected", code: "trust_promotion_forbidden", candidateId: input.candidateId },
    };
  }
  if (!(FILEHUB_FEEDBACK_DECISIONS as readonly string[]).includes(input.decision)) {
    return {
      exitCode: 1,
      lines: [],
      errors: [`unsupported feedback decision '${input.decision}'; expected one of ${FILEHUB_FEEDBACK_DECISIONS.join(", ")}`],
      data: { status: "rejected", code: "invalid_decision", candidateId: input.candidateId },
    };
  }

  const decision = input.decision as FilehubFeedbackDecision;
  const today = input.nowDate ?? localDate();
  const nowIso = input.nowIso ?? `${today}T08:30:00.000Z`;
  const entrypoint = input.entrypoint ?? "cli";
  const actor = input.actor ?? input.writer ?? "human";
  const cleanNote = input.note ? sanitizeMemoryText(input.note, 1000) : "";

  return withReviewMutationLockAsync(wbRoot, async () => {
    const ledger = loadReviewLedger(wbRoot, nowIso);
    const cand = ledger.candidates.find((c) => c.id === input.candidateId && c.channel === "filehub");
    if (!cand) {
      return {
        exitCode: 1,
        lines: [],
        errors: [`filehub governance candidate not found: ${input.candidateId}`],
        data: { status: "not_found", code: "not_found", candidateId: input.candidateId },
      };
    }

    const mappedAction =
      decision === "defer"
        ? "defer"
        : decision === "dismiss"
          ? "dismiss"
          : decision === "keep_disputed"
            ? "keep_disputed"
            : "correct";
    const excerpt = sanitizeMemoryText(
      cleanNote || (decision === "persist_rule" ? `persist_rule:${input.ruleId ?? ""}` : decision),
      200,
    );

    // Idempotent repeat reply vs conflicting concurrent reply.
    if (cand.status === "resolved" || cand.status === "dismissed" || cand.status === "disputed") {
      if (cand.resolution && cand.resolution.action === mappedAction && cand.resolution.answerExcerpt === excerpt) {
        return {
          lines: [`FileHub governance item ${cand.id} already processed idempotently (${decision}).`],
          data: {
            idempotent: true,
            status: cand.resolution.status,
            candidateId: cand.id,
            decision,
            resolution: cand.resolution,
          },
        };
      }
      return {
        exitCode: 1,
        lines: [],
        errors: [`filehub candidate ${cand.id} already finalized (${cand.status}); reopen before changing decision`],
        data: { status: "conflict", code: "already_resolved", candidateId: cand.id },
      };
    }

    // If policy write succeeded earlier and only GBrain rationale write was pending, retry rationale cleanly without double-bumping policy.
    if (
      decision === "persist_rule" &&
      cand.resolution?.status === "pending" &&
      cand.resolution.rulePersistedRevision !== undefined &&
      cand.resolution.writtenSlug &&
      cand.resolution.requestId &&
      cand.resolution.answerExcerpt === excerpt
    ) {
      const ruleId = input.ruleId?.trim() || "rule";
      const noteText =
        cleanNote ||
        `Confirmed rule ${ruleId} -> ${input.owner ?? cand.filehub?.targetOwner}/${input.conceptId ?? cand.filehub?.targetCategory} at policy revision ${cand.resolution.rulePersistedRevision}.`;
      const rationaleContent = [
        "---",
        "type: decision",
        "source: jspace-filehub-governance",
        `project: ${projectIdFromOwner(input.owner ?? cand.filehub?.targetOwner ?? "") ?? "filehub"}`,
        "reviewed_by: human_review",
        `review_id: ${cand.id}`,
        "epistemic_status: decision",
        "tags: [knowledge, source:session]",
        "---",
        `Authoritative rule stored in FileHub .jspace/policy.json (revision ${cand.resolution.rulePersistedRevision}, rule ${ruleId}).`,
        "",
        `## Rationale`,
        noteText,
        "",
      ].join("\n");
      const gbRetry = await writeRationaleToGbrain(wbRoot, gbrain, {
        slug: cand.resolution.writtenSlug,
        content: rationaleContent,
        requestId: cand.resolution.requestId,
        expectText: `policy.json (revision ${cand.resolution.rulePersistedRevision}`,
      });
      if (!gbRetry.ok) {
        return {
          exitCode: 1,
          lines: [],
          errors: [gbRetry.message],
          data: {
            status: gbRetry.status,
            code: gbRetry.status === "pending" ? "gbrain_write_pending" : gbRetry.code,
            candidateId: cand.id,
            policyRevision: cand.resolution.rulePersistedRevision,
            pendingEnvelopeId: gbRetry.pendingEnvelopeId,
          },
        };
      }
      cand.status = "resolved";
      cand.updatedAt = nowIso;
      cand.resolution = { ...cand.resolution, status: "committed", writtenRevision: gbRetry.revision, readbackVerified: true };
      saveReviewLedger(wbRoot, ledger);
      return {
        lines: [`Completed pending GBrain rationale for rule '${ruleId}' at policy revision=${cand.resolution.rulePersistedRevision}.`],
        data: {
          status: "committed",
          candidateId: cand.id,
          decision,
          policyRevision: cand.resolution.rulePersistedRevision,
          writtenSlug: cand.resolution.writtenSlug,
          gbrainRevision: gbRetry.revision,
          readbackVerified: true,
          trustPromoted: false,
        },
      };
    }

    if (decision === "defer" || decision === "dismiss" || decision === "keep_disputed") {
      cand.status = decision === "defer" ? "deferred" : decision === "dismiss" ? "dismissed" : "disputed";
      cand.updatedAt = nowIso;
      if (decision === "defer") {
        cand.deferredUntil = addDaysToIso(nowIso, input.deferDays ?? ledger.config.deferDays);
        delete cand.surfacedDate;
      }
      cand.trustPromoted = false;
      cand.resolution = {
        action: mappedAction,
        answeredAt: nowIso,
        entrypoint,
        actor,
        answerExcerpt: excerpt,
        readbackVerified: true,
        status: "recorded",
      };
      saveReviewLedger(wbRoot, ledger);
      return {
        lines: [`Recorded ${decision} for FileHub item ${cand.id} (policy unchanged).`],
        data: { status: cand.status, candidateId: cand.id, decision, trustPromoted: false },
      };
    }

    if (decision === "approve_once") {
      let gbrainRev: string | undefined;
      let rationaleSlug: string | undefined;
      if (cleanNote) {
        rationaleSlug = `knowledge/filehub/decision-${today}-${cand.id}`;
        const reqId = deterministicUuid(`${cand.id}|approve_once|${cleanNote}`);
        const content = [
          "---",
          "type: record",
          "source: jspace-filehub-governance",
          `project: ${cand.project ?? "filehub"}`,
          "reviewed_by: human_review",
          `review_id: ${cand.id}`,
          "tags: [knowledge, source:session]",
          "---",
          `One-off FileHub decision (${cand.scope ?? "filehub"}, does NOT modify .jspace/policy.json): ${cleanNote}`,
          "",
        ].join("\n");
        const gb = await writeRationaleToGbrain(wbRoot, gbrain, {
          slug: rationaleSlug,
          content,
          requestId: reqId,
          expectText: cleanNote.slice(0, 48),
        });
        if (!gb.ok) {
          cand.updatedAt = nowIso;
          cand.resolution = {
            action: "correct",
            answeredAt: nowIso,
            entrypoint,
            actor,
            answerExcerpt: excerpt,
            requestId: reqId,
            writtenSlug: rationaleSlug,
            readbackVerified: false,
            status: gb.status,
            ...(gb.pendingEnvelopeId ? { pendingEnvelopeId: gb.pendingEnvelopeId } : {}),
          };
          saveReviewLedger(wbRoot, ledger);
          return {
            exitCode: 1,
            lines: [],
            errors: [gb.message],
            data: { status: gb.status, code: gb.code, candidateId: cand.id, pendingEnvelopeId: gb.pendingEnvelopeId },
          };
        }
        gbrainRev = gb.revision;
      }
      cand.status = "resolved";
      cand.updatedAt = nowIso;
      cand.trustPromoted = false;
      cand.resolution = {
        action: "correct",
        answeredAt: nowIso,
        entrypoint,
        actor,
        answerExcerpt: excerpt,
        ...(rationaleSlug ? { writtenSlug: rationaleSlug } : {}),
        ...(gbrainRev ? { writtenRevision: gbrainRev } : {}),
        readbackVerified: true,
        status: cleanNote ? "committed" : "recorded",
      };
      saveReviewLedger(wbRoot, ledger);
      return {
        lines: [`Approved one-off FileHub decision for ${cand.id} (.jspace/policy.json unchanged).`],
        data: {
          status: cand.resolution.status,
          candidateId: cand.id,
          decision,
          policyMutated: false,
          ...(rationaleSlug ? { writtenSlug: rationaleSlug } : {}),
          trustPromoted: false,
        },
      };
    }

    // `persist_rule`: authoritative write ONLY to `.jspace/policy.json`, rationale history in GBrain.
    const filehubRoot = resolveFilehubRoot(wbRoot);
    if (!filehubRoot) {
      return {
        exitCode: 1,
        lines: [],
        errors: ["no registered filehub found"],
        data: { status: "rejected", code: "filehub_missing", candidateId: cand.id },
      };
    }
    const owner = (input.owner ?? cand.filehub?.targetOwner) as FilehubOwner | undefined;
    const conceptId = input.conceptId ?? cand.filehub?.targetCategory;
    const ruleId = input.ruleId?.trim();
    const expectedPolicyRevision = input.expectedPolicyRevision ?? cand.filehub?.policyRevision;
    if (!ruleId || !owner || !conceptId || !input.match || Object.keys(input.match).length === 0) {
      return {
        exitCode: 1,
        lines: [],
        errors: ["persist_rule requires --rule-id, owner, concept_id, and at least one rule match predicate"],
        data: { status: "rejected", code: "invalid_rule_input", candidateId: cand.id },
      };
    }
    if (expectedPolicyRevision === undefined) {
      return {
        exitCode: 1,
        lines: [],
        errors: ["persist_rule requires policyRevision precondition (--expected-policy-rev or candidate policyRevision)"],
        data: { status: "rejected", code: "missing_policy_revision", candidateId: cand.id },
      };
    }

    const writer = input.writer?.trim() || "jspace-cli";
    const cas = writeFilehubPolicyCas(filehubRoot, {
      expectedRevision: expectedPolicyRevision,
      writer,
      mutate: (current) => ({
        ...current,
        rules: [
          ...(current.rules ?? []),
          {
            id: ruleId,
            owner,
            concept_id: conceptId,
            priority: input.priority ?? 100,
            confirmed: true,
            match: input.match!,
          },
        ],
      }),
    });
    if (!cas.ok) {
      if (cas.code === "policy_revision_conflict") {
        cand.status = "conflict";
        cand.updatedAt = nowIso;
        saveReviewLedger(wbRoot, ledger);
      }
      return {
        exitCode: 1,
        lines: [],
        errors: [cas.message],
        data: {
          status: cas.code === "policy_revision_conflict" ? "conflict" : "rejected",
          code: cas.code,
          candidateId: cand.id,
          ...(cas.currentRevision !== undefined ? { currentRevision: cas.currentRevision } : {}),
        },
      };
    }

    const rationaleSlug = `knowledge/filehub/policy-rev-${cas.policy.revision}-${ruleId}`;
    const reqId = deterministicUuid(`${cand.id}|persist_rule|rev=${cas.policy.revision}|${ruleId}`);
    const noteText = cleanNote || `Confirmed rule ${ruleId} -> ${owner}/${conceptId} at policy revision ${cas.policy.revision}.`;
    const rationaleContent = [
      "---",
      "type: decision",
      "source: jspace-filehub-governance",
      `project: ${projectIdFromOwner(owner) ?? "filehub"}`,
      "reviewed_by: human_review",
      `review_id: ${cand.id}`,
      "epistemic_status: decision",
      "tags: [knowledge, source:session]",
      "---",
      `Authoritative rule stored in FileHub .jspace/policy.json (revision ${cas.policy.revision}, rule ${ruleId}).`,
      "",
      `## Rationale`,
      noteText,
      "",
    ].join("\n");

    const gb = await writeRationaleToGbrain(wbRoot, gbrain, {
      slug: rationaleSlug,
      content: rationaleContent,
      requestId: reqId,
      expectText: `policy.json (revision ${cas.policy.revision}`,
    });

    if (!gb.ok) {
      cand.updatedAt = nowIso;
      cand.resolution = {
        action: "correct",
        answeredAt: nowIso,
        entrypoint,
        actor,
        answerExcerpt: excerpt,
        requestId: reqId,
        writtenSlug: rationaleSlug,
        readbackVerified: false,
        status: gb.status,
        rulePersistedRevision: cas.policy.revision,
        ...(gb.pendingEnvelopeId ? { pendingEnvelopeId: gb.pendingEnvelopeId } : {}),
      };
      saveReviewLedger(wbRoot, ledger);
      return {
        exitCode: 1,
        lines: [],
        errors: [
          `policy.json updated to revision ${cas.policy.revision}, but GBrain rationale ${gb.message}`,
        ],
        data: {
          status: gb.status,
          code: gb.status === "pending" ? "gbrain_write_pending" : gb.code,
          candidateId: cand.id,
          policyRevision: cas.policy.revision,
          ruleId,
          pendingEnvelopeId: gb.pendingEnvelopeId,
        },
      };
    }

    cand.status = "resolved";
    cand.updatedAt = nowIso;
    cand.trustPromoted = false;
    cand.resolution = {
      action: "correct",
      answeredAt: nowIso,
      entrypoint,
      actor,
      answerExcerpt: excerpt,
      requestId: reqId,
      writtenSlug: rationaleSlug,
      writtenRevision: gb.revision,
      readbackVerified: true,
      status: "committed",
      rulePersistedRevision: cas.policy.revision,
    };
    saveReviewLedger(wbRoot, ledger);

    return {
      lines: [
        `Persisted confirmed rule '${ruleId}' to .jspace/policy.json (revision=${cas.policy.revision}) and recorded rationale in GBrain ${rationaleSlug} (trustPromoted=false).`,
      ],
      data: {
        status: "committed",
        candidateId: cand.id,
        decision,
        ruleId,
        policyRevision: cas.policy.revision,
        writtenSlug: rationaleSlug,
        gbrainRevision: gb.revision,
        readbackVerified: true,
        trustPromoted: false,
      },
    };
  });
}
