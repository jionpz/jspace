// core/contracts/filehub-migration.ts — FileHub V9 takeover & relocation journal contract (v1).
import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readEnum,
  readRequiredString,
  readUuid,
  readVersion,
  success,
  type DecodeResult,
} from "./diagnostics.ts";

export const FILEHUB_MIGRATION_KINDS = [
  "register_in_place",
  "relocate_same_owner",
  "relocate_cross_owner",
  "relocate_bundle",
  "enrich_context",
  "register_bundle",
  "declare_support_path",
] as const;
export type FilehubMigrationKind = (typeof FILEHUB_MIGRATION_KINDS)[number];

export const FILEHUB_MIGRATION_STATUSES = [
  "preflight",
  "copied",
  "gbrain_updated",
  "index_updated",
  "references_verified",
  "cleanup_pending",
  "committed",
  "conflict",
  "partial",
  "failed",
] as const;
export type FilehubMigrationStatus = (typeof FILEHUB_MIGRATION_STATUSES)[number];

export interface FilehubMigrationRecordV1 {
  schema_version: 1;
  id: string;
  planId: string;
  itemId: string;
  kind: FilehubMigrationKind;
  status: FilehubMigrationStatus;
  sourceOwner: string;
  targetOwner: string;
  sourceRelPath: string;
  targetRelPath: string;
  sourceSlug: string;
  targetSlug: string;
  sourceSha256: string;
  isBundle: boolean;
  bundleEntry?: string;
  oldManifestRelPath?: string;
  newManifestRelPath?: string;
  policyRevision: number | null;
  expectedPageRevision?: string;
  newPageRevision?: string;
  knownReferences: string[];
  updatedReferences: string[];
  unverifiedBoundaries: string[];
  retainSource: boolean;
  cleanupCompleted: boolean;
  updatedIndexShas?: Record<string, string>;
  backupRef?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const RECORD_FIELDS = [
  "schema_version",
  "id",
  "planId",
  "itemId",
  "kind",
  "status",
  "sourceOwner",
  "targetOwner",
  "sourceRelPath",
  "targetRelPath",
  "sourceSlug",
  "targetSlug",
  "sourceSha256",
  "isBundle",
  "bundleEntry",
  "oldManifestRelPath",
  "newManifestRelPath",
  "policyRevision",
  "expectedPageRevision",
  "newPageRevision",
  "knownReferences",
  "updatedReferences",
  "unverifiedBoundaries",
  "retainSource",
  "cleanupCompleted",
  "updatedIndexShas",
  "backupRef",
  "failureReason",
  "createdAt",
  "updatedAt",
] as const;

function readStringArray(raw: unknown, path: string, code: string, issues: IssueCollector): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) {
    issues.add(code, path, "must be an array of strings");
    return undefined;
  }
  return raw;
}

function readOptionalString(obj: Record<string, unknown>, key: string, prefix: string, issues: IssueCollector): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.trim()) {
    issues.add(`filehub.migration.${key}.invalid`, `${prefix}.${key}`, `${key} must be a non-empty string`);
    return undefined;
  }
  return val;
}

function readOptionalShaMap(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: IssueCollector,
): Record<string, string> | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!isRecord(val)) {
    issues.add(`filehub.migration.${key}.invalid`, `${prefix}.${key}`, `${key} must be an object`);
    return undefined;
  }
  const before = issues.issues.length;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (!k.trim()) {
      issues.add(`filehub.migration.${key}.invalid`, `${prefix}.${key}`, `${key} keys must be non-empty strings`);
      continue;
    }
    if (typeof v !== "string" || !SHA256_RE.test(v)) {
      issues.add(`filehub.migration.${key}.invalid`, `${prefix}.${key}.${k}`, `${key} values must be 64-character sha256 digests`);
      continue;
    }
    out[k] = v;
  }
  return issues.issues.length === before ? out : undefined;
}

export function decodeFilehubMigrationRecord(input: unknown): DecodeResult<FilehubMigrationRecordV1> {
  const issues = new IssueCollector();
  if (!isRecord(input)) {
    issues.add("filehub.migration.root.type", "filehub.migration", "migration record must be an object");
    return failure(issues.issues);
  }
  checkNoUnknownFields(input, RECORD_FIELDS, "filehub.migration", "filehub.migration.unknown-field", issues);
  readVersion(issues, "filehub.migration.version.unsupported", "filehub.migration.schema_version", input.schema_version, [1]);
  readUuid(issues, "filehub.migration.id.invalid", "filehub.migration.id", input.id);

  const planId = readRequiredString(input, "planId", "filehub.migration", "filehub.migration.planId.invalid", issues);
  const itemId = readRequiredString(input, "itemId", "filehub.migration", "filehub.migration.itemId.invalid", issues);
  const kind = readEnum(issues, "filehub.migration.kind.invalid", "filehub.migration.kind", input.kind, FILEHUB_MIGRATION_KINDS);
  const status = readEnum(issues, "filehub.migration.status.invalid", "filehub.migration.status", input.status, FILEHUB_MIGRATION_STATUSES);
  const sourceOwner = readRequiredString(input, "sourceOwner", "filehub.migration", "filehub.migration.sourceOwner.invalid", issues);
  const targetOwner = readRequiredString(input, "targetOwner", "filehub.migration", "filehub.migration.targetOwner.invalid", issues);
  const sourceRelPath = readRequiredString(input, "sourceRelPath", "filehub.migration", "filehub.migration.sourceRelPath.invalid", issues);
  const targetRelPath = readRequiredString(input, "targetRelPath", "filehub.migration", "filehub.migration.targetRelPath.invalid", issues);
  const sourceSlug = readRequiredString(input, "sourceSlug", "filehub.migration", "filehub.migration.sourceSlug.invalid", issues);
  const targetSlug = readRequiredString(input, "targetSlug", "filehub.migration", "filehub.migration.targetSlug.invalid", issues);
  const sourceSha256 = readRequiredString(input, "sourceSha256", "filehub.migration", "filehub.migration.sourceSha256.invalid", issues);
  if (sourceSha256 !== undefined && !SHA256_RE.test(sourceSha256)) {
    issues.add("filehub.migration.sourceSha256.invalid", "filehub.migration.sourceSha256", "sourceSha256 must be a 64-character sha256 hex digest");
  }

  if (typeof input.isBundle !== "boolean") issues.add("filehub.migration.isBundle.invalid", "filehub.migration.isBundle", "isBundle must be a boolean");
  if (typeof input.retainSource !== "boolean") issues.add("filehub.migration.retainSource.invalid", "filehub.migration.retainSource", "retainSource must be a boolean");
  if (typeof input.cleanupCompleted !== "boolean") issues.add("filehub.migration.cleanupCompleted.invalid", "filehub.migration.cleanupCompleted", "cleanupCompleted must be a boolean");

  let policyRevision: number | null | undefined;
  if (input.policyRevision === null) policyRevision = null;
  else if (typeof input.policyRevision === "number" && Number.isSafeInteger(input.policyRevision) && input.policyRevision > 0) {
    policyRevision = input.policyRevision;
  } else {
    issues.add("filehub.migration.policyRevision.invalid", "filehub.migration.policyRevision", "policyRevision must be a positive safe integer or null");
  }

  const bundleEntry = readOptionalString(input, "bundleEntry", "filehub.migration", issues);
  const oldManifestRelPath = readOptionalString(input, "oldManifestRelPath", "filehub.migration", issues);
  const newManifestRelPath = readOptionalString(input, "newManifestRelPath", "filehub.migration", issues);
  const expectedPageRevision = readOptionalString(input, "expectedPageRevision", "filehub.migration", issues);
  const newPageRevision = readOptionalString(input, "newPageRevision", "filehub.migration", issues);
  const updatedIndexShas = readOptionalShaMap(input, "updatedIndexShas", "filehub.migration", issues);
  const backupRef = readOptionalString(input, "backupRef", "filehub.migration", issues);
  const failureReason = readOptionalString(input, "failureReason", "filehub.migration", issues);

  const knownReferences = readStringArray(input.knownReferences, "filehub.migration.knownReferences", "filehub.migration.knownReferences.invalid", issues);
  const updatedReferences = readStringArray(input.updatedReferences, "filehub.migration.updatedReferences", "filehub.migration.updatedReferences.invalid", issues);
  const unverifiedBoundaries = readStringArray(input.unverifiedBoundaries, "filehub.migration.unverifiedBoundaries", "filehub.migration.unverifiedBoundaries.invalid", issues);
  const createdAt = readRequiredString(input, "createdAt", "filehub.migration", "filehub.migration.createdAt.invalid", issues);
  const updatedAt = readRequiredString(input, "updatedAt", "filehub.migration", "filehub.migration.updatedAt.invalid", issues);

  if (
    !issues.ok ||
    planId === undefined || itemId === undefined || kind === undefined || status === undefined ||
    sourceOwner === undefined || targetOwner === undefined || sourceRelPath === undefined || targetRelPath === undefined ||
    sourceSlug === undefined || targetSlug === undefined || sourceSha256 === undefined ||
    policyRevision === undefined || knownReferences === undefined || updatedReferences === undefined ||
    unverifiedBoundaries === undefined || createdAt === undefined || updatedAt === undefined ||
    typeof input.isBundle !== "boolean" || typeof input.retainSource !== "boolean" || typeof input.cleanupCompleted !== "boolean"
  ) {
    return failure(issues.issues);
  }

  return success({
    schema_version: 1,
    id: input.id as string,
    planId,
    itemId,
    kind,
    status,
    sourceOwner,
    targetOwner,
    sourceRelPath,
    targetRelPath,
    sourceSlug,
    targetSlug,
    sourceSha256,
    isBundle: input.isBundle,
    ...(bundleEntry !== undefined ? { bundleEntry } : {}),
    ...(oldManifestRelPath !== undefined ? { oldManifestRelPath } : {}),
    ...(newManifestRelPath !== undefined ? { newManifestRelPath } : {}),
    policyRevision,
    ...(expectedPageRevision !== undefined ? { expectedPageRevision } : {}),
    ...(newPageRevision !== undefined ? { newPageRevision } : {}),
    knownReferences,
    updatedReferences,
    unverifiedBoundaries,
    retainSource: input.retainSource,
    cleanupCompleted: input.cleanupCompleted,
    ...(updatedIndexShas !== undefined ? { updatedIndexShas } : {}),
    ...(backupRef !== undefined ? { backupRef } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    createdAt,
    updatedAt,
  });
}
