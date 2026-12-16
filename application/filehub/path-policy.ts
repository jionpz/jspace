import { lstatSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import type { FilehubExcludedEntry } from "../../core/contracts/filehub-plan.ts";
import { foldFilehubName, matchExcludedPath, type FilehubPolicy } from "../../core/contracts/filehub-policy.ts";

// application/filehub/path-policy.ts — shared path policy for the filehub
// scanner, bundle preflight and bundle traversal. Keep this heuristic in one
// place so staging cannot copy a path that check refuses to read.

/** Heuristic restricted directory check (segments literally named secrets/credentials),
 *  distinct from file-level heuristics like `isRestrictedPath` so legitimate owners
 *  like `projects/secret` are not falsely masked. */
export function isRestrictedDir(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").toLowerCase().split("/");
  return segments.some((segment) => segment === "secrets" || segment === "credentials");
}

/** Heuristic restricted path, not a content DLP. It names locations that bundle
 *  staging must refuse and check must never read on a page/manifest's demand. */
export function isRestrictedPath(relPath: string): boolean {
  if (isRestrictedDir(relPath)) return true;
  const segments = relPath.toLowerCase().split("/");
  const base = segments.at(-1) ?? "";
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    /\.(pem|key|p12|pfx)$/.test(base) ||
    /^id_(rsa|ed25519)/.test(base) ||
    base.includes("credential") ||
    base.includes("secret")
  );
}

/** Paths inside the managed bundle metadata directory are program-owned and
 *  never bundle members. */
export function isBundleMetadataPath(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/");
  for (let index = 0; index + 1 < segments.length; index++) {
    if (segments[index] === ".jspace" && segments[index + 1] === "bundles") return true;
  }
  return false;
}

// The same read boundary is used by the audit and both plan builders. A
// traversal can visit ancestors of its scope; content reads cannot.
type ExclusionOptions = { excludedPaths?: readonly string[] };
const foldPath = (p: string): string => foldFilehubName(
  posix.normalize(p.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, ""),
);

export function filehubScopePrefix(scope?: string): string | undefined {
  const value = scope?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!value || value === "all") return undefined;
  for (const [label, dir] of [["project:", "projects"], ["area:", "areas"], ["resource:", "resources"]] as const) {
    if (value.startsWith(label)) return `${dir}/${value.slice(label.length)}`;
  }
  return value;
}

export function filehubPathInScope(path: string, prefix?: string): boolean {
  const rel = posix.normalize(path.replace(/\\/g, "/"));
  return !prefix || rel === prefix || rel.startsWith(`${prefix}/`);
}

export function filehubPathIntersectsScope(path: string, prefix?: string): boolean {
  return !prefix || filehubPathInScope(path, prefix) || filehubPathInScope(prefix, path);
}

export function checkPathExcluded(
  policy: FilehubPolicy | null,
  opts: ExclusionOptions,
  relPath: string,
  isDir: boolean,
): { kind: FilehubExcludedEntry["kind"]; reason: string } | null {
  const norm = posix.normalize(relPath.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, "");
  if (!norm || norm === ".") return null;
  if (isDir ? isRestrictedDir(norm) : isRestrictedPath(norm)) {
    return { kind: "sensitive", reason: "matches restricted/sensitive path policy" };
  }
  const byPolicy = matchExcludedPath(policy, norm);
  if (byPolicy) {
    return { kind: byPolicy.sensitive ? "sensitive" : "policy_excluded", reason: byPolicy.reason };
  }
  const folded = foldPath(norm);
  const matched = opts.excludedPaths?.find((raw) => {
    const ex = foldPath(raw);
    return ex !== "." && ex !== "" && (folded === ex || folded.startsWith(`${ex}/`));
  });
  return matched === undefined
    ? null
    : { kind: "policy_excluded", reason: `excluded via audit options (${matched})` };
}

export function filehubTreeTouchesExcluded(policy: FilehubPolicy | null, opts: ExclusionOptions, dir: string): boolean {
  const folded = foldPath(dir);
  return checkPathExcluded(policy, opts, dir, true) !== null ||
    [...(opts.excludedPaths ?? []), ...(policy?.excluded_paths ?? []).map((ex) => ex.path)]
      .some((ex) => foldPath(ex).startsWith(`${folded}/`));
}

/** Filesystem paths used for recovery may not link into another owner or into
 * a tree excluded by its lexical location. Caller must also check policy. */
export function filehubPlainPath(rootReal: string, relativePath: string): string | undefined {
  const rel = relativePath.replace(/\\/g, "/");
  if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return undefined;
  let abs = rootReal;
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === "..") return undefined;
    abs = join(abs, part);
    try {
      if (lstatSync(abs).isSymbolicLink()) return undefined;
    } catch { return undefined; }
  }
  return abs;
}
