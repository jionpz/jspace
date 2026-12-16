// application/filehub/backfill.ts — read-only historical context recovery,
// first-class candidate routing, immutable scoped batch authorization, and outcome reporting (#133).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, posix } from "node:path";
import {
  extractAssetContextFromPage,
  isIsoDate,
  isPlaceholderAssetSummary,
  validateAssetEvidenceStatus,
  validateProducedAt,
  validateSupersedesSlug,
  type AssetBusinessContext,
  type AssetContextState,
} from "../../core/contracts/asset-context.ts";
import {
  createFilehubPlanAuthorization,
  decodeFilehubGovernancePlan,
  type FilehubExcludedEntry,
  type FilehubGovernancePlanV1,
  type FilehubPlanActionKind,
  type FilehubPlanCoverage,
  type FilehubPlanItem,
} from "../../core/contracts/filehub-plan.ts";
import {
  canShareAcrossOwners,
  type FilehubOwner,
  type FilehubPolicy,
} from "../../core/contracts/filehub-policy.ts";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import { auditFilehubStore, type FilehubCheckInput } from "../diagnostics/deep-audit.ts";
import { readJournals } from "../ingest/journal.ts";
import {
  checkPathExcluded, filehubPathInScope, filehubPathIntersectsScope, filehubPlainPath, filehubScopePrefix, filehubTreeTouchesExcluded,
} from "./path-policy.ts";
import { localStamp } from "../time.ts";
import { scanBundleTree } from "./bundle.ts";
import { parseOwnerIndex, resolveOwnerIndexPath } from "./index-parse.ts";
import type { applyFilehubPlan } from "./migrate.ts";
import {
  buildFilehubPlan,
  FILEHUB_UNVERIFIED_BOUNDARIES,
  type FilehubPlanOptions,
} from "./plan.ts";
import { readFilehubPolicy } from "./policy.ts";

export interface BackfillAnnotation {
  sourcePath: string;
  slug?: string;
  action?:
    | "enrich_context"
    | "relocate_asset"
    | "register_bundle"
    | "declare_support_path"
    | "declare_exception"
    | "register_unindexed";
  targetPath?: string;
  targetOwner?: string;
  bundleEntry?: string;
  supportPath?: string;
  exceptionReason?: string;
  context?: AssetBusinessContext;
}

export interface BackfillOptions extends FilehubPlanOptions {
  annotations?: readonly BackfillAnnotation[];
  wbRoot?: string;
}

export interface BackfillNeedsContextEntry {
  owner: string;
  path: string;
  slug: string;
  contextState: AssetContextState;
  degradedReasons: string[];
  ingestedAt?: string;
  sourceLabel?: string;
}

export interface FilehubBackfillReport {
  plan: FilehubGovernancePlanV1;
  lowRiskItemIds: string[];
  isolatedItemIds: string[];
  needsManualContext: BackfillNeedsContextEntry[];
  excludedPaths: FilehubExcludedEntry[];
  externalDependencyWarnings: Array<{ path: string; reason: string }>;
  policyRevision: number | null;
  coverage: FilehubPlanCoverage;
}

export interface FilehubBatchStatusSummary {
  committed: number;
  unchanged: number;
  needs_context: number;
  exempted: number;
  ambiguous_or_skipped: number;
  failed_or_conflict: number;
  excluded: number;
  coverage: FilehubPlanCoverage;
}

export type UnindexedDirectoryKind = "periodic_logs" | "code_bundle" | "scaffolding" | "mixed";

const EXTERNAL_DEP_EXTENSIONS = new Set([
  ".dwg",
  ".dxf",
  ".step",
  ".stp",
  ".sldprt",
  ".sldasm",
  ".pcbdoc",
  ".schdoc",
  ".kicad_pro",
  ".kicad_pcb",
  ".psd",
  ".ai",
  ".indd",
  ".prproj",
  ".aep",
  ".mpp",
  ".pbix",
]);

const LOG_DIR_RE = /(?:^|[-_/])(log|logs|daily|status|snapshot|日志|快照|巡检)(?:$|[-_/])/i;
const SCAFFOLD_DIR_RE = /(?:^|[-_/])(scripts|tools|bin|config|templates|scaffold|build|dist|hooks)(?:$|[-_/])/i;
const DATE_STAMPED_RE = /^\d{4}-\d{2}-\d{2}(?:[-_.]|$)/;
const LOG_FILE_EXTS = new Set([".md", ".txt", ".log", ".json", ".csv"]);
const CODE_SCRIPT_EXTS = new Set([".sh", ".py", ".ts", ".js", ".mjs", ".cjs", ".go", ".rs", ".c", ".cpp", ".h", ".yaml", ".yml", ".toml", ".json"]);
const SCAFFOLD_EXTS = new Set([".sh", ".py", ".ts", ".js", ".yaml", ".yml", ".toml", ".json", ".ini", ".cfg", ".css", ".html", ".sql"]);
const SUITE_MARKERS = new Set(["package.json", "pyproject.toml", "Makefile", "Cargo.toml", "go.mod"]);

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
}

function safeFileSha256(absPath: string): string | undefined {
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return sha256Hex(readFileSync(absPath));
  } catch {
    return undefined;
  }
}

function ownerFromRelPath(relPath: string): FilehubOwner | null {
  const parts = normRel(relPath).split("/").filter(Boolean);
  if (parts.length < 2 || !parts[1]) return null;
  if (parts[0] === "projects") return `project:${parts[1]}`;
  if (parts[0] === "areas") return `area:${parts[1]}`;
  if (parts[0] === "resources") return `resource:${parts[1]}`;
  return null;
}

function ownerRootFromRelPath(relPath: string): string | null {
  const parts = normRel(relPath).split("/").filter(Boolean);
  if (parts.length < 2 || !parts[1]) return null;
  if (parts[0] === "projects" || parts[0] === "areas" || parts[0] === "resources") {
    return `${parts[0]}/${parts[1]}`;
  }
  return null;
}

/** Conservative external-dependency heuristic by extension (CAD, EDA, Adobe, MS Project, PowerBI). */
export function hasExternalDependencyRisk(relPath: string): string | null {
  const ext = extname(normRel(relPath)).toLowerCase();
  if (EXTERNAL_DEP_EXTENSIONS.has(ext)) {
    return `${ext} files may hold unverified external links (CAD/EDA/design/native project paths); keep in place unless cleanup is explicitly authorized`;
  }
  return null;
}

/** Classify an unindexed owner subdirectory into first-class FileHub backfill routing buckets. */
export function classifyUnindexedDirectory(
  dirRel: string,
  files: readonly string[],
  dirAbs?: string,
): UnindexedDirectoryKind {
  let effectiveFiles = files;
  let bundleScanOk = true;
  if (dirAbs) {
    const scan = scanBundleTree(dirAbs);
    if (scan.state === "ok") {
      if (scan.files.length > 0) effectiveFiles = scan.files.map((f) => f.path);
    } else {
      bundleScanOk = false;
    }
  }
  if (effectiveFiles.length === 0) return "mixed";
  const bases = effectiveFiles.map((f) => basename(f));
  const exts = bases.map((b) => extname(b).toLowerCase());

  const dateStampedCount = bases.filter((b) => DATE_STAMPED_RE.test(b)).length;
  const allLogExt = exts.every((e) => LOG_FILE_EXTS.has(e));
  if (
    (effectiveFiles.length >= 3 && dateStampedCount / effectiveFiles.length >= 0.7 && allLogExt) ||
    (LOG_DIR_RE.test(normRel(dirRel)) && allLogExt && dateStampedCount >= 2)
  ) {
    return "periodic_logs";
  }

  const hasSuiteMarker = bases.some((b) => SUITE_MARKERS.has(b));
  const hasReadme = bases.some((b) => b.toLowerCase() === "readme.md");
  const codeCount = exts.filter((e) => CODE_SCRIPT_EXTS.has(e)).length;
  if (bundleScanOk && ((hasReadme && codeCount >= 1) || (hasSuiteMarker && effectiveFiles.length >= 2))) {
    return "code_bundle";
  }

  if (
    SCAFFOLD_DIR_RE.test(normRel(dirRel)) ||
    exts.every((e) => SCAFFOLD_EXTS.has(e))
  ) {
    return "scaffolding";
  }

  return "mixed";
}

function validateAnnotation(ann: BackfillAnnotation): string | null {
  if (!ann.sourcePath || !ann.sourcePath.trim()) return "annotation sourcePath must be non-empty";
  if (ann.context) {
    if (ann.context.producedAt !== undefined) {
      const err = validateProducedAt(ann.context.producedAt);
      if (err) return `invalid annotation producedAt for ${ann.sourcePath}: ${err}`;
    }
    if (ann.context.evidenceStatus !== undefined) {
      const err = validateAssetEvidenceStatus(ann.context.evidenceStatus);
      if (err) return `invalid annotation evidenceStatus for ${ann.sourcePath}: ${err}`;
    }
    if (ann.context.supersedes !== undefined) {
      const err = validateSupersedesSlug(ann.context.supersedes, ann.slug);
      if (err) return `invalid annotation supersedes for ${ann.sourcePath}: ${err}`;
    }
    if (ann.context.purpose !== undefined && isPlaceholderAssetSummary(ann.context.purpose)) {
      return `annotation purpose for ${ann.sourcePath} must not be a placeholder summary`;
    }
  }
  return null;
}

function versionStemKey(relPath: string): { dir: string; stem: string; ext: string } {
  const norm = normRel(relPath);
  const dir = posix.dirname(norm);
  const base = basename(norm);
  const ext = extname(base);
  const noExt = ext ? base.slice(0, -ext.length) : base;
  const stem = noExt
    .replace(/^\d{4}-\d{2}-\d{2}[-_]?/, "")
    .replace(/[-_.]?v\d+$/i, "")
    .toLowerCase();
  return { dir, stem: stem || noExt.toLowerCase(), ext: ext.toLowerCase() };
}

function collectOwnerIndexPaths(rootReal: string, policy: FilehubPolicy | null, opts: BackfillOptions): string[] {
  const out: string[] = [];
  for (const dom of ["projects", "areas", "resources"]) {
    if (!filehubPathIntersectsScope(dom, opts.readScopePrefix) || checkPathExcluded(policy, opts, dom, true)) continue;
    const domAbs = filehubPlainPath(rootReal, dom);
    if (!domAbs) continue;
    let names: string[];
    try { names = readdirSync(domAbs); } catch { continue; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const ownerRel = [dom, n].join("/");
      const idxRel = [ownerRel, "index.md"].join("/");
      if (!filehubPathIntersectsScope(ownerRel, opts.readScopePrefix) ||
          checkPathExcluded(policy, opts, ownerRel, true) ||
          checkPathExcluded(policy, opts, idxRel, false)) continue;
      const idxAbs = filehubPlainPath(rootReal, idxRel);
      if (!idxAbs) continue;
      try {
        const st = lstatSync(idxAbs);
        if (!st.isSymbolicLink() && st.isFile()) out.push(idxRel);
      } catch { /* skip */ }
    }
  }
  return out.sort();
}

function makePlanItem(
  core: Omit<FilehubPlanItem, "id">,
): FilehubPlanItem {
  const id = `item-${sha256Hex(JSON.stringify(core)).slice(0, 12)}`;
  return { id, ...core };
}

/** Generate a strictly read-only historical backfill & context-recovery plan
 *  with first-class routing for logs/scaffolding/bundles and low-risk vs isolated split (#133). */
export async function buildFilehubBackfillPlan(
  gbrain: GbrainDeps,
  input: FilehubCheckInput,
  opts: BackfillOptions = {},
): Promise<FilehubBackfillReport> {
  // Give the mechanical and semantic passes the same read scope.
  const scopePrefix = filehubScopePrefix(opts.scope);
  const readOpts = { ...opts, ...(scopePrefix ? { readScopePrefix: scopePrefix } : {}) };
  const basePlan = await buildFilehubPlan(gbrain, input, readOpts);
  const report = await auditFilehubStore(gbrain, input, readOpts);
  const rootReal = input.root && existsSync(input.root) ? realpathSync(input.root) : null;
  const policyRead = rootReal ? readFilehubPolicy(rootReal) : null;
  const policy: FilehubPolicy | null = policyRead?.status === "ok" ? policyRead.value : null;
  const policyRevision = policy?.revision ?? null;
  const canRead = (rel: string, isDir = false): boolean =>
    filehubPathInScope(rel, scopePrefix) && !checkPathExcluded(policy, opts, rel, isDir);
  const bounded = Boolean(scopePrefix || opts.excludedPaths?.length || policy?.excluded_paths?.length || report.coverage.files.excluded?.length);
  const indexHash = (rel: string): string | undefined => {
    if (!rootReal || checkPathExcluded(policy, opts, rel, false)) return undefined;
    const abs = filehubPlainPath(rootReal, rel);
    return abs ? safeFileSha256(abs) : undefined;
  };

  // Read workbench ingest journals read-only for provenance recovery (ingestedAt / sourceLabel only, NEVER producedAt).
  const ingestByRel = new Map<string, { ingestedAt?: string; sourceLabel?: string }>();
  const ingestBySlug = new Map<string, { ingestedAt?: string; sourceLabel?: string }>();
  // Journals do not have owner-scoped lookup; bounded recovery sticks to
  // its allowed indexes and GBrain pages rather than reading unrelated history.
  if (!bounded && opts.wbRoot && existsSync(opts.wbRoot)) {
    try {
      for (const j of readJournals(opts.wbRoot).records) {
        if (j.status !== "committed") continue;
        const rawDate = (j.updatedAt || j.createdAt || "").slice(0, 10);
        const ingestedAt = isIsoDate(rawDate) ? rawDate : undefined;
        const entry = { ...(ingestedAt ? { ingestedAt } : {}), sourceLabel: j.source };
        ingestByRel.set(normRel(j.relPath), entry);
        ingestBySlug.set(j.slug, entry);
      }
    } catch { /* read-only best effort */ }
  }

  const annByPath = new Map<string, BackfillAnnotation>();
  const annBySlug = new Map<string, BackfillAnnotation>();
  for (const ann of opts.annotations ?? []) {
    const err = validateAnnotation(ann);
    if (err) throw new Error(err);
    annByPath.set(normRel(ann.sourcePath), ann);
    if (ann.slug) annBySlug.set(ann.slug, ann);
  }

  const items: FilehubPlanItem[] = [];
  const lowRiskSet = new Set<string>();
  const isolatedSet = new Set<string>();
  const needsManualContext: BackfillNeedsContextEntry[] = [];
  const externalDependencyWarnings: Array<{ path: string; reason: string }> = [];
  const externalWarnSeen = new Set<string>();
  const pushExtWarn = (path: string, reason: string) => {
    if (externalWarnSeen.has(path)) return;
    externalWarnSeen.add(path);
    externalDependencyWarnings.push({ path, reason });
  };

  const pageCache = new Map<string, GbrainPage>();
  const readPageCached = async (slug: string): Promise<GbrainPage | null> => {
    if (pageCache.has(slug)) return pageCache.get(slug)!;
    try {
      const res = await gbrain.getPage(slug);
      if (res.ok) {
        pageCache.set(slug, res.page);
        return res.page;
      }
    } catch { /* unavailable */ }
    return null;
  };

  // 1. Registered current assets: recover metadata from GBrain/index/journals + apply enrich/relocate annotations
  if (rootReal) {
    for (const idxRel of collectOwnerIndexPaths(rootReal, policy, readOpts)) {
      const ownerRootRel = idxRel.slice(0, -"/index.md".length);
      const owner = ownerFromRelPath(ownerRootRel) ?? "filehub";
      const idxAbs = filehubPlainPath(rootReal, idxRel);
      if (!idxAbs) continue;
      const indexBytes = readFileSync(idxAbs);
      const idxSha256 = sha256Hex(indexBytes);
      const parsedIdx = parseOwnerIndex(indexBytes.toString("utf-8"));

      for (const row of parsedIdx.current) {
        const assetRel = normRel(resolveOwnerIndexPath(ownerRootRel, row.path));
        if (!canRead(assetRel)) continue;
        const assetAbs = filehubPlainPath(rootReal, assetRel);
        if (!assetAbs) continue;
        const page = await readPageCached(row.slug);
        const assetSha256 = row.type === "bundle" ? undefined : safeFileSha256(assetAbs);
        const jInfo = ingestByRel.get(assetRel) ?? ingestBySlug.get(row.slug);
        const ingestedAt = jInfo?.ingestedAt ?? (isIsoDate(row.date) ? row.date : undefined);

        const extWarn = hasExternalDependencyRisk(assetRel);
        if (extWarn) pushExtWarn(assetRel, extWarn);

        const ann = annByPath.get(assetRel) ?? annBySlug.get(row.slug);
        if (ann) {
          const evStatus = ann.context?.evidenceStatus ?? "unknown";
          const deterministicEvidence = evStatus === "user_stated" || evStatus === "recorded_evidence";
          const wantsRelocate = ann.action === "relocate_asset" && Boolean(ann.targetPath);

          if (wantsRelocate && ann.targetPath) {
            if (!canRead(normRel(ann.targetPath))) continue;
            const dstOwner = ownerFromRelPath(ann.targetPath);
            const crossOwner = dstOwner !== null && owner !== dstOwner;
            const crossVis =
              crossOwner &&
              !canShareAcrossOwners(policy, owner as FilehubOwner, dstOwner);
            const conservativeBlocked = Boolean(extWarn);
            const item = makePlanItem({
              action: "relocate_asset",
              owner,
              findingCode: crossVis
                ? "backfill.cross_visibility"
                : conservativeBlocked
                  ? "backfill.external_dependency_conservative"
                  : "backfill.relocate_annotated",
              confidence: deterministicEvidence && !crossVis && !conservativeBlocked ? "deterministic" : "candidate",
              risk: crossVis || conservativeBlocked ? "high" : "medium",
              sourcePath: assetRel,
              targetPath: normRel(ann.targetPath),
              ...(ann.targetOwner || dstOwner ? { targetOwner: ann.targetOwner ?? dstOwner! } : {}),
              slug: row.slug,
              ...(ann.context ? { context: ann.context } : {}),
              evidence: [
                crossVis
                  ? `cross-visibility relocation (${owner} -> ${dstOwner}) requires explicit authorization`
                  : conservativeBlocked
                    ? `external dependency protection: ${extWarn}`
                    : `annotated relocation (${evStatus})`,
              ],
              preconditions: {
                policyRevision,
                ...(assetSha256 ? { sourceSha256: assetSha256 } : {}),
                ...(idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
                ...(page ? { pageRevision: page.revision } : {}),
              },
              knownReferences: [],
              unverifiedBoundaries: [
                ...FILEHUB_UNVERIFIED_BOUNDARIES,
                ...(extWarn ? [extWarn] : []),
              ],
            });
            items.push(item);
            isolatedSet.add(item.id);
          } else if (ann.context) {
            const item = makePlanItem({
              action: "enrich_context",
              owner,
              findingCode: "backfill.context_recovery",
              confidence: deterministicEvidence ? "deterministic" : "candidate",
              risk: "low",
              sourcePath: assetRel,
              slug: row.slug,
              context: {
                ...ann.context,
                ...(ingestedAt && !ann.context.ingestedAt ? { ingestedAt } : {}),
              },
              evidence: [
                `multi-source context recovery (${evStatus}${jInfo?.sourceLabel ? `, source=${jInfo.sourceLabel}` : ""})`,
              ],
              preconditions: {
                policyRevision,
                ...(assetSha256 ? { sourceSha256: assetSha256 } : {}),
                ...(idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
                ...(page ? { pageRevision: page.revision } : {}),
              },
              knownReferences: [],
              unverifiedBoundaries: [
                ...FILEHUB_UNVERIFIED_BOUNDARIES,
                ...(extWarn ? [extWarn] : []),
              ],
            });
            items.push(item);
            if (deterministicEvidence) lowRiskSet.add(item.id);
            else isolatedSet.add(item.id);
          }
          continue;
        }

        const ctx = page
          ? extractAssetContextFromPage(page.content, page.tags)
          : {
              producedAt: "unknown",
              evidenceStatus: "unknown" as const,
              versionStatus: "current" as const,
              contextState: "missing" as const,
              degradedReasons: ["missing_gbrain_page"],
            };
        if (ctx.contextState !== "complete") {
          needsManualContext.push({
            owner,
            path: assetRel,
            slug: row.slug,
            contextState: ctx.contextState,
            degradedReasons: ctx.degradedReasons,
            ...(ingestedAt ? { ingestedAt } : {}),
            ...(jInfo?.sourceLabel ? { sourceLabel: jInfo.sourceLabel } : {}),
          });
        }
      }
    }
  }

  // 2. Unindexed disk files grouped cleanly by owner subdirectory (excluding top-level or excluded/sensitive dirs)
  const unindexedPaths = report.findings
    .filter((f) => f.code === "asset.unindexed" && f.path && canRead(f.path))
    .map((f) => normRel(f.path!))
    .sort();

  const subdirBuckets = new Map<string, string[]>();
  const ownerRootOrMixedFiles: string[] = [];
  const handledByDirAction = new Set<string>();
  const handledDirPaths = new Set<string>();

  for (const rel of unindexedPaths) {
    const ownerRoot = ownerRootFromRelPath(rel);
    if (!ownerRoot) {
      ownerRootOrMixedFiles.push(rel);
      continue;
    }
    const dirRel = normRel(posix.dirname(rel));
    if (dirRel === ownerRoot || dirRel === ".") {
      ownerRootOrMixedFiles.push(rel);
      continue;
    }
    // Group under the first subdirectory beneath ownerRoot (so nested toolkits / dated log trees stay cohesive)
    const relFromOwner = rel.slice(ownerRoot.length + 1);
    const topSubdir = `${ownerRoot}/${relFromOwner.split("/")[0]!}`;
    const list = subdirBuckets.get(topSubdir) ?? [];
    list.push(rel);
    subdirBuckets.set(topSubdir, list);
  }

  for (const [dirRel, files] of [...subdirBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ownerRoot = ownerRootFromRelPath(dirRel)!;
    const owner = ownerFromRelPath(dirRel) ?? "filehub";
    const idxRel = `${ownerRoot}/index.md`;
    const idxSha256 = indexHash(idxRel);
    const relFromOwner = dirRel.slice(ownerRoot.length + 1);
    const dirAbs = rootReal && canRead(dirRel, true) && !filehubTreeTouchesExcluded(policy, opts, dirRel)
      ? filehubPlainPath(rootReal, dirRel) : undefined;
    if (!dirAbs || checkPathExcluded(policy, opts, idxRel, false)) {
      // A first-class directory action covers the entire subtree. A partial
      // tree may still produce individual in-scope, in-place candidates.
      ownerRootOrMixedFiles.push(...files);
      continue;
    }
    const ann = annByPath.get(dirRel);
    const bucketKind = classifyUnindexedDirectory(dirRel, files, dirAbs);

    const requestedAction =
      ann?.action ??
      (bucketKind === "periodic_logs" || bucketKind === "scaffolding"
        ? "declare_support_path"
        : bucketKind === "code_bundle"
          ? "register_bundle"
          : undefined);

    if (requestedAction === "declare_support_path") {
      const supportPath = normRel(ann?.supportPath ?? relFromOwner);
      const coveragePath = posix.normalize([ownerRoot, supportPath].join("/"));
      if (!filehubPathInScope(coveragePath, ownerRoot) || !canRead(coveragePath, true) ||
          filehubTreeTouchesExcluded(policy, opts, coveragePath)) {
        ownerRootOrMixedFiles.push(...files);
        continue;
      }
      const supportItem = makePlanItem({
        action: "declare_support_path",
        owner,
        findingCode: "asset.unindexed",
        confidence: "deterministic",
        risk: "low",
        sourcePath: dirRel,
        supportPath,
        ...(ann?.exceptionReason ? { exceptionReason: ann.exceptionReason } : {}),
        evidence: [
          `${bucketKind} directory (${files.length} file(s)): declare support_paths to exempt from per-file GBrain pages`,
        ],
        preconditions: {
          policyRevision,
          ...(idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
        },
        knownReferences: [],
        unverifiedBoundaries: [...FILEHUB_UNVERIFIED_BOUNDARIES],
      });
      items.push(supportItem);
      lowRiskSet.add(supportItem.id);
      handledDirPaths.add(dirRel);
      for (const f of files) handledByDirAction.add(f);
      continue;
    }

    if (requestedAction === "register_bundle" && dirAbs) {
      const scan = scanBundleTree(dirAbs);
      if (scan.state === "ok" && scan.aggregateSha256 && scan.files.length > 0) {
        const entry =
          ann?.bundleEntry ??
          (scan.files.some((f) => f.path === "README.md")
            ? "README.md"
            : scan.files.some((f) => f.path === "index.md")
              ? "index.md"
              : scan.files[0]!.path);
        const bundleItem = makePlanItem({
          action: "register_bundle",
          owner,
          findingCode: "asset.unindexed",
          confidence: "deterministic",
          risk: "low",
          sourcePath: dirRel,
          ...(ann?.slug ? { slug: ann.slug } : {}),
          bundleEntry: entry,
          ...(ann?.context ? { context: ann.context } : {}),
          evidence: [
            `cohesive toolkit/engineering directory (${scan.files.length} file(s)): register as single native V9 bundle`,
          ],
          preconditions: {
            policyRevision,
            sourceSha256: scan.aggregateSha256,
            ...(idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
          },
          knownReferences: [],
          unverifiedBoundaries: [...FILEHUB_UNVERIFIED_BOUNDARIES],
        });
        items.push(bundleItem);
        lowRiskSet.add(bundleItem.id);
        handledDirPaths.add(dirRel);
        for (const f of files) handledByDirAction.add(f);
        continue;
      }
    }

    if (requestedAction === "declare_exception") {
      const excItem = makePlanItem({
        action: "declare_exception",
        owner,
        findingCode: "asset.unindexed",
        confidence: "candidate",
        risk: "low",
        sourcePath: dirRel,
        ...(ann?.exceptionReason ? { exceptionReason: ann.exceptionReason } : {}),
        evidence: [`policy exception candidate (${files.length} file(s)); requires explicit policy CAS approval`],
        preconditions: {
          policyRevision,
          ...(idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
        },
        knownReferences: [],
        unverifiedBoundaries: [...FILEHUB_UNVERIFIED_BOUNDARIES],
      });
      items.push(excItem);
      isolatedSet.add(excItem.id);
      handledDirPaths.add(dirRel);
      for (const f of files) handledByDirAction.add(f);
      continue;
    }

    // Fallback: route mixed subdirectories file-by-file
    for (const f of files) ownerRootOrMixedFiles.push(f);
  }

  // Group remaining single unindexed files by version stem so sibling versions get a non-destructive hint
  const stemCounts = new Map<string, string[]>();
  for (const rel of ownerRootOrMixedFiles) {
    if (handledByDirAction.has(rel)) continue;
    const k = versionStemKey(rel);
    const keyStr = `${k.dir}\0${k.stem}\0${k.ext}`;
    const arr = stemCounts.get(keyStr) ?? [];
    arr.push(rel);
    stemCounts.set(keyStr, arr);
  }

  for (const rel of ownerRootOrMixedFiles.sort()) {
    if (handledByDirAction.has(rel)) continue;
    const ownerRoot = ownerRootFromRelPath(rel);
    const owner = ownerFromRelPath(rel) ?? "filehub";
    const idxRel = ownerRoot ? `${ownerRoot}/index.md` : undefined;
    if (idxRel && checkPathExcluded(policy, opts, idxRel, false)) continue;
    const idxSha256 = idxRel ? indexHash(idxRel) : undefined;
    const srcAbs = rootReal ? filehubPlainPath(rootReal, rel) : undefined;
    const srcSha256 = srcAbs ? safeFileSha256(srcAbs) : undefined;
    const extWarn = hasExternalDependencyRisk(rel);
    if (extWarn) pushExtWarn(rel, extWarn);

    const k = versionStemKey(rel);
    const siblings = stemCounts.get(`${k.dir}\0${k.stem}\0${k.ext}`) ?? [];
    const versionHint = siblings.length > 1 ? `sibling versions detected (${siblings.map((s) => basename(s)).join(", ")}); preserve all versions` : null;

    const ann = annByPath.get(rel);
    const evStatus = ann?.context?.evidenceStatus ?? "unknown";
    const deterministicEvidence = Boolean(ann?.context && (evStatus === "user_stated" || evStatus === "recorded_evidence"));
    const isLowRisk = deterministicEvidence && !extWarn && ann?.action !== "declare_exception";

    const evidenceLines = [
      deterministicEvidence
        ? `unindexed file with ${evStatus} context`
        : "unindexed file lacking verified business context (kept isolated until annotated)",
      ...(versionHint ? [versionHint] : []),
      ...(extWarn ? [extWarn] : []),
    ];

    const item = makePlanItem({
      action: ann?.action === "declare_exception" ? "declare_exception" : "register_unindexed",
      owner,
      findingCode: extWarn ? "backfill.external_dependency_conservative" : "asset.unindexed",
      confidence: isLowRisk ? "deterministic" : "candidate",
      risk: "low",
      sourcePath: rel,
      ...(ann?.slug ? { slug: ann.slug } : {}),
      ...(ann?.context ? { context: ann.context } : {}),
      ...(ann?.exceptionReason ? { exceptionReason: ann.exceptionReason } : {}),
      evidence: evidenceLines,
      preconditions: {
        policyRevision,
        ...(srcSha256 ? { sourceSha256: srcSha256 } : {}),
        ...(idxRel && idxSha256 ? { indexPath: idxRel, indexSha256: idxSha256 } : {}),
      },
      knownReferences: [],
      unverifiedBoundaries: [
        ...FILEHUB_UNVERIFIED_BOUNDARIES,
        ...(extWarn ? [extWarn] : []),
      ],
    });
    items.push(item);
    if (isLowRisk) lowRiskSet.add(item.id);
    else isolatedSet.add(item.id);
  }

  // 3. Preserve non-unindexed findings from mechanical plan (synonyms, deprecated, duplicate_content, refs, top-level) as isolated candidates
  for (const baseItem of basePlan.items) {
    if (baseItem.action === "register_unindexed") continue;
    if (
      (baseItem.findingCode === "filehub.structure.unapproved_dir" ||
        baseItem.findingCode === "filehub.structure.depth_hint" ||
        baseItem.findingCode === "filehub.structure.width_hint") &&
      handledDirPaths.has(normRel(baseItem.sourcePath))
    ) {
      continue;
    }
    const isHighRisk = baseItem.risk === "high" || baseItem.action === "dedupe_reference";
    const cloned: FilehubPlanItem = {
      ...baseItem,
      evidence:
        baseItem.action === "dedupe_reference"
          ? [...baseItem.evidence, "identical content hashes do NOT prove identical business semantics; requires human review"]
          : baseItem.evidence,
      unverifiedBoundaries: [...FILEHUB_UNVERIFIED_BOUNDARIES],
    };
    items.push(cloned);
    if (isHighRisk || cloned.confidence !== "deterministic" || cloned.risk !== "low") {
      isolatedSet.add(cloned.id);
    } else {
      isolatedSet.add(cloned.id);
    }
  }

  items.sort((a, b) => a.id.localeCompare(b.id));
  const scopeLabel = opts.scope?.trim() || "all";
  const planId = `plan-${sha256Hex(JSON.stringify({ scope: scopeLabel, policyRevision, items })).slice(0, 16)}`;

  const plan: FilehubGovernancePlanV1 = {
    schema_version: 1,
    kind: bounded ? "bounded_backfill" : "backfill",
    planId,
    generatedAt: localStamp(),
    scope: scopeLabel,
    policyRevision,
    status: report.status,
    coverage: report.coverage,
    items,
  };
  const verified = decodeFilehubGovernancePlan(plan);
  if (!verified.ok) {
    throw new Error(`internal error: generated invalid backfill plan: ${verified.issues.map((i) => i.message).join("; ")}`);
  }

  const excludedPaths = report.coverage.files.excluded ?? [];
  return {
    plan: verified.value,
    lowRiskItemIds: [...lowRiskSet].sort(),
    isolatedItemIds: [...isolatedSet].sort(),
    needsManualContext: needsManualContext.sort((a, b) => a.path.localeCompare(b.path)),
    excludedPaths,
    externalDependencyWarnings,
    policyRevision,
    coverage: report.coverage,
  };
}

function inferTargetOwnerFromItem(item: FilehubPlanItem): string | undefined {
  if (item.targetOwner) return item.targetOwner;
  if (item.targetPath) {
    const p = normRel(item.targetPath);
    if (p.startsWith("archive/")) return "archive";
    return ownerFromRelPath(p) ?? undefined;
  }
  return undefined;
}

/** Freeze an immutable scoped authorization boundary over a chosen subset of plan items
 *  (e.g. one-time approval of only `lowRiskItemIds`, keeping ambiguous/high-risk items excluded). */
export function authorizeFilehubPlan(
  plan: FilehubGovernancePlanV1,
  opts: {
    itemIds?: readonly string[];
    approvedBy: string;
    approvedAt?: string;
    allowCleanupSource?: boolean;
    allowCrossVisibility?: boolean;
  },
): FilehubGovernancePlanV1 {
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy must be a non-empty operator identifier");

  const itemMap = new Map(plan.items.map((i) => [i.id, i]));
  let selectedItems: FilehubPlanItem[];
  if (opts.itemIds !== undefined) {
    if (opts.itemIds.length === 0) throw new Error("cannot authorize an empty itemIds batch");
    selectedItems = opts.itemIds.map((id) => {
      const found = itemMap.get(id);
      if (!found) throw new Error(`plan ${plan.planId} has no item ${id}`);
      return found;
    });
  } else {
    selectedItems = [...plan.items];
  }
  if (selectedItems.length === 0) throw new Error(`plan ${plan.planId} has no items to authorize`);

  const allowedOwners = new Set<string>();
  const allowedPaths = new Set<string>();
  const allowedActions = new Set<FilehubPlanActionKind>();
  for (const item of selectedItems) {
    allowedOwners.add(item.owner);
    const tOwner = inferTargetOwnerFromItem(item);
    if (tOwner) allowedOwners.add(tOwner);
    allowedPaths.add(normRel(item.sourcePath));
    if (item.targetPath) allowedPaths.add(normRel(item.targetPath));
    allowedActions.add(item.action);
  }

  const scopedPlanBase: FilehubGovernancePlanV1 = {
    ...plan,
    items: selectedItems,
  };
  const authorization = createFilehubPlanAuthorization(scopedPlanBase, {
    allowedOwners: [...allowedOwners].sort(),
    allowedPaths: [...allowedPaths].sort(),
    allowedActions: [...allowedActions].sort(),
    allowCleanupSource: opts.allowCleanupSource ?? false,
    allowCrossVisibility: opts.allowCrossVisibility ?? false,
    allowPolicyMutation: false,
    approvedBy,
    approvedAt: opts.approvedAt ?? new Date().toISOString(),
  });

  const authorizedPlan: FilehubGovernancePlanV1 = {
    ...scopedPlanBase,
    authorization,
  };
  const check = decodeFilehubGovernancePlan(authorizedPlan);
  if (!check.ok) {
    throw new Error(`failed to build valid authorized plan: ${check.issues.map((i) => i.message).join("; ")}`);
  }
  return check.value;
}

/** Render a concise, transparent read-only preview of historical recovery candidates & coverage. */
export function renderFilehubBackfillPreview(
  report: FilehubBackfillReport,
  savedPath?: string,
): { lines: string[] } {
  const { plan } = report;
  const inv = report.coverage.files.inventory;
  const lowSet = new Set(report.lowRiskItemIds);
  const lowItems = plan.items.filter((i) => lowSet.has(i.id));
  const isoItems = plan.items.filter((i) => !lowSet.has(i.id));

  const lines: string[] = [
    `filehub backfill preview ${plan.planId}: scope=${plan.scope} policy_revision=${report.policyRevision ?? "none"} status=${plan.status} (read-only)`,
    `  counts: total_items=${plan.items.length}, low_risk_batch=${lowItems.length}, isolated_manual=${isoItems.length}, needs_context=${report.needsManualContext.length}, excluded=${report.excludedPaths.length}`,
  ];
  if (plan.kind === "bounded_backfill") {
    lines.push("  bounded recovery preserves existing owner navigation; any owner-wide refresh or structural relocation needs separate review");
  }
  if (inv) {
    lines.push(
      `  coverage: files=${report.coverage.files.state}, memory=${report.coverage.memory.state}, registry=${report.coverage.registry.state}, registered=${inv.registered_current_assets}, owner_unindexed=${inv.owner_unindexed_files}, archive=${inv.archive_files}, support_files=${inv.support_path_files}`,
    );
  }
  if (lowItems.length > 0) {
    lines.push("  Low-risk batch candidates (eligible for one-time scoped approval):");
    for (const item of lowItems) {
      const target = item.targetPath ? ` -> ${item.targetPath}` : item.supportPath ? ` (support_paths: ${item.supportPath})` : "";
      const evStat = item.context?.evidenceStatus ? ` [evidence=${item.context.evidenceStatus}]` : "";
      lines.push(`    - ${item.id} ${item.action} (${item.owner}) ${item.sourcePath}${target}${evStat}: ${item.evidence[0] ?? item.findingCode}`);
    }
  }
  if (isoItems.length > 0) {
    lines.push("  Isolated items (held out for manual review):");
    for (const item of isoItems) {
      const target = item.targetPath ? ` -> ${item.targetPath}` : "";
      lines.push(`    - ${item.id} [${item.risk}/${item.confidence}] ${item.action} (${item.owner}) ${item.sourcePath}${target}: ${item.evidence[0] ?? item.findingCode}`);
    }
  }
  if (report.needsManualContext.length > 0) {
    lines.push("  Registered assets missing manual context:");
    for (const nc of report.needsManualContext) {
      lines.push(`    - ${nc.path} (${nc.slug}, state=${nc.contextState}, reasons=${nc.degradedReasons.join(",") || "unknown"})`);
    }
  }
  if (report.excludedPaths.length > 0) {
    lines.push("  Excluded paths (zero content read):");
    for (const ex of report.excludedPaths) {
      lines.push(`    - ${ex.path} [coverage=${ex.coverage}, kind=${ex.kind}]: ${ex.reason}`);
    }
  }
  if (report.externalDependencyWarnings.length > 0) {
    lines.push("  External dependency conservative protections:");
    for (const w of report.externalDependencyWarnings) {
      lines.push(`    - ${w.path}: ${w.reason}`);
    }
  }
  for (const b of FILEHUB_UNVERIFIED_BOUNDARIES) {
    lines.push(`  unverified_boundary: ${b}`);
  }
  if (savedPath) lines.push(`  saved: ${savedPath}`);
  return { lines };
}

/** Summarize non-overlapping status counts across the full discovery + batch execution result. */
export function summarizeFilehubBatchOutcome(
  report: FilehubBackfillReport,
  applyResult: Awaited<ReturnType<typeof applyFilehubPlan>>,
): FilehubBatchStatusSummary {
  const resultByItem = new Map<string, string[]>();
  let committed = 0;
  let exempted = 0;
  let failedOrConflict = 0;
  let skippedInApply = 0;

  for (const r of applyResult.results) {
    const arr = resultByItem.get(r.itemId) ?? [];
    arr.push(r.outcome);
    resultByItem.set(r.itemId, arr);

    if (r.outcome === "committed") {
      if (r.action === "declare_support_path") exempted++;
      else committed++;
    } else if (r.outcome === "skipped") {
      skippedInApply++;
    } else if (r.outcome === "conflict" || r.outcome === "partial" || r.outcome === "failed" || r.outcome === "cleanup_pending") {
      failedOrConflict++;
    }
  }

  let unexecutedIsolated = 0;
  for (const id of report.isolatedItemIds) {
    if (!resultByItem.has(id)) unexecutedIsolated++;
  }

  const enrichedOrRelocatedRegistered = applyResult.results.filter(
    (r) => r.outcome === "committed" && (r.action === "enrich_context" || r.action === "relocate_asset"),
  ).length;
  const registeredTotal = report.coverage.files.inventory?.registered_current_assets ?? 0;
  const unchanged = Math.max(0, registeredTotal - enrichedOrRelocatedRegistered);

  return {
    committed,
    unchanged,
    needs_context: report.needsManualContext.length,
    exempted,
    ambiguous_or_skipped: unexecutedIsolated + skippedInApply,
    failed_or_conflict: failedOrConflict,
    excluded: report.excludedPaths.length,
    coverage: report.coverage,
  };
}
