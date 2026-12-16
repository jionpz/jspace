// application/filehub/refresh.ts — rebuild derived filehub navigation blocks.
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, relative } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import {
  extractAssetContextFromPage,
  isIsoDate,
  type AssetVersionStatus,
} from "../../core/contracts/asset-context.ts";
import {
  resolveConceptByDirPath,
  resolveConceptChain,
  type FilehubOwner,
  type FilehubPolicy,
} from "../../core/contracts/filehub-policy.ts";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withIngestMutationLockAsync } from "../lock.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { confinedWithin, resolveRealPath } from "../registry/helpers.ts";
import { checkWritable, decodeUtf8Strict, planManagedBlock, type BlockPlan } from "../registry/managed-readme.ts";
import { loadHub } from "../workspace/state.ts";
import { normalizeIndexRelPath, parseOwnerIndex, resolveOwnerIndexPath } from "./index-parse.ts";
import {
  ASSET_NAV_END,
  ASSET_NAV_START,
  NAV_BLOCK_END,
  NAV_BLOCK_START,
  NAV_PROJECTS_BLOCK_END,
  NAV_PROJECTS_BLOCK_START,
  renderOwnerAssetNavBlock,
  renderProjectsNavBlock,
  renderRootNavBlock,
  type NavInput,
  type OwnerAssetNavEntry,
  type OwnerAssetNavHistoryEntry,
} from "./navigation.ts";
import { checkPathExcluded, filehubPlainPath } from "./path-policy.ts";
import { readFilehubPolicy } from "./policy.ts";

export interface FilehubRefreshDeps { wbRoot: string; write?: (path: string, content: string, mode?: number) => void; }
interface FileResult { path: string; action: BlockPlan["action"]; error?: string; }

const readableIndex = (p: string): boolean => {
  try { const st = lstatSync(p); if (!st.isFile() || st.isSymbolicLink()) return false; accessSync(p, constants.R_OK); return true; }
  catch { return false; }
};

function directDirectories(p: string): string[] {
  let names: string[];
  try { const st = lstatSync(p); if (st.isSymbolicLink() || !st.isDirectory()) return []; }
  catch { return []; }
  try { names = readdirSync(p); } catch { return []; }
  return names.filter((n) => {
    if (n.startsWith(".")) return false;
    try { const st = lstatSync(join(p, n)); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
  });
}

function navInput(root: string, wbRoot: string): NavInput {
  const projects = loadHub(wbRoot).projects.map((p) => ({
    id: p.id, status: p.status,
    assetRelPath: p.asset_rel_path.replace(/\\/g, "/").replace(/\/+$/, ""),
    hasIndex: readableIndex(join(root, p.asset_rel_path, "index.md")),
  }));
  const areas = directDirectories(join(root, "areas")).map((id) => ({ id, hasIndex: readableIndex(join(root, "areas", id, "index.md")) }));
  const resources = directDirectories(join(root, "resources")).map((id) => ({ id, hasIndex: readableIndex(join(root, "resources", id, "index.md")) }));
  const registered = projects.map((p) => p.assetRelPath);
  const unregistered = directDirectories(join(root, "projects")).map((n) => `projects/${n}`).filter((rel) => !registered.some((o) => o === rel || o.startsWith(`${rel}/`)));
  let hasArchive = false;
  try { const st = lstatSync(join(root, "archive")); hasArchive = st.isDirectory() && !st.isSymbolicLink(); } catch { /* skip */ }
  return { projects, areas, resources, unregistered, hasArchive, hasArchiveIndex: hasArchive && readableIndex(join(root, "archive", "README.md")) };
}

export function filehubRefresh(deps: FilehubRefreshDeps, dryRun: boolean, json: boolean): CmdResult {
  const root = resolveFilehubRoot(deps.wbRoot);
  if (!root) fail("no registered filehub found; register one with: jspace project filehub init <path> --register");
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(root); } catch { fail(`filehub root not found: ${root}`); }
  if (!st.isDirectory()) fail(`not a directory: ${root}`);

  const input = navInput(root, deps.wbRoot);
  const plans: BlockPlan[] = [
    planManagedBlock(join(root, "projects", "README.md"), NAV_PROJECTS_BLOCK_START, NAV_PROJECTS_BLOCK_END, renderProjectsNavBlock(input)),
    planManagedBlock(join(root, "README.md"), NAV_BLOCK_START, NAV_BLOCK_END, renderRootNavBlock(input)),
  ];
  const results: FileResult[] = plans.map((plan) => {
    const err = checkWritable(plan);
    return err ? { path: plan.path, action: "conflict", error: err } : { path: plan.path, action: plan.action };
  });
  if (results.some((r) => r.error)) {
    return {
      exitCode: 1,
      lines: ["jspace: filehub refresh refused; nothing was written", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}${r.error ? ` — ${r.error}` : ""}`)],
      errors: results.filter((r) => r.error).map((r) => `${r.path}: ${r.error}`),
      ...(json ? { data: { changed: false, files: results } } : {}),
    };
  }
  const changed = plans.some((p) => p.action !== "no-op");
  if (dryRun) {
    return {
      lines: json ? [] : [changed ? "jspace: ok: would refresh filehub navigation (dry-run)" : "jspace: ok: no-op: filehub navigation already current (dry-run)", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}`)],
      ...(json ? { data: { root, changed, dryRun: true, files: results } } : {}),
    };
  }

  const write = deps.write ?? ((p: string, c: string, m?: number) => writeBytesAtomic(p, c, m));
  const written: string[] = [];
  for (const plan of plans) {
    if (plan.action === "no-op") continue;
    const problem = checkWritable(plan);
    if (problem) {
      return {
        exitCode: 1,
        lines: [`jspace: error: filehub refresh stopped at ${plan.path}: ${problem}`, ...written.map((w) => `  already written: ${w}`), "  re-run refresh after fixing the file"],
        errors: [`${plan.path}: ${problem}`],
        ...(json ? { data: { root, changed, partial: true, files: results } } : {}),
      };
    }
    try {
      if (plan.action === "create") mkdirSync(dirname(plan.path), { recursive: true });
      write(plan.path, plan.next as string, plan.mode);
    } catch (err) {
      return {
        exitCode: 1,
        lines: [`jspace: error: failed writing ${plan.path}: ${(err as Error).message}`, ...(written.length ? ["  re-run refresh to converge"] : [])],
        errors: [(err as Error).message],
        ...(json ? { data: { root, changed, ...(written.length ? { partial: true } : {}), files: results } } : {}),
      };
    }
    written.push(plan.path);
  }
  return {
    lines: json ? [] : [changed ? "jspace: ok: filehub navigation refreshed" : "jspace: ok: no-op: filehub navigation already current", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}`), "jspace: info: registry, assets and gbrain untouched (derived view only)"],
    ...(json ? { data: { root, changed, dryRun: false, files: results } } : {}),
  };
}

export interface OwnerNavRefreshResult {
  ownerRootRel: string;
  indexPath: string;
  status: "inserted" | "updated" | "would_insert" | "would_update" | "unchanged" | "degraded" | "conflict";
  changed: boolean;
  preservedExisting?: boolean;
  reason?: string;
  detail?: string;
  error?: string;
}

export interface RefreshOwnerNavOptions {
  gbrain: GbrainDeps;
  policy?: FilehubPolicy | null;
  pageCache?: ReadonlyMap<string, GbrainPage>;
  dryRun?: boolean;
  write?: (path: string, content: string, mode?: number) => void;
}

function ownerTagFromRootRel(ownerRootRel: string): FilehubOwner | null {
  const parts = ownerRootRel.split("/");
  if (parts.length !== 2 || !parts[1]) return null;
  if (parts[0] === "projects") return `project:${parts[1]}`;
  if (parts[0] === "areas") return `area:${parts[1]}`;
  if (parts[0] === "resources") return `resource:${parts[1]}`;
  return null;
}

function relInsideOwner(ownerRootRel: string, rawRowPath: string): string {
  const resolved = normalizeIndexRelPath(resolveOwnerIndexPath(ownerRootRel, rawRowPath));
  const prefix = `${normalizeIndexRelPath(ownerRootRel)}/`;
  return resolved.startsWith(prefix) ? resolved.slice(prefix.length) : normalizeIndexRelPath(rawRowPath);
}

function resolveMatterGroup(
  policy: FilehubPolicy | null | undefined,
  owner: FilehubOwner | null,
  conceptId: string | undefined,
  workstream: string | undefined,
  relFromOwner: string,
): { matterKey: string; matterLabel: string } {
  if (policy && owner) {
    if (conceptId) {
      const exact = policy.concepts.find((c) => c.owner === owner && c.id === conceptId);
      if (exact) {
        return {
          matterKey: `concept:${exact.id}`,
          matterLabel: exact.label !== exact.id ? `${exact.label} (${exact.id})` : exact.label,
        };
      }
    }
    if (workstream) {
      const res = resolveConceptChain(policy, owner, workstream);
      if (res.kind === "resolved") {
        return {
          matterKey: `concept:${res.concept.id}`,
          matterLabel: res.concept.label !== res.concept.id ? `${res.concept.label} (${res.concept.id})` : res.concept.label,
        };
      }
    }
    const dirFromOwner = posix.dirname(relFromOwner);
    if (dirFromOwner !== "." && dirFromOwner !== "") {
      const byDir = resolveConceptByDirPath(policy, owner, dirFromOwner);
      if (byDir) {
        return {
          matterKey: `concept:${byDir.id}`,
          matterLabel: byDir.label !== byDir.id ? `${byDir.label} (${byDir.id})` : byDir.label,
        };
      }
    }
  }
  if (workstream) {
    return { matterKey: `workstream:${workstream}`, matterLabel: workstream };
  }
  const dirFromOwner = posix.dirname(relFromOwner);
  if (dirFromOwner !== "." && dirFromOwner !== "") {
    const top = dirFromOwner.split("/")[0]!;
    return { matterKey: `dir:${top}`, matterLabel: top };
  }
  return { matterKey: "__root__", matterLabel: "未归类 / 根目录" };
}

/** Rebuild the read-only derived `JSPACE:ASSET-NAV` block inside `<owner>/index.md`.
 *  Preserves existing navigation untouched when GBrain is unavailable/offline. */
export async function refreshOwnerAssetNav(
  fhRoot: string,
  ownerRootRel: string,
  opts: RefreshOwnerNavOptions,
): Promise<OwnerNavRefreshResult> {
  const fhReal = resolveRealPath(fhRoot);
  const normOwner = normalizeIndexRelPath(ownerRootRel).replace(/\/+$/, "");
  const indexRel = `${normOwner}/index.md`;
  const excluded = (rel: string, isDir = false) => checkPathExcluded(opts.policy ?? null, {}, rel, isDir);
  if (excluded(normOwner, true) || excluded(indexRel)) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "degraded", changed: false, reason: "read_boundary" };
  }
  const indexAbs = confinedWithin(join(fhReal, indexRel), fhReal);
  if (!indexAbs) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "conflict", changed: false, error: `owner index escapes filehub: ${indexRel}` };
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(indexAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ownerRootRel: normOwner, indexPath: indexRel, status: "unchanged", changed: false };
    }
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "conflict", changed: false, error: (err as Error).message };
  }
  if (st.isSymbolicLink() || !st.isFile() || !filehubPlainPath(fhReal, indexRel)) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "conflict", changed: false, error: `owner index must be a regular file without linked components: ${indexRel}` };
  }

  const rawContent = decodeUtf8Strict(readFileSync(indexAbs));
  if (rawContent === null) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "conflict", changed: false, error: `owner index is not valid UTF-8: ${indexRel}` };
  }
  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length > 0) {
    return {
      ownerRootRel: normOwner,
      indexPath: indexRel,
      status: "conflict",
      changed: false,
      error: parsed.issues.map((i) => `${i.line}:${i.message}`).join("; "),
    };
  }
  if (parsed.current.length === 0 && parsed.history.length === 0) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "unchanged", changed: false };
  }

  const hasExistingNav = rawContent.includes(ASSET_NAV_START);
  if ([...parsed.current, ...parsed.history].some((row) => excluded(resolveOwnerIndexPath(normOwner, row.path)))) {
    return {
      ownerRootRel: normOwner,
      indexPath: indexRel,
      status: "degraded",
      changed: false,
      preservedExisting: hasExistingNav,
      reason: "read_boundary",
      detail: "an indexed asset is outside the read boundary; kept the previous owner navigation",
    };
  }
  const pages = new Map<string, GbrainPage | null>();
  const uniqueSlugs = [...new Set([...parsed.current.map((r) => r.slug), ...parsed.history.map((h) => h.slug)])];
  for (const slug of uniqueSlugs) {
    const cached = opts.pageCache?.get(slug);
    if (cached) {
      pages.set(slug, cached);
      continue;
    }
    let res;
    try {
      res = await opts.gbrain.getPage(slug);
    } catch (err) {
      return {
        ownerRootRel: normOwner,
        indexPath: indexRel,
        status: "degraded",
        changed: false,
        preservedExisting: hasExistingNav,
        reason: "gbrain_unavailable",
        detail: `${slug}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (res.ok) {
      pages.set(slug, res.page);
    } else if (res.code === "not_found") {
      pages.set(slug, null);
    } else {
      return {
        ownerRootRel: normOwner,
        indexPath: indexRel,
        status: "degraded",
        changed: false,
        preservedExisting: hasExistingNav,
        reason: "gbrain_unavailable",
        detail: `${slug}: ${res.code}: ${res.message}`,
      };
    }
  }

  const owner = ownerTagFromRootRel(normOwner);
  const currentEntries: OwnerAssetNavEntry[] = parsed.current.map((row) => {
    const relFromOwner = relInsideOwner(normOwner, row.path);
    const page = pages.get(row.slug) ?? null;
    if (!page) {
      const { matterKey, matterLabel } = resolveMatterGroup(opts.policy, owner, undefined, undefined, relFromOwner);
      return {
        relFromOwner,
        slug: row.slug,
        title: basename(relFromOwner),
        placeholderSummary: true,
        matterKey,
        matterLabel,
        producedAt: "unknown",
        ...(isIsoDate(row.date) ? { ingestedAt: row.date } : {}),
        evidenceStatus: "unknown",
        versionStatus: "current",
      };
    }
    const ctx = extractAssetContextFromPage(page.content, page.tags);
    const parsedPage = parseMarkdown(page.content);
    const isBundle = parsedPage.fields.asset_kind === "bundle";
    const { matterKey, matterLabel } = resolveMatterGroup(opts.policy, owner, ctx.conceptId, ctx.workstream, relFromOwner);
    const ingestedAt = ctx.ingestedAt ?? (isIsoDate(row.date) ? row.date : undefined);
    return {
      relFromOwner,
      slug: row.slug,
      title: ctx.title || basename(relFromOwner),
      ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
      placeholderSummary: ctx.contextState === "placeholder" || ctx.contextState === "missing",
      matterKey,
      matterLabel,
      producedAt: ctx.producedAt,
      ...(ingestedAt ? { ingestedAt } : {}),
      ...(ctx.evidenceSource ? { evidenceSource: ctx.evidenceSource } : {}),
      evidenceStatus: ctx.evidenceStatus,
      ...(ctx.docRef ? { docRef: ctx.docRef } : {}),
      ...(ctx.supersedes ? { supersedes: ctx.supersedes } : {}),
      versionStatus: ctx.versionStatus,
      ...(isBundle ? { isBundle: true } : {}),
    };
  });

  const historyEntries: OwnerAssetNavHistoryEntry[] = parsed.history.map((h) => {
    const relFromOwner = relInsideOwner(normOwner, h.path);
    const page = pages.get(h.slug) ?? null;
    if (!page) {
      return { relFromOwner, slug: h.slug, label: h.label || basename(relFromOwner) };
    }
    const ctx = extractAssetContextFromPage(page.content, page.tags);
    const versionStatus: AssetVersionStatus | undefined = ctx.versionStatus !== "current" ? ctx.versionStatus : undefined;
    return {
      relFromOwner,
      slug: h.slug,
      label: h.label || ctx.title || basename(relFromOwner),
      ...(ctx.producedAt !== "unknown" ? { producedAt: ctx.producedAt } : {}),
      ...(versionStatus ? { versionStatus } : {}),
    };
  });

  const block = renderOwnerAssetNavBlock({
    ownerLabel: owner ?? normOwner,
    current: currentEntries,
    history: historyEntries,
  });
  const plan = planManagedBlock(indexAbs, ASSET_NAV_START, ASSET_NAV_END, block);
  const err = checkWritable(plan);
  if (err) {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "conflict", changed: false, error: err };
  }
  if (plan.action === "no-op") {
    return { ownerRootRel: normOwner, indexPath: indexRel, status: "unchanged", changed: false };
  }
  if (opts.dryRun) {
    return {
      ownerRootRel: normOwner,
      indexPath: indexRel,
      status: plan.action === "insert" ? "would_insert" : "would_update",
      changed: true,
    };
  }
  const write = opts.write ?? ((p: string, c: string, m?: number) => writeBytesAtomic(p, c, m));
  try {
    write(plan.path, plan.next as string, plan.mode);
  } catch (writeErr) {
    return {
      ownerRootRel: normOwner,
      indexPath: indexRel,
      status: "conflict",
      changed: false,
      error: writeErr instanceof Error ? writeErr.message : String(writeErr),
    };
  }
  return {
    ownerRootRel: normOwner,
    indexPath: indexRel,
    status: plan.action === "insert" ? "inserted" : "updated",
    changed: true,
  };
}

function scopeToOwnerRootRel(scope: string): string {
  const trimmed = scope.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (trimmed.startsWith("project:")) return `projects/${trimmed.slice("project:".length)}`;
  if (trimmed.startsWith("area:")) return `areas/${trimmed.slice("area:".length)}`;
  if (trimmed.startsWith("resource:")) return `resources/${trimmed.slice("resource:".length)}`;
  return trimmed;
}

export interface FilehubRefreshAllDeps extends FilehubRefreshDeps {
  gbrain: GbrainDeps;
  scope?: string;
  pageCache?: ReadonlyMap<string, GbrainPage>;
  skipRootNav?: boolean;
}

/** Refresh top-level FileHub navigation and per-owner derived `JSPACE:ASSET-NAV` blocks.
 *  Offline GBrain errors degrade honestly per owner without clearing existing nav or returning exitCode 1. */
export async function filehubRefreshAll(
  deps: FilehubRefreshAllDeps,
  dryRun: boolean,
  json: boolean,
): Promise<CmdResult> {
  const root = resolveFilehubRoot(deps.wbRoot);
  if (!root) fail("no registered filehub found; register one with: jspace project filehub init <path> --register");
  if (!existsSync(root)) fail(`filehub root not found: ${root}`);
  const fhReal = resolveRealPath(root);

  let rootNavResult: CmdResult | undefined;
  if (!deps.scope?.trim() && !deps.skipRootNav) {
    rootNavResult = filehubRefresh({ wbRoot: deps.wbRoot, write: deps.write }, dryRun, true);
    if (rootNavResult.exitCode === 1) {
      return json ? rootNavResult : { ...rootNavResult, exitCode: 1 };
    }
  }

  const policyRead = readFilehubPolicy(fhReal);
  const policy = policyRead.status === "ok" ? policyRead.value : null;
  const targetOwnerFilter = deps.scope?.trim() ? scopeToOwnerRootRel(deps.scope) : null;

  const ownerRoots: string[] = [];
  if (targetOwnerFilter) {
    ownerRoots.push(targetOwnerFilter);
  } else {
    for (const domain of ["projects", "areas", "resources"] as const) {
      for (const dirName of directDirectories(join(fhReal, domain)).sort()) {
        if (existsSync(join(fhReal, domain, dirName, "index.md"))) {
          ownerRoots.push(`${domain}/${dirName}`);
        }
      }
    }
  }

  const runOwners = async () => {
    const results: OwnerNavRefreshResult[] = [];
    for (const ownerRootRel of ownerRoots) {
      results.push(
        await refreshOwnerAssetNav(fhReal, ownerRootRel, {
          gbrain: deps.gbrain,
          policy,
          pageCache: deps.pageCache,
          dryRun,
          write: deps.write,
        }),
      );
    }
    return results;
  };

  const ownerResults = !dryRun && ownerRoots.length > 0
    ? await withIngestMutationLockAsync(deps.wbRoot, runOwners)
    : await runOwners();

  const rootChanged = (rootNavResult?.data as { changed?: boolean } | undefined)?.changed === true;
  const ownerChanged = ownerResults.some((r) => r.changed);
  const changed = rootChanged || ownerChanged;
  const degraded = ownerResults.some((r) => r.status === "degraded");
  const conflicts = ownerResults.filter((r) => r.status === "conflict");
  const warnings = ownerResults
    .filter((r) => r.status === "degraded")
    .map((r) => `owner nav skipped (${r.ownerRootRel}): ${r.detail ?? r.reason ?? "gbrain unavailable"}; existing nav preserved`);
  const errors = conflicts.map((r) => `${r.indexPath}: ${r.error ?? "conflict"}`);

  const data = {
    root: fhReal,
    changed,
    dryRun,
    degraded,
    ...(rootNavResult?.data ? { rootNav: rootNavResult.data } : {}),
    owners: ownerResults,
    ...(warnings.length ? { warnings } : {}),
  };

  if (json) {
    return {
      ...(conflicts.length ? { exitCode: 1 } : {}),
      ...(errors.length ? { errors } : {}),
      ...(warnings.length ? { warnings } : {}),
      lines: [],
      data,
    };
  }

  const lines = [
    conflicts.length
      ? `jspace: filehub refresh encountered ${conflicts.length} owner index conflict(s)`
      : changed
        ? `jspace: ok: filehub navigation refreshed${dryRun ? " (dry-run)" : ""}${degraded ? " (degraded: some owner navigation could not be safely refreshed)" : ""}`
        : `jspace: ok: no-op: filehub navigation already current${dryRun ? " (dry-run)" : ""}${degraded ? " (degraded: some owner navigation could not be safely refreshed)" : ""}`,
    ...ownerResults.map((r) => `  ${r.ownerRootRel}: ${r.status}${r.detail ? ` (${r.detail})` : r.error ? ` — ${r.error}` : ""}`),
    ...warnings.map((w) => `  warning: ${w}`),
  ];

  return {
    ...(conflicts.length ? { exitCode: 1 } : {}),
    ...(errors.length ? { errors } : {}),
    ...(warnings.length ? { warnings } : {}),
    lines,
    data,
  };
}
