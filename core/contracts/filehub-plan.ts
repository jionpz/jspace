// core/contracts/filehub-plan.ts — read-only FileHub V9 governance plan contract (v1).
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
  slug?: string;
  conceptId?: string;
  evidence: string[];
  preconditions: FilehubPlanPreconditions;
  knownReferences: string[];
  unverifiedBoundaries: string[];
}

export interface FilehubPlanCoverage {
  files: CheckCoverage & {
    scanned_objects: number;
    asset_files: number;
    indexes: number;
    verified_bundles: number;
    truncated?: boolean;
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
  };
}

export interface FilehubGovernancePlanV1 {
  schema_version: 1;
  planId: string;
  generatedAt: string;
  scope: string;
  policyRevision: number | null;
  status: CheckStatus;
  coverage: FilehubPlanCoverage;
  items: FilehubPlanItem[];
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const PLAN_FIELDS = ["schema_version", "planId", "generatedAt", "scope", "policyRevision", "status", "coverage", "items"] as const;
const ITEM_FIELDS = [
  "id", "action", "owner", "findingCode", "confidence", "risk",
  "sourcePath", "targetPath", "slug", "conceptId", "evidence",
  "preconditions", "knownReferences", "unverifiedBoundaries",
] as const;
const PRECONDITION_FIELDS = ["policyRevision", "sourceSha256", "indexPath", "indexSha256", "pageRevision"] as const;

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

  let targetPath: string | undefined;
  if (raw.targetPath !== undefined) {
    if (typeof raw.targetPath !== "string" || !raw.targetPath.trim()) issues.add("filehub.plan.item.targetPath.invalid", `${path}.targetPath`, "targetPath must be a non-empty string");
    else targetPath = raw.targetPath;
  }
  let slug: string | undefined;
  if (raw.slug !== undefined) {
    if (typeof raw.slug !== "string" || !raw.slug.trim()) issues.add("filehub.plan.item.slug.invalid", `${path}.slug`, "slug must be a non-empty string");
    else slug = raw.slug;
  }
  let conceptId: string | undefined;
  if (raw.conceptId !== undefined) {
    if (typeof raw.conceptId !== "string" || !raw.conceptId.trim()) issues.add("filehub.plan.item.conceptId.invalid", `${path}.conceptId`, "conceptId must be a non-empty string");
    else conceptId = raw.conceptId;
  }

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
    let indexPath: string | undefined;
    if (raw.preconditions.indexPath !== undefined) {
      if (typeof raw.preconditions.indexPath !== "string" || !raw.preconditions.indexPath.trim()) {
        issues.add("filehub.plan.item.preconditions.indexPath.invalid", `${pPath}.indexPath`, "indexPath must be a non-empty string");
      } else indexPath = raw.preconditions.indexPath;
    }
    let pageRevision: string | undefined;
    if (raw.preconditions.pageRevision !== undefined) {
      if (typeof raw.preconditions.pageRevision !== "string" || !raw.preconditions.pageRevision.trim()) {
        issues.add("filehub.plan.item.preconditions.pageRevision.invalid", `${pPath}.pageRevision`, "pageRevision must be a non-empty string");
      } else pageRevision = raw.preconditions.pageRevision;
    }
    if (pRev !== undefined) {
      preconditions = {
        policyRevision: pRev,
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        ...(indexPath !== undefined ? { indexPath } : {}),
        ...(indexSha256 !== undefined ? { indexSha256 } : {}),
        ...(pageRevision !== undefined ? { pageRevision } : {}),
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
      ...(slug !== undefined ? { slug } : {}),
      ...(conceptId !== undefined ? { conceptId } : {}),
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

  if (!issues.ok || planId === undefined || generatedAt === undefined || scope === undefined || policyRevision === undefined || status === undefined) {
    return failure(issues.issues);
  }
  return success({
    schema_version: 1,
    planId,
    generatedAt,
    scope,
    policyRevision,
    status,
    coverage: input.coverage as unknown as FilehubPlanCoverage,
    items,
  });
}
