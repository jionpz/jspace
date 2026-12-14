// core/contracts/memory-review.ts — shared contract for Active Memory Review (#83)
// and FileHub low-attention governance (#90). Pure schema/validation/budget helpers.

import { createHash } from "node:crypto";
import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readBool,
  readEnum,
  readRequiredString,
  readVersion,
  success,
  type DecodeResult,
} from "./diagnostics.ts";
import type { GbrainListCursor } from "./gbrain.ts";

export const REVIEW_LEDGER_SCHEMA_VERSION = 1;
export const MAX_DAILY_BUDGET = 5;
export const MAX_DAILY_FILEHUB_BUDGET = 3;

export const REVIEW_CHANNELS = ["memory", "filehub"] as const;
export type ReviewChannel = (typeof REVIEW_CHANNELS)[number];

export const MEMORY_REVIEW_KINDS = [
  "conflict",
  "stale",
  "ambiguity",
  "gap",
  "duplicate",
  "low_trust",
  "obsolete",
  "rule_drift",
] as const;
export type MemoryReviewKind = (typeof MEMORY_REVIEW_KINDS)[number];

export const FILEHUB_REVIEW_KINDS = [
  "filehub_classify",
  "filehub_relocate",
  "filehub_policy_rule",
  "filehub_merge",
  "filehub_topology",
] as const;
export type FilehubReviewKind = (typeof FILEHUB_REVIEW_KINDS)[number];

export const REVIEW_CANDIDATE_KINDS = [...MEMORY_REVIEW_KINDS, ...FILEHUB_REVIEW_KINDS] as const;
export type ReviewCandidateKind = (typeof REVIEW_CANDIDATE_KINDS)[number];

export const REVIEW_CANDIDATE_STATUSES = [
  "pending",
  "deferred",
  "dismissed",
  "resolved",
  "conflict",
  "disputed",
] as const;
export type ReviewCandidateStatus = (typeof REVIEW_CANDIDATE_STATUSES)[number];

export const REVIEW_ANSWER_ACTIONS = [
  "correct",
  "supplement",
  "archive",
  "defer",
  "keep_disputed",
  "dismiss",
] as const;
export type ReviewAnswerAction = (typeof REVIEW_ANSWER_ACTIONS)[number];

export const FORBIDDEN_REVIEW_ACTIONS = [
  "delete",
  "purge",
  "remove",
  "promote_trust",
  "user_confirmed",
  "force_confirm",
] as const;

export const REVIEW_COVERAGES = ["complete", "partial", "unknown"] as const;
export type ReviewCoverage = (typeof REVIEW_COVERAGES)[number];

export const REVIEW_SOURCES = ["gbrain_native", "jspace_scan", "filehub_audit"] as const;
export type ReviewSource = (typeof REVIEW_SOURCES)[number];

export const RESOLUTION_STATUSES = ["committed", "pending", "partial", "conflict", "recorded"] as const;
export type ReviewResolutionStatus = (typeof RESOLUTION_STATUSES)[number];

export interface ReviewEvidence {
  slug?: string;
  revision?: string;
  proposalId?: string;
  factId?: string;
  relPath?: string;
  ownerId?: string;
  snippet?: string;
  updatedAt?: string;
}

export interface FilehubCandidateMeta {
  scope?: string;
  policyRevision?: number;
  impact?: string;
  risk?: "low" | "medium" | "high";
  targetRelPath?: string;
  targetOwner?: string;
  targetCategory?: string;
  targetTopic?: string;
}

export interface ReviewResolution {
  action: ReviewAnswerAction;
  answeredAt: string;
  entrypoint: string;
  actor: string;
  answerExcerpt: string;
  requestId?: string;
  writtenSlug?: string;
  writtenRevision?: string;
  supersededSlug?: string;
  readbackVerified: boolean;
  pendingEnvelopeId?: string;
  status: ReviewResolutionStatus;
  rulePersistedRevision?: number;
}

export interface ReviewCandidate {
  id: string;
  dedupeKey: string;
  channel: ReviewChannel;
  kind: ReviewCandidateKind;
  status: ReviewCandidateStatus;
  title: string;
  question: string;
  reason: string;
  suggestedOptions: string[];
  evidence: ReviewEvidence[];
  evidenceHash: string;
  source: ReviewSource;
  sourceId?: string;
  project?: string;
  scope?: string;
  topic?: string;
  score: number;
  scoreReasons: string[];
  createdAt: string;
  updatedAt: string;
  surfacedDate?: string;
  surfacedCount: number;
  deferredUntil?: string;
  reevaluateAt?: string;
  /** Strictly stays false: human review records `user_said` + ledger receipt, never forged `user_confirmed`. */
  trustPromoted: false;
  filehub?: FilehubCandidateMeta;
  resolution?: ReviewResolution;
}

export interface ReviewConfig {
  enabled: boolean;
  paused: boolean;
  scheduleTime: string;
  timezone?: string;
  maxDaily: number;
  maxDailyFilehub: number;
  cooldownDays: number;
  deferDays: number;
  maxScanPages: number;
  maxScanRows: number;
  allowedSources: string[];
  allowedProjects: string[];
  excludedTopics: string[];
}

export interface DailyBudgetRecord {
  date: string;
  total: number;
  memory: number;
  filehub: number;
  candidateIds: string[];
  runs: number;
}

export interface ReviewScanState {
  cursor?: GbrainListCursor;
  lastScanAt?: string;
  lastCoverage: ReviewCoverage;
  nativeSupported?: boolean;
}

export interface ReviewSessionMetric {
  date: string;
  entrypoint: string;
  surfaced: number;
  answered: number;
  corrected: number;
  supplemented: number;
  archived: number;
  deferred: number;
  dismissed: number;
  disputed: number;
  duplicatesRemoved: number;
  recallVerified: number;
  recallTotal: number;
  durationMs?: number;
  estimatedCostUsd?: number;
  coverage: ReviewCoverage;
}

export interface ReviewLedgerV1 {
  schema_version: 1;
  config: ReviewConfig;
  candidates: ReviewCandidate[];
  dailyBudgets: Record<string, DailyBudgetRecord>;
  scanState: ReviewScanState;
  metrics: ReviewSessionMetric[];
  updatedAt: string;
}

/** Build a clean default review ledger (opt-in disabled by default). */
export function defaultReviewLedger(nowIso = "1970-01-01T00:00:00.000Z"): ReviewLedgerV1 {
  return {
    schema_version: 1,
    config: {
      enabled: false,
      paused: false,
      scheduleTime: "07:30",
      maxDaily: MAX_DAILY_BUDGET,
      maxDailyFilehub: MAX_DAILY_FILEHUB_BUDGET,
      cooldownDays: 14,
      deferDays: 7,
      maxScanPages: 10,
      maxScanRows: 200,
      allowedSources: [],
      allowedProjects: [],
      excludedTopics: [],
    },
    candidates: [],
    dailyBudgets: {},
    scanState: {
      lastCoverage: "unknown",
    },
    metrics: [],
    updatedAt: nowIso,
  };
}

/** Strip terminal escapes, control characters, and frontmatter fences so untrusted
 *  memory text is strictly passive data and cannot inject YAML or control sequences. */
export function sanitizeMemoryText(text: string, maxLen = 280): string {
  const noAnsi = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const noCtrl = noAnsi.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
  const normalized = noCtrl
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.trim() === "---" ? "—" : line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/** Canonical content hash for evidence array to detect genuinely new evidence. */
export function computeEvidenceHash(evidence: readonly ReviewEvidence[]): string {
  const canonical = [...evidence]
    .map((item) => ({
      slug: item.slug ?? "",
      revision: item.revision ?? "",
      proposalId: item.proposalId ?? "",
      factId: item.factId ?? "",
      relPath: item.relPath ?? "",
      ownerId: item.ownerId ?? "",
      snippet: item.snippet ?? "",
      updatedAt: item.updatedAt ?? "",
    }))
    .sort((a, b) =>
      `${a.slug}|${a.proposalId}|${a.relPath}|${a.revision}|${a.factId}`.localeCompare(
        `${b.slug}|${b.proposalId}|${b.relPath}|${b.revision}|${b.factId}`,
      ),
    );
  return createHash("sha256").update(JSON.stringify(canonical), "utf-8").digest("hex");
}

/** True when tags represent an active page (excludes archived, superseded, and deprecated). */
export function isActiveLifecycleTag(tags: readonly string[]): boolean {
  for (const tag of tags) {
    const t = tag.trim().toLowerCase();
    if (t === "status:archived" || t === "status:superseded" || t === "status:deprecated") {
      return false;
    }
  }
  return true;
}

/** Enforce prohibition of unauthorized deletion or trust promotion in memory review. */
export function isActionForbidden(action: string): {
  forbidden: boolean;
  code?: "unauthorized_action" | "trust_promotion_forbidden";
  reason?: string;
} {
  const norm = action.trim().toLowerCase();
  if (norm === "delete" || norm === "purge" || norm === "remove" || norm === "rm") {
    return {
      forbidden: true,
      code: "unauthorized_action",
      reason: `action '${action}' is forbidden: use 'archive' (status:archived) instead of deleting historical memory`,
    };
  }
  if (norm === "promote_trust" || norm === "user_confirmed" || norm === "force_confirm") {
    return {
      forbidden: true,
      code: "trust_promotion_forbidden",
      reason: `action '${action}' is forbidden: human review records user_said receipts and never forges GBrain user_confirmed trust`,
    };
  }
  return { forbidden: false };
}

/** Shared daily attention budget across #83 (memory) and #90 (filehub <= 3/day). */
export function remainingDailyBudget(
  ledger: ReviewLedgerV1,
  date: string,
  channel: ReviewChannel,
): number {
  const maxTotal = Math.max(0, Math.min(MAX_DAILY_BUDGET, ledger.config.maxDaily));
  const used = ledger.dailyBudgets[date];
  const usedTotal = used ? used.total : 0;
  const totalRem = Math.max(0, maxTotal - usedTotal);
  if (channel === "memory") return totalRem;
  const maxFh = Math.max(0, Math.min(maxTotal, MAX_DAILY_FILEHUB_BUDGET, ledger.config.maxDailyFilehub));
  const usedFh = used ? used.filehub : 0;
  return Math.max(0, Math.min(totalRem, maxFh - usedFh));
}

function readIntRange(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  code: string,
  min: number,
  max: number,
  issues: IssueCollector,
): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    issues.add(code, `${prefix}.${key}`, `${key} must be an integer between ${min} and ${max}`);
    return min;
  }
  return v;
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  code: string,
  issues: IssueCollector,
): string[] {
  const v = obj[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    issues.add(code, `${prefix}.${key}`, `${key} must be a string array`);
    return [];
  }
  return [...v];
}

function decodeEvidence(raw: unknown, prefix: string, issues: IssueCollector): ReviewEvidence | null {
  if (!isRecord(raw)) {
    issues.add("review.evidence.type", prefix, "evidence item must be an object");
    return null;
  }
  const FIELDS = ["slug", "revision", "proposalId", "factId", "relPath", "ownerId", "snippet", "updatedAt"] as const;
  checkNoUnknownFields(raw, FIELDS, prefix, "review.evidence.unknown-field", issues);
  const out: ReviewEvidence = {};
  for (const k of FIELDS) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] !== "string") issues.add("review.evidence.field", `${prefix}.${k}`, `${k} must be a string`);
      else out[k] = raw[k] as string;
    }
  }
  return out;
}

function decodeResolution(raw: unknown, prefix: string, issues: IssueCollector): ReviewResolution | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    issues.add("review.resolution.type", prefix, "resolution must be an object");
    return undefined;
  }
  const FIELDS = [
    "action",
    "answeredAt",
    "entrypoint",
    "actor",
    "answerExcerpt",
    "requestId",
    "writtenSlug",
    "writtenRevision",
    "supersededSlug",
    "readbackVerified",
    "pendingEnvelopeId",
    "status",
    "rulePersistedRevision",
  ] as const;
  checkNoUnknownFields(raw, FIELDS, prefix, "review.resolution.unknown-field", issues);
  const action = readEnum(issues, "review.resolution.action", `${prefix}.action`, raw.action, REVIEW_ANSWER_ACTIONS);
  const answeredAt = readRequiredString(raw, "answeredAt", prefix, "review.resolution.answeredAt", issues);
  const entrypoint = readRequiredString(raw, "entrypoint", prefix, "review.resolution.entrypoint", issues);
  const actor = readRequiredString(raw, "actor", prefix, "review.resolution.actor", issues);
  if (typeof raw.answerExcerpt !== "string") {
    issues.add("review.resolution.excerpt", `${prefix}.answerExcerpt`, "answerExcerpt must be a string");
  }
  const readbackVerified = readBool(issues, "review.resolution.readback", `${prefix}.readbackVerified`, raw.readbackVerified);
  const status = readEnum(issues, "review.resolution.status", `${prefix}.status`, raw.status, RESOLUTION_STATUSES);
  if (!action || !answeredAt || !entrypoint || !actor || typeof raw.answerExcerpt !== "string" || readbackVerified === undefined || !status) {
    return undefined;
  }
  return {
    action,
    answeredAt,
    entrypoint,
    actor,
    answerExcerpt: raw.answerExcerpt,
    readbackVerified,
    status,
    ...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
    ...(typeof raw.writtenSlug === "string" ? { writtenSlug: raw.writtenSlug } : {}),
    ...(typeof raw.writtenRevision === "string" ? { writtenRevision: raw.writtenRevision } : {}),
    ...(typeof raw.supersededSlug === "string" ? { supersededSlug: raw.supersededSlug } : {}),
    ...(typeof raw.pendingEnvelopeId === "string" ? { pendingEnvelopeId: raw.pendingEnvelopeId } : {}),
    ...(typeof raw.rulePersistedRevision === "number" ? { rulePersistedRevision: raw.rulePersistedRevision } : {}),
  };
}

function decodeCandidate(raw: unknown, index: number, issues: IssueCollector): ReviewCandidate | null {
  const prefix = `review.candidates[${index}]`;
  if (!isRecord(raw)) {
    issues.add("review.candidate.type", prefix, "candidate must be an object");
    return null;
  }
  const FIELDS = [
    "id",
    "dedupeKey",
    "channel",
    "kind",
    "status",
    "title",
    "question",
    "reason",
    "suggestedOptions",
    "evidence",
    "evidenceHash",
    "source",
    "sourceId",
    "project",
    "scope",
    "topic",
    "score",
    "scoreReasons",
    "createdAt",
    "updatedAt",
    "surfacedDate",
    "surfacedCount",
    "deferredUntil",
    "reevaluateAt",
    "trustPromoted",
    "filehub",
    "resolution",
  ] as const;
  checkNoUnknownFields(raw, FIELDS, prefix, "review.candidate.unknown-field", issues);
  const id = readRequiredString(raw, "id", prefix, "review.candidate.id", issues);
  const dedupeKey = readRequiredString(raw, "dedupeKey", prefix, "review.candidate.dedupeKey", issues);
  const channel = readEnum(issues, "review.candidate.channel", `${prefix}.channel`, raw.channel, REVIEW_CHANNELS);
  const kind = readEnum(issues, "review.candidate.kind", `${prefix}.kind`, raw.kind, REVIEW_CANDIDATE_KINDS);
  const status = readEnum(issues, "review.candidate.status", `${prefix}.status`, raw.status, REVIEW_CANDIDATE_STATUSES);
  const title = readRequiredString(raw, "title", prefix, "review.candidate.title", issues);
  const question = readRequiredString(raw, "question", prefix, "review.candidate.question", issues);
  const reason = readRequiredString(raw, "reason", prefix, "review.candidate.reason", issues);
  const suggestedOptions = readStringArray(raw, "suggestedOptions", prefix, "review.candidate.suggestedOptions", issues);
  const evidenceHash = readRequiredString(raw, "evidenceHash", prefix, "review.candidate.evidenceHash", issues);
  const source = readEnum(issues, "review.candidate.source", `${prefix}.source`, raw.source, REVIEW_SOURCES);
  const score = typeof raw.score === "number" && Number.isFinite(raw.score)
    ? raw.score
    : (issues.add("review.candidate.score", `${prefix}.score`, "score must be a finite number"), 0);
  const scoreReasons = readStringArray(raw, "scoreReasons", prefix, "review.candidate.scoreReasons", issues);
  const createdAt = readRequiredString(raw, "createdAt", prefix, "review.candidate.createdAt", issues);
  const updatedAt = readRequiredString(raw, "updatedAt", prefix, "review.candidate.updatedAt", issues);
  const surfacedCount = readIntRange(raw, "surfacedCount", prefix, "review.candidate.surfacedCount", 0, 1_000_000, issues);
  if (raw.trustPromoted !== false) {
    issues.add("review.candidate.trustPromoted", `${prefix}.trustPromoted`, "trustPromoted must always be false");
  }
  const evRaw = Array.isArray(raw.evidence)
    ? raw.evidence
    : (issues.add("review.candidate.evidence", `${prefix}.evidence`, "evidence must be an array"), []);
  const evidence: ReviewEvidence[] = [];
  for (let i = 0; i < evRaw.length; i++) {
    const item = decodeEvidence(evRaw[i], `${prefix}.evidence[${i}]`, issues);
    if (item) evidence.push(item);
  }
  const resolution = decodeResolution(raw.resolution, `${prefix}.resolution`, issues);
  if (!id || !dedupeKey || !channel || !kind || !status || !title || !question || !reason || !evidenceHash || !source || !createdAt || !updatedAt) {
    return null;
  }
  return {
    id,
    dedupeKey,
    channel,
    kind,
    status,
    title,
    question,
    reason,
    suggestedOptions,
    evidence,
    evidenceHash,
    source,
    score,
    scoreReasons,
    createdAt,
    updatedAt,
    surfacedCount,
    trustPromoted: false,
    ...(typeof raw.sourceId === "string" ? { sourceId: raw.sourceId } : {}),
    ...(typeof raw.project === "string" ? { project: raw.project } : {}),
    ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
    ...(typeof raw.topic === "string" ? { topic: raw.topic } : {}),
    ...(typeof raw.surfacedDate === "string" ? { surfacedDate: raw.surfacedDate } : {}),
    ...(typeof raw.deferredUntil === "string" ? { deferredUntil: raw.deferredUntil } : {}),
    ...(typeof raw.reevaluateAt === "string" ? { reevaluateAt: raw.reevaluateAt } : {}),
    ...(isRecord(raw.filehub) ? { filehub: raw.filehub as FilehubCandidateMeta } : {}),
    ...(resolution ? { resolution } : {}),
  };
}

/** Validate and decode a persisted review ledger JSON object. */
export function decodeReviewLedger(raw: unknown): DecodeResult<ReviewLedgerV1> {
  const issues = new IssueCollector();
  if (!isRecord(raw)) {
    issues.add("review.root.type", "review", "review ledger must be an object");
    return failure(issues.issues);
  }
  const ROOT_FIELDS = ["schema_version", "config", "candidates", "dailyBudgets", "scanState", "metrics", "updatedAt"] as const;
  checkNoUnknownFields(raw, ROOT_FIELDS, "review", "review.unknown-field", issues);
  readVersion(issues, "review.version.unsupported", "review.schema_version", raw.schema_version, [REVIEW_LEDGER_SCHEMA_VERSION]);
  const updatedAt = readRequiredString(raw, "updatedAt", "review", "review.updatedAt", issues);

  if (!isRecord(raw.config)) {
    issues.add("review.config.type", "review.config", "config must be an object");
    return failure(issues.issues);
  }
  const CFG_FIELDS = [
    "enabled",
    "paused",
    "scheduleTime",
    "timezone",
    "maxDaily",
    "maxDailyFilehub",
    "cooldownDays",
    "deferDays",
    "maxScanPages",
    "maxScanRows",
    "allowedSources",
    "allowedProjects",
    "excludedTopics",
  ] as const;
  checkNoUnknownFields(raw.config, CFG_FIELDS, "review.config", "review.config.unknown-field", issues);
  const enabled = readBool(issues, "review.config.enabled", "review.config.enabled", raw.config.enabled);
  const paused = readBool(issues, "review.config.paused", "review.config.paused", raw.config.paused);
  const scheduleTime = readRequiredString(raw.config, "scheduleTime", "review.config", "review.config.scheduleTime", issues);
  if (scheduleTime && !/^\d{2}:\d{2}$/.test(scheduleTime)) {
    issues.add("review.config.scheduleTime", "review.config.scheduleTime", "scheduleTime must match HH:MM");
  }
  const maxDaily = readIntRange(raw.config, "maxDaily", "review.config", "review.config.maxDaily", 0, MAX_DAILY_BUDGET, issues);
  const maxDailyFilehub = readIntRange(
    raw.config,
    "maxDailyFilehub",
    "review.config",
    "review.config.maxDailyFilehub",
    0,
    MAX_DAILY_FILEHUB_BUDGET,
    issues,
  );
  if (maxDailyFilehub > maxDaily) {
    issues.add("review.config.budget_order", "review.config.maxDailyFilehub", "maxDailyFilehub cannot exceed maxDaily");
  }
  const cooldownDays = readIntRange(raw.config, "cooldownDays", "review.config", "review.config.cooldownDays", 1, 365, issues);
  const deferDays = readIntRange(raw.config, "deferDays", "review.config", "review.config.deferDays", 1, 90, issues);
  const maxScanPages = readIntRange(raw.config, "maxScanPages", "review.config", "review.config.maxScanPages", 1, 100, issues);
  const maxScanRows = readIntRange(raw.config, "maxScanRows", "review.config", "review.config.maxScanRows", 1, 10_000, issues);
  const allowedSources = readStringArray(raw.config, "allowedSources", "review.config", "review.config.allowedSources", issues);
  const allowedProjects = readStringArray(raw.config, "allowedProjects", "review.config", "review.config.allowedProjects", issues);
  const excludedTopics = readStringArray(raw.config, "excludedTopics", "review.config", "review.config.excludedTopics", issues);

  const candRaw = Array.isArray(raw.candidates)
    ? raw.candidates
    : (issues.add("review.candidates.type", "review.candidates", "candidates must be an array"), []);
  const candidates: ReviewCandidate[] = [];
  for (let i = 0; i < candRaw.length; i++) {
    const item = decodeCandidate(candRaw[i], i, issues);
    if (item) candidates.push(item);
  }

  const dailyBudgets: Record<string, DailyBudgetRecord> = {};
  if (!isRecord(raw.dailyBudgets)) {
    issues.add("review.dailyBudgets.type", "review.dailyBudgets", "dailyBudgets must be an object");
  } else {
    for (const [dateKey, rec] of Object.entries(raw.dailyBudgets)) {
      if (!isRecord(rec)) {
        issues.add("review.dailyBudget.type", `review.dailyBudgets.${dateKey}`, "daily budget entry must be an object");
        continue;
      }
      const date = readRequiredString(rec, "date", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.date", issues);
      const total = readIntRange(rec, "total", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.total", 0, MAX_DAILY_BUDGET, issues);
      const memory = readIntRange(rec, "memory", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.memory", 0, MAX_DAILY_BUDGET, issues);
      const filehub = readIntRange(rec, "filehub", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.filehub", 0, MAX_DAILY_FILEHUB_BUDGET, issues);
      const candidateIds = readStringArray(rec, "candidateIds", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.candidateIds", issues);
      const runs = readIntRange(rec, "runs", `review.dailyBudgets.${dateKey}`, "review.dailyBudget.runs", 0, 10_000, issues);
      if (date) dailyBudgets[dateKey] = { date, total, memory, filehub, candidateIds, runs };
    }
  }

  if (!isRecord(raw.scanState)) {
    issues.add("review.scanState.type", "review.scanState", "scanState must be an object");
  }
  const scanStateRaw = isRecord(raw.scanState) ? raw.scanState : {};
  const lastCoverage =
    readEnum(issues, "review.scanState.coverage", "review.scanState.lastCoverage", scanStateRaw.lastCoverage, REVIEW_COVERAGES) ??
    "unknown";
  let cursor: GbrainListCursor | undefined;
  if (scanStateRaw.cursor !== undefined) {
    if (
      !isRecord(scanStateRaw.cursor) ||
      typeof scanStateRaw.cursor.updatedAfter !== "string" ||
      typeof scanStateRaw.cursor.updatedAfterSlug !== "string"
    ) {
      issues.add("review.scanState.cursor", "review.scanState.cursor", "cursor must have updatedAfter and updatedAfterSlug");
    } else {
      cursor = {
        updatedAfter: scanStateRaw.cursor.updatedAfter,
        updatedAfterSlug: scanStateRaw.cursor.updatedAfterSlug,
      };
    }
  }

  const metrics: ReviewSessionMetric[] = [];
  if (!Array.isArray(raw.metrics)) {
    issues.add("review.metrics.type", "review.metrics", "metrics must be an array");
  } else {
    for (let i = 0; i < raw.metrics.length; i++) {
      const m = raw.metrics[i];
      if (!isRecord(m)) {
        issues.add("review.metric.type", `review.metrics[${i}]`, "metric must be an object");
        continue;
      }
      const date = readRequiredString(m, "date", `review.metrics[${i}]`, "review.metric.date", issues);
      const entrypoint = readRequiredString(m, "entrypoint", `review.metrics[${i}]`, "review.metric.entrypoint", issues);
      const coverage =
        readEnum(issues, "review.metric.coverage", `review.metrics[${i}].coverage`, m.coverage, REVIEW_COVERAGES) ?? "unknown";
      if (!date || !entrypoint) continue;
      metrics.push({
        date,
        entrypoint,
        surfaced: Number(m.surfaced ?? 0),
        answered: Number(m.answered ?? 0),
        corrected: Number(m.corrected ?? 0),
        supplemented: Number(m.supplemented ?? 0),
        archived: Number(m.archived ?? 0),
        deferred: Number(m.deferred ?? 0),
        dismissed: Number(m.dismissed ?? 0),
        disputed: Number(m.disputed ?? 0),
        duplicatesRemoved: Number(m.duplicatesRemoved ?? 0),
        recallVerified: Number(m.recallVerified ?? 0),
        recallTotal: Number(m.recallTotal ?? 0),
        ...(typeof m.durationMs === "number" ? { durationMs: m.durationMs } : {}),
        ...(typeof m.estimatedCostUsd === "number" ? { estimatedCostUsd: m.estimatedCostUsd } : {}),
        coverage,
      });
    }
  }

  if (!issues.ok || !updatedAt || enabled === undefined || paused === undefined || !scheduleTime) {
    return failure(issues.issues);
  }

  return success({
    schema_version: 1,
    config: {
      enabled,
      paused,
      scheduleTime,
      ...(typeof raw.config.timezone === "string" ? { timezone: raw.config.timezone } : {}),
      maxDaily,
      maxDailyFilehub,
      cooldownDays,
      deferDays,
      maxScanPages,
      maxScanRows,
      allowedSources,
      allowedProjects,
      excludedTopics,
    },
    candidates,
    dailyBudgets,
    scanState: {
      ...(cursor ? { cursor } : {}),
      ...(typeof scanStateRaw.lastScanAt === "string" ? { lastScanAt: scanStateRaw.lastScanAt } : {}),
      lastCoverage,
      ...(typeof scanStateRaw.nativeSupported === "boolean" ? { nativeSupported: scanStateRaw.nativeSupported } : {}),
    },
    metrics,
    updatedAt,
  });
}
