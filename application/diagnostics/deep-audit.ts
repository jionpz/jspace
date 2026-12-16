// application/diagnostics/deep-audit.ts — shared cross-store audit engine (`doctor --deep`, `filehub check`, `memory check`).
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { checkStatus, countFindings, type CheckCoverage, type CheckFinding, type CheckStatus, type CoverageState } from "../../core/contracts/check.ts";
import { extractAssetContextFromPage } from "../../core/contracts/asset-context.ts";
import type { RegistryDiagnostic } from "../../core/contracts/diagnostics.ts";
import {
  canShareAcrossOwners,
  foldFilehubName,
  isExceptionPath,
  resolveFilehubConcept,
  type FilehubOwner,
  type FilehubPolicy,
} from "../../core/contracts/filehub-policy.ts";
import type {
  FilehubExcludedEntry,
  FilehubInventorySummary,
  FilehubTopLevelDirEntry,
} from "../../core/contracts/filehub-plan.ts";
import type { GbrainDeps, GbrainListOptions, GbrainPage } from "../../core/contracts/gbrain.ts";
import {
  classifyMemoryPage, declaresSupersedes, derivedSourceSlug, hasInactiveStatus, isKnowledgeRole,
  lifecycleTags, memoryOwnerEquals, memoryRole, parseMemoryMarkdown, provenanceTags, supersedesTargets,
  uniqueTags, type MemoryRole, type ParsedMemoryMarkdown,
} from "../../core/contracts/memory.ts";
import { mapLimit } from "../concurrency.ts";
import { bundleMetadataFromFields, compareBundleTree, readBundleManifest, scanBundleTree } from "../filehub/bundle.ts";
import { ASSET_NAV_START, isSupportPath, normalizeIndexRelPath, parseOwnerIndex, resolveOwnerIndexPath, type ParsedOwnerIndex } from "../filehub/index-parse.ts";
import {
  checkPathExcluded, filehubPathInScope, filehubPathIntersectsScope, filehubPlainPath, filehubTreeTouchesExcluded,
  isBundleMetadataPath,
} from "../filehub/path-policy.ts";
import { refreshOwnerAssetNav } from "../filehub/refresh.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { resolveKnownOwners } from "../registry/known-owners.ts";
import { readFilehubPolicy } from "../filehub/policy.ts";

const PAGE_LIMIT = 100, MAX_PAGES = 50, MAX_ROWS = 5000, MAX_DERIVED = 200, CONCURRENCY = 8, SOFT_LIMIT = 16 * 1024;
const DEFAULT_DEPTH_SOFT_LIMIT = 3, DEFAULT_WIDTH_SOFT_LIMIT = 30;
const DEFAULT_SINCE = "2026-10-19T00:00:00+08:00";
const STATE_HEADINGS = ["## 这个项目是什么·解决什么", "## 现在到哪了", "## 下一步", "## 执行层"] as const;
const STATUS_TAGS = new Set(["status:provisional", "status:settled", "status:superseded", "status:deprecated", "status:archived"]);
const JSPACE_ROOT_RE = /^(project|knowledge|profile|assets|records)\//;

export interface FilehubRegistryProject { id: string; asset_rel_path: string; status: string; }
export interface FilehubCheckInput { root: string | null; projects: readonly FilehubRegistryProject[] | null; registryIssue?: string; }
export interface FilehubCheckOptions {
  pageLimit?: number;
  maxListPages?: number;
  maxListRows?: number;
  cursor?: GbrainListOptions["cursor"];
  maxScanObjects?: number;
  depthSoftLimit?: number;
  widthSoftLimit?: number;
  excludedPaths?: readonly string[];
  /** Enable V9-continuation incremental governance rules (context placeholder, stale owner nav, owner-root pileup). */
  includeGovernanceRules?: boolean;
  /** Minimum uncategorized files in owner root before `filehub.owner_root_pileup` is emitted (default 5). */
  ownerRootPileupThreshold?: number;
  /** Limit backing reads, not just the findings shown, for historical recovery. */
  readScopePrefix?: string;
}
export interface FilehubCheckReport {
  schema_version: 1; status: CheckStatus;
  coverage: {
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
    memory: CheckCoverage & { scanned_rows: number; active_asset_pages: number; nextCursor?: GbrainListOptions["cursor"] };
    domains?: {
      projects: CoverageState;
      areas: CoverageState;
      resources: CoverageState;
      archive: CoverageState;
      inbox: CoverageState;
      excluded?: CoverageState;
    };
  };
  counts: { index_rows: number; findings: ReturnType<typeof countFindings> };
  findings: CheckFinding[];
}
export interface MemoryCheckOptions {
  pageLimit?: number; maxListPages?: number; maxListRows?: number; stateSoftLimitBytes?: number;
  maxDerivedPages?: number; knownOwners?: { projects: readonly string[]; domains: readonly string[] }; enforcementSince?: string;
}
export interface MemoryCheckReport {
  schema_version: 1; status: CheckStatus;
  coverage: { pages: CheckCoverage & { scanned_rows: number; owned_pages: number }; owners: CheckCoverage; filehub: CheckCoverage; backlinks: CheckCoverage; derived: CheckCoverage };
  counts: { owned_pages: number; by_role: Partial<Record<MemoryRole, number>>; historical_metadata_pages: number; derived_inspected: number; findings: ReturnType<typeof countFindings> };
  findings: CheckFinding[];
}

const sha256File = (abs: string): string => {
  const h = createHash("sha256");
  const fd = openSync(abs, "r");
  try {
    const buf = Buffer.allocUnsafe(65536);
    for (let n = 0; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
};
const withinDir = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};
const isMonday = (v: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === v && d.getUTCDay() === 1;
};
const roleRoutingTag = (r: MemoryRole): string | null =>
  r === "project-state" ? "project" : r === "profile" ? "profile" : r === "asset" ? "asset"
    : r === "weekly-consolidate" || r === "weekly-retro" ? "weekly" : isKnowledgeRole(r) ? "knowledge" : null;
const isResourcesPath = (value: string): boolean => {
  const rel = posix.normalize(normalizeIndexRelPath(value)).replace(/^\/+/, "").toLowerCase();
  return rel === "resources" || rel.startsWith("resources/");
};

function safeConfinedFile(rootReal: string, relPath: string): { ok: true; abs: string } | { ok: false; reason: string } {
  const abs = resolve(rootReal, relPath);
  if (!withinDir(abs, rootReal)) return { ok: false, reason: "escapes filehub root" };
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch (e) { const c = (e as NodeJS.ErrnoException).code; return { ok: false, reason: c === "ENOENT" ? "missing" : `unreadable (${c ?? "error"})` }; }
  if (st.isSymbolicLink()) return { ok: false, reason: "symlink not allowed as asset target" };
  if (!st.isFile()) return { ok: false, reason: "not a regular file" };
  try { return withinDir(realpathSync(abs), rootReal) ? { ok: true, abs } : { ok: false, reason: "realpath escapes filehub" }; }
  catch { return { ok: false, reason: "realpath unreadable" }; }
}

interface OwnerSubdirInfo {
  rel: string;
  ownerRootRel: string;
  relFromOwner: string;
  depth: number;
  childDirCount: number;
  isEmpty: boolean;
}

function ownerTagFromRootRel(ownerRootRel: string): FilehubOwner | null {
  const parts = ownerRootRel.split("/");
  if (parts.length !== 2) return null;
  const [prefix, id] = parts;
  if (!id) return null;
  if (prefix === "projects") return `project:${id}`;
  if (prefix === "areas") return `area:${id}`;
  if (prefix === "resources") return `resource:${id}`;
  return null;
}

function classifyDirAgainstPolicy(
  policy: FilehubPolicy,
  owner: FilehubOwner,
  relFromOwner: string,
):
  | { kind: "approved" }
  | { kind: "deprecated"; conceptId: string; replacementId: string | null }
  | { kind: "synonym"; conceptId: string; canonicalSegment: string }
  | { kind: "unapproved" }
  | { kind: "ok" } {
  const parts = relFromOwner.split("/").filter(Boolean);
  let parentId: string | null = null;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    const folded = foldFilehubName(seg);
    const bySeg = policy.concepts.find((c) => c.owner === owner && c.parent_id === parentId && foldFilehubName(c.segment) === folded);
    if (bySeg) {
      if (bySeg.status === "deprecated") return { kind: "deprecated", conceptId: bySeg.id, replacementId: bySeg.replacement_id };
      parentId = bySeg.id;
      continue;
    }
    const byAlias = resolveFilehubConcept(policy, owner, parentId, seg);
    if (byAlias) {
      if (byAlias.status === "deprecated") return { kind: "deprecated", conceptId: byAlias.id, replacementId: byAlias.replacement_id };
      return { kind: "synonym", conceptId: byAlias.id, canonicalSegment: byAlias.segment };
    }
    if (policy.concepts.some((c) => c.owner === owner && c.status === "active") && policy.authorization.allow_new_subcategories !== true) {
      return { kind: "unapproved" };
    }
    return { kind: "ok" };
  }
  return { kind: "approved" };
}

const STANDARD_TOP_DIRS = new Set(["projects", "areas", "resources", "archive", "_inbox"]);

function collectDiskAssets(
  rootReal: string,
  projects: readonly FilehubRegistryProject[] | null,
  policy: FilehubPolicy | null,
  opts: FilehubCheckOptions,
) {
  const maxScanObjects = opts.maxScanObjects;
  const inScope = (rel: string) => filehubPathInScope(rel, opts.readScopePrefix);
  const intersectsScope = (rel: string) => filehubPathIntersectsScope(rel, opts.readScopePrefix);
  const ownerRoots = new Set<string>(projects?.map((p) => p.asset_rel_path.replace(/\\/g, "/").replace(/\/+$/, "")) ?? []);
  const diskFiles = new Set<string>(), unreadable: string[] = [];
  const ownerAssetFiles = new Map<string, number>();
  const subdirs: OwnerSubdirInfo[] = [];
  const topLevelLooseFiles: string[] = [];
  const topLevelNonStandardDirs: FilehubTopLevelDirEntry[] = [];
  const excludedPaths: FilehubExcludedEntry[] = [];
  const seenExcluded = new Set<string>();
  const addExcluded = (entry: FilehubExcludedEntry) => {
    if (seenExcluded.has(entry.path)) return;
    seenExcluded.add(entry.path);
    excludedPaths.push(entry);
  };

  let invalidResourcesRoot = false, invalidArchiveRoot = false, invalidInboxRoot = false, truncatedFiles = false;
  let archiveFiles = 0;
  const domainState: Record<"projects" | "areas" | "resources" | "archive" | "inbox", CoverageState> = {
    projects: "not_applicable",
    areas: "not_applicable",
    resources: "not_applicable",
    archive: "not_applicable",
    inbox: "not_applicable",
  };
  const validRoots = new Set<string>();
  for (const prefix of ["projects", "areas", "resources"] as const) {
    if (!intersectsScope(prefix)) continue;
    const excluded = checkPathExcluded(policy, opts, prefix, true);
    if (excluded) {
      if (existsSync(join(rootReal, prefix))) addExcluded({ path: prefix, coverage: "excluded", ...excluded });
      domainState[prefix] = "excluded";
      continue;
    }
    const abs = join(rootReal, prefix);
    let rootStat: ReturnType<typeof lstatSync>;
    try { rootStat = lstatSync(abs); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && prefix === "resources") invalidResourcesRoot = true; continue; }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      if (prefix === "resources") { invalidResourcesRoot = true; domainState.resources = "partial"; }
      else domainState[prefix] = "partial";
      continue;
    }
    validRoots.add(prefix);
    domainState[prefix] = "complete";
    try {
      for (const n of readdirSync(abs)) {
        if (n.startsWith(".")) continue;
        const relOwner = `${prefix}/${n}`;
        if (!intersectsScope(relOwner) || checkPathExcluded(policy, opts, relOwner, true)) continue;
        try { const st = lstatSync(join(abs, n)); if (!st.isSymbolicLink() && st.isDirectory()) ownerRoots.add(relOwner); } catch { /* skip */ }
      }
    } catch { domainState[prefix] = "partial"; }
  }
  const owners: Array<{ ownerRootRel: string; indexRel: string; indexAbs: string; rawContent: string; parsed: ParsedOwnerIndex }> = [];
  let scannedObjects = 0;

  const walkOwnerTree = (absDir: string, ownerRootRel: string | null, depth: number, domainKey: "projects" | "areas" | "resources" | "archive") => {
    if (maxScanObjects !== undefined && scannedObjects >= maxScanObjects) { truncatedFiles = true; domainState[domainKey] = "partial"; return; }
    const relDir = relative(rootReal, absDir).replace(/\\/g, "/");
    if (relDir && relDir !== "." && !STANDARD_TOP_DIRS.has(relDir)) {
      const dirExcl = checkPathExcluded(policy, opts, relDir, true);
      if (dirExcl) {
        addExcluded({ path: relDir, coverage: "excluded", kind: dirExcl.kind, reason: dirExcl.reason });
        return;
      }
    }
    let entries: string[];
    try { entries = readdirSync(absDir); } catch { unreadable.push(relDir); domainState[domainKey] = "partial"; return; }
    let visibleCount = 0;
    let childDirCount = 0;
    for (const name of entries) {
      if (maxScanObjects !== undefined && scannedObjects >= maxScanObjects) { truncatedFiles = true; domainState[domainKey] = "partial"; break; }
      if (name.startsWith(".")) continue;
      const abs = join(absDir, name), rel = relative(rootReal, abs).replace(/\\/g, "/");
      if (!intersectsScope(rel) || isBundleMetadataPath(rel)) continue;
      visibleCount++;
      scannedObjects++;
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(abs); } catch { unreadable.push(rel); domainState[domainKey] = "partial"; continue; }
      if (st.isSymbolicLink()) {
        addExcluded({ path: rel, coverage: "excluded", kind: "out_of_scope_symlink", reason: "symlink is not followed" });
        continue;
      }
      const entryExcl = checkPathExcluded(policy, opts, rel, st.isDirectory());
      if (entryExcl) {
        addExcluded({ path: rel, coverage: "excluded", kind: entryExcl.kind, reason: entryExcl.reason });
        continue;
      }
      if (st.isDirectory()) {
        childDirCount++;
        const nextOwner = ownerRootRel ?? (depth === 0 && domainKey !== "archive" ? rel : null);
        const nextDepth = ownerRootRel ? depth + 1 : 0;
        walkOwnerTree(abs, nextOwner, nextDepth, domainKey);
      } else if (st.isFile() && inScope(rel) && name !== "index.md" && name !== "README.md" && !name.endsWith(".extract.md")) {
        if (domainKey === "archive") {
          archiveFiles++;
        } else {
          diskFiles.add(rel);
          if (ownerRootRel) ownerAssetFiles.set(ownerRootRel, (ownerAssetFiles.get(ownerRootRel) ?? 0) + 1);
        }
      }
    }
    if (ownerRootRel && depth > 0 && relDir.startsWith(`${ownerRootRel}/`)) {
      subdirs.push({
        rel: relDir,
        ownerRootRel,
        relFromOwner: relDir.slice(ownerRootRel.length + 1),
        depth,
        childDirCount,
        isEmpty: visibleCount === 0,
      });
    } else if (ownerRootRel && depth === 0 && childDirCount > 0) {
      subdirs.push({
        rel: relDir,
        ownerRootRel,
        relFromOwner: "",
        depth: 0,
        childDirCount,
        isEmpty: false,
      });
    }
  };

  let topEntries: string[] = [];
  try {
    topEntries = readdirSync(rootReal).sort();
  } catch {
    unreadable.push(".");
  }
  for (const name of topEntries) {
    if (name.startsWith(".") || !intersectsScope(name)) continue;
    scannedObjects++;
    if (STANDARD_TOP_DIRS.has(name) || name === "README.md") continue;
    const abs = join(rootReal, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(abs);
    } catch {
      unreadable.push(name);
      continue;
    }
    if (st.isSymbolicLink()) {
      addExcluded({ path: name, coverage: "excluded", kind: "out_of_scope_symlink", reason: "top-level symlink is not followed" });
      topLevelNonStandardDirs.push({ path: name, kind: "symlink", coverage: "excluded", reason: "top-level symlink is not followed" });
      continue;
    }
    const topExcl = checkPathExcluded(policy, opts, name, st.isDirectory());
    if (st.isDirectory()) {
      if (topExcl) {
        addExcluded({ path: name, coverage: "excluded", kind: topExcl.kind, reason: topExcl.reason });
        topLevelNonStandardDirs.push({
          path: name,
          kind: topExcl.kind === "sensitive" ? "excluded_sensitive" : "excluded_policy",
          coverage: "excluded",
          reason: topExcl.reason,
        });
        continue;
      }
      let inner: string[];
      try {
        inner = readdirSync(abs);
      } catch {
        unreadable.push(name);
        continue;
      }
      const hasVisible = inner.some((child) => !child.startsWith("."));
      topLevelNonStandardDirs.push({
        path: name,
        kind: hasVisible ? "non_empty" : "empty",
        coverage: "complete",
      });
      continue;
    }
    if (st.isFile() && !name.endsWith(".extract.md")) {
      if (topExcl) {
        addExcluded({ path: name, coverage: "excluded", kind: topExcl.kind, reason: topExcl.reason });
      } else {
        topLevelLooseFiles.push(name);
      }
    }
  }

  for (const dir of ["projects", "areas", "resources"] as const) {
    if (!validRoots.has(dir)) continue;
    walkOwnerTree(join(rootReal, dir), null, 0, dir);
  }
  const archiveAbs = join(rootReal, "archive");
  const archiveExcl = checkPathExcluded(policy, opts, "archive", true);
  if (archiveExcl && intersectsScope("archive") && existsSync(archiveAbs)) {
    addExcluded({ path: "archive", coverage: "excluded", ...archiveExcl });
    domainState.archive = "excluded";
  }
  if (intersectsScope("archive") && !archiveExcl) try {
    const archiveSt = lstatSync(archiveAbs);
    if (archiveSt.isSymbolicLink() || !archiveSt.isDirectory()) {
      invalidArchiveRoot = true;
      domainState.archive = "partial";
    } else {
      domainState.archive = "complete";
      walkOwnerTree(archiveAbs, null, 0, "archive");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") { invalidArchiveRoot = true; domainState.archive = "partial"; }
  }
  const inboxAbs = join(rootReal, "_inbox");
  const inboxExcl = checkPathExcluded(policy, opts, "_inbox", true);
  if (inboxExcl && intersectsScope("_inbox") && existsSync(inboxAbs)) {
    addExcluded({ path: "_inbox", coverage: "excluded", ...inboxExcl });
    domainState.inbox = "excluded";
  }
  if (intersectsScope("_inbox") && !inboxExcl) try {
    const inboxSt = lstatSync(inboxAbs);
    if (inboxSt.isSymbolicLink() || !inboxSt.isDirectory()) {
      invalidInboxRoot = true;
      domainState.inbox = "partial";
    } else {
      domainState.inbox = "complete";
      try {
        for (const name of readdirSync(inboxAbs)) {
          if (name.startsWith(".") || name === "README.md") continue;
          const rel = `_inbox/${name}`;
          if (!intersectsScope(rel)) continue;
          const excluded = checkPathExcluded(policy, opts, rel, false);
          if (excluded) { addExcluded({ path: rel, coverage: "excluded", ...excluded }); continue; }
          const abs = join(inboxAbs, name);
          let st: ReturnType<typeof lstatSync>;
          try { st = lstatSync(abs); } catch { unreadable.push(`_inbox/${name}`); domainState.inbox = "partial"; continue; }
          if (st.isDirectory() && existsSync(join(abs, ".skip-inbox-tidy"))) continue;
          scannedObjects++;
        }
      } catch { unreadable.push("_inbox"); domainState.inbox = "partial"; }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") { invalidInboxRoot = true; domainState.inbox = "partial"; }
  }

  for (const ownerRootRel of [...ownerRoots].sort()) {
    if (invalidResourcesRoot && isResourcesPath(ownerRootRel)) continue;
    if (!intersectsScope(ownerRootRel) || checkPathExcluded(policy, opts, ownerRootRel, true)) continue;
    const indexRel = `${ownerRootRel}/index.md`;
    if (checkPathExcluded(policy, opts, indexRel, false) || !filehubPlainPath(rootReal, indexRel)) continue;
    const check = safeConfinedFile(rootReal, indexRel);
    if (!check.ok) continue;
    try {
      const rawContent = readFileSync(check.abs, "utf-8");
      owners.push({ ownerRootRel, indexRel, indexAbs: check.abs, rawContent, parsed: parseOwnerIndex(rawContent) });
    }
    catch { unreadable.push(indexRel); }
  }
  return {
    owners,
    ownerRoots,
    ownerAssetFiles,
    subdirs,
    diskFiles,
    unreadable,
    scannedObjects,
    archiveFiles,
    topLevelLooseFiles: topLevelLooseFiles.sort(),
    topLevelNonStandardDirs: topLevelNonStandardDirs.sort((a, b) => a.path.localeCompare(b.path)),
    excludedPaths: excludedPaths.sort((a, b) => a.path.localeCompare(b.path)),
    invalidResourcesRoot,
    invalidArchiveRoot,
    invalidInboxRoot,
    truncatedFiles,
    domainState,
  };
}

function verifyBundleAgainstRoot(
  rootReal: string,
  manifestRel: string,
  invalidResourcesRoot: boolean,
  expAgg: string,
  expManSha: string,
  canRead: (rel: string, tree: boolean) => boolean,
): { ok: true; memberPaths: string[] } | { ok: false; detail: string; excluded?: true } {
  if (!canRead(manifestRel, false)) return { ok: false, excluded: true, detail: "manifest outside audit read boundary" };
  if (!filehubPlainPath(rootReal, manifestRel)) return { ok: false, detail: "bundle manifest is missing or linked" };
  if (invalidResourcesRoot && isResourcesPath(manifestRel)) return { ok: false, detail: `bundle manifest ${manifestRel}: resources root is invalid` };
  const read = readBundleManifest(rootReal, manifestRel);
  if (read.state !== "ok" || !read.manifest) return { ok: false, detail: `bundle manifest ${manifestRel}: ${read.detail ?? read.state}` };
  if (invalidResourcesRoot && isResourcesPath(read.manifest.rootRelPath)) return { ok: false, detail: `bundle tree ${read.manifest.rootRelPath}: resources root is invalid` };
  if (expManSha && read.manifestSha256 !== expManSha) return { ok: false, detail: `bundle manifest sha256 mismatch for ${manifestRel}` };
  if (expAgg && read.manifest.aggregateSha256 !== expAgg) return { ok: false, detail: `bundle aggregate sha256 mismatch for ${manifestRel}` };
  if (!canRead(read.manifest.rootRelPath, true)) return { ok: false, excluded: true, detail: "bundle outside audit read boundary" };
  const rootAbs = filehubPlainPath(rootReal, read.manifest.rootRelPath);
  if (!rootAbs) return { ok: false, detail: "bundle root is missing or linked" };
  const scan = scanBundleTree(rootAbs);
  if (scan.state !== "ok") return { ok: false, detail: `bundle tree ${read.manifest.rootRelPath}: ${scan.detail ?? scan.code ?? "error"}` };
  if (expAgg && (scan.aggregateSha256 ?? read.manifest.aggregateSha256) !== expAgg) return { ok: false, detail: `bundle member sha256 mismatch for ${read.manifest.rootRelPath}` };
  const diff = compareBundleTree(read.manifest, scan);
  if (diff.missing.length || diff.changed.length || diff.extra.length) return { ok: false, detail: `bundle tree drift under ${read.manifest.rootRelPath}` };
  return { ok: true, memberPaths: read.manifest.members.filter((m) => m.kind === "file").map((m) => `${read.manifest!.rootRelPath}/${m.path}`) };
}

export async function auditFilehubStore(gbrain: GbrainDeps, input: FilehubCheckInput, opts: FilehubCheckOptions = {}): Promise<FilehubCheckReport> {
  const findings: CheckFinding[] = [];
  const registryState: CheckCoverage = input.projects === null ? { state: "unknown", detail: input.registryIssue ?? "hub.json unavailable" } : { state: "complete" };
  if (input.projects === null) findings.push({ code: "filehub.registry.unreadable", severity: "unknown", message: input.registryIssue ?? "hub.json unavailable" });
  if (!input.root || !existsSync(input.root)) {
    findings.push({ code: input.root ? "filehub.missing" : "filehub.root.unregistered", severity: input.root ? "error" : "unknown", message: input.root ? `filehub root does not exist: ${input.root}` : "no filehub registered" });
    return {
      schema_version: 1, status: checkStatus(findings, false),
      coverage: { files: { state: input.root ? "complete" : "not_applicable", scanned_objects: 0, asset_files: 0, indexes: 0, verified_bundles: 0 }, registry: registryState, memory: { state: "unknown", scanned_rows: 0, active_asset_pages: 0 } },
      counts: { index_rows: 0, findings: countFindings(findings) }, findings,
    };
  }

  const rootReal = realpathSync(input.root);
  const policy = readFilehubPolicy(rootReal);
  const policyVal = policy.status === "ok" ? policy.value : null;
  if (policy.status === "invalid") findings.push({ code: "filehub.policy.invalid", severity: "error", path: ".jspace/policy.json", message: `filehub policy invalid (${policy.issues.map((i) => `${i.path}: ${i.message}`).join("; ")})` });
  const {
    owners, ownerAssetFiles, subdirs, diskFiles, unreadable, scannedObjects, archiveFiles,
    topLevelLooseFiles, topLevelNonStandardDirs, excludedPaths,
    invalidResourcesRoot, invalidArchiveRoot, invalidInboxRoot, truncatedFiles, domainState,
  } = collectDiskAssets(rootReal, input.projects, policyVal, opts);
  if (invalidResourcesRoot) findings.push({ code: "filehub.resources_root_invalid", severity: "warning", path: "resources", message: "resources root must be a real directory; symlink or non-directory was skipped" });
  if (invalidArchiveRoot) findings.push({ code: "filehub.archive_root_invalid", severity: "warning", path: "archive", message: "archive root must be a real directory; symlink or non-directory was skipped" });
  if (invalidInboxRoot) findings.push({ code: "filehub.inbox_invalid", severity: "warning", path: "_inbox", message: "_inbox root must be a real directory; symlink or non-directory was skipped" });
  if (truncatedFiles) findings.push({ code: "filehub.files.partial", severity: "unknown", message: `filehub disk scan reached maxScanObjects (${opts.maxScanObjects}); file coverage is partial` });
  for (const u of unreadable) findings.push({ code: "filehub.unreadable", severity: "warning", path: u, message: `unreadable path: ${u}` });
  for (const rel of topLevelLooseFiles) {
    findings.push({
      code: "filehub.top_level.loose_file",
      severity: "warning",
      path: rel,
      message: `unregistered file at filehub top level: ${rel}`,
    });
  }
  for (const dirEntry of topLevelNonStandardDirs) {
    if (dirEntry.coverage === "excluded") continue;
    if (dirEntry.kind === "empty") {
      findings.push({
        code: "filehub.top_level.empty_dir",
        severity: "warning",
        path: dirEntry.path,
        message: `empty non-standard directory at filehub top level: ${dirEntry.path}`,
      });
    } else if (dirEntry.kind === "non_empty") {
      findings.push({
        code: "filehub.top_level.nonstandard_dir",
        severity: "warning",
        path: dirEntry.path,
        message: `non-standard directory at filehub top level: ${dirEntry.path}`,
      });
    }
  }

  const canRead = (rel: string, isDir = false): boolean =>
    filehubPathInScope(rel, opts.readScopePrefix) && !checkPathExcluded(policyVal, opts, rel, isDir);
  // By definition an orphan page has no trusted index path. In a bounded
  // audit its body cannot be fetched just to guess which owner it belongs to.
  const bounded = Boolean(opts.readScopePrefix || opts.excludedPaths?.length || policyVal?.excluded_paths?.length || excludedPaths.length);
  const boundedSlugs = bounded
    ? [...new Set(owners.flatMap((owner) =>
        [...owner.parsed.current, ...owner.parsed.history]
          .filter((row) => canRead(resolveOwnerIndexPath(owner.ownerRootRel, row.path)))
          .map((row) => row.slug),
      ))].slice(0, opts.maxListRows ?? MAX_ROWS)
    : undefined;
  const listed = boundedSlugs === undefined
    ? await listPageInventory(gbrain, {
        limit: opts.pageLimit ?? PAGE_LIMIT,
        maxPages: opts.maxListPages ?? MAX_PAGES,
        maxRows: opts.maxListRows ?? MAX_ROWS,
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      })
    : undefined;
  const inv = listed ?? { rows: (boundedSlugs ?? []).map((slug) => ({ slug })), complete: false, error: undefined, nextCursor: undefined };
  if (inv.error !== undefined || (!bounded && !inv.complete)) findings.push({ code: "memory.pages.partial", severity: "unknown", message: inv.error ?? "gbrain page inventory incomplete" });

  const requestedSlugs = new Set(inv.rows.filter((row) => row.slug.startsWith("assets/")).map((row) => row.slug));
  const pageCache = new Map<string, GbrainPage>();
  let pageReadFailed = false, pageResponded = false;
  for (const { slug, res } of await mapLimit([...requestedSlugs], CONCURRENCY, async (slug) => ({ slug, res: await gbrain.getPage(slug) }))) {
    if (res.ok) pageCache.set(slug, res.page);
    if (res.ok || res.code === "not_found") pageResponded = true;
    else pageReadFailed = true;
  }
  const memoryUnavailable = inv.error !== undefined || (bounded && pageReadFailed && !pageResponded);
  const activeAssetPages = new Map<string, GbrainPage>();
  for (const [slug, page] of pageCache) {
    if (classifyMemoryPage(slug, uniqueTags([...page.tags, ...parseMemoryMarkdown(page.content).tags])) === "canonical") activeAssetPages.set(slug, page);
  }

  const indexedPaths = new Set<string>(), indexedSlugs = new Set<string>();
  const currentSlugs = new Set<string>();
  const currentSupersedesChecks: Array<{ rel: string; slug: string; supersedes: string }> = [];
  const ownerHasContextEnriched = new Map<string, boolean>();
  const ownerIndexSet = new Set(owners.map((o) => o.ownerRootRel));
  const verifiedBundleRoots = new Set<string>();
  const verifiedBundleAggregates = new Map<string, string>();
  const currentContentHashes = new Map<string, Array<{ rel: string; slug: string; ownerTag: FilehubOwner | null }>>();
  let indexRowCount = 0, verifiedBundles = 0;

  for (const [ownerRootRel, fileCount] of ownerAssetFiles) {
    if (fileCount > 0 && !ownerIndexSet.has(ownerRootRel)) {
      findings.push({ code: "filehub.index_missing", severity: "warning", path: `${ownerRootRel}/index.md`, message: `owner directory ${ownerRootRel} contains ${fileCount} asset(s) without index.md` });
    }
  }

  for (const owner of owners) {
    for (const iss of owner.parsed.issues) findings.push({ code: `index.${iss.code}`, severity: "warning", path: `${owner.indexRel}:${iss.line}`, message: iss.message });
    for (const row of owner.parsed.current) {
      const rel = resolveOwnerIndexPath(owner.ownerRootRel, row.path);
      if (!canRead(rel)) continue;
      indexRowCount++;
      indexedPaths.add(rel); indexedSlugs.add(row.slug); currentSlugs.add(row.slug);
      const diskCheck = invalidResourcesRoot && isResourcesPath(rel)
        ? { ok: false as const, reason: "resources root is invalid" }
        : safeConfinedFile(rootReal, rel);
      if (!diskCheck.ok) findings.push({ code: "asset.file_missing", severity: "error", path: rel, slug: row.slug, message: `indexed asset ${rel} missing/invalid (${diskCheck.reason})` });

      let page = pageCache.get(row.slug);
      if (bounded && !requestedSlugs.has(row.slug)) continue;
      if (!page && !inv.complete && !bounded) {
        const direct = await gbrain.getPage(row.slug);
        if (direct.ok) { page = direct.page; pageCache.set(row.slug, page); }
      }
      if (!page) { findings.push({ code: "asset.page_missing", severity: "error", path: rel, slug: row.slug, message: `indexed slug ${row.slug} has no gbrain page` }); continue; }

      const parsed = parseMemoryMarkdown(page.content), tags = uniqueTags([...page.tags, ...parsed.tags]);
      if (hasInactiveStatus(tags)) findings.push({ code: "asset.page_inactive", severity: "error", slug: row.slug, path: rel, message: `current index row ${owner.indexRel}:${row.line} points to inactive page ${row.slug}` });
      if (!tags.includes("asset")) findings.push({ code: "asset.tag_missing", severity: "error", slug: row.slug, message: `asset page ${row.slug} is missing required "asset" tag` });
      const pageRel = parsed.fields.rel_path?.replace(/\\/g, "/");
      if (pageRel !== rel) findings.push({ code: "asset.rel_path_mismatch", severity: "error", slug: row.slug, path: rel, message: `page rel_path (${pageRel ?? "<missing>"}) != indexed path (${rel})` });
      const assetCtx = extractAssetContextFromPage(page.content, tags);
      if (assetCtx.supersedes) {
        currentSupersedesChecks.push({ rel, slug: row.slug, supersedes: assetCtx.supersedes });
      }
      if (
        assetCtx.contextState === "complete" ||
        Boolean(parsed.fields.purpose || parsed.fields.produced_at || parsed.fields.workstream || parsed.fields.concept_id || parsed.fields.doc_ref)
      ) {
        ownerHasContextEnriched.set(owner.ownerRootRel, true);
      }
      if (opts.includeGovernanceRules && (assetCtx.contextState === "placeholder" || assetCtx.contextState === "missing")) {
        findings.push({
          code: "asset.context_placeholder",
          severity: "warning",
          path: rel,
          slug: row.slug,
          message: `asset ${row.slug} (${rel}) has ${assetCtx.contextState === "placeholder" ? "placeholder summary" : "missing business summary"}; enrich business context`,
        });
      }

      if (parsed.fields.asset_kind === "bundle") {
        const bm = bundleMetadataFromFields(parsed.fields);
        if (!bm.ok) findings.push({ code: "bundle.metadata_invalid", severity: "error", slug: row.slug, message: bm.detail });
        else {
          const chk = verifyBundleAgainstRoot(
            rootReal, bm.metadata.bundleManifest, invalidResourcesRoot, bm.metadata.bundleSha256, bm.metadata.bundleManifestSha256,
            (rel, tree) => canRead(rel, tree) && (!tree || !filehubTreeTouchesExcluded(policyVal, opts, rel)),
          );
          if (!chk.ok) {
            if (chk.excluded) continue;
            findings.push({ code: "bundle.verify_failed", severity: "error", slug: row.slug, message: chk.detail });
          } else {
            verifiedBundles++;
            verifiedBundleRoots.add(bm.metadata.bundleRoot);
            verifiedBundleAggregates.set(row.slug, bm.metadata.bundleSha256);
            for (const mp of chk.memberPaths) indexedPaths.add(mp);
          }
        }
      } else if (diskCheck.ok && filehubPlainPath(rootReal, rel)) {
        const diskSha = sha256File(diskCheck.abs);
        if (parsed.fields.source_sha256 && diskSha !== parsed.fields.source_sha256) {
          findings.push({ code: "asset.sha256_mismatch", severity: "warning", path: rel, slug: row.slug, message: `source_sha256 mismatch for ${rel}` });
        }
        const ownerTag = ownerTagFromRootRel(owner.ownerRootRel);
        const entries = currentContentHashes.get(diskSha) ?? [];
        if (!entries.some((e) => e.rel === rel)) entries.push({ rel, slug: row.slug, ownerTag });
        currentContentHashes.set(diskSha, entries);
      }
    }
    for (const h of owner.parsed.history) {
      const hRel = resolveOwnerIndexPath(owner.ownerRootRel, h.path);
      if (!canRead(hRel)) continue;
      indexedPaths.add(hRel);
      let histPage = pageCache.get(h.slug);
      if (!histPage && !inv.complete && !bounded) {
        const direct = await gbrain.getPage(h.slug);
        if (direct.ok) { histPage = direct.page; pageCache.set(h.slug, histPage); }
      }
      if (histPage) {
        const hTags = uniqueTags([...histPage.tags, ...parseMemoryMarkdown(histPage.content).tags]);
        if (!hasInactiveStatus(hTags)) {
          findings.push({
            code: "asset.version_status_mismatch",
            severity: "warning",
            path: hRel,
            slug: h.slug,
            message: `history row ${owner.indexRel}:${h.line} references ${h.slug}, which is still active in GBrain`,
          });
        }
      }
    }
    for (const ref of owner.parsed.references) {
      if (ref.kind !== "relative") continue;
      const targetNoAnchor = ref.target.split("#")[0] ?? "";
      const refRel = posix.normalize(posix.join(owner.ownerRootRel, targetNoAnchor));
      if (!canRead(refRel)) continue;
      const diskCheck = invalidResourcesRoot && isResourcesPath(refRel)
        ? { ok: false as const, reason: "resources root is invalid" }
        : safeConfinedFile(rootReal, refRel);
      if (!diskCheck.ok) {
        findings.push({
          code: "asset.reference_broken",
          severity: "warning",
          path: refRel,
          ...(ref.slug ? { slug: ref.slug } : {}),
          message: `reference in ${owner.indexRel}:${ref.line} target missing/invalid (${diskCheck.reason})`,
        });
        continue;
      }
      if (ref.digest) {
        if (ref.digest.algorithm === "sha256") {
          if (filehubPlainPath(rootReal, refRel) && sha256File(diskCheck.abs) !== ref.digest.value) {
            findings.push({
              code: "asset.reference_digest_mismatch",
              severity: "warning",
              path: refRel,
              ...(ref.slug ? { slug: ref.slug } : {}),
              message: `reference sha256 mismatch for ${refRel} in ${owner.indexRel}:${ref.line}`,
            });
          }
        } else if (ref.slug) {
          const agg = verifiedBundleAggregates.get(ref.slug);
          if (agg && agg !== ref.digest.value) {
            findings.push({
              code: "asset.reference_digest_mismatch",
              severity: "warning",
              path: refRel,
              slug: ref.slug,
              message: `reference bundle-sha256 mismatch for ${refRel} in ${owner.indexRel}:${ref.line}`,
            });
          }
        }
      }
    }
  }

  for (const item of currentSupersedesChecks) {
    if (currentSlugs.has(item.supersedes)) {
      findings.push({
        code: "asset.version_status_mismatch",
        severity: "warning",
        path: item.rel,
        slug: item.slug,
        message: `current asset ${item.slug} declares supersedes ${item.supersedes}, but ${item.supersedes} is still listed as current in owner index.md`,
      });
      continue;
    }
    let oldPage = pageCache.get(item.supersedes);
    if (!oldPage && !inv.complete && !bounded) {
      const direct = await gbrain.getPage(item.supersedes);
      if (direct.ok) {
        oldPage = direct.page;
        pageCache.set(item.supersedes, oldPage);
      }
    }
    if (oldPage) {
      const oldTags = uniqueTags([...oldPage.tags, ...parseMemoryMarkdown(oldPage.content).tags]);
      if (!hasInactiveStatus(oldTags)) {
        findings.push({
          code: "asset.version_status_mismatch",
          severity: "warning",
          path: item.rel,
          slug: item.slug,
          message: `current asset ${item.slug} declares supersedes ${item.supersedes}, but ${item.supersedes} is still active without status:superseded/deprecated/archived`,
        });
      }
    }
  }

  for (const [, entries] of currentContentHashes) {
    if (entries.length < 2) continue;
    const primary = entries[0]!;
    for (const dup of entries.slice(1)) {
      const sameOwner = primary.ownerTag !== null && primary.ownerTag === dup.ownerTag;
      const canShare =
        primary.ownerTag !== null &&
        dup.ownerTag !== null &&
        canShareAcrossOwners(policyVal, primary.ownerTag, dup.ownerTag);
      if (!sameOwner && !canShare) continue;
      findings.push({
        code: "filehub.structure.duplicate_content",
        severity: "warning",
        path: dup.rel,
        slug: dup.slug,
        message: `duplicate canonical asset bytes matching ${primary.rel} (${primary.slug}); consider reference reuse`,
      });
    }
  }

  const supportPathsByOwner = new Map<string, readonly string[]>(
    owners.map((o) => [o.ownerRootRel, o.parsed.supportPaths]),
  );
  let supportPathsDeclared = 0;
  for (const o of owners) supportPathsDeclared += o.parsed.supportPaths.length;

  const depthSoftLimit = opts.depthSoftLimit ?? DEFAULT_DEPTH_SOFT_LIMIT;
  const widthSoftLimit = opts.widthSoftLimit ?? DEFAULT_WIDTH_SOFT_LIMIT;
  for (const dir of subdirs) {
    const insideBundle = [...verifiedBundleRoots].some((br) => dir.rel === br || dir.rel.startsWith(`${br}/`));
    if (insideBundle) continue;
    const ownerSupportPaths = supportPathsByOwner.get(dir.ownerRootRel) ?? [];
    if (dir.relFromOwner !== "" && isSupportPath(dir.ownerRootRel, dir.rel, ownerSupportPaths)) continue;
    const ownerTag = ownerTagFromRootRel(dir.ownerRootRel);
    const exempt =
      policyVal !== null &&
      ownerTag !== null &&
      dir.relFromOwner !== "" &&
      (isExceptionPath(policyVal, ownerTag, dir.relFromOwner) ||
        policyVal.exceptions.some(
          (ex) =>
            ex.owner === ownerTag &&
            ex.path !== undefined &&
            ex.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").startsWith(`${dir.relFromOwner}/`),
        ));
    if (exempt) continue;
    if (dir.childDirCount > widthSoftLimit) {
      findings.push({
        code: "filehub.structure.width_hint",
        severity: "warning",
        path: dir.rel,
        message: `directory ${dir.rel} has ${dir.childDirCount} child directories (soft limit ${widthSoftLimit})`,
      });
    }
    if (!dir.relFromOwner) continue;
    if (dir.isEmpty) {
      findings.push({
        code: "filehub.structure.empty_dir",
        severity: "warning",
        path: dir.rel,
        message: `empty subdirectory under owner root: ${dir.rel}`,
      });
    }
    if (dir.depth > depthSoftLimit) {
      findings.push({
        code: "filehub.structure.depth_hint",
        severity: "warning",
        path: dir.rel,
        message: `directory ${dir.rel} is ${dir.depth} levels below owner root (soft limit ${depthSoftLimit})`,
      });
    }
    if (policy.status === "ok" && ownerTag !== null) {
      const cls = classifyDirAgainstPolicy(policy.value, ownerTag, dir.relFromOwner);
      if (cls.kind === "deprecated") {
        findings.push({
          code: "filehub.structure.deprecated_concept",
          severity: "warning",
          path: dir.rel,
          message: `directory ${dir.rel} matches deprecated policy concept "${cls.conceptId}"${cls.replacementId ? ` (replacement: "${cls.replacementId}")` : ""}`,
        });
      } else if (cls.kind === "synonym") {
        findings.push({
          code: "filehub.structure.synonym_dir",
          severity: "warning",
          path: dir.rel,
          message: `directory ${dir.rel} matches alias/label of concept "${cls.conceptId}" (canonical segment "${cls.canonicalSegment}")`,
        });
      } else if (cls.kind === "unapproved") {
        findings.push({
          code: "filehub.structure.unapproved_dir",
          severity: "warning",
          path: dir.rel,
          message: `directory ${dir.rel} is not declared as a concept or exception in .jspace/policy.json`,
        });
      }
    }
  }

  for (const [slug, page] of activeAssetPages) {
    if (indexedSlugs.has(slug)) continue;
    const rel = parseMemoryMarkdown(page.content).fields.rel_path ?? "";
    findings.push({ code: "asset.page_unindexed", severity: "warning", slug, ...(rel ? { path: rel } : {}), message: `active gbrain asset page ${slug} is not listed in any owner index.md` });
  }
  let ownerUnindexedFiles = 0;
  let ownerRootUnindexedFiles = 0;
  let supportPathFiles = 0;
  for (const rel of diskFiles) {
    if (indexedPaths.has(rel)) continue;
    const parts = rel.split("/");
    const ownerRoot =
      parts.length >= 3 && (parts[0] === "projects" || parts[0] === "areas" || parts[0] === "resources")
        ? `${parts[0]}/${parts[1]}`
        : null;
    if (ownerRoot) {
      const ownerSupport = supportPathsByOwner.get(ownerRoot) ?? [];
      if (isSupportPath(ownerRoot, rel, ownerSupport)) {
        supportPathFiles++;
        continue;
      }
      ownerUnindexedFiles++;
      if (!rel.slice(ownerRoot.length + 1).includes("/")) {
        ownerRootUnindexedFiles++;
      }
    }
    findings.push({ code: "asset.unindexed", severity: "warning", path: rel, message: `filehub asset not indexed in owner index.md: ${rel}` });
  }

  if (opts.includeGovernanceRules) {
    if (inv.error === undefined && !pageReadFailed) {
      for (const owner of owners) {
        const rows = [...owner.parsed.current, ...owner.parsed.history];
        if (rows.length === 0 || (bounded && rows.some((row) =>
          !canRead(resolveOwnerIndexPath(owner.ownerRootRel, row.path)) || !requestedSlugs.has(row.slug),
        ))) continue;
        const hasNavBlock = owner.rawContent.includes(ASSET_NAV_START);
        const hasContextEnrichedRow = ownerHasContextEnriched.get(owner.ownerRootRel) === true;
        if (!hasNavBlock && !hasContextEnrichedRow) continue;
        const navCheck = await refreshOwnerAssetNav(rootReal, owner.ownerRootRel, {
          gbrain,
          policy: policyVal,
          pageCache,
          dryRun: true,
        });
        if (navCheck.status === "would_update" || (hasContextEnrichedRow && navCheck.status === "would_insert")) {
          findings.push({
            code: "filehub.owner_nav_stale",
            severity: "warning",
            path: owner.indexRel,
            message: `derived owner asset navigation in ${owner.indexRel} is stale (${navCheck.status}); run filehub refresh`,
          });
        }
      }
    }

    const pileupLimit = Math.max(1, opts.ownerRootPileupThreshold ?? 5);
    for (const owner of owners) {
      const ownerTag = ownerTagFromRootRel(owner.ownerRootRel);
      const ownerSupport = supportPathsByOwner.get(owner.ownerRootRel) ?? [];
      const prefix = `${owner.ownerRootRel}/`;
      const directRootFiles = new Set<string>();
      const considerDirect = (relPath: string) => {
        if (!relPath.startsWith(prefix) || !canRead(relPath)) return;
        const withinOwner = relPath.slice(prefix.length);
        if (!withinOwner || withinOwner.includes("/")) return;
        if (withinOwner === "index.md" || withinOwner === "README.md") return;
        if (isSupportPath(owner.ownerRootRel, relPath, ownerSupport)) return;
        if (policyVal && ownerTag && isExceptionPath(policyVal, ownerTag, withinOwner)) return;
        directRootFiles.add(relPath);
      };
      for (const row of owner.parsed.current) {
        considerDirect(resolveOwnerIndexPath(owner.ownerRootRel, row.path));
      }
      for (const rel of diskFiles) {
        considerDirect(rel);
      }
      if (directRootFiles.size >= pileupLimit) {
        findings.push({
          code: "filehub.owner_root_pileup",
          severity: "warning",
          path: owner.ownerRootRel,
          message: `owner root ${owner.ownerRootRel} has ${directRootFiles.size} uncategorized asset(s) directly at root (threshold ${pileupLimit}); consider organizing by matter/concept`,
        });
      }
    }
  }

  const inventory: FilehubInventorySummary = {
    registered_current_assets: indexRowCount,
    owner_unindexed_files: ownerUnindexedFiles,
    owner_root_unindexed_files: ownerRootUnindexedFiles,
    top_level_loose_files: topLevelLooseFiles,
    top_level_nonstandard_dirs: topLevelNonStandardDirs,
    archive_files: archiveFiles,
    verified_bundles: verifiedBundles,
    support_paths_declared: supportPathsDeclared,
    support_path_files: supportPathFiles,
    unreadable_paths: unreadable,
    truncated: truncatedFiles,
    excluded_paths: excludedPaths,
  };

  const complete = inv.error === undefined && inv.complete && !pageReadFailed && unreadable.length === 0 && !invalidResourcesRoot && !invalidArchiveRoot && !invalidInboxRoot && !truncatedFiles;
  return {
    schema_version: 1, status: checkStatus(findings, complete),
    coverage: {
      files: {
        state: unreadable.length === 0 && !invalidResourcesRoot && !invalidArchiveRoot && !invalidInboxRoot && !truncatedFiles ? "complete" : "partial",
        scanned_objects: scannedObjects,
        asset_files: diskFiles.size,
        indexes: owners.length,
        verified_bundles: verifiedBundles,
        archive_files: archiveFiles,
        ...(truncatedFiles ? { truncated: true } : {}),
        ...(excludedPaths.length ? { excluded: excludedPaths } : {}),
        inventory,
      },
      registry: registryState,
      memory: {
        state: memoryUnavailable ? "unknown" : inv.complete && !pageReadFailed ? "complete" : "partial",
        ...(inv.error ? { detail: inv.error } : memoryUnavailable ? { detail: "included index pages could not be read" }
          : bounded ? { detail: "restricted to included index pages; orphan page audit skipped" } : {}),
        scanned_rows: inv.rows.length,
        active_asset_pages: activeAssetPages.size,
        ...(inv.nextCursor !== undefined ? { nextCursor: inv.nextCursor } : {}),
      },
      domains: {
        ...domainState,
        excluded: excludedPaths.length > 0 ? "excluded" : "not_applicable",
      },
    },
    counts: { index_rows: indexRowCount, findings: countFindings(findings) },
    findings,
  };
}

export async function auditMemoryStore(gbrain: GbrainDeps, filehubRoot: string | null, opts: MemoryCheckOptions = {}): Promise<MemoryCheckReport> {
  const findings: CheckFinding[] = [];
  const sinceMs = Date.parse(opts.enforcementSince ?? DEFAULT_SINCE);
  const knownProj = new Set(opts.knownOwners?.projects ?? []), knownDom = new Set(opts.knownOwners?.domains ?? []);
  const inv = await listPageInventory(gbrain, { limit: opts.pageLimit ?? PAGE_LIMIT, maxPages: opts.maxListPages ?? MAX_PAGES, maxRows: opts.maxListRows ?? MAX_ROWS });
  if (inv.error !== undefined || !inv.complete) findings.push({ code: "memory.pages.partial", severity: "unknown", message: inv.error ?? "gbrain page inventory incomplete" });

  const ownedRows = inv.rows.filter((r) => JSPACE_ROOT_RE.test(r.slug));
  const derivedRows = inv.rows.filter((r) => r.slug.startsWith("atoms/") || r.slug.startsWith("extracts/"));
  const byRole: Partial<Record<MemoryRole, number>> = {};
  let historicalPages = 0, readFailures = 0;
  const activeBySlug = new Map<string, { page: GbrainPage; parsed: ParsedMemoryMarkdown; tags: string[] }>(), inactiveSlugs: string[] = [];

  for (const { row, res } of await mapLimit(ownedRows, CONCURRENCY, async (row) => ({ row, res: await gbrain.getPage(row.slug) }))) {
    if (!res.ok) { readFailures++; findings.push({ code: "memory.page_unreadable", severity: "unknown", slug: row.slug, message: `could not read ${row.slug}: ${res.code} (${res.message})` }); continue; }
    const page = res.page, role = memoryRole(page.slug);
    if (role !== null) byRole[role] = (byRole[role] ?? 0) + 1;
    if (role === "unknown-owned" || role === null) { findings.push({ code: "memory.slug.unsupported", severity: "error", slug: page.slug, message: `unsupported slug ${page.slug}` }); continue; }

    const parsed = parseMemoryMarkdown(page.content), tags = uniqueTags([...page.tags, ...parsed.tags]);
    const isCurrent = page.updatedAt !== undefined && Number.isFinite(Date.parse(page.updatedAt)) && Date.parse(page.updatedAt) >= sinceMs;
    if (!isCurrent) historicalPages++;
    if (hasInactiveStatus(tags)) inactiveSlugs.push(page.slug); else activeBySlug.set(page.slug, { page, parsed, tags });

    if (isCurrent) {
      if (!parsed.tags.length) findings.push({ code: "memory.frontmatter.tags_missing", severity: "error", slug: page.slug, message: "frontmatter must declare tags" });
      if (!parsed.fields.source) findings.push({ code: "memory.frontmatter.source_missing", severity: "error", slug: page.slug, message: "frontmatter source missing" });
      if (!parsed.fields.project && role !== "knowledge") findings.push({ code: "memory.frontmatter.project_missing", severity: "error", slug: page.slug, message: "frontmatter project missing" });
      const prov = provenanceTags(tags);
      if (prov.length !== 1) findings.push({ code: "memory.provenance.invalid", severity: "error", slug: page.slug, message: `expected 1 provenance tag, found ${prov.length}` });
      const rt = roleRoutingTag(role);
      if (rt && !tags.includes(rt)) findings.push({ code: "memory.routing_tag.missing", severity: "error", slug: page.slug, message: `role ${role} requires tag ${rt}` });
    }
    const statuses = lifecycleTags(tags);
    if (statuses.length > 1) findings.push({ code: "memory.lifecycle.multiple_status", severity: "error", slug: page.slug, message: `multiple status tags: ${statuses.join(", ")}` });
    const badSt = statuses.filter((s) => !STATUS_TAGS.has(s));
    if (badSt.length) findings.push({ code: "memory.lifecycle.unknown_status", severity: "error", slug: page.slug, message: `unsupported status tag(s): ${badSt.join(", ")}` });

    if (role === "project-state") {
      const pid = page.slug.split("/")[1];
      if (!memoryOwnerEquals(parsed.fields.project, pid) && isCurrent) findings.push({ code: "memory.project.mismatch", severity: "error", slug: page.slug, message: `frontmatter project must match ${pid}` });
      const lines = parsed.body.split("\n").map((l) => l.trim());
      for (const h of STATE_HEADINGS) if (!lines.includes(h)) findings.push({ code: "memory.state.skeleton_missing", severity: "warning", slug: page.slug, message: `state card missing ${h}` });
      if (Buffer.byteLength(page.content, "utf-8") > (opts.stateSoftLimitBytes ?? SOFT_LIMIT)) findings.push({ code: "memory.state.size_soft_limit", severity: "warning", slug: page.slug, message: "state card exceeds 16 KiB soft limit" });
    } else if (role === "knowledge" && parsed.fields.project && opts.knownOwners && !knownProj.has(parsed.fields.project) && !knownDom.has(parsed.fields.project)) {
      findings.push({ code: "memory.project.unknown", severity: "warning", slug: page.slug, message: `unknown project "${parsed.fields.project}"` });
    } else if ((role === "weekly-consolidate" || role === "weekly-retro") && !isMonday(page.slug.split("/")[2] ?? "")) {
      findings.push({ code: "memory.weekly.non_monday", severity: "error", slug: page.slug, message: "weekly record slug must use a Monday ISO date" });
    }
  }

  for (const [slug, info] of activeBySlug) {
    if (supersedesTargets(info.parsed.body).includes(slug)) findings.push({ code: "memory.supersedes.self", severity: "error", slug, message: "page cannot supersede itself" });
  }
  for (const oldSlug of inactiveSlugs) {
    if ([...activeBySlug.entries()].filter(([, i]) => declaresSupersedes(i.parsed.body, oldSlug)).length > 1) {
      findings.push({ code: "memory.supersedes.multiple", severity: "warning", slug: oldSlug, message: `multiple active pages declare Supersedes: [[${oldSlug}]]` });
    }
  }
  const maxDerived = opts.maxDerivedPages ?? MAX_DERIVED, derivedSample = derivedRows.slice(0, maxDerived);
  for (const { row, res } of await mapLimit(derivedSample, CONCURRENCY, async (row) => ({ row, res: await gbrain.getPage(row.slug) }))) {
    if (res.ok && !derivedSourceSlug(parseMemoryMarkdown(res.page.content).fields)) {
      findings.push({ code: "memory.derived.source_missing", severity: "warning", slug: row.slug, message: `derived page ${row.slug} has no source_slug` });
    }
  }

  const complete = inv.error === undefined && inv.complete && readFailures === 0;
  return {
    schema_version: 1, status: checkStatus(findings, complete),
    coverage: {
      pages: { state: inv.error ? "unknown" : complete ? "complete" : "partial", ...(inv.error ? { detail: inv.error } : {}), scanned_rows: inv.rows.length, owned_pages: ownedRows.length },
      owners: opts.knownOwners ? { state: "complete" } : { state: "unknown", detail: "knownOwners registry unavailable" },
      filehub: filehubRoot && existsSync(filehubRoot) ? { state: "complete" } : { state: "not_applicable", detail: "filehub root not present" },
      backlinks: { state: "not_applicable" },
      derived: { state: derivedRows.length > maxDerived ? "partial" : "complete" },
    },
    counts: { owned_pages: ownedRows.length, by_role: byRole, historical_metadata_pages: historicalPages, derived_inspected: derivedSample.length, findings: countFindings(findings) },
    findings,
  };
}

export function renderAuditReport(label: string, status: CheckStatus, findings: readonly CheckFinding[], extras: string[] = []): { lines: string[]; exitCode?: number } {
  const c = countFindings(findings);
  return {
    lines: [
      `${label}: ${status} (${c.error} error(s), ${c.warning} warning(s), ${c.unknown} unknown); read-only`,
      ...extras,
      ...findings.map((f) => `  [${f.severity}] ${f.code}${f.slug ? ` (${f.slug})` : f.path ? ` (${f.path})` : ""}: ${f.message}`),
    ],
    ...(status === "ok" ? {} : { exitCode: 1 }),
  };
}

export async function deepAuditWorkbench(root: string, gbrain: GbrainDeps): Promise<{ diagnostics: RegistryDiagnostic[]; filehub: FilehubCheckReport; memory: MemoryCheckReport }> {
  const reads = readWorkbenchState(root), projects = reads.hub.status === "ok" ? reads.hub.value.projects : null;
  const fhRoot = resolveFilehubRoot(root), knownOwners = resolveKnownOwners(root) ?? undefined;
  const [filehub, memory] = await Promise.all([auditFilehubStore(gbrain, { root: fhRoot, projects }), auditMemoryStore(gbrain, fhRoot, knownOwners ? { knownOwners } : {})]);
  const seen = new Set<string>(), diagnostics: RegistryDiagnostic[] = [];
  for (const [list, fb] of [[filehub.findings, "filehub"], [memory.findings, "memory"]] as const) {
    for (const f of list) {
      if (f.code === "filehub.policy.invalid") continue;
      const k = `${f.code}:${f.slug ?? ""}:${f.path ?? ""}:${f.message}`;
      if (seen.has(k)) continue;
      seen.add(k);
      diagnostics.push({ code: f.code, severity: f.severity === "error" ? "error" : "warning", path: f.slug ?? f.path ?? fb, message: f.message });
    }
  }
  return { diagnostics, filehub, memory };
}
