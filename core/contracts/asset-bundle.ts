// core/contracts/asset-bundle.ts — deterministic bundle manifest & tree-sha256-v1 identity.
import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readBool,
  readRequiredString,
  readVersion,
  success,
  type DecodeResult,
} from "./diagnostics.ts";
import { isAbsolutePath, portabilityIssues } from "./paths.ts";
import { sha256Of } from "../shared/hash.ts";

export const ASSET_BUNDLE_SCHEMA_VERSION = 1;
export const ASSET_BUNDLE_KIND = "asset-bundle";
export const BUNDLE_MAX_MEMBERS = 10_000;
export const BUNDLE_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const BUNDLE_MAX_DEPTH = 32;
export const BUNDLE_MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const BUNDLE_METADATA_DIR = ".jspace/bundles";

const SHA256_RE = /^[0-9a-f]{64}$/;
export const BUNDLE_OWNER_KINDS = ["project", "area", "resource"] as const;
export type BundleOwnerKind = (typeof BUNDLE_OWNER_KINDS)[number];
export interface BundleSource { label: string; version?: string; }
export type BundleMember =
  | { path: string; kind: "dir" }
  | { path: string; kind: "file"; size: number; sha256: string; executable: boolean };

export interface AssetBundleManifestV1 {
  schema_version: 1;
  kind: "asset-bundle";
  ownerKind: BundleOwnerKind;
  ownerId: string;
  slug: string;
  rootRelPath: string;
  entry: string;
  source: BundleSource;
  members: BundleMember[];
  aggregateSha256: string;
}

export type TreeRecord = ["d", string] | ["f", string, number, string, boolean];

export const comparePathBytes = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, "utf-8"), Buffer.from(right, "utf-8"));

export function bundleMemberPathIssue(path: string): string | null {
  if (!path) return "must not be empty";
  if (isAbsolutePath(path)) return "must be a relative path";
  if (path.includes("\\")) return "must use / separators";
  if (path.endsWith("/")) return "must not end with a separator";
  if (/[\u0000-\u001f]/.test(path)) return "must not contain control characters";
  const segs = path.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return "must not contain empty, . or .. segments";
  if (segs.length > BUNDLE_MAX_DEPTH) return `must not be deeper than ${BUNDLE_MAX_DEPTH} segments`;
  return null;
}

export function bundleRootPathIssue(path: string): string | null {
  const portable = portabilityIssues(path);
  if (portable.length) return portable.join("; ");
  if (path.split("/").some((s) => !s)) return "must not contain empty path segments";
  if (!path.startsWith("projects/") && !path.startsWith("areas/") && !path.startsWith("resources/")) return "must be a filehub-relative path under projects/, areas/ or resources/";
  return null;
}

export const treeRecordsFromMembers = (members: readonly BundleMember[]): TreeRecord[] =>
  members.map((m) => (m.kind === "dir" ? ["d", m.path] : ["f", m.path, m.size, m.sha256, m.executable]));

export function treeSha256(records: readonly TreeRecord[]): string {
  const sorted = [...records].sort((l, r) => comparePathBytes(l[1], r[1]));
  return sha256Of(JSON.stringify(["tree-sha256-v1", sorted]));
}

export const aggregateForMembers = (members: readonly BundleMember[]): string => treeSha256(treeRecordsFromMembers(members));

export function bundleManifestRelPath(ownerRoot: string, slug: string): string {
  const cleanRoot = ownerRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  return `${cleanRoot}/${BUNDLE_METADATA_DIR}/${sha256Of(slug)}.json`;
}

export function serializeAssetBundleManifest(manifest: AssetBundleManifestV1): string {
  const ordered: AssetBundleManifestV1 = {
    schema_version: 1, kind: "asset-bundle", ownerKind: manifest.ownerKind, ownerId: manifest.ownerId,
    slug: manifest.slug, rootRelPath: manifest.rootRelPath, entry: manifest.entry,
    source: manifest.source.version !== undefined ? { label: manifest.source.label, version: manifest.source.version } : { label: manifest.source.label },
    members: [...manifest.members].sort((l, r) => comparePathBytes(l.path, r.path)).map((m) =>
      m.kind === "dir" ? { path: m.path, kind: "dir" } : { path: m.path, kind: "file", size: m.size, sha256: m.sha256, executable: m.executable },
    ),
    aggregateSha256: manifest.aggregateSha256,
  };
  return JSON.stringify(ordered, null, 2) + "\n";
}

function readSha(obj: Record<string, unknown>, key: string, p: string, code: string, issues: IssueCollector): string | undefined {
  const val = readRequiredString(obj, key, p, code, issues);
  if (val !== undefined && !SHA256_RE.test(val)) {
    issues.add(code, `${p}.${key}`, "must be a 64-character lowercase sha256 hex digest");
    return undefined;
  }
  return val;
}

function decodeMember(value: unknown, index: number, issues: IssueCollector): BundleMember | undefined {
  const p = `asset-bundle.members[${index}]`;
  if (!isRecord(value)) { issues.add("asset-bundle.member.type", p, "member must be an object"); return undefined; }
  const before = issues.issues.length;
  const path = readRequiredString(value, "path", p, "asset-bundle.member.path", issues);
  if (path !== undefined) {
    const issue = bundleMemberPathIssue(path);
    if (issue) issues.add("asset-bundle.member.path", `${p}.path`, issue);
  }
  if (value.kind === "dir") {
    checkNoUnknownFields(value, ["path", "kind"], p, "asset-bundle.member.unknown-field", issues);
    return issues.issues.length === before ? { path: path!, kind: "dir" } : undefined;
  }
  if (value.kind === "file") {
    checkNoUnknownFields(value, ["path", "kind", "size", "sha256", "executable"], p, "asset-bundle.member.unknown-field", issues);
    const size = value.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) issues.add("asset-bundle.member.size", `${p}.size`, "size must be a non-negative integer");
    else if (size > BUNDLE_MAX_FILE_BYTES) issues.add("asset-bundle.member.limit", `${p}.size`, `exceeds max file size`);
    const sha256 = readSha(value, "sha256", p, "asset-bundle.member.sha256", issues);
    const executable = readBool(issues, "asset-bundle.member.executable", `${p}.executable`, value.executable) ?? false;
    if (value.executable === undefined) issues.add("asset-bundle.member.executable", `${p}.executable`, "executable must be a boolean");
    return issues.issues.length === before ? { path: path!, kind: "file", size: size as number, sha256: sha256!, executable } : undefined;
  }
  issues.add("asset-bundle.member.kind", `${p}.kind`, "kind must be dir or file");
  return undefined;
}

export function decodeAssetBundleManifest(input: unknown): DecodeResult<AssetBundleManifestV1> {
  const issues = new IssueCollector();
  const p = "asset-bundle";
  if (!isRecord(input)) { issues.add(`${p}.root.type`, p, "bundle manifest must be an object"); return failure(issues.issues); }
  checkNoUnknownFields(input, ["schema_version", "kind", "ownerKind", "ownerId", "slug", "rootRelPath", "entry", "source", "members", "aggregateSha256"], p, `${p}.unknown-field`, issues);
  readVersion(issues, `${p}.version.unsupported`, `${p}.schema_version`, input.schema_version, [ASSET_BUNDLE_SCHEMA_VERSION]);
  if (input.kind !== ASSET_BUNDLE_KIND) issues.add(`${p}.kind.invalid`, `${p}.kind`, `kind must be ${ASSET_BUNDLE_KIND}`);

  const ownerKind = BUNDLE_OWNER_KINDS.includes(input.ownerKind as BundleOwnerKind) ? (input.ownerKind as BundleOwnerKind) : undefined;
  if (!ownerKind) issues.add(`${p}.ownerKind`, `${p}.ownerKind`, "ownerKind must be project, area or resource");
  const ownerId = readRequiredString(input, "ownerId", p, `${p}.ownerId`, issues);
  const slug = readRequiredString(input, "slug", p, `${p}.slug`, issues);
  const rootRelPath = readRequiredString(input, "rootRelPath", p, `${p}.rootRelPath`, issues);
  const entry = readRequiredString(input, "entry", p, `${p}.entry`, issues);
  if (ownerId && (!ownerId.trim() || /[\\/]/.test(ownerId) || ownerId === "." || ownerId === "..")) issues.add(`${p}.ownerId`, `${p}.ownerId`, "must be one segment");
  if (slug && ownerId && (slug.split("/").length !== 3 || !slug.startsWith(`assets/${ownerId}/`))) issues.add(`${p}.slug`, `${p}.slug`, `must match assets/${ownerId}/<semantic>`);
  if (rootRelPath) {
    const r = bundleRootPathIssue(rootRelPath);
    if (r) issues.add(`${p}.rootRelPath`, `${p}.rootRelPath`, r);
    else if (ownerKind === "resource" && ownerId && !rootRelPath.startsWith(`resources/${ownerId}/`)) issues.add(`${p}.rootRelPath`, `${p}.rootRelPath`, `resource bundle must be under resources/${ownerId}/`);
  }
  if (entry) {
    const e = bundleMemberPathIssue(entry);
    if (e) issues.add(`${p}.entry`, `${p}.entry`, e);
  }

  let source: BundleSource | undefined;
  if (!isRecord(input.source)) issues.add(`${p}.source`, `${p}.source`, "source must be an object");
  else {
    checkNoUnknownFields(input.source, ["label", "version"], `${p}.source`, `${p}.source.unknown-field`, issues);
    const label = readRequiredString(input.source, "label", `${p}.source`, `${p}.source.label`, issues);
    const version = input.source.version === undefined ? undefined : readRequiredString(input.source, "version", `${p}.source`, `${p}.source.version`, issues);
    if (label !== undefined) source = version !== undefined ? { label, version } : { label };
  }

  let members: BundleMember[] | undefined;
  if (!Array.isArray(input.members) || input.members.length === 0) issues.add(`${p}.members`, `${p}.members`, "members must be non-empty array");
  else if (input.members.length > BUNDLE_MAX_MEMBERS) issues.add(`${p}.limit.members`, `${p}.members`, `exceeds max ${BUNDLE_MAX_MEMBERS}`);
  else {
    const parsed: BundleMember[] = [];
    let totalBytes = 0;
    for (let i = 0; i < input.members.length; i++) {
      const m = decodeMember(input.members[i], i, issues);
      if (m) { parsed.push(m); if (m.kind === "file") totalBytes += m.size; }
    }
    if (parsed.length === input.members.length) members = parsed;
    if (totalBytes > BUNDLE_MAX_FILE_BYTES) issues.add(`${p}.limit.bytes`, `${p}.members`, `exceeds max bytes`);

    const exact = new Set<string>(), folded = new Map<string, string>();
    for (const m of parsed) {
      if (exact.has(m.path)) { issues.add(`${p}.member.duplicate`, `${p}.members`, `duplicate: ${m.path}`); continue; }
      exact.add(m.path);
      const fk = m.path.normalize("NFC").toLowerCase();
      if (folded.has(fk)) issues.add(`${p}.member.fold-collision`, `${p}.members`, `collision: ${folded.get(fk)} / ${m.path}`);
      else folded.set(fk, m.path);
      if (m.kind === "file" && parsed.some((c) => c.path.startsWith(`${m.path}/`))) issues.add(`${p}.member.parent-type`, `${p}.members`, `file & parent: ${m.path}`);
    }
    for (let i = 1; i < parsed.length; i++) {
      if (comparePathBytes(parsed[i - 1]!.path, parsed[i]!.path) >= 0) { issues.add(`${p}.members.unsorted`, `${p}.members`, "must be sorted"); break; }
    }
    if (entry) {
      const em = parsed.find((m) => m.path === entry);
      if (!em) issues.add(`${p}.entry.not-member`, `${p}.entry`, "entry must be listed in members");
      else if (em.kind !== "file") issues.add(`${p}.entry.not-file`, `${p}.entry`, "entry must be a regular file member");
    }
  }

  const aggregateSha256 = readSha(input, "aggregateSha256", p, `${p}.aggregateSha256`, issues);
  if (aggregateSha256 && members && issues.ok && aggregateForMembers(members) !== aggregateSha256) {
    issues.add(`${p}.aggregate.mismatch`, `${p}.aggregateSha256`, "member records hash mismatch");
  }
  if (!issues.ok) return failure(issues.issues);
  return success({
    schema_version: 1, kind: "asset-bundle", ownerKind: ownerKind!, ownerId: ownerId!,
    slug: slug!, rootRelPath: rootRelPath!, entry: entry!, source: source!,
    members: members!, aggregateSha256: aggregateSha256!,
  });
}
