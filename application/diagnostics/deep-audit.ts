// application/diagnostics/deep-audit.ts — shared cross-store audit core.
// Unifies filehub asset pointers, bundle manifests, owner index.md tables, and
// gbrain memory namespace/frontmatter checks in one engine shared by
// `doctor --deep`, `filehub check`, and `memory check`.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  checkStatus,
  countFindings,
  type CheckCoverage,
  type CheckFinding,
  type CheckStatus,
} from "../../core/contracts/check.ts";
import type { RegistryDiagnostic } from "../../core/contracts/diagnostics.ts";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import {
  classifyMemoryPage,
  declaresSupersedes,
  derivedSourceSlug,
  hasInactiveStatus,
  isKnowledgeRole,
  lifecycleTags,
  memoryOwnerEquals,
  memoryRole,
  parseMemoryMarkdown,
  provenanceTags,
  supersedesTargets,
  uniqueTags,
  type MemoryRole,
  type ParsedMemoryMarkdown,
} from "../../core/contracts/memory.ts";
import {
  bundleMetadataFromFields,
  compareBundleTree,
  readBundleManifest,
  scanBundleTree,
} from "../filehub/bundle.ts";
import {
  parseOwnerIndex,
  resolveOwnerIndexPath,
  type ParsedOwnerIndex,
} from "../filehub/index-parse.ts";
import { isBundleMetadataPath, isRestrictedPath } from "../filehub/path-policy.ts";
import { mapLimit } from "../concurrency.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { resolveKnownOwners } from "../registry/known-owners.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";

const DEFAULT_PAGE_LIMIT = 100;
const DEFAULT_MAX_LIST_PAGES = 50;
const DEFAULT_MAX_LIST_ROWS = 5000;
const DEFAULT_MAX_DERIVED_PAGES = 200;
const GET_CONCURRENCY = 8;
const STATE_SOFT_LIMIT_BYTES = 16 * 1024;
const DEFAULT_ENFORCEMENT_SINCE = "2026-10-19T00:00:00+08:00";
const STATE_HEADINGS = ["## 这个项目是什么·解决什么", "## 现在到哪了", "## 下一步", "## 执行层"] as const;
const ALLOWED_STATUS_TAGS = new Set([
  "status:provisional",
  "status:settled",
  "status:superseded",
  "status:deprecated",
  "status:archived",
]);
const JSPACE_ROOT_RE = /^(project|knowledge|profile|assets|records)\//;

export interface FilehubRegistryProject {
  id: string;
  asset_rel_path: string;
  status: string;
}

export interface FilehubCheckInput {
  root: string | null;
  projects: readonly FilehubRegistryProject[] | null;
  registryIssue?: string;
}

export interface FilehubCheckOptions {
  pageLimit?: number;
  maxListPages?: number;
  maxListRows?: number;
}

export interface FilehubCheckReport {
  schema_version: 1;
  status: CheckStatus;
  coverage: {
    files: CheckCoverage & {
      scanned_objects: number;
      asset_files: number;
      indexes: number;
      verified_bundles: number;
    };
    registry: CheckCoverage;
    memory: CheckCoverage & { scanned_rows: number; active_asset_pages: number };
  };
  counts: { index_rows: number; findings: ReturnType<typeof countFindings> };
  findings: CheckFinding[];
}

export interface MemoryCheckOptions {
  pageLimit?: number;
  maxListPages?: number;
  maxListRows?: number;
  stateSoftLimitBytes?: number;
  maxDerivedPages?: number;
  knownOwners?: { projects: readonly string[]; domains: readonly string[] };
  enforcementSince?: string;
}

export interface MemoryCheckReport {
  schema_version: 1;
  status: CheckStatus;
  coverage: {
    pages: CheckCoverage & { scanned_rows: number; owned_pages: number };
    owners: CheckCoverage;
    filehub: CheckCoverage;
    backlinks: CheckCoverage;
    derived: CheckCoverage;
  };
  counts: {
    owned_pages: number;
    by_role: Partial<Record<MemoryRole, number>>;
    historical_metadata_pages: number;
    derived_inspected: number;
    findings: ReturnType<typeof countFindings>;
  };
  findings: CheckFinding[];
}

function sha256File(absPath: string): string {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function withinDir(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeConfinedFile(rootReal: string, relPath: string): { ok: true; abs: string } | { ok: false; reason: string } {
  const abs = resolve(rootReal, relPath);
  if (!withinDir(abs, rootReal)) return { ok: false, reason: "escapes filehub root" };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : `unreadable (${code ?? "error"})` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "symlink not allowed as asset target" };
  if (!st.isFile()) return { ok: false, reason: "not a regular file" };
  try {
    if (!withinDir(realpathSync(abs), rootReal)) return { ok: false, reason: "realpath escapes filehub" };
  } catch {
    return { ok: false, reason: "realpath unreadable" };
  }
  return { ok: true, abs };
}

function collectDiskAssets(
  rootReal: string,
  projects: readonly FilehubRegistryProject[] | null,
): {
  owners: Array<{ ownerRootRel: string; indexRel: string; indexAbs: string; parsed: ParsedOwnerIndex }>;
  diskFiles: Set<string>;
  unreadable: string[];
  scannedObjects: number;
} {
  const ownerRoots = new Set<string>();
  const addTopOwners = (prefix: string) => {
    const abs = join(rootReal, prefix);
    if (!existsSync(abs)) return;
    try {
      for (const name of readdirSync(abs)) {
        if (name.startsWith(".")) continue;
        const child = join(abs, name);
        try {
          const st = lstatSync(child);
          if (!st.isSymbolicLink() && st.isDirectory()) ownerRoots.add(`${prefix}/${name}`);
        } catch {
          /* skip */
        }
      }
    } catch {
      /* skip */
    }
  };
  addTopOwners("projects");
  addTopOwners("areas");
  for (const p of projects ?? []) {
    ownerRoots.add(p.asset_rel_path.replace(/\\/g, "/").replace(/\/+$/, ""));
  }

  const owners: Array<{ ownerRootRel: string; indexRel: string; indexAbs: string; parsed: ParsedOwnerIndex }> = [];
  const diskFiles = new Set<string>();
  const unreadable: string[] = [];
  let scannedObjects = 0;

  const walk = (absDir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      unreadable.push(relative(rootReal, absDir).replace(/\\/g, "/"));
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const abs = join(absDir, name);
      const rel = relative(rootReal, abs).replace(/\\/g, "/");
      if (isBundleMetadataPath(rel)) continue;
      scannedObjects += 1;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(abs);
      } catch {
        unreadable.push(rel);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        if (name === "index.md" || name === "README.md" || name.endsWith(".extract.md") || isRestrictedPath(rel)) continue;
        diskFiles.add(rel);
      }
    }
  };

  try {
    for (const top of readdirSync(rootReal)) {
      if (!top.startsWith(".")) scannedObjects += 1;
    }
  } catch {
    /* ignore */
  }
  for (const dir of ["projects", "areas"]) {
    const abs = join(rootReal, dir);
    if (existsSync(abs)) walk(abs);
  }

  for (const ownerRootRel of [...ownerRoots].sort()) {
    const indexRel = `${ownerRootRel}/index.md`;
    const check = safeConfinedFile(rootReal, indexRel);
    if (!check.ok) continue;
    try {
      const parsed = parseOwnerIndex(readFileSync(check.abs, "utf-8"));
      owners.push({ ownerRootRel, indexRel, indexAbs: check.abs, parsed });
    } catch {
      unreadable.push(indexRel);
    }
  }

  return { owners, diskFiles, unreadable, scannedObjects };
}

function roleRoutingTag(role: MemoryRole): string | null {
  if (role === "project-state") return "project";
  if (role === "profile") return "profile";
  if (role === "asset") return "asset";
  if (role === "weekly-consolidate" || role === "weekly-retro") return "weekly";
  if (isKnowledgeRole(role)) return "knowledge";
  return null;
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function isMonday(value: string): boolean {
  return isIsoDate(value) && new Date(`${value}T00:00:00Z`).getUTCDay() === 1;
}

function verifyBundleAgainstRoot(
  rootReal: string,
  manifestRel: string,
  expectedAggregate?: string,
  expectedManifestSha?: string,
): { ok: true; memberPaths: string[]; aggregateSha256: string } | { ok: false; detail: string } {
  const read = readBundleManifest(rootReal, manifestRel);
  if (read.state !== "ok" || !read.manifest) {
    return { ok: false, detail: `bundle manifest ${manifestRel}: ${read.detail ?? read.state}` };
  }
  if (expectedManifestSha && read.manifestSha256 !== expectedManifestSha) {
    return { ok: false, detail: `bundle manifest sha256 mismatch for ${manifestRel}` };
  }
  if (expectedAggregate && read.manifest.aggregateSha256 !== expectedAggregate) {
    return { ok: false, detail: `bundle aggregate sha256 mismatch for ${manifestRel}` };
  }
  const scan = scanBundleTree(resolve(rootReal, read.manifest.rootRelPath));
  if (scan.state !== "ok") {
    return { ok: false, detail: `bundle tree ${read.manifest.rootRelPath}: ${scan.detail ?? scan.code ?? "error"}` };
  }
  const aggSha = scan.aggregateSha256 ?? read.manifest.aggregateSha256;
  if (expectedAggregate && aggSha !== expectedAggregate) {
    return { ok: false, detail: `bundle member sha256 mismatch for ${read.manifest.rootRelPath}` };
  }
  const diff = compareBundleTree(read.manifest, scan);
  if (diff.missing.length > 0 || diff.changed.length > 0 || diff.extra.length > 0) {
    return { ok: false, detail: `bundle tree drift under ${read.manifest.rootRelPath}` };
  }
  return {
    ok: true,
    memberPaths: read.manifest.members.filter((m) => m.kind === "file").map((m) => `${read.manifest!.rootRelPath}/${m.path}`),
    aggregateSha256: aggSha,
  };
}

export async function auditFilehubStore(
  gbrain: GbrainDeps,
  input: FilehubCheckInput,
  opts: FilehubCheckOptions = {},
): Promise<FilehubCheckReport> {
  const findings: CheckFinding[] = [];
  const registryState: CheckCoverage =
    input.projects === null
      ? { state: "unknown", detail: input.registryIssue ?? "hub.json unavailable" }
      : { state: "complete" };
  if (input.projects === null) {
    findings.push({
      code: "filehub.registry.unreadable",
      severity: "unknown",
      message: input.registryIssue ?? "hub.json unavailable",
    });
  }

  if (!input.root || !existsSync(input.root)) {
    findings.push({
      code: input.root ? "filehub.missing" : "filehub.root.unregistered",
      severity: input.root ? "error" : "unknown",
      message: input.root ? `filehub root does not exist: ${input.root}` : "no filehub registered",
    });
    return {
      schema_version: 1,
      status: checkStatus(findings, false),
      coverage: {
        files: { state: input.root ? "complete" : "not_applicable", scanned_objects: 0, asset_files: 0, indexes: 0, verified_bundles: 0 },
        registry: registryState,
        memory: { state: "unknown", scanned_rows: 0, active_asset_pages: 0 },
      },
      counts: { index_rows: 0, findings: countFindings(findings) },
      findings,
    };
  }

  const rootReal = realpathSync(input.root);
  const { owners, diskFiles, unreadable, scannedObjects } = collectDiskAssets(rootReal, input.projects);
  for (const u of unreadable) {
    findings.push({ code: "filehub.unreadable", severity: "warning", path: u, message: `unreadable path: ${u}` });
  }

  const inv = await listPageInventory(gbrain, {
    limit: opts.pageLimit ?? DEFAULT_PAGE_LIMIT,
    maxPages: opts.maxListPages ?? DEFAULT_MAX_LIST_PAGES,
    maxRows: opts.maxListRows ?? DEFAULT_MAX_LIST_ROWS,
  });
  if (inv.error !== undefined || !inv.complete) {
    findings.push({
      code: "memory.pages.partial",
      severity: "unknown",
      message: inv.error ?? "gbrain page inventory incomplete",
    });
  }
  const assetRows = inv.rows.filter((r) => r.slug.startsWith("assets/"));
  const pageCache = new Map<string, GbrainPage>();
  const fetched = await mapLimit(assetRows, GET_CONCURRENCY, async (r) => ({ slug: r.slug, res: await gbrain.getPage(r.slug) }));
  let pageReadFailed = false;
  for (const { slug, res } of fetched) {
    if (res.ok) pageCache.set(slug, res.page);
    else if (res.code !== "not_found") pageReadFailed = true;
  }

  const activeAssetPages = new Map<string, GbrainPage>();
  for (const [slug, page] of pageCache) {
    const parsed = parseMemoryMarkdown(page.content);
    const tags = uniqueTags([...page.tags, ...parsed.tags]);
    if (classifyMemoryPage(slug, tags) === "canonical") activeAssetPages.set(slug, page);
  }

  const indexedPaths = new Set<string>();
  const indexedSlugs = new Set<string>();
  let indexRowCount = 0;
  let verifiedBundles = 0;

  for (const owner of owners) {
    for (const issue of owner.parsed.issues) {
      findings.push({ code: `index.${issue.code}`, severity: "warning", path: `${owner.indexRel}:${issue.line}`, message: issue.message });
    }
    for (const row of owner.parsed.current) {
      indexRowCount += 1;
      const rel = resolveOwnerIndexPath(owner.ownerRootRel, row.path);
      indexedPaths.add(rel);
      indexedSlugs.add(row.slug);

      const diskCheck = safeConfinedFile(rootReal, rel);
      if (!diskCheck.ok) {
        findings.push({
          code: "asset.file_missing",
          severity: "error",
          path: rel,
          slug: row.slug,
          message: `indexed asset ${rel} missing/invalid (${diskCheck.reason})`,
        });
      }

      let page = pageCache.get(row.slug);
      if (!page && !inv.complete) {
        const direct = await gbrain.getPage(row.slug);
        if (direct.ok) {
          page = direct.page;
          pageCache.set(row.slug, page);
        }
      }
      if (!page) {
        findings.push({
          code: "asset.page_missing",
          severity: "error",
          path: rel,
          slug: row.slug,
          message: `indexed slug ${row.slug} has no gbrain page`,
        });
        continue;
      }

      const parsed = parseMemoryMarkdown(page.content);
      const tags = uniqueTags([...page.tags, ...parsed.tags]);
      if (hasInactiveStatus(tags)) {
        findings.push({
          code: "asset.page_inactive",
          severity: "error",
          slug: row.slug,
          path: rel,
          message: `current index row ${owner.indexRel}:${row.line} points to inactive page ${row.slug}`,
        });
      }
      if (!tags.includes("asset")) {
        findings.push({
          code: "asset.tag_missing",
          severity: "error",
          slug: row.slug,
          message: `asset page ${row.slug} is missing required "asset" tag`,
        });
      }
      const pageRel = parsed.fields.rel_path?.replace(/\\/g, "/");
      if (pageRel !== rel) {
        findings.push({
          code: "asset.rel_path_mismatch",
          severity: "error",
          slug: row.slug,
          path: rel,
          message: `page rel_path (${pageRel ?? "<missing>"}) != indexed path (${rel})`,
        });
      }

      if (parsed.fields.asset_kind === "bundle") {
        const bundleMeta = bundleMetadataFromFields(parsed.fields);
        if (!bundleMeta.ok) {
          findings.push({ code: "bundle.metadata_invalid", severity: "error", slug: row.slug, message: bundleMeta.detail });
        } else {
          const checkBundle = verifyBundleAgainstRoot(
            rootReal,
            bundleMeta.metadata.bundleManifest,
            bundleMeta.metadata.bundleSha256,
            bundleMeta.metadata.bundleManifestSha256,
          );
          if (!checkBundle.ok) {
            findings.push({ code: "bundle.verify_failed", severity: "error", slug: row.slug, message: checkBundle.detail });
          } else {
            verifiedBundles += 1;
            for (const mp of checkBundle.memberPaths) indexedPaths.add(mp);
          }
        }
      } else if (diskCheck.ok && parsed.fields.source_sha256) {
        const actualSha = sha256File(diskCheck.abs);
        if (actualSha !== parsed.fields.source_sha256) {
          findings.push({
            code: "asset.sha256_mismatch",
            severity: "warning",
            path: rel,
            slug: row.slug,
            message: `source_sha256 mismatch for ${rel} (page vs filehub)`,
          });
        }
      }
    }

    for (const h of owner.parsed.history) {
      indexedPaths.add(resolveOwnerIndexPath(owner.ownerRootRel, h.path));
    }
  }

  for (const [slug, page] of activeAssetPages) {
    if (indexedSlugs.has(slug)) continue;
    const parsed = parseMemoryMarkdown(page.content);
    const rel = parsed.fields.rel_path ?? "";
    findings.push({
      code: "asset.page_unindexed",
      severity: "warning",
      slug,
      ...(rel ? { path: rel } : {}),
      message: `active gbrain asset page ${slug} is not listed in any owner index.md`,
    });
  }

  for (const rel of diskFiles) {
    if (!indexedPaths.has(rel)) {
      findings.push({
        code: "asset.unindexed",
        severity: "warning",
        path: rel,
        message: `filehub asset not indexed in owner index.md: ${rel}`,
      });
    }
  }

  const complete = inv.error === undefined && inv.complete && !pageReadFailed && unreadable.length === 0;
  return {
    schema_version: 1,
    status: checkStatus(findings, complete),
    coverage: {
      files: {
        state: unreadable.length === 0 ? "complete" : "partial",
        scanned_objects: scannedObjects,
        asset_files: diskFiles.size,
        indexes: owners.length,
        verified_bundles: verifiedBundles,
      },
      registry: registryState,
      memory: {
        state: inv.error ? "unknown" : inv.complete && !pageReadFailed ? "complete" : "partial",
        ...(inv.error ? { detail: inv.error } : {}),
        scanned_rows: inv.rows.length,
        active_asset_pages: activeAssetPages.size,
      },
    },
    counts: { index_rows: indexRowCount, findings: countFindings(findings) },
    findings,
  };
}

export async function auditMemoryStore(
  gbrain: GbrainDeps,
  filehubRoot: string | null,
  opts: MemoryCheckOptions = {},
): Promise<MemoryCheckReport> {
  const findings: CheckFinding[] = [];
  const sinceMs = Date.parse(opts.enforcementSince ?? DEFAULT_ENFORCEMENT_SINCE);
  const knownProjectIds = new Set(opts.knownOwners?.projects ?? []);
  const knownDomainIds = new Set(opts.knownOwners?.domains ?? []);
  const ownersCoverage: CheckCoverage = opts.knownOwners
    ? { state: "complete" }
    : { state: "unknown", detail: "knownOwners registry unavailable" };
  const filehubCoverage: CheckCoverage =
    filehubRoot && existsSync(filehubRoot)
      ? { state: "complete" }
      : { state: "not_applicable", detail: "filehub root not present" };

  const inv = await listPageInventory(gbrain, {
    limit: opts.pageLimit ?? DEFAULT_PAGE_LIMIT,
    maxPages: opts.maxListPages ?? DEFAULT_MAX_LIST_PAGES,
    maxRows: opts.maxListRows ?? DEFAULT_MAX_LIST_ROWS,
  });
  if (inv.error !== undefined || !inv.complete) {
    findings.push({
      code: "memory.pages.partial",
      severity: "unknown",
      message: inv.error ?? "gbrain page inventory incomplete",
    });
  }

  const ownedRows = inv.rows.filter((r) => JSPACE_ROOT_RE.test(r.slug));
  const derivedRows = inv.rows.filter((r) => r.slug.startsWith("atoms/") || r.slug.startsWith("extracts/"));
  const byRole: Partial<Record<MemoryRole, number>> = {};
  let historicalPages = 0;
  let readFailures = 0;

  const loadedOwned = await mapLimit(ownedRows, GET_CONCURRENCY, async (row) => {
    const res = await gbrain.getPage(row.slug);
    return { row, res };
  });

  const activeBySlug = new Map<string, { page: GbrainPage; parsed: ParsedMemoryMarkdown; tags: string[] }>();
  const inactiveSlugs: string[] = [];

  for (const { row, res } of loadedOwned) {
    if (!res.ok) {
      readFailures += 1;
      findings.push({
        code: "memory.page_unreadable",
        severity: "unknown",
        slug: row.slug,
        message: `could not read page ${row.slug}: ${res.code} (${res.message})`,
      });
      continue;
    }
    const page = res.page;
    const role = memoryRole(page.slug);
    if (role !== null) byRole[role] = (byRole[role] ?? 0) + 1;
    if (role === "unknown-owned" || role === null) {
      findings.push({
        code: "memory.slug.unsupported",
        severity: "error",
        slug: page.slug,
        message: `slug ${page.slug} is inside a JSpace namespace but does not match a canonical role`,
      });
      continue;
    }

    const parsed = parseMemoryMarkdown(page.content);
    const tags = uniqueTags([...page.tags, ...parsed.tags]);
    const isCurrent = page.updatedAt !== undefined && Number.isFinite(Date.parse(page.updatedAt)) && Date.parse(page.updatedAt) >= sinceMs;
    if (!isCurrent) historicalPages += 1;

    if (hasInactiveStatus(tags)) inactiveSlugs.push(page.slug);
    else activeBySlug.set(page.slug, { page, parsed, tags });

    if (parsed.tags.length === 0 && isCurrent) {
      findings.push({ code: "memory.frontmatter.tags_missing", severity: "error", slug: page.slug, message: "frontmatter must declare tags" });
    }
    if (!parsed.fields.source && isCurrent) {
      findings.push({ code: "memory.frontmatter.source_missing", severity: "error", slug: page.slug, message: "frontmatter source missing" });
    }
    if (!parsed.fields.project && role !== "knowledge" && isCurrent) {
      findings.push({ code: "memory.frontmatter.project_missing", severity: "error", slug: page.slug, message: "frontmatter project missing" });
    }
    const prov = provenanceTags(tags);
    if (prov.length !== 1 && isCurrent) {
      findings.push({ code: "memory.provenance.invalid", severity: "error", slug: page.slug, message: `expected exactly 1 provenance tag, found ${prov.length}` });
    }
    const statuses = lifecycleTags(tags);
    if (statuses.length > 1) {
      findings.push({ code: "memory.lifecycle.multiple_status", severity: "error", slug: page.slug, message: `multiple status tags: ${statuses.join(", ")}` });
    }
    const badStatus = statuses.filter((s) => !ALLOWED_STATUS_TAGS.has(s));
    if (badStatus.length > 0) {
      findings.push({ code: "memory.lifecycle.unknown_status", severity: "error", slug: page.slug, message: `unsupported status tag(s): ${badStatus.join(", ")}` });
    }
    const routeTag = roleRoutingTag(role);
    if (routeTag && !tags.includes(routeTag) && isCurrent) {
      findings.push({ code: "memory.routing_tag.missing", severity: "error", slug: page.slug, message: `role ${role} requires tag ${routeTag}` });
    }

    if (role === "project-state") {
      const pid = page.slug.split("/")[1];
      if (!memoryOwnerEquals(parsed.fields.project, pid) && isCurrent) {
        findings.push({ code: "memory.project.mismatch", severity: "error", slug: page.slug, message: `frontmatter project must match ${pid}` });
      }
      const lines = parsed.body.split("\n").map((l) => l.trim());
      for (const h of STATE_HEADINGS) {
        if (!lines.includes(h)) {
          findings.push({ code: "memory.state.skeleton_missing", severity: "warning", slug: page.slug, message: `state card missing ${h}` });
        }
      }
      if (Buffer.byteLength(page.content, "utf-8") > (opts.stateSoftLimitBytes ?? STATE_SOFT_LIMIT_BYTES)) {
        findings.push({ code: "memory.state.size_soft_limit", severity: "warning", slug: page.slug, message: "state card exceeds 16 KiB soft limit" });
      }
    } else if (role === "knowledge" && parsed.fields.project && opts.knownOwners) {
      if (!knownProjectIds.has(parsed.fields.project) && !knownDomainIds.has(parsed.fields.project)) {
        findings.push({
          code: "memory.project.unknown",
          severity: "warning",
          slug: page.slug,
          message: `knowledge frontmatter project "${parsed.fields.project}" is not registered in hub.json`,
        });
      }
    } else if ((role === "weekly-consolidate" || role === "weekly-retro") && !isMonday(page.slug.split("/")[2] ?? "")) {
      findings.push({ code: "memory.weekly.non_monday", severity: "error", slug: page.slug, message: "weekly record slug must use a Monday ISO date" });
    }
  }

  for (const [activeSlug, info] of activeBySlug) {
    for (const target of supersedesTargets(info.parsed.body)) {
      if (target === activeSlug) {
        findings.push({ code: "memory.supersedes.self", severity: "error", slug: activeSlug, message: "page cannot supersede itself" });
      }
    }
  }
  for (const oldSlug of inactiveSlugs) {
    const backlinkedBy = [...activeBySlug.entries()].filter(([, info]) => declaresSupersedes(info.parsed.body, oldSlug));
    if (backlinkedBy.length > 1) {
      findings.push({ code: "memory.supersedes.multiple", severity: "warning", slug: oldSlug, message: `multiple active pages declare Supersedes: [[${oldSlug}]]` });
    }
  }

  const maxDerived = opts.maxDerivedPages ?? DEFAULT_MAX_DERIVED_PAGES;
  const derivedSample = derivedRows.slice(0, maxDerived);
  const derivedChecks = await mapLimit(derivedSample, GET_CONCURRENCY, async (row) => ({ row, res: await gbrain.getPage(row.slug) }));
  for (const { row, res } of derivedChecks) {
    if (!res.ok) continue;
    const { fields } = parseMemoryMarkdown(res.page.content);
    const src = derivedSourceSlug(fields);
    if (!src) {
      findings.push({ code: "memory.derived.source_missing", severity: "warning", slug: row.slug, message: `derived page ${row.slug} has no source_slug` });
    }
  }

  const complete = inv.error === undefined && inv.complete && readFailures === 0;
  return {
    schema_version: 1,
    status: checkStatus(findings, complete),
    coverage: {
      pages: {
        state: inv.error ? "unknown" : inv.complete && readFailures === 0 ? "complete" : "partial",
        ...(inv.error ? { detail: inv.error } : {}),
        scanned_rows: inv.rows.length,
        owned_pages: ownedRows.length,
      },
      owners: ownersCoverage,
      filehub: filehubCoverage,
      backlinks: { state: "not_applicable" },
      derived: { state: derivedRows.length > maxDerived ? "partial" : "complete" },
    },
    counts: {
      owned_pages: ownedRows.length,
      by_role: byRole,
      historical_metadata_pages: historicalPages,
      derived_inspected: derivedSample.length,
      findings: countFindings(findings),
    },
    findings,
  };
}

export function renderAuditReport(
  label: string,
  status: CheckStatus,
  findings: readonly CheckFinding[],
  extras: string[] = [],
): { lines: string[]; exitCode?: number } {
  const counts = countFindings(findings);
  const lines = [
    `${label}: ${status} (${counts.error} error(s), ${counts.warning} warning(s), ${counts.unknown} unknown); read-only`,
    ...extras,
    ...findings.map((f) => `  [${f.severity}] ${f.code}${f.slug ? ` (${f.slug})` : f.path ? ` (${f.path})` : ""}: ${f.message}`),
  ];
  return { lines, ...(status === "ok" ? {} : { exitCode: 1 }) };
}

export async function deepAuditWorkbench(
  root: string,
  gbrain: GbrainDeps,
): Promise<{
  diagnostics: RegistryDiagnostic[];
  filehub: FilehubCheckReport;
  memory: MemoryCheckReport;
}> {
  const reads = readWorkbenchState(root);
  const projects = reads.hub.status === "ok" ? reads.hub.value.projects : null;
  const fhRoot = resolveFilehubRoot(root);
  const knownOwners = resolveKnownOwners(root) ?? undefined;

  const [filehub, memory] = await Promise.all([
    auditFilehubStore(gbrain, { root: fhRoot, projects }),
    auditMemoryStore(gbrain, fhRoot, knownOwners ? { knownOwners } : {}),
  ]);

  const toDiag = (f: CheckFinding, fallbackPath: string): RegistryDiagnostic => ({
    code: f.code,
    severity: f.severity === "error" ? "error" : f.severity === "unknown" ? "info" : "warning",
    path: f.slug ?? f.path ?? fallbackPath,
    message: f.message,
  });

  const seen = new Set<string>();
  const diagnostics: RegistryDiagnostic[] = [];
  for (const [report, fb] of [
    [filehub.findings, "filehub"],
    [memory.findings, "memory"],
  ] as const) {
    for (const f of report) {
      const key = `${f.code}:${f.slug ?? ""}:${f.path ?? ""}:${f.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      diagnostics.push(toDiag(f, fb));
    }
  }
  return { diagnostics, filehub, memory };
}
