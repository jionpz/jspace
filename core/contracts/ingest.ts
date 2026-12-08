// core/contracts/ingest.ts — durable asset-ingest journal contract (v2 single-file & v3 bundle).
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
import { isAbsolutePath, portabilityIssues } from "./paths.ts";

export const INGEST_OWNER_KINDS = ["project", "area", "resource"] as const;
export type IngestOwnerKind = (typeof INGEST_OWNER_KINDS)[number];
export const INGEST_STATUSES = ["staged", "gbrain", "index", "committed", "failed"] as const;
export type IngestStatus = (typeof INGEST_STATUSES)[number];
export const INGEST_STEPS = ["staged", "gbrain", "index", "committed"] as const;
export type IngestStep = (typeof INGEST_STEPS)[number];
export const INGEST_BUNDLE_STATUSES = ["copying", "staged", "gbrain", "index", "committed", "failed"] as const;
export type IngestBundleStatus = (typeof INGEST_BUNDLE_STATUSES)[number];
export const INGEST_BUNDLE_STEPS = ["copying", "staged", "gbrain", "index", "committed"] as const;
export type IngestBundleStep = (typeof INGEST_BUNDLE_STEPS)[number];

const SHA256_RE = /^[0-9a-f]{64}$/;
const V2_FIELDS = [
  "schema_version", "id", "source", "target", "relPath", "ownerKind", "ownerId", "slug",
  "indexPath", "indexEntry", "sourceHash", "targetHash", "status", "failedStep",
  "failureReason", "gbrainRequestId", "gbrainEvidence", "indexEvidence", "createdAt", "updatedAt",
] as const;
const V3_FIELDS = [
  ...V2_FIELDS, "kind", "sourcePolicy", "manifestRelPath", "manifestSha256", "aggregateSha256", "operation",
] as const;

export interface IngestGbrainEvidence {
  verifiedAt: string;
  revision: string;
  contentHash: string;
  slug: string;
  ownerKind: IngestOwnerKind;
  ownerId: string;
  relPath: string;
  tags: string[];
  sourceSha256?: string;
}

export interface IngestIndexEvidence {
  verifiedAt: string;
  path: string;
  contentHash: string;
  line: string;
}

export interface IngestBundleOperation { token: string; pid: number; }

export interface IngestBundleGbrainEvidence extends IngestGbrainEvidence {
  assetKind: "bundle";
  bundleRoot: string;
  bundleManifest: string;
  bundleSha256: string;
  bundleManifestSha256: string;
}

export interface IngestBundleJournalV3 {
  schema_version: 3;
  kind: "bundle";
  id: string;
  source: string;
  target: string;
  relPath: string;
  ownerKind: IngestOwnerKind;
  ownerId: string;
  slug: string;
  indexPath: string;
  indexEntry: string;
  sourcePolicy: "retain";
  manifestRelPath: string;
  manifestSha256: string;
  aggregateSha256: string;
  sourceHash: string;
  targetHash?: string;
  status: IngestBundleStatus;
  operation?: IngestBundleOperation;
  failedStep?: IngestBundleStep;
  failureReason?: string;
  gbrainRequestId?: string;
  gbrainEvidence?: IngestBundleGbrainEvidence;
  indexEvidence?: IngestIndexEvidence;
  createdAt: string;
  updatedAt: string;
}

export interface IngestJournalV2 {
  schema_version: 2;
  id: string;
  source: string;
  target: string;
  relPath: string;
  ownerKind: IngestOwnerKind;
  ownerId: string;
  slug: string;
  indexPath: string;
  indexEntry: string;
  sourceHash: string;
  targetHash: string;
  status: IngestStatus;
  failedStep?: IngestStep;
  failureReason?: string;
  gbrainRequestId?: string;
  gbrainEvidence?: IngestGbrainEvidence;
  indexEvidence?: IngestIndexEvidence;
  createdAt: string;
  updatedAt: string;
}

export type IngestJournal = IngestJournalV2 | IngestBundleJournalV3;

const absIssue = (v: string): string | null =>
  !isAbsolutePath(v) ? "must be an absolute path"
    : v.split(/[\\/]+/).some((s) => s === "." || s === "..") ? "must not contain . or .. segments" : null;

const segIssue = (v: string): string | null =>
  !v ? "must be a non-empty segment"
    : v !== v.trim() ? "must not have leading or trailing whitespace"
    : v === "." || v === ".." ? "must not be . or .."
    : /[\\/]/.test(v) ? "must be one path segment" : null;

const relIssue = (v: string): string | null => {
  const issues = portabilityIssues(v);
  if (issues.length) return issues.join("; ");
  return v.split("/").some((s) => s.length === 0) ? "must not contain empty path segments" : null;
};

const slugIssue = (slug: string, ownerId: string, exactThree: boolean): string | null => {
  if (slug.includes("\\")) return "must use / separators";
  const parts = slug.split("/");
  if (parts.some((s) => !s || s === "." || s === "..")) return "must not contain empty, . or .. segments";
  if ((exactThree ? parts.length !== 3 : parts.length < 3) || parts[0] !== "assets" || parts[1] !== ownerId) {
    return exactThree ? `must match assets/${ownerId}/<semantic>` : `must begin with assets/${ownerId}/ and name a semantic page`;
  }
  return null;
};

function readSha(obj: Record<string, unknown>, key: string, prefix: string, code: string, issues: IssueCollector, optional = false): string | undefined {
  if (optional && obj[key] === undefined) return undefined;
  const val = optional ? obj[key] : readRequiredString(obj, key, prefix, code, issues);
  if (typeof val === "string" && !SHA256_RE.test(val)) {
    issues.add(code, `${prefix}.${key}`, "must be a 64-character lowercase sha256 hex digest");
    return undefined;
  }
  if (optional && typeof val !== "string") {
    issues.add(code, `${prefix}.${key}`, "must be a 64-character lowercase sha256 hex digest");
    return undefined;
  }
  return typeof val === "string" ? val : undefined;
}

function addIfIssue(issues: IssueCollector, code: string, path: string, msg: string | null): void {
  if (msg !== null) issues.add(code, path, msg);
}

function decodeGbrainEvidence(value: unknown, journal: Record<string, unknown>, issues: IssueCollector, bundle: boolean): IngestGbrainEvidence | IngestBundleGbrainEvidence | undefined {
  const p = "ingest.gbrainEvidence";
  if (!isRecord(value)) { issues.add(`${p}.invalid`, p, "gbrainEvidence must be an object"); return undefined; }
  const before = issues.issues.length;
  checkNoUnknownFields(value, [
    "verifiedAt", "revision", "contentHash", "slug", "ownerKind", "ownerId", "relPath", "tags", "sourceSha256",
    ...(bundle ? ["assetKind", "bundleRoot", "bundleManifest", "bundleSha256", "bundleManifestSha256"] : []),
  ], p, `${p}.unknown-field`, issues);

  const verifiedAt = readRequiredString(value, "verifiedAt", p, `${p}.verifiedAt.invalid`, issues);
  const revision = readRequiredString(value, "revision", p, `${p}.revision.invalid`, issues);
  const contentHash = readSha(value, "contentHash", p, `${p}.contentHash.invalid`, issues);
  const slug = readRequiredString(value, "slug", p, `${p}.slug.invalid`, issues);
  const ownerKind = readEnum(issues, `${p}.ownerKind.invalid`, `${p}.ownerKind`, value.ownerKind, INGEST_OWNER_KINDS);
  const ownerId = readRequiredString(value, "ownerId", p, `${p}.ownerId.invalid`, issues);
  const relPath = readRequiredString(value, "relPath", p, `${p}.relPath.invalid`, issues);
  const sourceSha256 = readSha(value, "sourceSha256", p, `${p}.sourceSha256.invalid`, issues, true);

  const tags: string[] = [];
  if (!Array.isArray(value.tags) || value.tags.length === 0 || !value.tags.every((t) => typeof t === "string" && t.length > 0)) {
    issues.add(`${p}.tags.invalid`, `${p}.tags`, "tags must be a non-empty array of non-empty strings");
  } else {
    tags.push(...(value.tags as string[]));
    if (!tags.includes("asset")) issues.add(`${p}.tags.asset`, `${p}.tags`, "tags must include asset");
  }

  if (ownerId !== undefined) addIfIssue(issues, `${p}.ownerId.invalid`, `${p}.ownerId`, segIssue(ownerId));
  if (relPath !== undefined) addIfIssue(issues, `${p}.relPath.invalid`, `${p}.relPath`, relIssue(relPath));
  if (slug !== undefined && ownerId !== undefined) addIfIssue(issues, `${p}.slug.invalid`, `${p}.slug`, slugIssue(slug, ownerId, false));

  for (const [k, v] of [["ownerKind", ownerKind], ["ownerId", ownerId], ["relPath", relPath], ["slug", slug]] as const) {
    if (journal[k] !== undefined && v !== undefined && v !== journal[k]) {
      issues.add(`${p}.${k}.mismatch`, `${p}.${k}`, `must match the journal ${k}`);
    }
  }
  if (sourceSha256 !== undefined && typeof journal.targetHash === "string" && sourceSha256 !== journal.targetHash) {
    issues.add(`${p}.sourceSha256.mismatch`, `${p}.sourceSha256`, "must match the journal targetHash");
  }

  let extra: Partial<IngestBundleGbrainEvidence> = {};
  if (bundle) {
    if (value.assetKind !== "bundle") issues.add(`${p}.assetKind`, `${p}.assetKind`, "must be bundle");
    const bundleRoot = readRequiredString(value, "bundleRoot", p, `${p}.bundleRoot`, issues);
    const bundleManifest = readRequiredString(value, "bundleManifest", p, `${p}.bundleManifest`, issues);
    const bundleSha256 = readSha(value, "bundleSha256", p, `${p}.bundleSha256`, issues);
    const bundleManifestSha256 = readSha(value, "bundleManifestSha256", p, `${p}.bundleManifestSha256`, issues);
    if (bundleRoot !== undefined) addIfIssue(issues, `${p}.bundleRoot`, `${p}.bundleRoot`, relIssue(bundleRoot));
    if (bundleManifest !== undefined) {
      addIfIssue(issues, `${p}.bundleManifest`, `${p}.bundleManifest`, relIssue(bundleManifest));
      if (typeof journal.manifestRelPath === "string" && bundleManifest !== journal.manifestRelPath) {
        issues.add(`${p}.bundleManifest.mismatch`, `${p}.bundleManifest`, "must match the journal manifestRelPath");
      }
    }
    if (typeof journal.aggregateSha256 === "string" && bundleSha256 && bundleSha256 !== journal.aggregateSha256) {
      issues.add(`${p}.bundleSha256.mismatch`, `${p}.bundleSha256`, "must match the journal aggregateSha256");
    }
    if (typeof journal.manifestSha256 === "string" && bundleManifestSha256 && bundleManifestSha256 !== journal.manifestSha256) {
      issues.add(`${p}.bundleManifestSha256.mismatch`, `${p}.bundleManifestSha256`, "must match the journal manifestSha256");
    }
    extra = { assetKind: "bundle", bundleRoot, bundleManifest, bundleSha256, bundleManifestSha256 };
  }

  if (issues.issues.length !== before) return undefined;
  return {
    verifiedAt: verifiedAt!, revision: revision!, contentHash: contentHash!, slug: slug!,
    ownerKind: ownerKind!, ownerId: ownerId!, relPath: relPath!, tags,
    ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
    ...extra,
  };
}

function decodeIndexEvidence(value: unknown, journal: Record<string, unknown>, issues: IssueCollector): IngestIndexEvidence | undefined {
  const p = "ingest.indexEvidence";
  if (!isRecord(value)) { issues.add(`${p}.invalid`, p, "indexEvidence must be an object"); return undefined; }
  const before = issues.issues.length;
  checkNoUnknownFields(value, ["verifiedAt", "path", "contentHash", "line"], p, `${p}.unknown-field`, issues);
  const verifiedAt = readRequiredString(value, "verifiedAt", p, `${p}.verifiedAt.invalid`, issues);
  const path = readRequiredString(value, "path", p, `${p}.path.invalid`, issues);
  const contentHash = readSha(value, "contentHash", p, `${p}.contentHash.invalid`, issues);
  const line = readRequiredString(value, "line", p, `${p}.line.invalid`, issues);
  if (path !== undefined) addIfIssue(issues, `${p}.path.invalid`, `${p}.path`, relIssue(path));
  if (line !== undefined && /[\r\n]/.test(line)) issues.add(`${p}.line.invalid`, `${p}.line`, "line must be one physical line");
  if (journal.indexPath !== undefined && path !== undefined && path !== journal.indexPath) {
    issues.add(`${p}.path.mismatch`, `${p}.path`, "must match the journal indexPath");
  }
  if (journal.indexEntry !== undefined && line !== undefined && line !== journal.indexEntry) {
    issues.add(`${p}.line.mismatch`, `${p}.line`, "must match the journal indexEntry");
  }
  return issues.issues.length === before ? { verifiedAt: verifiedAt!, path: path!, contentHash: contentHash!, line: line! } : undefined;
}

function decodeJournalImpl<T extends IngestJournal>(input: unknown, bundle: boolean): DecodeResult<T> {
  const issues = new IssueCollector();
  if (!isRecord(input)) { issues.add("ingest.root.type", "ingest", "ingest journal must be an object"); return failure(issues.issues); }
  if (!bundle && input.schema_version === 1) {
    issues.add("ingest.version.unsupported", "ingest.schema_version", "ingest schema v1 is retired; migrate with jspace <= v1.0.45 or remove obsolete v1 records");
    return failure(issues.issues);
  }
  checkNoUnknownFields(input, bundle ? V3_FIELDS : V2_FIELDS, "ingest", "ingest.unknown-field", issues);
  readVersion(issues, "ingest.version.unsupported", "ingest.schema_version", input.schema_version, [bundle ? 3 : 2]);
  if (bundle && input.kind !== "bundle") issues.add("ingest.kind.invalid", "ingest.kind", "schema-3 journals must declare kind bundle");
  readUuid(issues, "ingest.id.invalid", "ingest.id", input.id);

  const source = readRequiredString(input, "source", "ingest", "ingest.source.invalid", issues);
  const target = readRequiredString(input, "target", "ingest", "ingest.target.invalid", issues);
  const relPath = readRequiredString(input, "relPath", "ingest", "ingest.relPath.invalid", issues);
  const ownerKind = readEnum(issues, "ingest.ownerKind.invalid", "ingest.ownerKind", input.ownerKind, INGEST_OWNER_KINDS);
  const ownerId = readRequiredString(input, "ownerId", "ingest", "ingest.ownerId.invalid", issues);
  const slug = readRequiredString(input, "slug", "ingest", "ingest.slug.invalid", issues);
  const indexPath = readRequiredString(input, "indexPath", "ingest", "ingest.indexPath.invalid", issues);
  const indexEntry = readRequiredString(input, "indexEntry", "ingest", "ingest.indexEntry.invalid", issues);
  const sourceHash = readSha(input, "sourceHash", "ingest", "ingest.sourceHash.invalid", issues);
  const targetHash = readSha(input, "targetHash", "ingest", "ingest.targetHash.invalid", issues, bundle);
  const status = readEnum(issues, "ingest.status.invalid", "ingest.status", input.status, bundle ? INGEST_BUNDLE_STATUSES : INGEST_STATUSES);
  const failedStep = input.failedStep === undefined ? undefined : readEnum(issues, "ingest.failedStep.invalid", "ingest.failedStep", input.failedStep, bundle ? INGEST_BUNDLE_STEPS : INGEST_STEPS);
  const failureReason = input.failureReason === undefined ? undefined : readRequiredString(input, "failureReason", "ingest", "ingest.failureReason.invalid", issues);
  let gbrainRequestId: string | undefined;
  if (input.gbrainRequestId !== undefined) {
    readUuid(issues, "ingest.gbrainRequestId.invalid", "ingest.gbrainRequestId", input.gbrainRequestId);
    if (typeof input.gbrainRequestId === "string") gbrainRequestId = input.gbrainRequestId;
  }
  const createdAt = readRequiredString(input, "createdAt", "ingest", "ingest.createdAt.invalid", issues);
  const updatedAt = readRequiredString(input, "updatedAt", "ingest", "ingest.updatedAt.invalid", issues);

  if (source !== undefined) addIfIssue(issues, "ingest.source.invalid", "ingest.source", absIssue(source));
  if (target !== undefined) addIfIssue(issues, "ingest.target.invalid", "ingest.target", absIssue(target));
  if (relPath !== undefined) addIfIssue(issues, "ingest.relPath.invalid", "ingest.relPath", relIssue(relPath));
  if (indexPath !== undefined) addIfIssue(issues, "ingest.indexPath.invalid", "ingest.indexPath", relIssue(indexPath));
  if (indexEntry !== undefined && /[\r\n]/.test(indexEntry)) issues.add("ingest.indexEntry.invalid", "ingest.indexEntry", "must be one physical line");
  if (ownerId !== undefined) addIfIssue(issues, "ingest.ownerId.invalid", "ingest.ownerId", segIssue(ownerId));
  if (slug !== undefined && ownerId !== undefined) addIfIssue(issues, "ingest.slug.invalid", "ingest.slug", slugIssue(slug, ownerId, bundle));
  if (sourceHash !== undefined && targetHash !== undefined && sourceHash !== targetHash) {
    issues.add("ingest.hashes.mismatch", "ingest.targetHash", "sourceHash and targetHash must match");
  }

  let manifestRelPath: string | undefined;
  let manifestSha256: string | undefined;
  let aggregateSha256: string | undefined;
  let operation: IngestBundleOperation | undefined;
  if (bundle) {
    if (input.sourcePolicy !== "retain") issues.add("ingest.sourcePolicy.invalid", "ingest.sourcePolicy", "bundle journals must retain the inbox source");
    manifestRelPath = readRequiredString(input, "manifestRelPath", "ingest", "ingest.manifestRelPath.invalid", issues);
    manifestSha256 = readSha(input, "manifestSha256", "ingest", "ingest.manifestSha256.invalid", issues);
    aggregateSha256 = readSha(input, "aggregateSha256", "ingest", "ingest.aggregateSha256.invalid", issues);
    if (manifestRelPath !== undefined) {
      addIfIssue(issues, "ingest.manifestRelPath.invalid", "ingest.manifestRelPath", relIssue(manifestRelPath));
      if (!manifestRelPath.endsWith(".json")) issues.add("ingest.manifestRelPath.invalid", "ingest.manifestRelPath", "must be a .json manifest path");
      if (target !== undefined) {
        const t = target.replace(/\\/g, "/").replace(/\/+$/, ""), m = manifestRelPath.replace(/\\/g, "/");
        if (m === t || m.startsWith(`${t}/`)) issues.add("ingest.manifestRelPath.invalid", "ingest.manifestRelPath", "manifest must live outside the bundle root");
      }
    }
    if (input.operation !== undefined) {
      if (!isRecord(input.operation)) {
        issues.add("ingest.operation.invalid", "ingest.operation", "operation must be an object");
      } else {
        checkNoUnknownFields(input.operation, ["token", "pid"], "ingest.operation", "ingest.operation.unknown-field", issues);
        const token = readRequiredString(input.operation, "token", "ingest.operation", "ingest.operation.token.invalid", issues);
        const pid = input.operation.pid;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
          issues.add("ingest.operation.pid.invalid", "ingest.operation.pid", "pid must be a positive integer");
        } else if (token !== undefined) operation = { token, pid };
      }
    }
  }

  const gbrainEvidence = input.gbrainEvidence === undefined ? undefined : decodeGbrainEvidence(input.gbrainEvidence, input, issues, bundle);
  const indexEvidence = input.indexEvidence === undefined ? undefined : decodeIndexEvidence(input.indexEvidence, input, issues);

  if (status === "failed") {
    if (failedStep === undefined) issues.add("ingest.failedStep.required", "ingest.failedStep", "failed journal requires failedStep");
    if (failureReason === undefined) issues.add("ingest.failureReason.required", "ingest.failureReason", "failed journal requires failureReason");
  } else if (status !== undefined) {
    if (failedStep !== undefined) issues.add("ingest.failedStep.unexpected", "ingest.failedStep", "non-failed journal must not carry failedStep");
    if (failureReason !== undefined) issues.add("ingest.failureReason.unexpected", "ingest.failureReason", "non-failed journal must not carry failureReason");
  }

  if (!bundle) {
    if ((status === "gbrain" || status === "index" || status === "committed") && !gbrainEvidence) {
      issues.add("ingest.gbrainEvidence.required", "ingest.gbrainEvidence", `${status} checkpoint requires verified gbrain evidence`);
    }
    if ((status === "index" || status === "committed") && !indexEvidence) {
      issues.add("ingest.indexEvidence.required", "ingest.indexEvidence", `${status} journal requires verified index evidence`);
    }
    if (status === "staged" && gbrainEvidence !== undefined) {
      issues.add("ingest.gbrainEvidence.unexpected", "ingest.gbrainEvidence", "staged journal must not carry gbrain evidence");
    }
  } else if (status !== undefined) {
    if (status === "copying" && !operation) issues.add("ingest.operation.required", "ingest.operation", "copying requires operation");
    if (status !== "copying" && !(status === "failed" && failedStep === "copying") && operation) {
      issues.add("ingest.operation.unexpected", "ingest.operation", "unexpected copier operation");
    }
    if ((status === "copying" || (status === "failed" && failedStep === "copying")) && targetHash !== undefined) {
      issues.add("ingest.targetHash.unexpected", "ingest.targetHash", "copying must not claim targetHash");
    } else if (status !== "copying" && !(status === "failed" && failedStep === "copying") && targetHash === undefined) {
      issues.add("ingest.targetHash.required", "ingest.targetHash", "requires targetHash");
    }
    if ((status === "gbrain" || status === "index" || status === "committed") && !gbrainEvidence) {
      issues.add("ingest.gbrainEvidence.required", "ingest.gbrainEvidence", `${status} requires gbrainEvidence`);
    }
    if ((status === "index" || status === "committed") && !indexEvidence) {
      issues.add("ingest.indexEvidence.required", "ingest.indexEvidence", `${status} requires indexEvidence`);
    }
    if ((status === "copying" || status === "staged") && (gbrainEvidence || indexEvidence)) {
      issues.add("ingest.evidence.unexpected", "ingest.gbrainEvidence", `${status} must not carry checkpoint evidence`);
    }
    if (status === "failed" && (failedStep === "copying" || failedStep === "staged") && gbrainEvidence) {
      issues.add("ingest.gbrainEvidence.unexpected", "ingest.gbrainEvidence", "failure before gbrain must not carry evidence");
    }
    if (status === "failed" && (failedStep === "copying" || failedStep === "staged" || failedStep === "gbrain") && indexEvidence) {
      issues.add("ingest.indexEvidence.unexpected", "ingest.indexEvidence", "failure before index must not carry evidence");
    }
  }

  if (!issues.ok) return failure(issues.issues);
  const base = {
    id: input.id as string, source: source!, target: target!, relPath: relPath!, ownerKind: ownerKind!, ownerId: ownerId!,
    slug: slug!, indexPath: indexPath!, indexEntry: indexEntry!, sourceHash: sourceHash!,
    ...(failedStep !== undefined ? { failedStep } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(gbrainRequestId !== undefined ? { gbrainRequestId } : {}),
    ...(gbrainEvidence !== undefined ? { gbrainEvidence } : {}),
    ...(indexEvidence !== undefined ? { indexEvidence } : {}),
    createdAt: createdAt!, updatedAt: updatedAt!,
  };
  return success((bundle ? {
    ...base, schema_version: 3, kind: "bundle", sourcePolicy: "retain",
    manifestRelPath: manifestRelPath!, manifestSha256: manifestSha256!, aggregateSha256: aggregateSha256!,
    ...(targetHash !== undefined ? { targetHash } : {}), status: status as IngestBundleStatus,
    ...(operation !== undefined ? { operation } : {}),
  } : {
    ...base, schema_version: 2, targetHash: targetHash!, status: status as IngestStatus,
  }) as T);
}

export const decodeIngestJournal = (input: unknown): DecodeResult<IngestJournalV2> => decodeJournalImpl(input, false);
export const decodeIngestBundleJournal = (input: unknown): DecodeResult<IngestBundleJournalV3> => decodeJournalImpl(input, true);
export const decodeIngestJournalRecord = (input: unknown): DecodeResult<IngestJournal> =>
  isRecord(input) && input.schema_version === 3 ? decodeIngestBundleJournal(input) : decodeIngestJournal(input);
