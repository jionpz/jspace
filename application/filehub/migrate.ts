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
  decodeFilehubMigrationRecord,
  type FilehubMigrationKind,
  type FilehubMigrationRecordV1,
} from "../../core/contracts/filehub-migration.ts";
import { decodeFilehubGovernancePlan, type FilehubGovernancePlanV1, type FilehubPlanItem } from "../../core/contracts/filehub-plan.ts";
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
import { localDate, localStamp } from "../time.ts";
import { compareBundleTree, readBundleManifest, scanBundleTree } from "./bundle.ts";
import { validateTargetAgainstPolicy } from "./classify.ts";
import {
  ensureCurrentIndexRow,
  moveCurrentRowToHistory,
  parseOwnerIndex,
  replaceCurrentIndexRow,
  rewriteReferenceTarget,
} from "./index-parse.ts";
import { checkFilehubPlanStaleness, FILEHUB_PLANS_DIR } from "./plan.ts";
import { requireReadableFilehubPolicy } from "./policy.ts";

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
  planId?: string;
  itemId?: string;
  expectedPolicyRevision?: number | null;
  expectedSourceSha256?: string;
  expectedPageRevision?: string;
}

export interface RelocateAssetOptions {
  dryRun?: boolean;
  cleanupSource?: boolean;
  allowCrossVisibility?: boolean;
  hooks?: MigrationHooks;
}

export interface RegisterInPlaceInput {
  sourceRelPath: string;
  slug?: string;
  type?: string;
  summary?: string;
  planId?: string;
  itemId?: string;
}

export interface MigrationOutcome {
  outcome: "dry_run" | "committed" | "conflict" | "partial" | "cleanup_pending" | "failed";
  journal?: FilehubMigrationRecordV1;
  message: string;
  knownReferences?: string[];
  unverifiedBoundaries?: string[];
}

const UNVERIFIED_BOUNDARIES = [
  "non-markdown external references (CAD, Office, OS links) are not verified",
];

const migDir = (wbRoot: string): string => join(wbRoot, FILEHUB_MIGRATIONS_DIR);
const sha256Buf = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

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
    sort: (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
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
  return serializeFrontmatter(nextFields, { tags: nextTags }) + parsed.body;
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

async function advanceRelocationFromCheckpoint(
  wbRoot: string,
  fhReal: string,
  rec: FilehubMigrationRecordV1,
  gbrain: GbrainDeps,
  opts: RelocateAssetOptions,
): Promise<MigrationOutcome> {
  const persist = (patch: Partial<FilehubMigrationRecordV1>): FilehubMigrationRecordV1 => {
    rec = { ...rec, ...patch, updatedAt: localStamp() };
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
        const content = serializeFrontmatter(fields, { tags: cleanTags }) + bodyText.trimEnd() + note;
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
  if (rec.status === "references_verified" || rec.status === "cleanup_pending") {
    if (opts.cleanupSource !== true && rec.status === "references_verified") {
      persist({ status: "committed", retainSource: true, cleanupCompleted: false });
      return { outcome: "committed", journal: rec, message: `migrated ${rec.sourceRelPath} -> ${rec.targetRelPath} (source retained)` };
    }
    if (existsSync(srcAbs)) {
      const liveHash = rec.isBundle ? scanBundleTree(srcAbs).aggregateSha256 : sha256FileConfined(srcAbs);
      if (liveHash !== rec.sourceSha256) {
        persist({ status: "partial", failureReason: `source changed concurrently (${rec.sourceRelPath}); both copies preserved` });
        return { outcome: "partial", journal: rec, message: rec.failureReason! };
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
    persist({ status: "committed", retainSource: false, cleanupCompleted: true });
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

    const kind: FilehubMigrationKind = isBundle
      ? "relocate_bundle"
      : sameOwner || isArchiveTarget
        ? "relocate_same_owner"
        : "relocate_cross_owner";
    const id = randomUUID();
    const now = localStamp();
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
      rec = { ...rec, status: "failed", failureReason: `copy failed: ${(e as Error).message}`, updatedAt: localStamp() };
      writeMigrationJournal(wbRoot, rec);
      return { outcome: "failed", journal: rec, message: rec.failureReason! };
    }

    rec = { ...rec, status: "copied", updatedAt: localStamp() };
    writeMigrationJournal(wbRoot, rec);
    if (opts.hooks?.failAt === "after_copy") {
      throw new Error("injected failure at after_copy");
    }

    return advanceRelocationFromCheckpoint(wbRoot, fhReal, rec, gbrain, opts);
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
  opts: { dryRun?: boolean } = {},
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
    const slug = input.slug?.trim() || `assets/${ownerInfo.ownerId}/${slugLeafFromPath(rel, false)}`;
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
      const content = [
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
        `# ${basename(rel)}`,
        "",
        input.summary?.trim() || `Registered existing asset ${basename(rel)} in place.`,
        "",
        `- Pointer: \`${rel}\``,
        "",
      ].join("\n");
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

    const now = localStamp();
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
      createdAt: now,
      updatedAt: now,
    };
    writeMigrationJournal(wbRoot, rec);
    return { outcome: "committed", journal: rec, message: `registered ${rel} in place (${slug})` };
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
}> {
  const fhCfg = resolveFilehubRoot(wbRoot);
  if (!fhCfg || !existsSync(fhCfg)) fail(`no valid filehub registered for workbench ${wbRoot}`);
  const fhReal = resolveRealPath(fhCfg);

  const planPath = join(wbRoot, FILEHUB_PLANS_DIR, `${planId}.json`);
  if (!existsSync(planPath)) fail(`filehub plan not found: ${planPath}`);
  const decoded = decodeFilehubGovernancePlan(JSON.parse(readFileSync(planPath, "utf-8")));
  if (!decoded.ok) fail(`invalid filehub plan ${planId}: ${decoded.issues.map((i) => i.message).join("; ")}`);
  const plan: FilehubGovernancePlanV1 = decoded.value;

  const staleness = await checkFilehubPlanStaleness(fhReal, plan, gbrain);
  if (staleness.stale) {
    return {
      outcome: "conflict",
      planId: plan.planId,
      results: [],
      staleReasons: staleness.reasons,
    };
  }

  const selected = opts.itemId ? plan.items.filter((i) => i.id === opts.itemId) : plan.items;
  if (opts.itemId && selected.length === 0) fail(`plan ${planId} has no item ${opts.itemId}`);
  const items = [...selected].sort((a, b) => {
    const rank = (x: FilehubPlanItem["action"]) => (x === "register_unindexed" ? 0 : x === "merge_synonym_dir" || x === "relocate_concept" ? 1 : 2);
    return rank(a.action) - rank(b.action);
  });

  const results: Array<{ itemId: string; action: FilehubPlanItem["action"]; outcome: string; message: string; journalId?: string }> = [];
  for (const item of items) {
    if (item.action === "register_unindexed") {
      const res = await registerUnindexedInPlace(
        wbRoot,
        fhReal,
        gbrain,
        { sourceRelPath: item.sourcePath, planId: plan.planId, itemId: item.id },
        { dryRun: opts.dryRun },
      );
      results.push({ itemId: item.id, action: item.action, outcome: res.outcome, message: res.message, ...(res.journal ? { journalId: res.journal.id } : {}) });
    } else if ((item.action === "merge_synonym_dir" || item.action === "relocate_concept") && item.targetPath) {
      const srcAbs = confinedWithin(join(fhReal, item.sourcePath), fhReal);
      if (srcAbs && existsSync(srcAbs) && lstatSync(srcAbs).isDirectory()) {
        const files = collectRelocatableFilesUnderDir(fhReal, item.sourcePath);
        if (files.length === 0) {
          results.push({ itemId: item.id, action: item.action, outcome: "skipped", message: `no files under ${item.sourcePath}` });
          continue;
        }
        for (const f of files) {
          const suffix = f.slice(item.sourcePath.length + 1);
          const targetRel = `${item.targetPath}/${suffix}`;
          const res = await relocateAsset(
            wbRoot,
            fhReal,
            gbrain,
            { sourceRelPath: f, targetRelPath: targetRel, planId: plan.planId, itemId: item.id, expectedPolicyRevision: plan.policyRevision },
            opts,
          );
          results.push({ itemId: item.id, action: item.action, outcome: res.outcome, message: res.message, ...(res.journal ? { journalId: res.journal.id } : {}) });
        }
      } else {
        const res = await relocateAsset(
          wbRoot,
          fhReal,
          gbrain,
          { sourceRelPath: item.sourcePath, targetRelPath: item.targetPath, planId: plan.planId, itemId: item.id, expectedPolicyRevision: plan.policyRevision },
          opts,
        );
        results.push({ itemId: item.id, action: item.action, outcome: res.outcome, message: res.message, ...(res.journal ? { journalId: res.journal.id } : {}) });
      }
    } else {
      results.push({
        itemId: item.id,
        action: item.action,
        outcome: "skipped",
        message: `${item.action} requires explicit user action and is never auto-deleted or overwritten`,
      });
    }
  }

  const hasProblem = results.some((r) => r.outcome === "conflict" || r.outcome === "partial" || r.outcome === "failed" || r.outcome === "cleanup_pending");
  const outcome = opts.dryRun ? "dry_run" : hasProblem ? "partial" : "committed";
  return { outcome, planId: plan.planId, results };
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
      lines: args.json ? [] : [`filehub apply resume ${args.resumeOpId}: ${res.outcome} — ${res.message}`],
      data: res,
    };
  }
  if (!args.planId) fail("provide <plan-id> or --resume <OP_ID>");
  const res = await applyFilehubPlan(wbRoot, args.planId, gbrain, {
    ...(args.itemId !== undefined ? { itemId: args.itemId } : {}),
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
          `filehub apply ${res.planId}: ${res.outcome} (${res.results.length} item(s))`,
          ...res.results.map((r) => `  [${r.outcome}] ${r.itemId} (${r.action}): ${r.message}`),
          ...(res.staleReasons?.map((s) => `  [stale] ${s}`) ?? []),
        ],
    data: res,
  };
}
