// application/filehub/migrate.ts — staged, recoverable FileHub V9 takeover & relocation engine.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import {
  bundleManifestRelPath,
  serializeAssetBundleManifest,
  type AssetBundleManifestV1,
  type BundleMember,
} from "../../core/contracts/asset-bundle.ts";
import type { ContractIssue } from "../../core/contracts/diagnostics.ts";
import {
  isPlaceholderAssetSummary,
  sanitizeSingleLineField,
  validateAssetEvidenceStatus,
  validateProducedAt,
  validateSupersedesSlug,
  type AssetBusinessContext,
} from "../../core/contracts/asset-context.ts";
import {
  decodeFilehubMigrationRecord,
  type FilehubMigrationKind,
  type FilehubMigrationRecordV1,
} from "../../core/contracts/filehub-migration.ts";
import {
  decodeFilehubGovernancePlan,
  validateItemAgainstPlanAuthorization,
  type FilehubGovernancePlanV1,
  type FilehubPlanItem,
} from "../../core/contracts/filehub-plan.ts";
import { canShareAcrossOwners, type FilehubOwner } from "../../core/contracts/filehub-policy.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { parseMarkdown, serializeFrontmatter } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { readJsonRecords } from "../fs.ts";
import { withIngestMutationLockAsync } from "../lock.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { confinedWithin, resolveRealPath } from "../registry/helpers.ts";
import { localDate } from "../time.ts";
import { checkBackupIntegrity } from "../workspace/backup.ts";
import { compareBundleTree, readBundleManifest, scanBundleTree } from "./bundle.ts";
import { validateTargetAgainstPolicy } from "./classify.ts";
import {
  ensureCurrentIndexRow,
  ensureSupportPathInIndex,
  moveCurrentRowToHistory,
  parseOwnerIndex,
  replaceCurrentIndexRow,
  rewriteReferenceTarget,
} from "./index-parse.ts";
import {
  checkFilehubPlanItemPreconditions,
  checkFilehubPlanLevelPreconditions,
  FILEHUB_PLANS_DIR,
  FILEHUB_UNVERIFIED_BOUNDARIES,
} from "./plan.ts";
import { requireReadableFilehubPolicy } from "./policy.ts";
import { refreshOwnerAssetNav } from "./refresh.ts";

export const FILEHUB_MIGRATIONS_DIR = join(CONFIG_DIR, "state", "filehub-migrations");

export type MigrationFailPoint =
  | "after_copy"
  | "after_gbrain"
  | "after_index"
  | "after_references"
  | "before_cleanup";

export interface MigrationHooks {
  failAt?: MigrationFailPoint;
}

export interface RelocateAssetInput {
  sourceRelPath: string;
  targetRelPath: string;
  targetOwner?: FilehubOwner;
  targetSlug?: string;
  context?: AssetBusinessContext;
  planId?: string;
  itemId?: string;
  expectedPolicyRevision?: number | null;
  expectedSourceSha256?: string;
  expectedPageRevision?: string;
  backupRef?: string;
}

export interface RelocateAssetOptions {
  dryRun?: boolean;
  cleanupSource?: boolean;
  allowCrossVisibility?: boolean;
  backupDir?: string;
  requireVerifiedBackup?: boolean;
  hooks?: MigrationHooks;
}

interface InPlaceOptions {
  dryRun?: boolean;
  preserveOwnerNav?: boolean;
}

export interface RegisterInPlaceInput {
  sourceRelPath: string;
  slug?: string;
  type?: string;
  summary?: string;
  context?: AssetBusinessContext;
  planId?: string;
  itemId?: string;
  expectedSourceSha256?: string;
  backupRef?: string;
}

export interface EnrichContextInput {
  sourceRelPath: string;
  slug?: string;
  context: AssetBusinessContext;
  planId?: string;
  itemId?: string;
  expectedPolicyRevision?: number | null;
  expectedSourceSha256?: string;
  expectedPageRevision?: string;
  backupRef?: string;
}

export interface RegisterBundleInPlaceInput {
  sourceRelPath: string;
  bundleEntry?: string;
  slug?: string;
  context?: AssetBusinessContext;
  planId?: string;
  itemId?: string;
  expectedPolicyRevision?: number | null;
  expectedSourceSha256?: string;
  backupRef?: string;
}

export interface DeclareSupportPathInput {
  sourceRelPath: string;
  supportPath?: string;
  reason?: string;
  planId?: string;
  itemId?: string;
  expectedPolicyRevision?: number | null;
  backupRef?: string;
}

export interface BackupPreflightStatus {
  status: "verified" | "invalid" | "missing_unverified";
  backupDir?: string;
  gbrainBackupStatus: "included" | "external_not_included" | "unverified";
  filehubIncluded?: boolean;
  issues: string[];
  disclosures: string[];
}

export interface MigrationOutcome {
  outcome: "dry_run" | "committed" | "conflict" | "partial" | "cleanup_pending" | "failed";
  journal?: FilehubMigrationRecordV1;
  message: string;
  knownReferences?: string[];
  unverifiedBoundaries?: string[];
}

const UNVERIFIED_BOUNDARIES = [...FILEHUB_UNVERIFIED_BOUNDARIES];

const migDir = (wbRoot: string): string => join(wbRoot, FILEHUB_MIGRATIONS_DIR);
const sha256Buf = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

let lastJournalStampMs = 0;
function nextJournalTimestamp(): string {
  const now = Date.now();
  const ms = now > lastJournalStampMs ? now : lastJournalStampMs + 1;
  lastJournalStampMs = ms;
  return new Date(ms).toISOString();
}

function sha256FileConfined(absPath: string): string {
  return sha256Buf(readFileSync(absPath));
}

export function writeMigrationJournal(wbRoot: string, record: FilehubMigrationRecordV1): void {
  const decoded = decodeFilehubMigrationRecord(record);
  if (!decoded.ok) {
    throw new Error(`refusing to write invalid migration journal: ${decoded.issues.map((i) => i.message).join("; ")}`);
  }
  writeBytesAtomic(join(migDir(wbRoot), `${record.id}.json`), JSON.stringify(record, null, 2) + "\n");
}

export function readMigrationJournals(wbRoot: string): { records: FilehubMigrationRecordV1[]; issues: ContractIssue[] } {
  return readJsonRecords(migDir(wbRoot), {
    ext: ".json",
    decode: decodeFilehubMigrationRecord,
    sort: (a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  });
}

export function readMigrationJournal(wbRoot: string, id: string): FilehubMigrationRecordV1 {
  const found = readMigrationJournals(wbRoot).records.find((r) => r.id === id);
  if (!found) throw new Error(`no filehub migration journal: ${id}`);
  return found;
}

function ownerInfoFromRelPath(relPath: string): {
  owner: FilehubOwner;
  ownerKind: "project" | "area" | "resource";
  ownerId: string;
  ownerRootRel: string;
} | null {
  const parts = relPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [prefix, id] = parts;
  if (!id) return null;
  if (prefix === "projects") return { owner: `project:${id}`, ownerKind: "project", ownerId: id, ownerRootRel: `projects/${id}` };
  if (prefix === "areas") return { owner: `area:${id}`, ownerKind: "area", ownerId: id, ownerRootRel: `areas/${id}` };
  if (prefix === "resources") return { owner: `resource:${id}`, ownerKind: "resource", ownerId: id, ownerRootRel: `resources/${id}` };
  return null;
}

function slugLeafFromPath(relPath: string, isDir: boolean): string {
  const base = basename(relPath).replace(/^\d{4}-\d{2}-\d{2}-/, "");
  const dot = base.lastIndexOf(".");
  const stem = isDir || dot <= 0 ? base : base.slice(0, dot);
  const cleaned = stem.trim().replace(/[\s_]+/g, "-").replace(/[^a-zA-Z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return cleaned || "asset";
}

function listOwnerIndexPaths(fhReal: string): string[] {
  const out: string[] = [];
  for (const domain of ["projects", "areas", "resources"]) {
    const domAbs = join(fhReal, domain);
    if (!existsSync(domAbs)) continue;
    let names: string[];
    try { names = readdirSync(domAbs); } catch { continue; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const idxRel = `${domain}/${n}/index.md`;
      const idxAbs = join(fhReal, idxRel);
      try {
        const st = lstatSync(idxAbs);
        if (!st.isSymbolicLink() && st.isFile()) out.push(idxRel);
      } catch { /* skip */ }
    }
  }
  return out.sort();
}

function findMatchingReferences(fhReal: string, targetRel: string, slug: string): string[] {
  const matches: string[] = [];
  const normTarget = targetRel.replace(/\\/g, "/");
  for (const idxRel of listOwnerIndexPaths(fhReal)) {
    const ownerRoot = dirname(idxRel).replace(/\\/g, "/");
    try {
      const parsed = parseOwnerIndex(readFileSync(join(fhReal, idxRel), "utf-8"));
      for (const r of parsed.references) {
        if (r.kind !== "relative") continue;
        const resolved = posix.normalize(posix.join(ownerRoot, r.target.split("#")[0] ?? ""));
        if (resolved === normTarget || (slug && r.slug === slug)) {
          matches.push(`${idxRel}:${r.line}`);
        }
      }
    } catch { /* skip */ }
  }
  return matches;
}

function updateFrontmatterValues(raw: string, updates: Record<string, string>, addTag?: string): string {
  const parsed = parseMarkdown(raw);
  const nextFields: Record<string, string> = { ...parsed.fields, ...updates };
  const nextTags = addTag && !parsed.tags.includes(addTag) ? [...parsed.tags, addTag] : [...parsed.tags];
  const nextLists: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(parsed.lists)) nextLists[k] = [...v];
  nextLists.tags = nextTags;
  return serializeFrontmatter(nextFields, nextLists) + parsed.body;
}

function validateAndApplyAssetContext(
  raw: string,
  ctx: AssetBusinessContext | undefined,
  opts: { selfSlug?: string; requireNonPlaceholderPurpose?: boolean } = {},
): { ok: true; content: string } | { ok: false; message: string } {
  if (!ctx) return { ok: true, content: raw };
  if (ctx.producedAt !== undefined) {
    const err = validateProducedAt(ctx.producedAt);
    if (err) return { ok: false, message: `invalid producedAt: ${err}` };
  }
  if (ctx.evidenceStatus !== undefined) {
    const err = validateAssetEvidenceStatus(ctx.evidenceStatus);
    if (err) return { ok: false, message: `invalid evidenceStatus: ${err}` };
  }
  if (ctx.supersedes !== undefined) {
    const err = validateSupersedesSlug(ctx.supersedes, opts.selfSlug);
    if (err) return { ok: false, message: `invalid supersedes: ${err}` };
  }
  if (opts.requireNonPlaceholderPurpose && ctx.purpose !== undefined && isPlaceholderAssetSummary(ctx.purpose)) {
    return { ok: false, message: "context.purpose must not be a placeholder summary" };
  }

  const parsed = parseMarkdown(raw);
  const fields: Record<string, string> = { ...parsed.fields };
  const setClean = (key: string, val: string | undefined, maxLen: number) => {
    if (val === undefined) return;
    const cleaned = sanitizeSingleLineField(val, maxLen);
    if (cleaned) fields[key] = cleaned;
  };
  setClean("asset_title", ctx.title, 180);
  setClean("purpose", ctx.purpose, 240);
  setClean("workstream", ctx.workstream, 120);
  setClean("concept_id", ctx.conceptId, 120);
  if (ctx.producedAt !== undefined) fields.produced_at = ctx.producedAt.trim();
  if (ctx.ingestedAt !== undefined) fields.ingested_at = ctx.ingestedAt.trim();
  setClean("evidence_source", ctx.evidenceSource, 180);
  if (ctx.evidenceStatus !== undefined) fields.evidence_status = ctx.evidenceStatus;
  setClean("doc_ref", ctx.docRef, 200);
  if (ctx.supersedes !== undefined) fields.supersedes = ctx.supersedes.trim();

  const nextLists: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(parsed.lists)) nextLists[k] = [...v];
  nextLists.tags = [...parsed.tags];

  let body = parsed.body;
  const cleanPurpose = ctx.purpose ? sanitizeSingleLineField(ctx.purpose, 240) : "";
  if (cleanPurpose && !isPlaceholderAssetSummary(cleanPurpose)) {
    const bodyLines = body.split("\n");
    let replaced = false;
    for (let i = 0; i < bodyLines.length; i++) {
      if (isPlaceholderAssetSummary(bodyLines[i] ?? "")) {
        bodyLines[i] = cleanPurpose;
        replaced = true;
        break;
      }
    }
    if (replaced) body = bodyLines.join("\n");
  }
  if (ctx.supersedes && !body.includes(`[[${ctx.supersedes.trim()}]]`)) {
    body = `${body.trimEnd()}\n\nSupersedes: [[${ctx.supersedes.trim()}]]\n`;
  }
  return { ok: true, content: serializeFrontmatter(fields, nextLists) + body };
}

function collectTouchedIndexShas(fhReal: string, indexRelPaths: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawRel of indexRelPaths) {
    const rel = rawRel.replace(/\\/g, "/");
    const abs = confinedWithin(join(fhReal, rel), fhReal);
    if (!abs) continue;
    try {
      const st = lstatSync(abs);
      if (!st.isSymbolicLink() && st.isFile()) {
        out[rel] = sha256FileConfined(abs);
      }
    } catch {
      /* ignore missing index */
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function safeRefreshOwnerNavForMigration(
  fhReal: string,
  ownerRootRels: readonly string[],
  gbrain: GbrainDeps,
): Promise<void> {
  const policyRead = requireReadableFilehubPolicy(fhReal);
  const policy = policyRead.status === "ok" ? policyRead.value : null;
  for (const ownerRootRel of [...new Set(ownerRootRels)]) {
    if (!ownerRootRel || ownerRootRel === "archive") continue;
    try {
      await refreshOwnerAssetNav(fhReal, ownerRootRel, { gbrain, policy });
    } catch {
      /* derived navigation refresh must never block committed primary mutations */
    }
  }
}

function copyBundleTreeExclusive(
  srcAbs: string,
  dstAbs: string,
  targetOwner: { ownerKind: "project" | "area" | "resource"; ownerId: string; ownerRootRel: string },
  targetRelPath: string,
  targetSlug: string,
  entry: string,
  newManifestRelPath: string,
  fhReal: string,
): { aggregateSha256: string; manifestSha256: string } {
  const scan = scanBundleTree(srcAbs);
  if (scan.state !== "ok" || !scan.aggregateSha256) {
    throw new Error(`source bundle unreadable: ${scan.detail ?? scan.code ?? "error"}`);
  }
  const members: BundleMember[] = [
    ...scan.directories.map((path): BundleMember => ({ path, kind: "dir" })),
    ...scan.files.map((f): BundleMember => ({ kind: "file", ...f })),
  ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const manifest: AssetBundleManifestV1 = {
    schema_version: 1,
    kind: "asset-bundle",
    ownerKind: targetOwner.ownerKind,
    ownerId: targetOwner.ownerId,
    slug: targetSlug,
    rootRelPath: targetRelPath,
    entry,
    source: { label: `migrate/${basename(srcAbs)}` },
    members,
    aggregateSha256: scan.aggregateSha256,
  };
  const manifestText = serializeAssetBundleManifest(manifest);
  const manifestSha256 = sha256Buf(manifestText);

  mkdirSync(dirname(dstAbs), { recursive: true });
  mkdirSync(dstAbs);
  for (const m of members) {
    const s = resolve(srcAbs, m.path);
    const d = resolve(dstAbs, m.path);
    if (m.kind === "dir") {
      mkdirSync(d, { recursive: true });
      continue;
    }
    mkdirSync(dirname(d), { recursive: true });
    copyFileSync(s, d, fsConstants.COPYFILE_EXCL);
    if (process.platform !== "win32") chmodSync(d, m.executable ? 0o755 : 0o644);
    if (sha256FileConfined(d) !== m.sha256) throw new Error(`copied bundle member mismatch: ${m.path}`);
  }
  const dstScan = scanBundleTree(dstAbs);
  if (dstScan.state !== "ok" || dstScan.aggregateSha256 !== scan.aggregateSha256) {
    throw new Error("copied bundle aggregate sha256 mismatch");
  }
  const cmp = compareBundleTree(manifest, dstScan);
  if (cmp.missing.length || cmp.extra.length || cmp.changed.length) {
    throw new Error("copied bundle tree mismatches manifest");
  }
  const manAbs = resolve(fhReal, newManifestRelPath);
  mkdirSync(dirname(manAbs), { recursive: true });
  writeFileSync(manAbs, manifestText, { flag: "wx", mode: 0o644 });
  return { aggregateSha256: scan.aggregateSha256, manifestSha256 };
}

async function verifyPreCleanupReadback(
  fhReal: string,
  rec: FilehubMigrationRecordV1,
  gbrain: GbrainDeps,
  opts: {
    srcOwnerRootRel: string;
    dstOwnerRootRel: string | null;
    isArchiveTarget: boolean;
    sameOwner: boolean;
    sourcePageRel: string;
    targetPageRel: string;
    dstAbs: string;
  },
): Promise<string | null> {
  // 1. Target asset bytes / bundle tree hash verification
  if (rec.isBundle) {
    const scan = scanBundleTree(opts.dstAbs);
    if (scan.state !== "ok" || scan.aggregateSha256 !== rec.sourceSha256) {
      return `pre-cleanup readback failed: target bundle hash mismatch (${rec.targetRelPath})`;
    }
  } else if (!existsSync(opts.dstAbs) || sha256FileConfined(opts.dstAbs) !== rec.sourceSha256) {
    return `pre-cleanup readback failed: target file hash mismatch (${rec.targetRelPath})`;
  }

  // 2. Owner index ownership & history verification
  if (!opts.isArchiveTarget && opts.dstOwnerRootRel) {
    const dstIdxAbs = join(fhReal, opts.dstOwnerRootRel, "index.md");
    if (!existsSync(dstIdxAbs)) return `pre-cleanup readback failed: target index missing (${opts.dstOwnerRootRel}/index.md)`;
    const dstParsed = parseOwnerIndex(readFileSync(dstIdxAbs, "utf-8"));
    const foundTargetRow = dstParsed.current.some(
      (r) =>
        posix.normalize(posix.join(opts.dstOwnerRootRel!, r.path)) === opts.targetPageRel &&
        r.slug === rec.targetSlug,
    );
    if (!foundTargetRow) {
      return `pre-cleanup readback failed: target index missing row for ${rec.targetSlug} (${opts.targetPageRel})`;
    }
  }
  if (!opts.sameOwner || opts.isArchiveTarget) {
    const srcIdxAbs = join(fhReal, opts.srcOwnerRootRel, "index.md");
    if (!existsSync(srcIdxAbs)) return `pre-cleanup readback failed: source index missing (${opts.srcOwnerRootRel}/index.md)`;
    const srcParsed = parseOwnerIndex(readFileSync(srcIdxAbs, "utf-8"));
    if (srcParsed.current.some((r) => r.slug === rec.sourceSlug)) {
      return `pre-cleanup readback failed: source index still lists current row for ${rec.sourceSlug}`;
    }
    if (!srcParsed.history.some((h) => h.slug === rec.sourceSlug)) {
      return `pre-cleanup readback failed: source index history missing ${rec.sourceSlug}`;
    }
  }

  // 3. GBrain pointer readback verification
  try {
    const rb = await gbrain.getPage(rec.targetSlug);
    if (!rb.ok) {
      return `pre-cleanup readback failed: gbrain readback failed for ${rec.targetSlug} (${rb.code}: ${rb.message})`;
    }
    const relField = parseMarkdown(rb.page.content).fields.rel_path?.replace(/\\/g, "/");
    if (relField !== opts.targetPageRel) {
      return `pre-cleanup readback failed: gbrain rel_path (${relField ?? "missing"}) != ${opts.targetPageRel}`;
    }
  } catch (err) {
    return `pre-cleanup readback failed: gbrain unavailable (${err instanceof Error ? err.message : String(err)})`;
  }

  // 4. Known relative references readback verification
  if (opts.sourcePageRel !== opts.targetPageRel) {
    for (const refLoc of rec.knownReferences) {
      const idxRel = refLoc.split(":")[0] ?? "";
      if (!idxRel) continue;
      const idxAbs = confinedWithin(join(fhReal, idxRel), fhReal);
      if (!idxAbs || !existsSync(idxAbs)) {
        return `pre-cleanup readback failed: known reference index missing (${idxRel})`;
      }
      const refOwnerRoot = dirname(idxRel).replace(/\\/g, "/");
      const parsed = parseOwnerIndex(readFileSync(idxAbs, "utf-8"));
      const staleRef = parsed.references.some(
        (r) =>
          r.kind === "relative" &&
          posix.normalize(posix.join(refOwnerRoot, r.target.split("#")[0] ?? "")) === opts.sourcePageRel,
      );
      if (staleRef) {
        return `pre-cleanup readback failed: reference in ${idxRel} still points to ${opts.sourcePageRel}`;
      }
    }
  }

  return null;
}

async function advanceRelocationFromCheckpoint(
  wbRoot: string,
  fhReal: string,
  rec: FilehubMigrationRecordV1,
  gbrain: GbrainDeps,
  opts: RelocateAssetOptions & { context?: AssetBusinessContext },
): Promise<MigrationOutcome> {
  const persist = (patch: Partial<FilehubMigrationRecordV1>): FilehubMigrationRecordV1 => {
    rec = { ...rec, ...patch, updatedAt: nextJournalTimestamp() };
    writeMigrationJournal(wbRoot, rec);
    return rec;
  };
  const maybeFail = (point: MigrationFailPoint) => {
    if (opts.hooks?.failAt === point) throw new Error(`injected failure at ${point}`);
  };

  const srcOwner = ownerInfoFromRelPath(rec.sourceRelPath);
  const isArchiveTarget = rec.targetOwner === "archive" || rec.targetOwner.startsWith("archive:");
  const dstOwner = isArchiveTarget ? null : ownerInfoFromRelPath(rec.targetRelPath);
  const srcAbs = confinedWithin(join(fhReal, rec.sourceRelPath), fhReal);
  const dstAbs = confinedWithin(join(fhReal, rec.targetRelPath), fhReal);
  if (!srcAbs || !dstAbs || !srcOwner || (!isArchiveTarget && !dstOwner)) {
    persist({ status: "failed", failureReason: "invalid confined path or owner" });
    return { outcome: "failed", journal: rec, message: "invalid confined path or owner" };
  }

  const sameOwner = rec.sourceOwner === rec.targetOwner;
  const sourcePageRel = rec.isBundle && rec.bundleEntry ? `${rec.sourceRelPath}/${rec.bundleEntry}` : rec.sourceRelPath;
  const targetPageRel = rec.isBundle && rec.bundleEntry ? `${rec.targetRelPath}/${rec.bundleEntry}` : rec.targetRelPath;

  // Stage 2: GBrain CAS update + readback
  if (rec.status === "copied") {
    const oldPageRes = await gbrain.getPage(rec.sourceSlug);
    if (!oldPageRes.ok) {
      persist({ status: "partial", failureReason: `gbrain read failed for ${rec.sourceSlug}: ${oldPageRes.message}` });
      return { outcome: "partial", journal: rec, message: rec.failureReason! };
    }
    const oldPage = oldPageRes.page;
    let newManifestSha: string | undefined;
    if (rec.isBundle && rec.newManifestRelPath) {
      const m = readBundleManifest(fhReal, rec.newManifestRelPath);
      if (m.state !== "ok" || !m.manifest) {
        persist({ status: "partial", failureReason: `new bundle manifest unreadable: ${rec.newManifestRelPath}` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
      newManifestSha = m.manifestSha256;
    }

    if (sameOwner || isArchiveTarget) {
      const updates: Record<string, string> = { rel_path: targetPageRel };
      if (rec.isBundle && rec.newManifestRelPath && newManifestSha) {
        updates.bundle_root = rec.targetRelPath;
        updates.bundle_manifest = rec.newManifestRelPath;
        updates.bundle_manifest_sha256 = newManifestSha;
      }
      let nextBody = updateFrontmatterValues(oldPage.content, updates, isArchiveTarget ? "status:archived" : undefined);
      const ctxApplied = validateAndApplyAssetContext(nextBody, opts.context, { selfSlug: rec.targetSlug });
      if (!ctxApplied.ok) {
        persist({ status: "conflict", failureReason: ctxApplied.message });
        return { outcome: "conflict", journal: rec, message: ctxApplied.message };
      }
      nextBody = ctxApplied.content;
      nextBody = nextBody.replace(`- Pointer: \`${sourcePageRel}\``, `- Pointer: \`${targetPageRel}\``);
      const put = await gbrain.putPage({
        slug: rec.targetSlug,
        content: nextBody,
        requestId: `fh-mig-${rec.id}-same`,
        contentOrigin: "tool_output",
        sourceId: `jspace:migrate:${rec.id}`,
        expectedRevision: rec.expectedPageRevision ?? oldPage.revision,
      });
      if (!put.ok) {
        const status = put.code === "revision_conflict" || put.code === "idempotency_conflict" ? "conflict" : "partial";
        persist({ status, failureReason: `gbrain CAS update failed (${put.code}): ${put.message}` });
        return { outcome: status, journal: rec, message: rec.failureReason! };
      }
      const rb = await gbrain.getPage(rec.targetSlug);
      if (!rb.ok || parseMarkdown(rb.page.content).fields.rel_path?.replace(/\\/g, "/") !== targetPageRel) {
        persist({ status: "partial", failureReason: `gbrain readback mismatch for ${rec.targetSlug}` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
      persist({ status: "gbrain_updated", newPageRevision: rb.page.revision });
    } else {
      // Cross-owner: create/update target page + mark source page superseded with relocation pointer
      const parsedOld = parseMarkdown(oldPage.content);
      const alreadyMoved = parsedOld.fields.relocated_to === rec.targetSlug && parsedOld.tags.includes("status:superseded");
      const targetExisting = await gbrain.getPage(rec.targetSlug);
      if (!targetExisting.ok) {
        const cleanTags = [...new Set([...oldPage.tags, ...parsedOld.tags].filter((t) => !t.startsWith("status:")))];
        const fields: Record<string, string> = {
          ...parsedOld.fields,
          project: dstOwner!.ownerId,
          owner_kind: dstOwner!.ownerKind,
          rel_path: targetPageRel,
          relocated_from: rec.sourceSlug,
        };
        if (rec.isBundle && rec.newManifestRelPath && newManifestSha) {
          fields.bundle_root = rec.targetRelPath;
          fields.bundle_manifest = rec.newManifestRelPath;
          fields.bundle_manifest_sha256 = newManifestSha;
        }
        const bodyText = parsedOld.body.replace(`- Pointer: \`${sourcePageRel}\``, `- Pointer: \`${targetPageRel}\``);
        const note = `\nRelocated from [[${rec.sourceSlug}]]\nSupersedes: [[${rec.sourceSlug}]]\n`;
        let content = serializeFrontmatter(fields, { tags: cleanTags }) + bodyText.trimEnd() + note;
        const ctxApplied = validateAndApplyAssetContext(content, opts.context, { selfSlug: rec.targetSlug });
        if (!ctxApplied.ok) {
          persist({ status: "conflict", failureReason: ctxApplied.message });
          return { outcome: "conflict", journal: rec, message: ctxApplied.message };
        }
        content = ctxApplied.content;
        const putNew = await gbrain.putPage({
          slug: rec.targetSlug,
          content,
          requestId: `fh-mig-${rec.id}-new`,
          contentOrigin: "tool_output",
          sourceId: `jspace:migrate:${rec.id}`,
        });
        if (!putNew.ok) {
          const status = putNew.code === "revision_conflict" || putNew.code === "idempotency_conflict" ? "conflict" : "partial";
          persist({ status, failureReason: `gbrain target page write failed (${putNew.code}): ${putNew.message}` });
          return { outcome: status, journal: rec, message: rec.failureReason! };
        }
      }
      const rbNew = await gbrain.getPage(rec.targetSlug);
      if (!rbNew.ok || parseMarkdown(rbNew.page.content).fields.rel_path?.replace(/\\/g, "/") !== targetPageRel) {
        persist({ status: "partial", failureReason: `gbrain target readback mismatch for ${rec.targetSlug}` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }

      if (!alreadyMoved) {
        const supersededContent =
          updateFrontmatterValues(oldPage.content, { relocated_to: rec.targetSlug }, "status:superseded").trimEnd() +
          `\n\nRelocated to [[${rec.targetSlug}]]\n`;
        const putOld = await gbrain.putPage({
          slug: rec.sourceSlug,
          content: supersededContent,
          requestId: `fh-mig-${rec.id}-old`,
          contentOrigin: "tool_output",
          sourceId: `jspace:migrate:${rec.id}`,
          expectedRevision: rec.expectedPageRevision ?? oldPage.revision,
        });
        if (!putOld.ok) {
          const status = putOld.code === "revision_conflict" || putOld.code === "idempotency_conflict" ? "conflict" : "partial";
          persist({ status, failureReason: `gbrain source page supersede failed (${putOld.code}): ${putOld.message}` });
          return { outcome: status, journal: rec, message: rec.failureReason! };
        }
        const rbOld = await gbrain.getPage(rec.sourceSlug);
        if (!rbOld.ok || parseMarkdown(rbOld.page.content).fields.relocated_to !== rec.targetSlug) {
          persist({ status: "partial", failureReason: `gbrain source supersede readback failed for ${rec.sourceSlug}` });
          return { outcome: "partial", journal: rec, message: rec.failureReason! };
        }
      }
      persist({ status: "gbrain_updated", newPageRevision: rbNew.page.revision });
    }
    maybeFail("after_gbrain");
  }

  // Stage 3: Index updates
  if (rec.status === "gbrain_updated") {
    const srcIndexRel = `${srcOwner.ownerRootRel}/index.md`;
    const srcIndexAbs = join(fhReal, srcIndexRel);
    if (!existsSync(srcIndexAbs)) {
      persist({ status: "partial", failureReason: `source owner index missing (${srcIndexRel})` });
      return { outcome: "partial", journal: rec, message: rec.failureReason! };
    }
    const srcRaw = readFileSync(srcIndexAbs, "utf-8");
    const parsedSrc = parseOwnerIndex(srcRaw);
    const existingRow = parsedSrc.current.find((r) => r.slug === rec.sourceSlug);
    const rowType = existingRow?.type ?? (rec.isBundle ? "bundle" : "document");
    const rowDate = existingRow?.date ?? localDate();

    if (isArchiveTarget) {
      const historyLine = `- [${basename(sourcePageRel)}](${posix.relative(srcOwner.ownerRootRel, targetPageRel)}) — \`${rec.sourceSlug}\` (archived)`;
      const moved = moveCurrentRowToHistory(srcRaw, rec.sourceSlug, historyLine);
      if (moved.changed) writeBytesAtomic(srcIndexAbs, moved.content);
    } else {
      const dstIndexRel = `${dstOwner!.ownerRootRel}/index.md`;
      const dstIndexAbs = join(fhReal, dstIndexRel);
      if (!existsSync(dstIndexAbs)) {
        persist({ status: "partial", failureReason: `target owner index missing (${dstIndexRel})` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
      const relFromDstOwner = targetPageRel.slice(dstOwner!.ownerRootRel.length + 1);
      const newIndexLine = `| ${relFromDstOwner} | ${rowType} | ${rowDate} | \`${rec.targetSlug}\` |`;
      const expectedRow = { ownerRoot: dstOwner!.ownerRootRel, relPath: targetPageRel, slug: rec.targetSlug };

      if (sameOwner) {
        const updated = replaceCurrentIndexRow(srcRaw, rec.sourceSlug, newIndexLine, expectedRow);
        if (updated.changed) writeBytesAtomic(srcIndexAbs, updated.content);
      } else {
        const dstRaw = readFileSync(dstIndexAbs, "utf-8");
        const added = ensureCurrentIndexRow(dstRaw, newIndexLine, expectedRow);
        if (added.changed) writeBytesAtomic(dstIndexAbs, added.content);
        const historyLine = `- [${basename(sourcePageRel)}](${posix.relative(srcOwner.ownerRootRel, targetPageRel)}) — \`${rec.sourceSlug}\` (relocated to \`${rec.targetSlug}\`)`;
        const moved = moveCurrentRowToHistory(srcRaw, rec.sourceSlug, historyLine);
        if (moved.changed) writeBytesAtomic(srcIndexAbs, moved.content);
      }
    }
    persist({ status: "index_updated" });
    maybeFail("after_index");
  }

  // Stage 4: Reference rewrite & verification
  if (rec.status === "index_updated") {
    const updatedRefs: string[] = [...rec.updatedReferences];
    for (const idxRel of listOwnerIndexPaths(fhReal)) {
      const refOwnerRoot = dirname(idxRel).replace(/\\/g, "/");
      const idxAbs = join(fhReal, idxRel);
      const raw = readFileSync(idxAbs, "utf-8");
      const parsed = parseOwnerIndex(raw);
      let working = raw;
      let fileChanged = false;
      for (const r of parsed.references) {
        if (r.kind !== "relative") continue;
        const resolvedOld = posix.normalize(posix.join(refOwnerRoot, r.target.split("#")[0] ?? ""));
        if (resolvedOld !== sourcePageRel && (!rec.sourceSlug || r.slug !== rec.sourceSlug)) continue;
        const newTarget = posix.relative(refOwnerRoot, targetPageRel);
        const rw = rewriteReferenceTarget(
          working,
          { oldTarget: r.target.split("#")[0] ?? r.target, oldSlug: rec.sourceSlug },
          { newTarget, newSlug: rec.targetSlug },
        );
        if (rw.changed) {
          working = rw.content;
          fileChanged = true;
          const loc = `${idxRel}:${r.line}`;
          if (!updatedRefs.includes(loc)) updatedRefs.push(loc);
        }
      }
      if (fileChanged) writeBytesAtomic(idxAbs, working);
    }
    // Verify target exists & matches sourceSha256
    if (rec.isBundle) {
      const s = scanBundleTree(dstAbs);
      if (s.state !== "ok" || s.aggregateSha256 !== rec.sourceSha256) {
        persist({ status: "partial", failureReason: `target bundle verification failed: ${rec.targetRelPath}` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
    } else {
      if (!existsSync(dstAbs) || sha256FileConfined(dstAbs) !== rec.sourceSha256) {
        persist({ status: "partial", failureReason: `target verification failed: ${rec.targetRelPath}` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
    }
    persist({ status: "references_verified", updatedReferences: updatedRefs });
    maybeFail("after_references");
  }

  // Stage 5: Optional source cleanup & commit
  const touchedIndexRels = [
    `${srcOwner.ownerRootRel}/index.md`,
    ...(!isArchiveTarget && dstOwner && !sameOwner ? [`${dstOwner.ownerRootRel}/index.md`] : []),
    ...rec.updatedReferences.map((loc) => loc.split(":")[0] ?? "").filter(Boolean),
  ];

  if (rec.status === "references_verified" || rec.status === "cleanup_pending") {
    if (opts.cleanupSource !== true && rec.status === "references_verified") {
      await safeRefreshOwnerNavForMigration(
        fhReal,
        [srcOwner.ownerRootRel, ...(dstOwner ? [dstOwner.ownerRootRel] : [])],
        gbrain,
      );
      const updatedIndexShas = collectTouchedIndexShas(fhReal, touchedIndexRels);
      persist({
        status: "committed",
        retainSource: true,
        cleanupCompleted: false,
        ...(updatedIndexShas ? { updatedIndexShas } : {}),
      });
      return { outcome: "committed", journal: rec, message: `migrated ${rec.sourceRelPath} -> ${rec.targetRelPath} (source retained)` };
    }
    if (existsSync(srcAbs)) {
      const liveHash = rec.isBundle ? scanBundleTree(srcAbs).aggregateSha256 : sha256FileConfined(srcAbs);
      if (liveHash !== rec.sourceSha256) {
        persist({ status: "partial", failureReason: `source changed concurrently (${rec.sourceRelPath}); both copies preserved` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
      }
      const readbackErr = await verifyPreCleanupReadback(fhReal, rec, gbrain, {
        srcOwnerRootRel: srcOwner.ownerRootRel,
        dstOwnerRootRel: dstOwner?.ownerRootRel ?? null,
        isArchiveTarget,
        sameOwner,
        sourcePageRel,
        targetPageRel,
        dstAbs,
      });
      if (readbackErr) {
        persist({ status: "partial", failureReason: readbackErr });
        return { outcome: "partial", journal: rec, message: readbackErr };
      }
      persist({ status: "cleanup_pending", retainSource: false });
      maybeFail("before_cleanup");
      try {
        if (rec.isBundle) {
          rmSync(srcAbs, { recursive: true, force: false });
          if (rec.oldManifestRelPath) {
            const oldManAbs = confinedWithin(join(fhReal, rec.oldManifestRelPath), fhReal);
            if (oldManAbs && existsSync(oldManAbs)) unlinkSync(oldManAbs);
          }
        } else {
          unlinkSync(srcAbs);
        }
      } catch (e) {
        persist({ status: "cleanup_pending", failureReason: `source cleanup pending: ${(e as Error).message}` });
        return { outcome: "cleanup_pending", journal: rec, message: rec.failureReason! };
      }
    }
    await safeRefreshOwnerNavForMigration(
      fhReal,
      [srcOwner.ownerRootRel, ...(dstOwner ? [dstOwner.ownerRootRel] : [])],
      gbrain,
    );
    const updatedIndexShas = collectTouchedIndexShas(fhReal, touchedIndexRels);
    persist({
      status: "committed",
      retainSource: false,
      cleanupCompleted: true,
      ...(updatedIndexShas ? { updatedIndexShas } : {}),
    });
    return { outcome: "committed", journal: rec, message: `migrated ${rec.sourceRelPath} -> ${rec.targetRelPath} (source cleaned)` };
  }

  return { outcome: "committed", journal: rec, message: `migration ${rec.id} already ${rec.status}` };
}

export async function relocateAsset(
  wbRoot: string,
  fhRoot: string,
  gbrain: GbrainDeps,
  input: RelocateAssetInput,
  opts: RelocateAssetOptions = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const policyRead = requireReadableFilehubPolicy(fhReal);
    const policy = policyRead.status === "ok" ? policyRead.value : null;
    const livePolicyRev = policy?.revision ?? null;

    if (input.expectedPolicyRevision !== undefined && input.expectedPolicyRevision !== livePolicyRev) {
      return {
        outcome: "conflict",
        message: `policy revision changed (${input.expectedPolicyRevision} -> ${livePolicyRev})`,
      };
    }

    const srcRel = input.sourceRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const dstRel = input.targetRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const srcAbs = confinedWithin(join(fhReal, srcRel), fhReal);
    const dstAbs = confinedWithin(join(fhReal, dstRel), fhReal);
    if (!srcAbs || !dstAbs || srcAbs === fhReal || dstAbs === fhReal) {
      return { outcome: "conflict", message: "source or target escapes filehub root" };
    }
    if (basename(dstRel) === "index.md" || dstRel.includes("/.jspace/") || dstRel === ".jspace") {
      return { outcome: "conflict", message: `invalid target path: ${dstRel}` };
    }

    let srcSt: ReturnType<typeof lstatSync>;
    try { srcSt = lstatSync(srcAbs); } catch { return { outcome: "conflict", message: `source missing: ${srcRel}` }; }
    if (srcSt.isSymbolicLink() || (!srcSt.isFile() && !srcSt.isDirectory())) {
      return { outcome: "conflict", message: `source must be regular file or directory: ${srcRel}` };
    }
    const isBundle = srcSt.isDirectory();

    const srcOwnerInfo = ownerInfoFromRelPath(srcRel);
    const isArchiveTarget = dstRel.startsWith("archive/");
    const dstOwnerInfo = isArchiveTarget ? null : ownerInfoFromRelPath(dstRel);
    if (!srcOwnerInfo || (!isArchiveTarget && !dstOwnerInfo)) {
      return { outcome: "conflict", message: "relocation requires valid project/area/resource/archive target paths" };
    }
    const targetOwnerLabel = isArchiveTarget ? "archive" : dstOwnerInfo!.owner;
    if (
      !isArchiveTarget &&
      srcOwnerInfo.owner !== dstOwnerInfo!.owner &&
      !canShareAcrossOwners(policy, srcOwnerInfo.owner, dstOwnerInfo!.owner) &&
      !opts.allowCrossVisibility
    ) {
      return {
        outcome: "conflict",
        message: `cross-owner relocation from ${srcOwnerInfo.owner} to ${dstOwnerInfo!.owner} crosses visibility boundaries; pass allowCrossVisibility to authorize`,
      };
    }

    const policyIssue = isArchiveTarget
      ? null
      : validateTargetAgainstPolicy(policy, dstOwnerInfo!.owner, dstOwnerInfo!.ownerRootRel, dstRel);
    if (policyIssue) return { outcome: "conflict", message: policyIssue };

    if (existsSync(dstAbs)) {
      return { outcome: "conflict", message: `target already exists: ${dstRel}` };
    }

    const srcIdxPath = join(fhReal, srcOwnerInfo.ownerRootRel, "index.md");
    if (!existsSync(srcIdxPath)) {
      return { outcome: "conflict", message: `source owner index missing: ${srcOwnerInfo.ownerRootRel}/index.md` };
    }
    const srcParsed = parseOwnerIndex(readFileSync(srcIdxPath, "utf-8"));
    const matchingRow = srcParsed.current.find((r) => {
      const resolvedRow = posix.normalize(posix.join(srcOwnerInfo.ownerRootRel, r.path));
      return isBundle ? resolvedRow.startsWith(`${srcRel}/`) : resolvedRow === srcRel;
    });
    if (!matchingRow) {
      return { outcome: "conflict", message: `source asset is not registered in ${srcOwnerInfo.ownerRootRel}/index.md: ${srcRel}` };
    }

    const sourceSlug = matchingRow.slug;
    const sameOwner = !isArchiveTarget && srcOwnerInfo.owner === dstOwnerInfo!.owner;
    const targetSlug = input.targetSlug ?? (sameOwner || isArchiveTarget ? sourceSlug : `assets/${dstOwnerInfo!.ownerId}/${slugLeafFromPath(dstRel, isBundle)}`);

    let sourceSha256: string;
    let bundleEntry: string | undefined;
    let oldManifestRelPath: string | undefined;
    let newManifestRelPath: string | undefined;

    if (isBundle) {
      const scan = scanBundleTree(srcAbs);
      if (scan.state !== "ok" || !scan.aggregateSha256) {
        return { outcome: "conflict", message: `source bundle unreadable: ${scan.detail ?? "error"}` };
      }
      sourceSha256 = scan.aggregateSha256;
      const oldPage = await gbrain.getPage(sourceSlug);
      if (!oldPage.ok) return { outcome: "conflict", message: `source gbrain page missing: ${sourceSlug}` };
      const fields = parseMarkdown(oldPage.page.content).fields;
      oldManifestRelPath = fields.bundle_manifest;
      const resolvedRow = posix.normalize(posix.join(srcOwnerInfo.ownerRootRel, matchingRow.path));
      bundleEntry = resolvedRow.slice(srcRel.length + 1);
      if (!isArchiveTarget) {
        newManifestRelPath = bundleManifestRelPath(dstOwnerInfo!.ownerRootRel, targetSlug);
        if (existsSync(join(fhReal, newManifestRelPath))) {
          return { outcome: "conflict", message: `target bundle manifest already exists: ${newManifestRelPath}` };
        }
      }
    } else {
      sourceSha256 = sha256FileConfined(srcAbs);
    }

    if (input.expectedSourceSha256 !== undefined && input.expectedSourceSha256 !== sourceSha256) {
      return { outcome: "conflict", message: `source sha256 changed (${input.expectedSourceSha256} -> ${sourceSha256})` };
    }

    const pageRes = await gbrain.getPage(sourceSlug);
    if (!pageRes.ok) {
      return { outcome: "conflict", message: `gbrain page missing for ${sourceSlug}: ${pageRes.message}` };
    }
    if (input.expectedPageRevision !== undefined && pageRes.page.revision !== input.expectedPageRevision) {
      return { outcome: "conflict", message: `gbrain page revision changed (${input.expectedPageRevision} -> ${pageRes.page.revision})` };
    }

    const sourcePageRel = isBundle && bundleEntry ? `${srcRel}/${bundleEntry}` : srcRel;
    const knownReferences = findMatchingReferences(fhReal, sourcePageRel, sourceSlug);

    if (opts.dryRun) {
      return {
        outcome: "dry_run",
        message: `dry-run: would relocate ${srcRel} -> ${dstRel} (${sourceSlug} -> ${targetSlug})`,
        knownReferences,
        unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      };
    }

    const ctxCheck = validateAndApplyAssetContext("---\n---\n", input.context);
    if (!ctxCheck.ok) {
      return { outcome: "conflict", message: ctxCheck.message };
    }

    const kind: FilehubMigrationKind = isBundle
      ? "relocate_bundle"
      : sameOwner || isArchiveTarget
        ? "relocate_same_owner"
        : "relocate_cross_owner";
    const id = randomUUID();
    const now = nextJournalTimestamp();
    let rec: FilehubMigrationRecordV1 = {
      schema_version: 1,
      id,
      planId: input.planId ?? "manual",
      itemId: input.itemId ?? id,
      kind,
      status: "preflight",
      sourceOwner: srcOwnerInfo.owner,
      targetOwner: targetOwnerLabel,
      sourceRelPath: srcRel,
      targetRelPath: dstRel,
      sourceSlug,
      targetSlug,
      sourceSha256,
      isBundle,
      ...(bundleEntry !== undefined ? { bundleEntry } : {}),
      ...(oldManifestRelPath !== undefined ? { oldManifestRelPath } : {}),
      ...(newManifestRelPath !== undefined ? { newManifestRelPath } : {}),
      policyRevision: livePolicyRev,
      expectedPageRevision: pageRes.page.revision,
      knownReferences,
      updatedReferences: [],
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      retainSource: opts.cleanupSource !== true,
      cleanupCompleted: false,
      ...(input.backupRef ? { backupRef: input.backupRef } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);

    // Stage 1: Exclusive copy
    try {
      if (isBundle) {
        const bundleOwner = dstOwnerInfo ?? { ownerKind: srcOwnerInfo.ownerKind, ownerId: srcOwnerInfo.ownerId, ownerRootRel: dstRel };
        copyBundleTreeExclusive(srcAbs, dstAbs, bundleOwner, dstRel, targetSlug, bundleEntry!, newManifestRelPath ?? `${dstRel}/.bundle-manifest.json`, fhReal);
      } else {
        mkdirSync(dirname(dstAbs), { recursive: true });
        copyFileSync(srcAbs, dstAbs, fsConstants.COPYFILE_EXCL);
        if (sha256FileConfined(dstAbs) !== sourceSha256) {
          throw new Error(`copied target sha256 mismatch: ${dstRel}`);
        }
      }
    } catch (e) {
      rec = { ...rec, status: "failed", failureReason: `copy failed: ${(e as Error).message}`, updatedAt: nextJournalTimestamp() };
      writeMigrationJournal(wbRoot, rec);
      return { outcome: "failed", journal: rec, message: rec.failureReason! };
    }

    rec = { ...rec, status: "copied", updatedAt: nextJournalTimestamp() };
    writeMigrationJournal(wbRoot, rec);
    if (opts.hooks?.failAt === "after_copy") {
      throw new Error("injected failure at after_copy");
    }

    return advanceRelocationFromCheckpoint(wbRoot, fhReal, rec, gbrain, { ...opts, context: input.context });
  });
}

export async function resumeFilehubMigration(
  wbRoot: string,
  fhRoot: string,
  opId: string,
  gbrain: GbrainDeps,
  opts: RelocateAssetOptions = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const rec = readMigrationJournal(wbRoot, opId);
    if (rec.status === "committed") {
      return { outcome: "committed", journal: rec, message: `migration ${opId} already committed` };
    }
    if (rec.status === "conflict" || rec.status === "failed") {
      return { outcome: rec.status, journal: rec, message: rec.failureReason ?? `migration ${opId} is ${rec.status}` };
    }
    const resumeStatus =
      rec.status === "partial"
        ? !rec.newPageRevision
          ? "copied"
          : rec.updatedReferences.length === 0 && rec.knownReferences.length > 0
            ? "index_updated"
            : "references_verified"
        : rec.status;
    const normalized: FilehubMigrationRecordV1 = { ...rec, status: resumeStatus };
    return advanceRelocationFromCheckpoint(wbRoot, fhReal, normalized, gbrain, opts);
  });
}

export async function registerUnindexedInPlace(
  wbRoot: string,
  fhRoot: string,
  gbrain: GbrainDeps,
  input: RegisterInPlaceInput,
  opts: InPlaceOptions = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const policyRead = requireReadableFilehubPolicy(fhReal);
    const policyRevision = policyRead.status === "ok" ? policyRead.value.revision : null;
    const rel = input.sourceRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const abs = confinedWithin(join(fhReal, rel), fhReal);
    if (!abs) return { outcome: "conflict", message: `source escapes filehub: ${rel}` };
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(abs); } catch { return { outcome: "conflict", message: `source missing: ${rel}` }; }
    if (st.isSymbolicLink() || !st.isFile()) return { outcome: "conflict", message: `source must be a regular file: ${rel}` };

    const ownerInfo = ownerInfoFromRelPath(rel);
    if (!ownerInfo) return { outcome: "conflict", message: `cannot infer owner for ${rel}` };
    const idxRel = `${ownerInfo.ownerRootRel}/index.md`;
    const idxAbs = join(fhReal, idxRel);
    if (ownerInfo.ownerKind === "resource" && !existsSync(idxAbs)) {
      return { outcome: "conflict", message: `resource owner index missing: ${idxRel}` };
    }

    const sourceSha256 = sha256FileConfined(abs);
    if (input.expectedSourceSha256 !== undefined && input.expectedSourceSha256 !== sourceSha256) {
      return { outcome: "conflict", message: `source sha256 changed (${input.expectedSourceSha256} -> ${sourceSha256})` };
    }
    const slug = input.slug?.trim() || `assets/${ownerInfo.ownerId}/${slugLeafFromPath(rel, false)}`;
    const ctxProbe = validateAndApplyAssetContext("---\n---\n", input.context, { selfSlug: slug });
    if (!ctxProbe.ok) {
      return { outcome: "conflict", message: ctxProbe.message };
    }
    const existingPage = await gbrain.getPage(slug);
    if (existingPage.ok) {
      const parsed = parseMarkdown(existingPage.page.content);
      if (parsed.fields.rel_path?.replace(/\\/g, "/") !== rel) {
        return { outcome: "conflict", message: `slug ${slug} already belongs to ${parsed.fields.rel_path ?? "another page"}` };
      }
    }

    if (opts.dryRun) {
      return {
        outcome: "dry_run",
        message: `dry-run: would register ${rel} in place as ${slug}`,
        knownReferences: [],
        unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      };
    }

    if (!existsSync(idxAbs)) {
      writeBytesAtomic(idxAbs, `# ${ownerInfo.ownerId}\n\n| 文件 | 类型 | 日期 | gbrain slug |\n| --- | --- | --- | --- |\n`);
    }

    const relFromOwner = rel.slice(ownerInfo.ownerRootRel.length + 1);
    const rowLine = `| ${relFromOwner} | ${input.type ?? "document"} | ${localDate()} | \`${slug}\` |`;
    const expectedRow = { ownerRoot: ownerInfo.ownerRootRel, relPath: rel, slug };
    const id = randomUUID();

    let pageRevision = existingPage.ok ? existingPage.page.revision : undefined;
    if (!existingPage.ok) {
      const title = input.context?.title ? sanitizeSingleLineField(input.context.title, 180) : basename(rel);
      const summaryLine =
        (input.context?.purpose && sanitizeSingleLineField(input.context.purpose, 240)) ||
        input.summary?.trim() ||
        `Registered existing asset ${basename(rel)} in place.`;
      const baseContent = [
        serializeFrontmatter(
          {
            project: ownerInfo.ownerId,
            owner_kind: ownerInfo.ownerKind,
            rel_path: rel,
            source_sha256: sourceSha256,
            source: "jspace-cli",
          },
          { tags: ["asset", "source:session"] },
        ),
        `# ${title}`,
        "",
        summaryLine,
        "",
        `- Pointer: \`${rel}\``,
        "",
      ].join("\n");
      const applied = validateAndApplyAssetContext(baseContent, input.context, { selfSlug: slug });
      const content = applied.ok ? applied.content : baseContent;
      const put = await gbrain.putPage({
        slug,
        content,
        requestId: `fh-reg-${id}`,
        contentOrigin: "tool_output",
        sourceId: `jspace:migrate:${id}`,
      });
      if (!put.ok) return { outcome: "partial", message: `gbrain write failed: ${put.message}` };
      const rb = await gbrain.getPage(slug);
      if (!rb.ok) return { outcome: "partial", message: `gbrain readback failed: ${slug}` };
      pageRevision = rb.page.revision;
    }

    const updatedIdx = ensureCurrentIndexRow(readFileSync(idxAbs, "utf-8"), rowLine, expectedRow);
    if (updatedIdx.changed) writeBytesAtomic(idxAbs, updatedIdx.content);

    if (!opts.preserveOwnerNav) {
      await safeRefreshOwnerNavForMigration(fhReal, [ownerInfo.ownerRootRel], gbrain);
    }
    const updatedIndexShas = collectTouchedIndexShas(fhReal, [idxRel]);

    const now = nextJournalTimestamp();
    const rec: FilehubMigrationRecordV1 = {
      schema_version: 1,
      id,
      planId: input.planId ?? "manual",
      itemId: input.itemId ?? id,
      kind: "register_in_place",
      status: "committed",
      sourceOwner: ownerInfo.owner,
      targetOwner: ownerInfo.owner,
      sourceRelPath: rel,
      targetRelPath: rel,
      sourceSlug: slug,
      targetSlug: slug,
      sourceSha256,
      isBundle: false,
      policyRevision,
      ...(pageRevision !== undefined ? { newPageRevision: pageRevision } : {}),
      knownReferences: [],
      updatedReferences: [],
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      retainSource: true,
      cleanupCompleted: false,
      ...(updatedIndexShas ? { updatedIndexShas } : {}),
      ...(input.backupRef ? { backupRef: input.backupRef } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);
    return { outcome: "committed", journal: rec, message: `registered ${rel} in place (${slug})` };
  });
}

function relNormalize(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/** Enrich business context metadata and derived navigation in place without moving the physical asset. */
export async function enrichAssetContextInPlace(
  wbRoot: string,
  fhRoot: string,
  gbrain: GbrainDeps,
  input: EnrichContextInput,
  opts: InPlaceOptions = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const policyRead = requireReadableFilehubPolicy(fhReal);
    const livePolicyRev = policyRead.status === "ok" ? policyRead.value.revision : null;
    if (input.expectedPolicyRevision !== undefined && input.expectedPolicyRevision !== livePolicyRev) {
      return { outcome: "conflict", message: `policy revision changed (${input.expectedPolicyRevision} -> ${livePolicyRev})` };
    }

    const rel = relNormalize(input.sourceRelPath);
    const abs = confinedWithin(join(fhReal, rel), fhReal);
    if (!abs) return { outcome: "conflict", message: `source escapes filehub: ${rel}` };

    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(abs); } catch { return { outcome: "conflict", message: `source missing: ${rel}` }; }
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      return { outcome: "conflict", message: `source must be regular file or directory: ${rel}` };
    }
    const isBundle = st.isDirectory();
    const ownerInfo = ownerInfoFromRelPath(rel);
    if (!ownerInfo) return { outcome: "conflict", message: `cannot infer owner for ${rel}` };

    const idxRel = `${ownerInfo.ownerRootRel}/index.md`;
    const idxAbs = join(fhReal, idxRel);
    if (!existsSync(idxAbs)) return { outcome: "conflict", message: `owner index missing: ${idxRel}` };
    const parsedIdx = parseOwnerIndex(readFileSync(idxAbs, "utf-8"));
    const matchingRow = parsedIdx.current.find((r) => {
      const resolvedRow = posix.normalize(posix.join(ownerInfo.ownerRootRel, r.path));
      return isBundle ? resolvedRow.startsWith(`${rel}/`) : resolvedRow === rel;
    });
    if (!matchingRow && !input.slug) {
      return { outcome: "conflict", message: `source is not registered in ${idxRel}: ${rel}` };
    }
    const slug = input.slug?.trim() || matchingRow!.slug;

    let sourceSha256: string;
    if (isBundle) {
      const scan = scanBundleTree(abs);
      if (scan.state !== "ok" || !scan.aggregateSha256) {
        return { outcome: "conflict", message: `source bundle unreadable: ${scan.detail ?? "error"}` };
      }
      sourceSha256 = scan.aggregateSha256;
    } else {
      sourceSha256 = sha256FileConfined(abs);
    }
    if (input.expectedSourceSha256 !== undefined && input.expectedSourceSha256 !== sourceSha256) {
      return { outcome: "conflict", message: `source sha256 changed (${input.expectedSourceSha256} -> ${sourceSha256})` };
    }

    let pageRes;
    try {
      pageRes = await gbrain.getPage(slug);
    } catch (err) {
      return { outcome: "partial", message: `gbrain unavailable for ${slug}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!pageRes.ok) {
      const outcome = pageRes.code === "not_found" ? "conflict" : "partial";
      return { outcome, message: `gbrain read failed for ${slug} (${pageRes.code}): ${pageRes.message}` };
    }
    if (input.expectedPageRevision !== undefined && pageRes.page.revision !== input.expectedPageRevision) {
      return { outcome: "conflict", message: `gbrain page revision changed (${input.expectedPageRevision} -> ${pageRes.page.revision})` };
    }

    const applied = validateAndApplyAssetContext(pageRes.page.content, input.context, {
      selfSlug: slug,
      requireNonPlaceholderPurpose: true,
    });
    if (!applied.ok) return { outcome: "conflict", message: applied.message };

    if (opts.dryRun) {
      return {
        outcome: "dry_run",
        message: `dry-run: would enrich business context in place for ${rel} (${slug})`,
        knownReferences: [],
        unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      };
    }

    const id = randomUUID();
    const put = await gbrain.putPage({
      slug,
      content: applied.content,
      requestId: `fh-enrich-${id}`,
      contentOrigin: "tool_output",
      sourceId: `jspace:migrate:${id}`,
      expectedRevision: pageRes.page.revision,
    });
    if (!put.ok) {
      const outcome = put.code === "revision_conflict" || put.code === "idempotency_conflict" ? "conflict" : "partial";
      return { outcome, message: `gbrain enrich CAS failed (${put.code}): ${put.message}` };
    }
    const rb = await gbrain.getPage(slug);
    if (!rb.ok) {
      return { outcome: "partial", message: `gbrain readback failed after enrich for ${slug}` };
    }

    if (!opts.preserveOwnerNav) {
      await safeRefreshOwnerNavForMigration(fhReal, [ownerInfo.ownerRootRel], gbrain);
    }
    const updatedIndexShas = collectTouchedIndexShas(fhReal, [idxRel]);

    const now = nextJournalTimestamp();
    const rec: FilehubMigrationRecordV1 = {
      schema_version: 1,
      id,
      planId: input.planId ?? "manual",
      itemId: input.itemId ?? id,
      kind: "enrich_context",
      status: "committed",
      sourceOwner: ownerInfo.owner,
      targetOwner: ownerInfo.owner,
      sourceRelPath: rel,
      targetRelPath: rel,
      sourceSlug: slug,
      targetSlug: slug,
      sourceSha256,
      isBundle,
      policyRevision: livePolicyRev,
      expectedPageRevision: pageRes.page.revision,
      newPageRevision: rb.page.revision,
      knownReferences: [],
      updatedReferences: [],
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      retainSource: true,
      cleanupCompleted: false,
      ...(updatedIndexShas ? { updatedIndexShas } : {}),
      ...(input.backupRef ? { backupRef: input.backupRef } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);
    return { outcome: "committed", journal: rec, message: `enriched context for ${rel} (${slug})` };
  });
}

/** Register an existing owner directory as a native V9 bundle in place without splitting or moving files. */
export async function registerBundleInPlace(
  wbRoot: string,
  fhRoot: string,
  gbrain: GbrainDeps,
  input: RegisterBundleInPlaceInput,
  opts: InPlaceOptions = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const policyRead = requireReadableFilehubPolicy(fhReal);
    const livePolicyRev = policyRead.status === "ok" ? policyRead.value.revision : null;
    if (input.expectedPolicyRevision !== undefined && input.expectedPolicyRevision !== livePolicyRev) {
      return { outcome: "conflict", message: `policy revision changed (${input.expectedPolicyRevision} -> ${livePolicyRev})` };
    }

    const rel = relNormalize(input.sourceRelPath);
    const abs = confinedWithin(join(fhReal, rel), fhReal);
    if (!abs) return { outcome: "conflict", message: `source escapes filehub: ${rel}` };
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(abs); } catch { return { outcome: "conflict", message: `source bundle dir missing: ${rel}` }; }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { outcome: "conflict", message: `bundle source must be a regular directory: ${rel}` };
    }
    if (rel.split("/").length < 3 || rel.includes(".jspace")) {
      return { outcome: "conflict", message: `bundle root must be a subdirectory inside an owner: ${rel}` };
    }

    const ownerInfo = ownerInfoFromRelPath(rel);
    if (!ownerInfo) return { outcome: "conflict", message: `cannot infer owner for ${rel}` };
    const idxRel = `${ownerInfo.ownerRootRel}/index.md`;
    const idxAbs = join(fhReal, idxRel);
    if (ownerInfo.ownerKind === "resource" && !existsSync(idxAbs)) {
      return { outcome: "conflict", message: `resource owner index missing: ${idxRel}` };
    }

    const scan = scanBundleTree(abs);
    if (scan.state !== "ok" || !scan.aggregateSha256) {
      return { outcome: "conflict", message: `bundle scan failed (${scan.code ?? "error"}): ${scan.detail ?? "unreadable"}` };
    }
    if (scan.files.length === 0) {
      return { outcome: "conflict", message: `cannot register empty directory as bundle: ${rel}` };
    }
    if (input.expectedSourceSha256 !== undefined && input.expectedSourceSha256 !== scan.aggregateSha256) {
      return { outcome: "conflict", message: `bundle aggregate sha256 changed (${input.expectedSourceSha256} -> ${scan.aggregateSha256})` };
    }

    const chosenEntry =
      input.bundleEntry?.trim() ||
      (scan.files.some((f) => f.path === "README.md")
        ? "README.md"
        : scan.files.some((f) => f.path === "index.md")
          ? "index.md"
          : scan.files[0]!.path);
    if (!scan.files.some((f) => f.path === chosenEntry)) {
      return { outcome: "conflict", message: `bundle entry file missing from directory: ${chosenEntry}` };
    }

    const slug = input.slug?.trim() || `assets/${ownerInfo.ownerId}/${slugLeafFromPath(rel, true)}`;
    const entryRel = `${rel}/${chosenEntry}`;
    const manRel = bundleManifestRelPath(ownerInfo.ownerRootRel, slug);
    const manAbs = confinedWithin(join(fhReal, manRel), fhReal);
    if (!manAbs) return { outcome: "conflict", message: `bundle manifest path escapes filehub: ${manRel}` };

    const ctxProbe = validateAndApplyAssetContext("---\n---\n", input.context, { selfSlug: slug });
    if (!ctxProbe.ok) return { outcome: "conflict", message: ctxProbe.message };

    const existingPage = await gbrain.getPage(slug);
    if (existingPage.ok) {
      const parsed = parseMarkdown(existingPage.page.content);
      if (parsed.fields.rel_path?.replace(/\\/g, "/") !== entryRel) {
        return { outcome: "conflict", message: `slug ${slug} already belongs to ${parsed.fields.rel_path ?? "another page"}` };
      }
    }

    if (opts.dryRun) {
      return {
        outcome: "dry_run",
        message: `dry-run: would register bundle ${rel} (entry ${chosenEntry}, ${scan.files.length} files) as ${slug}`,
        knownReferences: [],
        unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      };
    }

    const members: BundleMember[] = [
      ...scan.directories.map((path): BundleMember => ({ path, kind: "dir" })),
      ...scan.files.map((f): BundleMember => ({ kind: "file", ...f })),
    ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const manifest: AssetBundleManifestV1 = {
      schema_version: 1,
      kind: "asset-bundle",
      ownerKind: ownerInfo.ownerKind,
      ownerId: ownerInfo.ownerId,
      slug,
      rootRelPath: rel,
      entry: chosenEntry,
      source: { label: `filehub/${basename(rel)}` },
      members,
      aggregateSha256: scan.aggregateSha256,
    };
    const manifestText = serializeAssetBundleManifest(manifest);
    const manifestSha256 = sha256Buf(manifestText);
    writeBytesAtomic(manAbs, manifestText);
    const rbMan = readBundleManifest(fhReal, manRel);
    if (rbMan.state !== "ok" || rbMan.manifestSha256 !== manifestSha256) {
      return { outcome: "partial", message: `bundle manifest readback verification failed: ${manRel}` };
    }

    if (!existsSync(idxAbs)) {
      writeBytesAtomic(idxAbs, `# ${ownerInfo.ownerId}\n\n| 文件 | 类型 | 日期 | gbrain slug |\n| --- | --- | --- | --- |\n`);
    }

    const id = randomUUID();
    let pageRevision = existingPage.ok ? existingPage.page.revision : undefined;
    if (!existingPage.ok) {
      const title = input.context?.title ? sanitizeSingleLineField(input.context.title, 180) : basename(rel);
      const summary =
        (input.context?.purpose && sanitizeSingleLineField(input.context.purpose, 240)) ||
        `Registered bundle ${basename(rel)} (${scan.files.length} files) in place.`;
      const baseContent = [
        serializeFrontmatter(
          {
            project: ownerInfo.ownerId,
            owner_kind: ownerInfo.ownerKind,
            asset_kind: "bundle",
            rel_path: entryRel,
            bundle_root: rel,
            bundle_manifest: manRel,
            bundle_sha256: scan.aggregateSha256,
            bundle_manifest_sha256: manifestSha256,
            source: "jspace-cli",
          },
          { tags: ["asset", "source:session"] },
        ),
        `# ${title}`,
        "",
        summary,
        "",
        `- Pointer: \`${entryRel}\``,
        "",
      ].join("\n");
      const applied = validateAndApplyAssetContext(baseContent, input.context, { selfSlug: slug });
      const content = applied.ok ? applied.content : baseContent;
      const put = await gbrain.putPage({
        slug,
        content,
        requestId: `fh-bundle-${id}`,
        contentOrigin: "tool_output",
        sourceId: `jspace:migrate:${id}`,
      });
      if (!put.ok) return { outcome: "partial", message: `gbrain bundle write failed: ${put.message}` };
      const rb = await gbrain.getPage(slug);
      if (!rb.ok) return { outcome: "partial", message: `gbrain bundle readback failed: ${slug}` };
      pageRevision = rb.page.revision;
    }

    const relFromOwner = entryRel.slice(ownerInfo.ownerRootRel.length + 1);
    const rowLine = `| ${relFromOwner} | bundle | ${localDate()} | \`${slug}\` |`;
    const updatedIdx = ensureCurrentIndexRow(readFileSync(idxAbs, "utf-8"), rowLine, {
      ownerRoot: ownerInfo.ownerRootRel,
      relPath: entryRel,
      slug,
    });
    if (updatedIdx.changed) writeBytesAtomic(idxAbs, updatedIdx.content);

    if (!opts.preserveOwnerNav) {
      await safeRefreshOwnerNavForMigration(fhReal, [ownerInfo.ownerRootRel], gbrain);
    }
    const updatedIndexShas = collectTouchedIndexShas(fhReal, [idxRel]);

    const now = nextJournalTimestamp();
    const rec: FilehubMigrationRecordV1 = {
      schema_version: 1,
      id,
      planId: input.planId ?? "manual",
      itemId: input.itemId ?? id,
      kind: "register_bundle",
      status: "committed",
      sourceOwner: ownerInfo.owner,
      targetOwner: ownerInfo.owner,
      sourceRelPath: rel,
      targetRelPath: rel,
      sourceSlug: slug,
      targetSlug: slug,
      sourceSha256: scan.aggregateSha256,
      isBundle: true,
      bundleEntry: chosenEntry,
      newManifestRelPath: manRel,
      policyRevision: livePolicyRev,
      ...(pageRevision !== undefined ? { newPageRevision: pageRevision } : {}),
      knownReferences: [],
      updatedReferences: [],
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      retainSource: true,
      cleanupCompleted: false,
      ...(updatedIndexShas ? { updatedIndexShas } : {}),
      ...(input.backupRef ? { backupRef: input.backupRef } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);
    return { outcome: "committed", journal: rec, message: `registered bundle ${rel} in place (${slug})` };
  });
}

/** Declare an owner-relative support/scaffolding path in `<owner>/index.md` frontmatter `support_paths:`. */
export async function declareSupportPathInIndex(
  wbRoot: string,
  fhRoot: string,
  input: DeclareSupportPathInput,
  opts: { dryRun?: boolean } = {},
): Promise<MigrationOutcome> {
  return withIngestMutationLockAsync(wbRoot, async () => {
    const fhReal = resolveRealPath(fhRoot);
    const policyRead = requireReadableFilehubPolicy(fhReal);
    const livePolicyRev = policyRead.status === "ok" ? policyRead.value.revision : null;
    if (input.expectedPolicyRevision !== undefined && input.expectedPolicyRevision !== livePolicyRev) {
      return { outcome: "conflict", message: `policy revision changed (${input.expectedPolicyRevision} -> ${livePolicyRev})` };
    }

    const rel = relNormalize(input.sourceRelPath);
    const abs = confinedWithin(join(fhReal, rel), fhReal);
    if (!abs) return { outcome: "conflict", message: `source escapes filehub: ${rel}` };
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(abs); } catch { return { outcome: "conflict", message: `support target missing: ${rel}` }; }
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      return { outcome: "conflict", message: `support target must be regular file or directory: ${rel}` };
    }

    const ownerInfo = ownerInfoFromRelPath(rel);
    if (!ownerInfo) return { outcome: "conflict", message: `cannot infer owner for ${rel}` };
    const idxRel = `${ownerInfo.ownerRootRel}/index.md`;
    const idxAbs = join(fhReal, idxRel);
    if (ownerInfo.ownerKind === "resource" && !existsSync(idxAbs)) {
      return { outcome: "conflict", message: `resource owner index missing: ${idxRel}` };
    }

    const relFromOwner = (input.supportPath?.trim() || rel.slice(ownerInfo.ownerRootRel.length + 1)).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!relFromOwner || relFromOwner === "index.md" || relFromOwner === ".jspace" || relFromOwner.startsWith(".jspace/")) {
      return { outcome: "conflict", message: `invalid support_path target: ${relFromOwner || rel}` };
    }

    if (opts.dryRun) {
      return {
        outcome: "dry_run",
        message: `dry-run: would declare support_paths entry '${relFromOwner}' in ${idxRel}`,
        knownReferences: [],
        unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      };
    }

    if (!existsSync(idxAbs)) {
      writeBytesAtomic(idxAbs, `# ${ownerInfo.ownerId}\n\n| 文件 | 类型 | 日期 | gbrain slug |\n| --- | --- | --- | --- |\n`);
    }
    let updated;
    try {
      updated = ensureSupportPathInIndex(readFileSync(idxAbs, "utf-8"), relFromOwner);
    } catch (err) {
      return { outcome: "conflict", message: err instanceof Error ? err.message : String(err) };
    }
    if (updated.changed) {
      writeBytesAtomic(idxAbs, updated.content);
    }
    const readBack = parseOwnerIndex(readFileSync(idxAbs, "utf-8"));
    if (readBack.issues.length > 0 || !readBack.supportPaths.includes(relFromOwner)) {
      return { outcome: "partial", message: `support_paths readback verification failed in ${idxRel}` };
    }

    const updatedIndexShas = collectTouchedIndexShas(fhReal, [idxRel]);
    const id = randomUUID();
    const now = nextJournalTimestamp();
    const slug = `assets/${ownerInfo.ownerId}/${slugLeafFromPath(rel, st.isDirectory())}`;
    const sourceSha256 = st.isDirectory()
      ? (scanBundleTree(abs).aggregateSha256 ?? sha256Buf(relFromOwner))
      : sha256FileConfined(abs);

    const rec: FilehubMigrationRecordV1 = {
      schema_version: 1,
      id,
      planId: input.planId ?? "manual",
      itemId: input.itemId ?? id,
      kind: "declare_support_path",
      status: "committed",
      sourceOwner: ownerInfo.owner,
      targetOwner: ownerInfo.owner,
      sourceRelPath: rel,
      targetRelPath: rel,
      sourceSlug: slug,
      targetSlug: slug,
      sourceSha256,
      isBundle: st.isDirectory(),
      policyRevision: livePolicyRev,
      knownReferences: [],
      updatedReferences: [],
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
      retainSource: true,
      cleanupCompleted: false,
      ...(updatedIndexShas ? { updatedIndexShas } : {}),
      ...(input.backupRef ? { backupRef: input.backupRef } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);
    return { outcome: "committed", journal: rec, message: `declared support_paths '${relFromOwner}' in ${idxRel}` };
  });
}

function collectRelocatableFilesUnderDir(fhReal: string, relDir: string): string[] {
  const dirAbs = confinedWithin(join(fhReal, relDir), fhReal);
  if (!dirAbs || !existsSync(dirAbs)) return [];
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith(".") || name === "index.md" || name === "README.md") continue;
      const p = join(abs, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(relative(fhReal, p).replace(/\\/g, "/"));
    }
  };
  walk(dirAbs);
  return out;
}

function checkBackupPreflight(opts: RelocateAssetOptions): {
  status: BackupPreflightStatus;
  okForApply: boolean;
  refusalReasons: string[];
} {
  if (opts.backupDir) {
    const chk = checkBackupIntegrity(opts.backupDir);
    if (!chk.ok) {
      return {
        status: {
          status: "invalid",
          backupDir: opts.backupDir,
          gbrainBackupStatus: "unverified",
          issues: chk.issues,
          disclosures: [`backup verification failed for ${opts.backupDir}: ${chk.issues.join("; ")}`],
        },
        okForApply: false,
        refusalReasons: [`verified backup check failed: ${chk.issues.join("; ")}`],
      };
    }
    if (chk.manifest?.filehub_included !== true) {
      return {
        status: {
          status: "invalid",
          backupDir: opts.backupDir,
          gbrainBackupStatus: chk.manifest?.memory_status === "included" ? "included" : "external_not_included",
          filehubIncluded: false,
          issues: ["verified backup archive does not include filehub (filehub_included=false)"],
          disclosures: ["backup archive excludes filehub; re-export with registered filehub before applying"],
        },
        okForApply: false,
        refusalReasons: ["verified backup archive does not include filehub (filehub_included=false)"],
      };
    }
    const gbrainStatus = chk.manifest.memory_status === "included" ? "included" : "external_not_included";
    const disclosures =
      gbrainStatus === "included"
        ? []
        : [
            "GBrain is external and NOT included in the verified backup (memory_status=external_not_included); back up gbrain separately or export with --include-gbrain",
          ];
    return {
      status: {
        status: "verified",
        backupDir: opts.backupDir,
        gbrainBackupStatus: gbrainStatus,
        filehubIncluded: true,
        issues: [],
        disclosures,
      },
      okForApply: true,
      refusalReasons: [],
    };
  }

  const disclosures = [
    "no --backup-dir provided; FileHub and GBrain backups are unverified before apply",
    ...UNVERIFIED_BOUNDARIES,
  ];
  return {
    status: {
      status: "missing_unverified",
      gbrainBackupStatus: "unverified",
      issues: [],
      disclosures,
    },
    okForApply: opts.requireVerifiedBackup !== true,
    refusalReasons:
      opts.requireVerifiedBackup === true
        ? ["--require-backup specified but no --backup-dir was provided"]
        : [],
  };
}

export async function applyFilehubPlan(
  wbRoot: string,
  planId: string,
  gbrain: GbrainDeps,
  opts: RelocateAssetOptions & { itemId?: string } = {},
): Promise<{
  outcome: "dry_run" | "committed" | "partial" | "conflict";
  planId: string;
  results: Array<{ itemId: string; action: FilehubPlanItem["action"]; outcome: string; message: string; journalId?: string }>;
  staleReasons?: string[];
  backupStatus: BackupPreflightStatus;
  unverifiedBoundaries: string[];
}> {
  const fhCfg = resolveFilehubRoot(wbRoot);
  if (!fhCfg || !existsSync(fhCfg)) fail(`no valid filehub registered for workbench ${wbRoot}`);
  const fhReal = resolveRealPath(fhCfg);

  const planPath = join(wbRoot, FILEHUB_PLANS_DIR, `${planId}.json`);
  if (!existsSync(planPath)) fail(`filehub plan not found: ${planPath}`);
  const decoded = decodeFilehubGovernancePlan(JSON.parse(readFileSync(planPath, "utf-8")));
  if (!decoded.ok) fail(`invalid filehub plan ${planId}: ${decoded.issues.map((i) => i.message).join("; ")}`);
  const plan: FilehubGovernancePlanV1 = decoded.value;

  const backupCheck = checkBackupPreflight(opts);
  if (plan.kind !== undefined && !plan.authorization && !opts.itemId && !opts.dryRun) {
    return {
      outcome: "conflict",
      planId: plan.planId,
      results: [],
      staleReasons: ["backfill preview is not batch authorization; use a saved scoped approval or explicitly select one reviewed --item"],
      backupStatus: backupCheck.status,
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
    };
  }
  if (!backupCheck.okForApply && !opts.dryRun) {
    return {
      outcome: "conflict",
      planId: plan.planId,
      results: [],
      staleReasons: backupCheck.refusalReasons,
      backupStatus: backupCheck.status,
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
    };
  }

  const planLevel = checkFilehubPlanLevelPreconditions(fhReal, plan);
  if (!planLevel.ok) {
    return {
      outcome: "conflict",
      planId: plan.planId,
      results: [],
      staleReasons: planLevel.reasons,
      backupStatus: backupCheck.status,
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
    };
  }

  // Hydrate live plan progress from prior migration journals for cross-item / resumed runs
  const allPlanJournals = readMigrationJournals(wbRoot).records.filter((r) => r.planId === plan.planId);
  const expectedIndexShas = new Map<string, string>();
  const expectedPageRevisions = new Map<string, string>();
  const existingJournalByKey = new Map<string, FilehubMigrationRecordV1>();
  const recordJournalProgress = (journal?: FilehubMigrationRecordV1) => {
    if (!journal) return;
    if (journal.status === "committed") {
      if (journal.updatedIndexShas) {
        for (const [idxPath, shaVal] of Object.entries(journal.updatedIndexShas)) {
          expectedIndexShas.set(idxPath.replace(/\\/g, "/"), shaVal);
        }
      }
      if (journal.newPageRevision) {
        expectedPageRevisions.set(journal.targetSlug, journal.newPageRevision);
      }
    }
    existingJournalByKey.set(`${journal.itemId}\0${journal.sourceRelPath}`, journal);
  };
  for (const j of allPlanJournals) recordJournalProgress(j);

  const selected = opts.itemId ? plan.items.filter((i) => i.id === opts.itemId) : plan.items;
  if (opts.itemId && selected.length === 0) fail(`plan ${planId} has no item ${opts.itemId}`);
  const actionRank = (action: FilehubPlanItem["action"]) => {
    if (action === "register_unindexed" || action === "register_bundle" || action === "declare_support_path") return 0;
    if (action === "enrich_context") return 1;
    if (action === "relocate_asset" || action === "merge_synonym_dir" || action === "relocate_concept") return 2;
    return 3;
  };
  const items = [...selected].sort((a, b) => actionRank(a.action) - actionRank(b.action));
  const backupRef = backupCheck.status.backupDir;
  const preserveOwnerNav = plan.kind === "bounded_backfill";
  const inPlaceOpts = { dryRun: opts.dryRun, preserveOwnerNav };

  const results: Array<{ itemId: string; action: FilehubPlanItem["action"]; outcome: string; message: string; journalId?: string }> = [];
  const pushOutcome = (
    item: FilehubPlanItem,
    res: MigrationOutcome,
  ) => {
    if (res.journal) recordJournalProgress(res.journal);
    results.push({
      itemId: item.id,
      action: item.action,
      outcome: res.outcome,
      message: res.message,
      ...(res.journal ? { journalId: res.journal.id } : {}),
    });
  };

  for (const item of items) {
    try {
      if (preserveOwnerNav && (item.action === "relocate_asset" || item.action === "merge_synonym_dir" || item.action === "relocate_concept")) {
        results.push({
          itemId: item.id,
          action: item.action,
          outcome: "conflict",
          message: "bounded backfill cannot scan or rewrite references outside its inventory; use a separate reviewed migration",
        });
        continue;
      }
      const authErr = validateItemAgainstPlanAuthorization(plan, item, {
        cleanupSource: opts.cleanupSource,
        allowCrossVisibility: opts.allowCrossVisibility,
        targetOwner: item.targetOwner,
      });
      if (authErr) {
        results.push({ itemId: item.id, action: item.action, outcome: "conflict", message: authErr });
        continue;
      }

      const normSource = item.sourcePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const isDirExpansionItem =
        (item.action === "merge_synonym_dir" || item.action === "relocate_concept") &&
        (() => {
          const abs = confinedWithin(join(fhReal, normSource), fhReal);
          try {
            return Boolean(abs && existsSync(abs) && lstatSync(abs).isDirectory());
          } catch {
            return false;
          }
        })();

      // Idempotent repeat / checkpoint resume for single-source items
      if (!isDirExpansionItem) {
        const prior = existingJournalByKey.get(`${item.id}\0${normSource}`);
        if (prior) {
          if (prior.status === "committed") {
            if (
              opts.cleanupSource &&
              prior.retainSource &&
              !prior.cleanupCompleted &&
              existsSync(join(fhReal, prior.sourceRelPath)) &&
              !opts.dryRun
            ) {
              const resumedCleanup = await resumeFilehubMigration(wbRoot, fhReal, prior.id, gbrain, opts);
              pushOutcome(item, resumedCleanup);
            } else {
              results.push({
                itemId: item.id,
                action: item.action,
                outcome: "committed",
                message: `already committed (journal ${prior.id})`,
                journalId: prior.id,
              });
            }
            continue;
          }
          if (
            !opts.dryRun &&
            (prior.status === "copied" ||
              prior.status === "gbrain_updated" ||
              prior.status === "index_updated" ||
              prior.status === "references_verified" ||
              prior.status === "cleanup_pending" ||
              prior.status === "partial")
          ) {
            const resumed = await resumeFilehubMigration(wbRoot, fhReal, prior.id, gbrain, opts);
            pushOutcome(item, resumed);
            continue;
          }
        }
      }

      const itemPre = await checkFilehubPlanItemPreconditions(fhReal, item, {
        gbrain,
        expectedIndexShas,
        expectedPageRevisions,
      });
      if (!itemPre.ok) {
        results.push({
          itemId: item.id,
          action: item.action,
          outcome: itemPre.outcome ?? "conflict",
          message: itemPre.reasons.join("; "),
        });
        continue;
      }

      if (item.action === "register_unindexed") {
        const res = await registerUnindexedInPlace(
          wbRoot,
          fhReal,
          gbrain,
          {
            sourceRelPath: item.sourcePath,
            ...(item.slug !== undefined ? { slug: item.slug } : {}),
            ...(item.context !== undefined ? { context: item.context } : {}),
            ...(item.preconditions.sourceSha256 !== undefined ? { expectedSourceSha256: item.preconditions.sourceSha256 } : {}),
            ...(backupRef !== undefined ? { backupRef } : {}),
            planId: plan.planId,
            itemId: item.id,
          },
          inPlaceOpts,
        );
        pushOutcome(item, res);
      } else if (item.action === "enrich_context") {
        if (!item.context) {
          results.push({ itemId: item.id, action: item.action, outcome: "conflict", message: `item ${item.id} missing context payload` });
          continue;
        }
        const res = await enrichAssetContextInPlace(
          wbRoot,
          fhReal,
          gbrain,
          {
            sourceRelPath: item.sourcePath,
            ...(item.slug !== undefined ? { slug: item.slug } : {}),
            context: item.context,
            expectedPolicyRevision: item.preconditions.policyRevision,
            ...(item.preconditions.sourceSha256 !== undefined ? { expectedSourceSha256: item.preconditions.sourceSha256 } : {}),
            ...(item.preconditions.pageRevision !== undefined
              ? { expectedPageRevision: expectedPageRevisions.get(item.slug ?? "") ?? item.preconditions.pageRevision }
              : {}),
            ...(backupRef !== undefined ? { backupRef } : {}),
            planId: plan.planId,
            itemId: item.id,
          },
          inPlaceOpts,
        );
        pushOutcome(item, res);
      } else if (item.action === "register_bundle") {
        const res = await registerBundleInPlace(
          wbRoot,
          fhReal,
          gbrain,
          {
            sourceRelPath: item.sourcePath,
            ...(item.bundleEntry !== undefined ? { bundleEntry: item.bundleEntry } : {}),
            ...(item.slug !== undefined ? { slug: item.slug } : {}),
            ...(item.context !== undefined ? { context: item.context } : {}),
            expectedPolicyRevision: item.preconditions.policyRevision,
            ...(item.preconditions.sourceSha256 !== undefined ? { expectedSourceSha256: item.preconditions.sourceSha256 } : {}),
            ...(backupRef !== undefined ? { backupRef } : {}),
            planId: plan.planId,
            itemId: item.id,
          },
          inPlaceOpts,
        );
        pushOutcome(item, res);
      } else if (item.action === "declare_support_path") {
        const res = await declareSupportPathInIndex(
          wbRoot,
          fhReal,
          {
            sourceRelPath: item.sourcePath,
            ...(item.supportPath !== undefined ? { supportPath: item.supportPath } : {}),
            ...(item.exceptionReason !== undefined ? { reason: item.exceptionReason } : {}),
            expectedPolicyRevision: item.preconditions.policyRevision,
            ...(backupRef !== undefined ? { backupRef } : {}),
            planId: plan.planId,
            itemId: item.id,
          },
          { dryRun: opts.dryRun },
        );
        pushOutcome(item, res);
      } else if (item.action === "relocate_asset") {
        if (!item.targetPath) {
          results.push({ itemId: item.id, action: item.action, outcome: "conflict", message: `item ${item.id} relocate_asset requires targetPath` });
          continue;
        }
        const res = await relocateAsset(
          wbRoot,
          fhReal,
          gbrain,
          {
            sourceRelPath: item.sourcePath,
            targetRelPath: item.targetPath,
            ...(item.targetOwner !== undefined ? { targetOwner: item.targetOwner as FilehubOwner } : {}),
            ...(item.slug !== undefined ? { targetSlug: item.slug } : {}),
            ...(item.context !== undefined ? { context: item.context } : {}),
            planId: plan.planId,
            itemId: item.id,
            expectedPolicyRevision: plan.policyRevision,
            ...(item.preconditions.sourceSha256 !== undefined ? { expectedSourceSha256: item.preconditions.sourceSha256 } : {}),
            ...(item.preconditions.pageRevision !== undefined
              ? { expectedPageRevision: expectedPageRevisions.get(item.slug ?? "") ?? item.preconditions.pageRevision }
              : {}),
            ...(backupRef !== undefined ? { backupRef } : {}),
          },
          opts,
        );
        pushOutcome(item, res);
      } else if ((item.action === "merge_synonym_dir" || item.action === "relocate_concept") && item.targetPath) {
        if (isDirExpansionItem) {
          const liveFiles = collectRelocatableFilesUnderDir(fhReal, normSource);
          const pinned = item.preconditions.expectedMemberHashes;
          if (!pinned && plan.authorization) {
            results.push({
              itemId: item.id,
              action: item.action,
              outcome: "conflict",
              message: `scoped authorization requires expectedMemberHashes snapshot for directory item ${item.id}`,
            });
            continue;
          }
          const pinnedEntries = pinned ? Object.entries(pinned) : [];
          if (liveFiles.length === 0 && pinnedEntries.length === 0) {
            results.push({ itemId: item.id, action: item.action, outcome: "skipped", message: `no files under ${item.sourcePath}` });
            continue;
          }
          if (pinned) {
            for (const f of liveFiles) {
              if (!Object.hasOwn(pinned, f)) {
                results.push({
                  itemId: item.id,
                  action: item.action,
                  outcome: "conflict",
                  message: `newly discovered file outside approved plan snapshot: ${f}`,
                });
              }
            }
          }
          const filesToProcess = pinned ? Object.keys(pinned).sort() : liveFiles;
          for (const f of filesToProcess) {
            const priorMember = existingJournalByKey.get(`${item.id}\0${f}`);
            if (priorMember?.status === "committed") {
              results.push({
                itemId: item.id,
                action: item.action,
                outcome: "committed",
                message: `already committed member ${f} (journal ${priorMember.id})`,
                journalId: priorMember.id,
              });
              continue;
            }
            if (
              priorMember &&
              !opts.dryRun &&
              (priorMember.status === "copied" ||
                priorMember.status === "gbrain_updated" ||
                priorMember.status === "index_updated" ||
                priorMember.status === "references_verified" ||
                priorMember.status === "cleanup_pending" ||
                priorMember.status === "partial")
            ) {
              const resumedMember = await resumeFilehubMigration(wbRoot, fhReal, priorMember.id, gbrain, opts);
              pushOutcome(item, resumedMember);
              continue;
            }
            const suffix = f.slice(normSource.length + 1);
            const targetRel = `${item.targetPath}/${suffix}`;
            const res = await relocateAsset(
              wbRoot,
              fhReal,
              gbrain,
              {
                sourceRelPath: f,
                targetRelPath: targetRel,
                planId: plan.planId,
                itemId: item.id,
                expectedPolicyRevision: plan.policyRevision,
                ...(pinned ? { expectedSourceSha256: pinned[f] } : {}),
                ...(backupRef !== undefined ? { backupRef } : {}),
              },
              opts,
            );
            pushOutcome(item, res);
          }
        } else {
          const res = await relocateAsset(
            wbRoot,
            fhReal,
            gbrain,
            {
              sourceRelPath: item.sourcePath,
              targetRelPath: item.targetPath,
              planId: plan.planId,
              itemId: item.id,
              expectedPolicyRevision: plan.policyRevision,
              ...(item.preconditions.sourceSha256 !== undefined ? { expectedSourceSha256: item.preconditions.sourceSha256 } : {}),
              ...(backupRef !== undefined ? { backupRef } : {}),
            },
            opts,
          );
          pushOutcome(item, res);
        }
      } else {
        results.push({
          itemId: item.id,
          action: item.action,
          outcome: "skipped",
          message: `${item.action} requires explicit user action or policy CAS confirmation and is never auto-deleted or overwritten`,
        });
      }
    } catch (err) {
      results.push({
        itemId: item.id,
        action: item.action,
        outcome: "failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const hasProblem = results.some(
    (r) => r.outcome === "conflict" || r.outcome === "partial" || r.outcome === "failed" || r.outcome === "cleanup_pending",
  );
  const outcome = opts.dryRun ? "dry_run" : hasProblem ? "partial" : "committed";
  return {
    outcome,
    planId: plan.planId,
    results,
    backupStatus: backupCheck.status,
    unverifiedBoundaries: [
      ...UNVERIFIED_BOUNDARIES,
      ...(preserveOwnerNav ? ["bounded recovery preserves existing owner navigation"] : []),
    ],
  };
}

export async function runFilehubApplyCommand(
  wbRoot: string,
  gbrain: GbrainDeps,
  args: {
    planId?: string;
    itemId?: string;
    resumeOpId?: string;
    cleanupSource?: boolean;
    allowCrossVisibility?: boolean;
    backupDir?: string;
    requireVerifiedBackup?: boolean;
    dryRun?: boolean;
    json?: boolean;
  },
): Promise<CmdResult> {
  const fhCfg = resolveFilehubRoot(wbRoot);
  if (!fhCfg || !existsSync(fhCfg)) fail(`no valid filehub registered for workbench ${wbRoot}`);
  if (args.resumeOpId) {
    const res = await resumeFilehubMigration(wbRoot, fhCfg, args.resumeOpId, gbrain, {
      cleanupSource: args.cleanupSource,
      allowCrossVisibility: args.allowCrossVisibility,
      dryRun: args.dryRun,
    });
    const ok = res.outcome === "committed" || res.outcome === "dry_run";
    return {
      ...(ok ? {} : { exitCode: 1 }),
      lines: args.json
        ? []
        : [
            `filehub apply resume ${args.resumeOpId}: ${res.outcome} — ${res.message}`,
            ...UNVERIFIED_BOUNDARIES.map((b) => `  unverified_boundary: ${b}`),
          ],
      data: res,
    };
  }
  if (!args.planId) fail("provide <plan-id> or --resume <OP_ID>");
  const res = await applyFilehubPlan(wbRoot, args.planId, gbrain, {
    ...(args.itemId !== undefined ? { itemId: args.itemId } : {}),
    cleanupSource: args.cleanupSource,
    allowCrossVisibility: args.allowCrossVisibility,
    ...(args.backupDir !== undefined ? { backupDir: args.backupDir } : {}),
    requireVerifiedBackup: args.requireVerifiedBackup,
    dryRun: args.dryRun,
  });
  const ok = res.outcome === "committed" || res.outcome === "dry_run";
  return {
    ...(ok ? {} : { exitCode: 1 }),
    lines: args.json
      ? []
      : [
          `filehub apply ${res.planId}: ${res.outcome} (${res.results.length} item(s), backup=${res.backupStatus.status}, gbrain_backup=${res.backupStatus.gbrainBackupStatus})`,
          ...res.results.map((r) => `  [${r.outcome}] ${r.itemId} (${r.action}): ${r.message}`),
          ...(res.staleReasons?.map((s) => `  [stale] ${s}`) ?? []),
          ...res.backupStatus.disclosures.map((d) => `  [disclosure] ${d}`),
        ],
    data: res,
  };
}
