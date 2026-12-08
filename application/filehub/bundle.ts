// application/filehub/bundle.ts — bounded filesystem verification for a bundle.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ASSET_BUNDLE_KIND, BUNDLE_MAX_DEPTH, BUNDLE_MAX_FILE_BYTES, BUNDLE_MAX_MANIFEST_BYTES, BUNDLE_MAX_MEMBERS,
  bundleMemberPathIssue, bundleRootPathIssue, decodeAssetBundleManifest, treeSha256,
  type AssetBundleManifestV1, type TreeRecord,
} from "../../core/contracts/asset-bundle.ts";
import { portabilityIssues } from "../../core/contracts/paths.ts";
import { isRestrictedPath } from "./path-policy.ts";

const HASH_CHUNK = 1024 * 1024;
export type BundleScanErrorCode =
  | "root_missing" | "root_symlink" | "root_not_directory" | "restricted"
  | "symlink" | "unsupported" | "limit_members" | "limit_bytes" | "limit_depth" | "unreadable";

export interface BundleFileEntry { path: string; size: number; sha256: string; executable: boolean; }
export interface BundleTreeScan {
  state: "ok" | "error";
  code?: BundleScanErrorCode;
  detail?: string;
  path?: string;
  records: TreeRecord[];
  files: BundleFileEntry[];
  directories: string[];
  totalBytes: number;
  aggregateSha256?: string;
  executableVerified: boolean;
}

const within = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export function sha256FileNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("object is no longer a regular file");
    for (let n = 0; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

const scanError = (code: BundleScanErrorCode, detail: string, path?: string): BundleTreeScan => ({
  state: "error", code, detail, ...(path !== undefined ? { path } : {}),
  records: [], files: [], directories: [], totalBytes: 0, executableVerified: process.platform !== "win32",
});

export function scanBundleTree(absRoot: string): BundleTreeScan {
  let rootSt: ReturnType<typeof lstatSync>;
  try { rootSt = lstatSync(absRoot); } catch { return scanError("root_missing", "bundle root is missing or unreadable"); }
  if (rootSt.isSymbolicLink()) return scanError("root_symlink", "bundle root is a symlink and is not followed");
  if (!rootSt.isDirectory()) return scanError("root_not_directory", "bundle root is not a directory");

  const records: TreeRecord[] = [], files: BundleFileEntry[] = [], directories: string[] = [];
  let totalBytes = 0, failure: BundleTreeScan | null = null;
  const failScan = (code: BundleScanErrorCode, detail: string, p?: string): void => { failure = scanError(code, detail, p); };

  const walk = (relDir: string): void => {
    if (failure) return;
    let entries;
    try { entries = readdirSync(join(absRoot, relDir), { withFileTypes: true }); }
    catch { failScan("unreadable", relDir ? `bundle directory could not be read: ${relDir}` : "bundle root could not be read", relDir || undefined); return; }

    for (const entry of entries) {
      if (failure) return;
      const memberPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (memberPath.split("/").length > BUNDLE_MAX_DEPTH) return failScan("limit_depth", `bundle member depth exceeds ${BUNDLE_MAX_DEPTH} segments (${memberPath})`, memberPath);
      if (isRestrictedPath(memberPath)) return failScan("restricted", "bundle contains a restricted path; the whole bundle was refused");
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(join(absRoot, memberPath)); } catch { return failScan("unreadable", `bundle member could not be inspected: ${memberPath}`, memberPath); }
      if (st.isSymbolicLink()) return failScan("symlink", `bundle member is a symlink and is not followed: ${memberPath}`, memberPath);

      if (st.isDirectory()) {
        records.push(["d", memberPath]);
        directories.push(memberPath);
        if (records.length > BUNDLE_MAX_MEMBERS) return failScan("limit_members", `bundle exceeds ${BUNDLE_MAX_MEMBERS} members`);
        walk(memberPath);
        continue;
      }
      if (!st.isFile()) return failScan("unsupported", `bundle member is neither a regular file nor a directory: ${memberPath}`, memberPath);
      totalBytes += st.size;
      if (totalBytes > BUNDLE_MAX_FILE_BYTES) return failScan("limit_bytes", `bundle file bytes exceed ${BUNDLE_MAX_FILE_BYTES}`);
      let sha256: string;
      try { sha256 = sha256FileNoFollow(join(absRoot, memberPath)); }
      catch { return failScan("unreadable", `bundle file could not be read without following links: ${memberPath}`, memberPath); }
      const executable = (st.mode & 0o111) !== 0;
      records.push(["f", memberPath, st.size, sha256, executable]);
      files.push({ path: memberPath, size: st.size, sha256, executable });
      if (records.length > BUNDLE_MAX_MEMBERS) return failScan("limit_members", `bundle exceeds ${BUNDLE_MAX_MEMBERS} members`);
    }
  };

  walk("");
  if (failure) return failure;
  records.sort((a, b) => Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])));
  return { state: "ok", records, files, directories, totalBytes, aggregateSha256: treeSha256(records), executableVerified: process.platform !== "win32" };
}

export interface BundleManifestRead {
  state: "ok" | "missing" | "unreadable" | "symlink" | "not_file" | "too_large" | "invalid";
  detail?: string;
  manifest?: AssetBundleManifestV1;
  bytes?: Buffer;
  manifestSha256?: string;
}

export function readBundleManifest(rootAbs: string, manifestRelPath: string): BundleManifestRead {
  const issues = portabilityIssues(manifestRelPath);
  if (issues.length) return { state: "invalid", detail: issues.join("; ") };
  const abs = resolve(rootAbs, manifestRelPath);
  if (!within(abs, rootAbs)) return { state: "invalid", detail: "manifest path escapes the filehub root" };
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch { return { state: "missing", detail: "bundle manifest is missing" }; }
  if (st.isSymbolicLink()) return { state: "symlink", detail: "bundle manifest is a symlink and is not followed" };
  if (!st.isFile()) return { state: "not_file", detail: "bundle manifest is not a regular file" };
  if (st.size > BUNDLE_MAX_MANIFEST_BYTES) return { state: "too_large", detail: `bundle manifest exceeds ${BUNDLE_MAX_MANIFEST_BYTES} bytes` };

  let bytes: Buffer;
  try {
    const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(fd).isFile()) return { state: "not_file", detail: "bundle manifest is not a regular file" };
      const chunks: Buffer[] = [], chunk = Buffer.allocUnsafe(HASH_CHUNK);
      for (let n = 0; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) chunks.push(Buffer.from(chunk.subarray(0, n)));
      bytes = Buffer.concat(chunks);
    } finally { closeSync(fd); }
  } catch { return { state: "unreadable", detail: "bundle manifest could not be read without following links" }; }

  if (bytes.length > BUNDLE_MAX_MANIFEST_BYTES) return { state: "too_large", detail: `bundle manifest exceeds ${BUNDLE_MAX_MANIFEST_BYTES} bytes` };
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return { state: "invalid", detail: "bundle manifest is invalid UTF-8 or JSON" }; }
  const decoded = decodeAssetBundleManifest(parsed);
  if (!decoded.ok) return { state: "invalid", detail: decoded.issues.map((i) => `${i.code}: ${i.message}`).join("; ") };
  return { state: "ok", manifest: decoded.value, bytes, manifestSha256: createHash("sha256").update(bytes).digest("hex") };
}

export interface BundleTreeComparison { missing: string[]; extra: string[]; changed: string[]; }

export function compareBundleTree(manifest: AssetBundleManifestV1, actual: BundleTreeScan): BundleTreeComparison {
  const exp = new Map<string, TreeRecord>(
    manifest.members.map((m) => [m.path, m.kind === "dir" ? ["d", m.path] : ["f", m.path, m.size, m.sha256, m.executable]]),
  );
  const seen = new Map<string, TreeRecord>(actual.records.map((r) => [r[1], r]));
  const missing: string[] = [], extra: string[] = [], changed: string[] = [];
  for (const [p, r] of exp) {
    const f = seen.get(p);
    if (!f) missing.push(p);
    else if (JSON.stringify(r) !== JSON.stringify(f)) changed.push(p);
  }
  for (const p of seen.keys()) if (!exp.has(p)) extra.push(p);
  const cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  return { missing: missing.sort(cmp), extra: extra.sort(cmp), changed: changed.sort(cmp) };
}

export interface BundlePageMetadata { bundleRoot: string; bundleManifest: string; bundleSha256: string; bundleManifestSha256: string; }

export function bundleMetadataFromFields(
  fields: Readonly<Record<string, string>>,
): { ok: true; metadata: BundlePageMetadata } | { ok: false; detail: string } {
  const { bundle_root: bundleRoot, bundle_manifest: bundleManifest, bundle_sha256: bundleSha256, bundle_manifest_sha256: bundleManifestSha256 } = fields;
  if (!bundleRoot || !bundleManifest || !bundleSha256 || !bundleManifestSha256) {
    return { ok: false, detail: "asset_kind bundle requires bundle_root, bundle_manifest, bundle_sha256, and bundle_manifest_sha256" };
  }
  const rIssue = bundleRootPathIssue(bundleRoot);
  if (rIssue) return { ok: false, detail: `bundle_root is invalid: ${rIssue}` };
  const mIssues = portabilityIssues(bundleManifest);
  if (mIssues.length) return { ok: false, detail: `bundle_manifest is invalid: ${mIssues.join("; ")}` };
  if (!/^[0-9a-f]{64}$/.test(bundleSha256) || !/^[0-9a-f]{64}$/.test(bundleManifestSha256)) {
    return { ok: false, detail: "bundle_sha256 and bundle_manifest_sha256 must be 64-character lowercase sha256 digests" };
  }
  if (bundleManifest === bundleRoot || bundleManifest.startsWith(`${bundleRoot.replace(/\/+$/, "")}/`)) {
    return { ok: false, detail: "bundle_manifest must live outside bundle_root" };
  }
  return { ok: true, metadata: { bundleRoot, bundleManifest, bundleSha256, bundleManifestSha256 } };
}

export function manifestIdentityIssues(
  manifest: AssetBundleManifestV1,
  expected: { ownerKind: "project" | "area" | "resource"; ownerId: string; slug: string; rootRelPath: string; entry: string },
): string[] {
  const out: string[] = [];
  if (manifest.kind !== ASSET_BUNDLE_KIND) out.push(`manifest kind must be ${ASSET_BUNDLE_KIND}`);
  if (manifest.ownerKind !== expected.ownerKind) out.push("manifest ownerKind does not match the page owner");
  if (manifest.ownerId !== expected.ownerId) out.push("manifest ownerId does not match the page owner");
  if (manifest.slug !== expected.slug) out.push("manifest slug does not match the asset page slug");
  if (manifest.rootRelPath !== expected.rootRelPath) out.push("manifest rootRelPath does not match bundle_root");
  if (manifest.entry !== expected.entry) out.push("manifest entry does not match the page rel_path");
  return out;
}

export function entryMember(manifest: AssetBundleManifestV1): { size: number; sha256: string } | null {
  if (bundleMemberPathIssue(manifest.entry) !== null) return null;
  const m = manifest.members.find((c) => c.path === manifest.entry);
  return m?.kind === "file" ? { size: m.size, sha256: m.sha256 } : null;
}
