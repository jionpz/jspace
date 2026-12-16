// core/contracts/filehub-plan.ts — read-only FileHub V9 governance plan contract (v1).
import { createHash } from "node:crypto";
import {
  ASSET_VERSION_STATUSES,
  isIsoDate,
  validateAssetEvidenceStatus,
  validateProducedAt,
  validateSupersedesSlug,
  type AssetBusinessContext,
} from "./asset-context.ts";
import {
  CHECK_STATUSES,
  type CheckCoverage,
  type CheckStatus,
  type CoverageState,
} from "./check.ts";
import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readEnum,
  readRequiredString,
  readVersion,
  success,
  type DecodeResult,
} from "./diagnostics.ts";

export const FILEHUB_PLAN_ACTIONS = [
  "register_unindexed",
  "relocate_concept",
  "merge_synonym_dir",
  "repair_reference",
  "dedupe_reference",
  "review_empty_dir",
  "review_structure",
  "enrich_context",
  "relocate_asset",
  "register_bundle",
  "declare_support_path",
  "declare_exception",
] as const;
export type FilehubPlanActionKind = (typeof FILEHUB_PLAN_ACTIONS)[number];

export const FILEHUB_PLAN_CONFIDENCES = ["deterministic", "candidate"] as const;
export type FilehubPlanConfidence = (typeof FILEHUB_PLAN_CONFIDENCES)[number];

export const FILEHUB_PLAN_RISKS = ["low", "medium", "high"] as const;
export type FilehubPlanRisk = (typeof FILEHUB_PLAN_RISKS)[number];

export interface FilehubPlanPreconditions {
  policyRevision: number | null;
  sourceSha256?: string;
  indexPath?: string;
  indexSha256?: string;
  pageRevision?: string;
  expectedMemberHashes?: Record<string, string>;
}

export interface FilehubPlanItem {
  id: string;
  action: FilehubPlanActionKind;
  owner: string;
  findingCode: string;
  confidence: FilehubPlanConfidence;
  risk: FilehubPlanRisk;
  sourcePath: string;
  targetPath?: string;
  targetOwner?: string;
  slug?: string;
  conceptId?: string;
  bundleEntry?: string;
  supportPath?: string;
  exceptionReason?: string;
  context?: AssetBusinessContext;
  evidence: string[];
  preconditions: FilehubPlanPreconditions;
  knownReferences: string[];
  unverifiedBoundaries: string[];
}

export interface FilehubTopLevelDirEntry {
  path: string;
  kind: "empty" | "non_empty" | "excluded_sensitive" | "excluded_policy" | "symlink";
  coverage: CoverageState;
  reason?: string;
}

export interface FilehubExcludedEntry {
  path: string;
  coverage: "excluded";
  kind: "sensitive" | "policy_excluded" | "restricted" | "out_of_scope_symlink";
  reason: string;
}

export interface FilehubInventorySummary {
  registered_current_assets: number;
  owner_unindexed_files: number;
  owner_root_unindexed_files: number;
  top_level_loose_files: string[];
  top_level_nonstandard_dirs: FilehubTopLevelDirEntry[];
  archive_files: number;
  verified_bundles: number;
  support_paths_declared: number;
  support_path_files: number;
  unreadable_paths: string[];
  truncated: boolean;
  excluded_paths: FilehubExcludedEntry[];
}

export interface FilehubPlanCoverage {
  files: CheckCoverage & {
    scanned_objects: number;
    asset_files: number;
    indexes: number;
    verified_bundles: number;
    truncated?: boolean;
    archive_files?: number;
    excluded?: FilehubExcludedEntry[];
    inventory?: FilehubInventorySummary;
  };
  registry: CheckCoverage;
  memory: CheckCoverage & {
    scanned_rows: number;
    active_asset_pages: number;
    nextCursor?: { updatedAfter: string; updatedAfterSlug: string };
  };
  domains?: {
    projects: CoverageState;
    areas: CoverageState;
    resources: CoverageState;
    archive: CoverageState;
    inbox: CoverageState;
    excluded?: CoverageState;
  };
}

export interface FilehubPlanAuthorization {
  planDigest: string;
  allowedOwners: string[];
  allowedPaths: string[];
  allowedActions: FilehubPlanActionKind[];
  allowCleanupSource: boolean;
  allowCrossVisibility: boolean;
  allowPolicyMutation: boolean;
  policyRevision: number | null;
  approvedBy?: string;
  approvedAt?: string;
}

export interface FilehubGovernancePlanV1 {
  schema_version: 1;
  /** A historical preview is not, by itself, batch authorization. */
  kind?: "backfill" | "bounded_backfill";
  planId: string;
  generatedAt: string;
  scope: string;
  policyRevision: number | null;
  status: CheckStatus;
  coverage: FilehubPlanCoverage;
  items: FilehubPlanItem[];
  authorization?: FilehubPlanAuthorization;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const PLAN_FIELDS = [
  "schema_version", "planId", "generatedAt", "scope", "policyRevision",
  "status", "coverage", "items", "authorization", "kind",
] as const;
const ITEM_FIELDS = [
  "id", "action", "owner", "findingCode", "confidence", "risk",
  "sourcePath", "targetPath", "targetOwner", "slug", "conceptId",
  "bundleEntry", "supportPath", "exceptionReason", "context", "evidence",
  "preconditions", "knownReferences", "unverifiedBoundaries",
] as const;
const PRECONDITION_FIELDS = [
  "policyRevision", "sourceSha256", "indexPath", "indexSha256", "pageRevision", "expectedMemberHashes",
] as const;
const CONTEXT_FIELDS = [
  "title", "purpose", "workstream", "conceptId", "producedAt", "ingestedAt",
  "evidenceSource", "evidenceStatus", "docRef", "supersedes", "versionStatus",
] as const;
const AUTH_FIELDS = [
  "planDigest", "allowedOwners", "allowedPaths", "allowedActions",
  "allowCleanupSource", "allowCrossVisibility", "allowPolicyMutation",
  "policyRevision", "approvedBy", "approvedAt",
] as const;

function readStringArray(raw: unknown, path: string, code: string, issues: IssueCollector): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    issues.add(code, path, "must be an array of strings");
    return undefined;
  }
  return raw;
}

function readOptionalSha256(obj: Record<string, unknown>, key: string, prefix: string, issues: IssueCollector): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !SHA256_RE.test(val)) {
    issues.add("filehub.plan.sha256.invalid", `${prefix}.${key}`, "must be a 64-character lowercase sha256 hex digest");
    return undefined;
  }
  return val;
}

function readNullableRevision(val: unknown, path: string, issues: IssueCollector): number | null | undefined {
  if (val === null) return null;
  if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) return val;
  issues.add("filehub.plan.revision.invalid", path, "policyRevision must be a positive safe integer or null");
  return undefined;
}

function readOptionalNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  code: string,
  issues: IssueCollector,
): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.trim()) {
    issues.add(code, `${prefix}.${key}`, `${key} must be a non-empty string`);
    return undefined;
  }
  return val;
}

function decodePlanContext(raw: unknown, path: string, issues: IssueCollector): AssetBusinessContext | undefined {
  if (!isRecord(raw)) {
    issues.add("filehub.plan.item.context.type", path, "context must be an object");
    return undefined;
  }
  const before = issues.issues.length;
  checkNoUnknownFields(raw, CONTEXT_FIELDS, path, "filehub.plan.item.context.unknown-field", issues);

  const out: AssetBusinessContext = {};
  for (const key of ["title", "purpose", "workstream", "conceptId", "evidenceSource", "docRef"] as const) {
    const val = readOptionalNonEmptyString(raw, key, path, `filehub.plan.item.context.${key}.invalid`, issues);
    if (val !== undefined) out[key] = val;
  }

  const producedAt = readOptionalNonEmptyString(raw, "producedAt", path, "filehub.plan.item.context.producedAt.invalid", issues);
  if (producedAt !== undefined) {
    const err = validateProducedAt(producedAt);
    if (err) issues.add("filehub.plan.item.context.producedAt.invalid", `${path}.producedAt`, err);
    else out.producedAt = producedAt.trim();
  }

  const ingestedAt = readOptionalNonEmptyString(raw, "ingestedAt", path, "filehub.plan.item.context.ingestedAt.invalid", issues);
  if (ingestedAt !== undefined) {
    if (!isIsoDate(ingestedAt)) {
      issues.add("filehub.plan.item.context.ingestedAt.invalid", `${path}.ingestedAt`, "expected YYYY-MM-DD calendar date");
    } else {
      out.ingestedAt = ingestedAt.trim();
    }
  }

  const evidenceStatus = readOptionalNonEmptyString(raw, "evidenceStatus", path, "filehub.plan.item.context.evidenceStatus.invalid", issues);
  if (evidenceStatus !== undefined) {
    const err = validateAssetEvidenceStatus(evidenceStatus);
    if (err) issues.add("filehub.plan.item.context.evidenceStatus.invalid", `${path}.evidenceStatus`, err);
    else out.evidenceStatus = evidenceStatus.trim() as AssetBusinessContext["evidenceStatus"];
  }

  const supersedes = readOptionalNonEmptyString(raw, "supersedes", path, "filehub.plan.item.context.supersedes.invalid", issues);
  if (supersedes !== undefined) {
    const err = validateSupersedesSlug(supersedes);
    if (err) issues.add("filehub.plan.item.context.supersedes.invalid", `${path}.supersedes`, err);
    else out.supersedes = supersedes.trim();
  }

  if (raw.versionStatus !== undefined) {
    const vs = readEnum(
      issues,
      "filehub.plan.item.context.versionStatus.invalid",
      `${path}.versionStatus`,
      raw.versionStatus,
      ASSET_VERSION_STATUSES,
    );
    if (vs !== undefined) out.versionStatus = vs;
  }

  return issues.issues.length === before ? out : undefined;
}

function decodeExpectedMemberHashes(
  raw: unknown,
  path: string,
  issues: IssueCollector,
): Record<string, string> | undefined {
  if (!isRecord(raw)) {
    issues.add("filehub.plan.item.preconditions.members.type", path, "expectedMemberHashes must be an object");
    return undefined;
  }
  const before = issues.issues.length;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k.includes("\\") || k.startsWith("/") || k.split("/").some((part) => part === "" || part === "." || part === "..")) {
      issues.add("filehub.plan.item.preconditions.members.path", `${path}.${k}`, "member key must be a portable relative path without .. or backslashes");
      continue;
    }
    if (typeof v !== "string" || !SHA256_RE.test(v)) {
      issues.add("filehub.plan.sha256.invalid", `${path}.${k}`, "member hash must be a 64-character lowercase sha256 hex digest");
      continue;
    }
    out[k] = v;
  }
  return issues.issues.length === before ? out : undefined;
}

function decodeAuthorization(raw: unknown, issues: IssueCollector): FilehubPlanAuthorization | undefined {
  const path = "filehub.plan.authorization";
  if (!isRecord(raw)) {
    issues.add("filehub.plan.authorization.type", path, "authorization must be an object");
    return undefined;
  }
  const before = issues.issues.length;
  checkNoUnknownFields(raw, AUTH_FIELDS, path, "filehub.plan.authorization.unknown-field", issues);

  const planDigest = readRequiredString(raw, "planDigest", path, "filehub.plan.authorization.digest.invalid", issues);
  if (planDigest !== undefined && !SHA256_RE.test(planDigest)) {
    issues.add("filehub.plan.authorization.digest.invalid", `${path}.planDigest`, "planDigest must be a 64-character lowercase sha256 hex digest");
  }
  const allowedOwners = readStringArray(raw.allowedOwners, `${path}.allowedOwners`, "filehub.plan.authorization.owners.invalid", issues);
  if (allowedOwners && allowedOwners.some((o) => !o.trim())) {
    issues.add("filehub.plan.authorization.owners.invalid", `${path}.allowedOwners`, "allowedOwners entries must be non-empty strings");
  }
  const allowedPaths = readStringArray(raw.allowedPaths, `${path}.allowedPaths`, "filehub.plan.authorization.paths.invalid", issues);
  if (allowedPaths && allowedPaths.some((p) => !p.trim())) {
    issues.add("filehub.plan.authorization.paths.invalid", `${path}.allowedPaths`, "allowedPaths entries must be non-empty strings");
  }
  let allowedActions: FilehubPlanActionKind[] | undefined;
  if (!Array.isArray(raw.allowedActions)) {
    issues.add("filehub.plan.authorization.actions.invalid", `${path}.allowedActions`, "allowedActions must be an array");
  } else {
    allowedActions = [];
    raw.allowedActions.forEach((a, idx) => {
      const parsed = readEnum(issues, "filehub.plan.authorization.actions.invalid", `${path}.allowedActions[${idx}]`, a, FILEHUB_PLAN_ACTIONS);
      if (parsed) allowedActions!.push(parsed);
    });
  }
  for (const flag of ["allowCleanupSource", "allowCrossVisibility", "allowPolicyMutation"] as const) {
    if (typeof raw[flag] !== "boolean") {
      issues.add(`filehub.plan.authorization.${flag}.invalid`, `${path}.${flag}`, `${flag} must be a boolean`);
    }
  }
  const policyRevision = readNullableRevision(raw.policyRevision, `${path}.policyRevision`, issues);
  const approvedBy = readOptionalNonEmptyString(raw, "approvedBy", path, "filehub.plan.authorization.approvedBy.invalid", issues);
  const approvedAt = readOptionalNonEmptyString(raw, "approvedAt", path, "filehub.plan.authorization.approvedAt.invalid", issues);

  if (
    issues.issues.length === before &&
    planDigest !== undefined &&
    allowedOwners !== undefined &&
    allowedPaths !== undefined &&
    allowedActions !== undefined &&
    policyRevision !== undefined &&
    typeof raw.allowCleanupSource === "boolean" &&
    typeof raw.allowCrossVisibility === "boolean" &&
    typeof raw.allowPolicyMutation === "boolean"
  ) {
    return {
      planDigest,
      allowedOwners,
      allowedPaths,
      allowedActions,
      allowCleanupSource: raw.allowCleanupSource,
      allowCrossVisibility: raw.allowCrossVisibility,
      allowPolicyMutation: raw.allowPolicyMutation,
      policyRevision,
      ...(approvedBy !== undefined ? { approvedBy } : {}),
      ...(approvedAt !== undefined ? { approvedAt } : {}),
    };
  }
  return undefined;
}

function decodePlanItem(raw: unknown, index: number, issues: IssueCollector): FilehubPlanItem | undefined {
  const path = `filehub.plan.items[${index}]`;
  if (!isRecord(raw)) {
    issues.add("filehub.plan.item.type", path, "plan item must be an object");
    return undefined;
  }
  const before = issues.issues.length;
  checkNoUnknownFields(raw, ITEM_FIELDS, path, "filehub.plan.item.unknown-field", issues);

  const id = readRequiredString(raw, "id", path, "filehub.plan.item.id.invalid", issues);
  const action = readEnum(issues, "filehub.plan.item.action.invalid", `${path}.action`, raw.action, FILEHUB_PLAN_ACTIONS);
  const owner = readRequiredString(raw, "owner", path, "filehub.plan.item.owner.invalid", issues);
  const findingCode = readRequiredString(raw, "findingCode", path, "filehub.plan.item.finding.invalid", issues);
  const confidence = readEnum(issues, "filehub.plan.item.confidence.invalid", `${path}.confidence`, raw.confidence, FILEHUB_PLAN_CONFIDENCES);
  const risk = readEnum(issues, "filehub.plan.item.risk.invalid", `${path}.risk`, raw.risk, FILEHUB_PLAN_RISKS);
  const sourcePath = readRequiredString(raw, "sourcePath", path, "filehub.plan.item.sourcePath.invalid", issues);

  const targetPath = readOptionalNonEmptyString(raw, "targetPath", path, "filehub.plan.item.targetPath.invalid", issues);
  const targetOwner = readOptionalNonEmptyString(raw, "targetOwner", path, "filehub.plan.item.targetOwner.invalid", issues);
  const slug = readOptionalNonEmptyString(raw, "slug", path, "filehub.plan.item.slug.invalid", issues);
  const conceptId = readOptionalNonEmptyString(raw, "conceptId", path, "filehub.plan.item.conceptId.invalid", issues);
  const bundleEntry = readOptionalNonEmptyString(raw, "bundleEntry", path, "filehub.plan.item.bundleEntry.invalid", issues);
  const supportPath = readOptionalNonEmptyString(raw, "supportPath", path, "filehub.plan.item.supportPath.invalid", issues);
  const exceptionReason = readOptionalNonEmptyString(raw, "exceptionReason", path, "filehub.plan.item.exceptionReason.invalid", issues);
  const context = raw.context !== undefined ? decodePlanContext(raw.context, `${path}.context`, issues) : undefined;

  const evidence = readStringArray(raw.evidence, `${path}.evidence`, "filehub.plan.item.evidence.invalid", issues);
  const knownReferences = readStringArray(raw.knownReferences, `${path}.knownReferences`, "filehub.plan.item.references.invalid", issues);
  const unverifiedBoundaries = readStringArray(raw.unverifiedBoundaries, `${path}.unverifiedBoundaries`, "filehub.plan.item.boundaries.invalid", issues);

  let preconditions: FilehubPlanPreconditions | undefined;
  if (!isRecord(raw.preconditions)) {
    issues.add("filehub.plan.item.preconditions.type", `${path}.preconditions`, "preconditions must be an object");
  } else {
    const pPath = `${path}.preconditions`;
    checkNoUnknownFields(raw.preconditions, PRECONDITION_FIELDS, pPath, "filehub.plan.item.preconditions.unknown-field", issues);
    const pRev = readNullableRevision(raw.preconditions.policyRevision, `${pPath}.policyRevision`, issues);
    const sourceSha256 = readOptionalSha256(raw.preconditions, "sourceSha256", pPath, issues);
    const indexSha256 = readOptionalSha256(raw.preconditions, "indexSha256", pPath, issues);
    const indexPath = readOptionalNonEmptyString(raw.preconditions, "indexPath", pPath, "filehub.plan.item.preconditions.indexPath.invalid", issues);
    const pageRevision = readOptionalNonEmptyString(raw.preconditions, "pageRevision", pPath, "filehub.plan.item.preconditions.pageRevision.invalid", issues);
    const expectedMemberHashes =
      raw.preconditions.expectedMemberHashes !== undefined
        ? decodeExpectedMemberHashes(raw.preconditions.expectedMemberHashes, `${pPath}.expectedMemberHashes`, issues)
        : undefined;
    if (pRev !== undefined) {
      preconditions = {
        policyRevision: pRev,
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        ...(indexPath !== undefined ? { indexPath } : {}),
        ...(indexSha256 !== undefined ? { indexSha256 } : {}),
        ...(pageRevision !== undefined ? { pageRevision } : {}),
        ...(expectedMemberHashes !== undefined ? { expectedMemberHashes } : {}),
      };
    }
  }

  if (
    issues.issues.length === before &&
    id !== undefined && action !== undefined && owner !== undefined && findingCode !== undefined &&
    confidence !== undefined && risk !== undefined && sourcePath !== undefined &&
    evidence !== undefined && preconditions !== undefined && knownReferences !== undefined && unverifiedBoundaries !== undefined
  ) {
    return {
      id, action, owner, findingCode, confidence, risk, sourcePath,
      ...(targetPath !== undefined ? { targetPath } : {}),
      ...(targetOwner !== undefined ? { targetOwner } : {}),
      ...(slug !== undefined ? { slug } : {}),
      ...(conceptId !== undefined ? { conceptId } : {}),
      ...(bundleEntry !== undefined ? { bundleEntry } : {}),
      ...(supportPath !== undefined ? { supportPath } : {}),
      ...(exceptionReason !== undefined ? { exceptionReason } : {}),
      ...(context !== undefined ? { context } : {}),
      evidence, preconditions, knownReferences, unverifiedBoundaries,
    };
  }
  return undefined;
}

export function decodeFilehubGovernancePlan(input: unknown): DecodeResult<FilehubGovernancePlanV1> {
  const issues = new IssueCollector();
  if (!isRecord(input)) {
    issues.add("filehub.plan.root.type", "filehub.plan", "plan must be an object");
    return failure(issues.issues);
  }
  checkNoUnknownFields(input, PLAN_FIELDS, "filehub.plan", "filehub.plan.unknown-field", issues);
  readVersion(issues, "filehub.plan.version.unsupported", "filehub.plan.schema_version", input.schema_version, [1]);
  const planId = readRequiredString(input, "planId", "filehub.plan", "filehub.plan.id.invalid", issues);
  const generatedAt = readRequiredString(input, "generatedAt", "filehub.plan", "filehub.plan.generatedAt.invalid", issues);
  const scope = readRequiredString(input, "scope", "filehub.plan", "filehub.plan.scope.invalid", issues);
  const policyRevision = readNullableRevision(input.policyRevision, "filehub.plan.policyRevision", issues);
  const status = readEnum(issues, "filehub.plan.status.invalid", "filehub.plan.status", input.status, CHECK_STATUSES);
  const kind = input.kind === undefined
    ? undefined
    : readEnum(issues, "filehub.plan.kind.invalid", "filehub.plan.kind", input.kind, ["backfill", "bounded_backfill"] as const);

  if (!isRecord(input.coverage) || !isRecord(input.coverage.files) || !isRecord(input.coverage.registry) || !isRecord(input.coverage.memory)) {
    issues.add("filehub.plan.coverage.invalid", "filehub.plan.coverage", "coverage must contain files, registry, and memory objects");
  }

  const items: FilehubPlanItem[] = [];
  if (!Array.isArray(input.items)) {
    issues.add("filehub.plan.items.type", "filehub.plan.items", "items must be an array");
  } else {
    input.items.forEach((raw, idx) => {
      const item = decodePlanItem(raw, idx, issues);
      if (item) items.push(item);
    });
  }

  const authorization = input.authorization !== undefined ? decodeAuthorization(input.authorization, issues) : undefined;

  if (!issues.ok || planId === undefined || generatedAt === undefined || scope === undefined || policyRevision === undefined || status === undefined) {
    return failure(issues.issues);
  }
  return success({
    schema_version: 1,
    ...(kind !== undefined ? { kind } : {}),
    planId,
    generatedAt,
    scope,
    policyRevision,
    status,
    coverage: input.coverage as unknown as FilehubPlanCoverage,
    items,
    ...(authorization !== undefined ? { authorization } : {}),
  });
}

function normRelScope(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
}

function inferOwnerFromPath(relPath: string): string | undefined {
  const parts = normRelScope(relPath).split("/").filter(Boolean);
  if (parts[0] === "archive") return "archive";
  if (parts.length >= 2 && parts[1]) {
    if (parts[0] === "projects") return `project:${parts[1]}`;
    if (parts[0] === "areas") return `area:${parts[1]}`;
    if (parts[0] === "resources") return `resource:${parts[1]}`;
  }
  return undefined;
}

function pathMatchesAllowed(relPath: string, allowedPaths: readonly string[]): boolean {
  const norm = normRelScope(relPath);
  if (!norm) return false;
  return allowedPaths.some((raw) => {
    const prefix = normRelScope(raw);
    if (!prefix) return false;
    return norm === prefix || norm.startsWith(`${prefix}/`);
  });
}

/** Deterministic SHA-256 over immutable plan content and its one-time authorization boundary. */
export function computeFilehubPlanDigest(
  plan: Pick<FilehubGovernancePlanV1, "planId" | "scope" | "policyRevision" | "items" | "kind">,
  authScope: Omit<FilehubPlanAuthorization, "planDigest" | "approvedBy" | "approvedAt">,
): string {
  const canonical = JSON.stringify({
    ...(plan.kind !== undefined ? { kind: plan.kind } : {}),
    planId: plan.planId,
    scope: plan.scope,
    policyRevision: plan.policyRevision,
    items: plan.items,
    authorization: {
      allowedOwners: [...authScope.allowedOwners].sort(),
      allowedPaths: [...authScope.allowedPaths].map(normRelScope).sort(),
      allowedActions: [...authScope.allowedActions].sort(),
      allowCleanupSource: authScope.allowCleanupSource,
      allowCrossVisibility: authScope.allowCrossVisibility,
      allowPolicyMutation: authScope.allowPolicyMutation,
      policyRevision: authScope.policyRevision,
    },
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Build a tamper-evident scoped authorization block for an immutable governance plan. */
export function createFilehubPlanAuthorization(
  plan: Pick<FilehubGovernancePlanV1, "planId" | "scope" | "policyRevision" | "items" | "kind">,
  spec: Omit<FilehubPlanAuthorization, "planDigest" | "policyRevision"> & { policyRevision?: number | null },
): FilehubPlanAuthorization {
  const authScope: Omit<FilehubPlanAuthorization, "planDigest" | "approvedBy" | "approvedAt"> = {
    allowedOwners: [...spec.allowedOwners],
    allowedPaths: [...spec.allowedPaths],
    allowedActions: [...spec.allowedActions],
    allowCleanupSource: spec.allowCleanupSource,
    allowCrossVisibility: spec.allowCrossVisibility,
    allowPolicyMutation: spec.allowPolicyMutation,
    policyRevision: spec.policyRevision !== undefined ? spec.policyRevision : plan.policyRevision,
  };
  return {
    ...authScope,
    planDigest: computeFilehubPlanDigest(plan, authScope),
    ...(spec.approvedBy !== undefined ? { approvedBy: spec.approvedBy } : {}),
    ...(spec.approvedAt !== undefined ? { approvedAt: spec.approvedAt } : {}),
  };
}

/** Enforce scoped one-time authorization for a single plan item during apply.
 *  Plans without an explicit authorization block preserve v1 legacy compatibility. */
export function validateItemAgainstPlanAuthorization(
  plan: FilehubGovernancePlanV1,
  item: FilehubPlanItem,
  execOpts: { cleanupSource?: boolean; allowCrossVisibility?: boolean; targetOwner?: string } = {},
): string | null {
  const auth = plan.authorization;
  if (!auth) return null;
  if (auth.policyRevision !== plan.policyRevision) {
    return `plan authorization policyRevision (${auth.policyRevision ?? "none"}) does not match plan (${plan.policyRevision ?? "none"})`;
  }
  const expectedDigest = computeFilehubPlanDigest(plan, {
    allowedOwners: auth.allowedOwners,
    allowedPaths: auth.allowedPaths,
    allowedActions: auth.allowedActions,
    allowCleanupSource: auth.allowCleanupSource,
    allowCrossVisibility: auth.allowCrossVisibility,
    allowPolicyMutation: auth.allowPolicyMutation,
    policyRevision: auth.policyRevision,
  });
  if (expectedDigest !== auth.planDigest) {
    return "plan authorization digest mismatch (plan or authorization scope modified after approval)";
  }
  if (!auth.allowedActions.includes(item.action)) {
    return `plan authorization does not permit action '${item.action}'`;
  }
  if (!auth.allowedOwners.includes(item.owner)) {
    return `plan authorization does not permit owner '${item.owner}'`;
  }
  const effectiveTargetOwner =
    execOpts.targetOwner ?? item.targetOwner ?? (item.targetPath ? inferOwnerFromPath(item.targetPath) : undefined);
  if (effectiveTargetOwner && effectiveTargetOwner !== item.owner && effectiveTargetOwner !== "archive") {
    if (!auth.allowedOwners.includes(effectiveTargetOwner)) {
      return `plan authorization does not permit target owner '${effectiveTargetOwner}'`;
    }
  }
  if (!pathMatchesAllowed(item.sourcePath, auth.allowedPaths)) {
    return `plan authorization does not permit source path '${item.sourcePath}'`;
  }
  if (item.targetPath && !pathMatchesAllowed(item.targetPath, auth.allowedPaths)) {
    return `plan authorization does not permit target path '${item.targetPath}'`;
  }
  if (execOpts.cleanupSource === true && !auth.allowCleanupSource) {
    return "plan authorization does not permit --cleanup-source";
  }
  if (execOpts.allowCrossVisibility === true && !auth.allowCrossVisibility) {
    return "plan authorization does not permit cross-visibility relocation";
  }
  if (item.action === "declare_exception" && !auth.allowPolicyMutation) {
    return "plan authorization does not permit policy mutations";
  }
  return null;
}
