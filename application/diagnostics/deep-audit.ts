// application/diagnostics/deep-audit.ts — shared cross-store audit engine (`doctor --deep`, `filehub check`, `memory check`).
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { checkStatus, countFindings, type CheckCoverage, type CheckFinding, type CheckStatus } from "../../core/contracts/check.ts";
import type { RegistryDiagnostic } from "../../core/contracts/diagnostics.ts";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import {
  classifyMemoryPage, declaresSupersedes, derivedSourceSlug, hasInactiveStatus, isKnowledgeRole,
  lifecycleTags, memoryOwnerEquals, memoryRole, parseMemoryMarkdown, provenanceTags, supersedesTargets,
  uniqueTags, type MemoryRole, type ParsedMemoryMarkdown,
} from "../../core/contracts/memory.ts";
import { mapLimit } from "../concurrency.ts";
import { bundleMetadataFromFields, compareBundleTree, readBundleManifest, scanBundleTree } from "../filehub/bundle.ts";
import { normalizeIndexRelPath, parseOwnerIndex, resolveOwnerIndexPath, type ParsedOwnerIndex } from "../filehub/index-parse.ts";
import { isBundleMetadataPath, isRestrictedPath } from "../filehub/path-policy.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { resolveKnownOwners } from "../registry/known-owners.ts";
import { readFilehubPolicy } from "../filehub/policy.ts";

const PAGE_LIMIT = 100, MAX_PAGES = 50, MAX_ROWS = 5000, MAX_DERIVED = 200, CONCURRENCY = 8, SOFT_LIMIT = 16 * 1024;
const DEFAULT_SINCE = "2026-10-19T00:00:00+08:00";
const STATE_HEADINGS = ["## 这个项目是什么·解决什么", "## 现在到哪了", "## 下一步", "## 执行层"] as const;
const STATUS_TAGS = new Set(["status:provisional", "status:settled", "status:superseded", "status:deprecated", "status:archived"]);
const JSPACE_ROOT_RE = /^(project|knowledge|profile|assets|records)\//;

export interface FilehubRegistryProject { id: string; asset_rel_path: string; status: string; }
export interface FilehubCheckInput { root: string | null; projects: readonly FilehubRegistryProject[] | null; registryIssue?: string; }
export interface FilehubCheckOptions { pageLimit?: number; maxListPages?: number; maxListRows?: number; }
export interface FilehubCheckReport {
  schema_version: 1; status: CheckStatus;
  coverage: {
    files: CheckCoverage & { scanned_objects: number; asset_files: number; indexes: number; verified_bundles: number };
    registry: CheckCoverage;
    memory: CheckCoverage & { scanned_rows: number; active_asset_pages: number };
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

function collectDiskAssets(rootReal: string, projects: readonly FilehubRegistryProject[] | null) {
  const ownerRoots = new Set<string>(projects?.map((p) => p.asset_rel_path.replace(/\\/g, "/").replace(/\/+$/, "")) ?? []);
  const diskFiles = new Set<string>(), unreadable: string[] = [];
  let invalidResourcesRoot = false;
  const validRoots = new Set<string>();
  for (const prefix of ["projects", "areas", "resources"]) {
    const abs = join(rootReal, prefix);
    let rootStat: ReturnType<typeof lstatSync>;
    try { rootStat = lstatSync(abs); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && prefix === "resources") invalidResourcesRoot = true; continue; }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      if (prefix === "resources") invalidResourcesRoot = true;
      else validRoots.add(prefix);
      continue;
    }
    validRoots.add(prefix);
    try {
      for (const n of readdirSync(abs)) {
        if (n.startsWith(".")) continue;
        try { const st = lstatSync(join(abs, n)); if (!st.isSymbolicLink() && st.isDirectory()) ownerRoots.add(`${prefix}/${n}`); } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }
  const owners: Array<{ ownerRootRel: string; indexRel: string; indexAbs: string; parsed: ParsedOwnerIndex }> = [];
  let scannedObjects = 0;

  const walk = (absDir: string) => {
    let entries: string[];
    try { entries = readdirSync(absDir); } catch { unreadable.push(relative(rootReal, absDir).replace(/\\/g, "/")); return; }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const abs = join(absDir, name), rel = relative(rootReal, abs).replace(/\\/g, "/");
      if (isBundleMetadataPath(rel)) continue;
      scannedObjects++;
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(abs); } catch { unreadable.push(rel); continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && name !== "index.md" && name !== "README.md" && !name.endsWith(".extract.md") && !isRestrictedPath(rel)) diskFiles.add(rel);
    }
  };
  try { for (const t of readdirSync(rootReal)) if (!t.startsWith(".")) scannedObjects++; } catch { /* skip */ }
  for (const dir of ["projects", "areas", "resources"]) {
    if (!validRoots.has(dir)) continue;
    const a = join(rootReal, dir);
    walk(a);
  }
  for (const ownerRootRel of [...ownerRoots].sort()) {
    if (invalidResourcesRoot && isResourcesPath(ownerRootRel)) continue;
    const indexRel = `${ownerRootRel}/index.md`, check = safeConfinedFile(rootReal, indexRel);
    if (!check.ok) continue;
    try { owners.push({ ownerRootRel, indexRel, indexAbs: check.abs, parsed: parseOwnerIndex(readFileSync(check.abs, "utf-8")) }); }
    catch { unreadable.push(indexRel); }
  }
  return { owners, diskFiles, unreadable, scannedObjects, invalidResourcesRoot };
}

function verifyBundleAgainstRoot(rootReal: string, manifestRel: string, invalidResourcesRoot: boolean, expAgg?: string, expManSha?: string): { ok: true; memberPaths: string[] } | { ok: false; detail: string } {
  if (invalidResourcesRoot && isResourcesPath(manifestRel)) return { ok: false, detail: `bundle manifest ${manifestRel}: resources root is invalid` };
  const read = readBundleManifest(rootReal, manifestRel);
  if (read.state !== "ok" || !read.manifest) return { ok: false, detail: `bundle manifest ${manifestRel}: ${read.detail ?? read.state}` };
  if (invalidResourcesRoot && isResourcesPath(read.manifest.rootRelPath)) return { ok: false, detail: `bundle tree ${read.manifest.rootRelPath}: resources root is invalid` };
  if (expManSha && read.manifestSha256 !== expManSha) return { ok: false, detail: `bundle manifest sha256 mismatch for ${manifestRel}` };
  if (expAgg && read.manifest.aggregateSha256 !== expAgg) return { ok: false, detail: `bundle aggregate sha256 mismatch for ${manifestRel}` };
  const scan = scanBundleTree(resolve(rootReal, read.manifest.rootRelPath));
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
  if (policy.status === "invalid") findings.push({ code: "filehub.policy.invalid", severity: "error", path: ".jspace/policy.json", message: `filehub policy invalid (${policy.issues.map((i) => `${i.path}: ${i.message}`).join("; ")})` });
  const { owners, diskFiles, unreadable, scannedObjects, invalidResourcesRoot } = collectDiskAssets(rootReal, input.projects);
  if (invalidResourcesRoot) findings.push({ code: "filehub.resources_root_invalid", severity: "warning", path: "resources", message: "resources root must be a real directory; symlink or non-directory was skipped" });
  for (const u of unreadable) findings.push({ code: "filehub.unreadable", severity: "warning", path: u, message: `unreadable path: ${u}` });

  const inv = await listPageInventory(gbrain, { limit: opts.pageLimit ?? PAGE_LIMIT, maxPages: opts.maxListPages ?? MAX_PAGES, maxRows: opts.maxListRows ?? MAX_ROWS });
  if (inv.error !== undefined || !inv.complete) findings.push({ code: "memory.pages.partial", severity: "unknown", message: inv.error ?? "gbrain page inventory incomplete" });

  const pageCache = new Map<string, GbrainPage>();
  let pageReadFailed = false;
  for (const { slug, res } of await mapLimit(inv.rows.filter((r) => r.slug.startsWith("assets/")), CONCURRENCY, async (r) => ({ slug: r.slug, res: await gbrain.getPage(r.slug) }))) {
    if (res.ok) pageCache.set(slug, res.page); else if (res.code !== "not_found") pageReadFailed = true;
  }
  const activeAssetPages = new Map<string, GbrainPage>();
  for (const [slug, page] of pageCache) {
    if (classifyMemoryPage(slug, uniqueTags([...page.tags, ...parseMemoryMarkdown(page.content).tags])) === "canonical") activeAssetPages.set(slug, page);
  }

  const indexedPaths = new Set<string>(), indexedSlugs = new Set<string>();
  let indexRowCount = 0, verifiedBundles = 0;
  for (const owner of owners) {
    for (const iss of owner.parsed.issues) findings.push({ code: `index.${iss.code}`, severity: "warning", path: `${owner.indexRel}:${iss.line}`, message: iss.message });
    for (const row of owner.parsed.current) {
      indexRowCount++;
      const rel = resolveOwnerIndexPath(owner.ownerRootRel, row.path);
      indexedPaths.add(rel); indexedSlugs.add(row.slug);
      const diskCheck = invalidResourcesRoot && isResourcesPath(rel)
        ? { ok: false as const, reason: "resources root is invalid" }
        : safeConfinedFile(rootReal, rel);
      if (!diskCheck.ok) findings.push({ code: "asset.file_missing", severity: "error", path: rel, slug: row.slug, message: `indexed asset ${rel} missing/invalid (${diskCheck.reason})` });

      let page = pageCache.get(row.slug);
      if (!page && !inv.complete) {
        const direct = await gbrain.getPage(row.slug);
        if (direct.ok) { page = direct.page; pageCache.set(row.slug, page); }
      }
      if (!page) { findings.push({ code: "asset.page_missing", severity: "error", path: rel, slug: row.slug, message: `indexed slug ${row.slug} has no gbrain page` }); continue; }

      const parsed = parseMemoryMarkdown(page.content), tags = uniqueTags([...page.tags, ...parsed.tags]);
      if (hasInactiveStatus(tags)) findings.push({ code: "asset.page_inactive", severity: "error", slug: row.slug, path: rel, message: `current index row ${owner.indexRel}:${row.line} points to inactive page ${row.slug}` });
      if (!tags.includes("asset")) findings.push({ code: "asset.tag_missing", severity: "error", slug: row.slug, message: `asset page ${row.slug} is missing required "asset" tag` });
      const pageRel = parsed.fields.rel_path?.replace(/\\/g, "/");
      if (pageRel !== rel) findings.push({ code: "asset.rel_path_mismatch", severity: "error", slug: row.slug, path: rel, message: `page rel_path (${pageRel ?? "<missing>"}) != indexed path (${rel})` });

      if (parsed.fields.asset_kind === "bundle") {
        const bm = bundleMetadataFromFields(parsed.fields);
        if (!bm.ok) findings.push({ code: "bundle.metadata_invalid", severity: "error", slug: row.slug, message: bm.detail });
        else {
          const chk = verifyBundleAgainstRoot(rootReal, bm.metadata.bundleManifest, invalidResourcesRoot, bm.metadata.bundleSha256, bm.metadata.bundleManifestSha256);
          if (!chk.ok) findings.push({ code: "bundle.verify_failed", severity: "error", slug: row.slug, message: chk.detail });
          else { verifiedBundles++; for (const mp of chk.memberPaths) indexedPaths.add(mp); }
        }
      } else if (diskCheck.ok && parsed.fields.source_sha256 && sha256File(diskCheck.abs) !== parsed.fields.source_sha256) {
        findings.push({ code: "asset.sha256_mismatch", severity: "warning", path: rel, slug: row.slug, message: `source_sha256 mismatch for ${rel}` });
      }
    }
    for (const h of owner.parsed.history) indexedPaths.add(resolveOwnerIndexPath(owner.ownerRootRel, h.path));
  }

  for (const [slug, page] of activeAssetPages) {
    if (indexedSlugs.has(slug)) continue;
    const rel = parseMemoryMarkdown(page.content).fields.rel_path ?? "";
    findings.push({ code: "asset.page_unindexed", severity: "warning", slug, ...(rel ? { path: rel } : {}), message: `active gbrain asset page ${slug} is not listed in any owner index.md` });
  }
  for (const rel of diskFiles) {
    if (!indexedPaths.has(rel)) findings.push({ code: "asset.unindexed", severity: "warning", path: rel, message: `filehub asset not indexed in owner index.md: ${rel}` });
  }

  const complete = inv.error === undefined && inv.complete && !pageReadFailed && unreadable.length === 0 && !invalidResourcesRoot;
  return {
    schema_version: 1, status: checkStatus(findings, complete),
    coverage: {
      files: { state: unreadable.length === 0 && !invalidResourcesRoot ? "complete" : "partial", scanned_objects: scannedObjects, asset_files: diskFiles.size, indexes: owners.length, verified_bundles: verifiedBundles },
      registry: registryState,
      memory: { state: inv.error ? "unknown" : inv.complete && !pageReadFailed ? "complete" : "partial", ...(inv.error ? { detail: inv.error } : {}), scanned_rows: inv.rows.length, active_asset_pages: activeAssetPages.size },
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
