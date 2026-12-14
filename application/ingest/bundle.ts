// application/ingest/bundle.ts — staged bundle copy, resume, completion and verification.
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, readSync, rmdirSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import {
  bundleManifestRelPath, serializeAssetBundleManifest,
  type AssetBundleManifestV1, type BundleMember,
} from "../../core/contracts/asset-bundle.ts";
import type {
  IngestBundleGbrainEvidence, IngestBundleJournalV3, IngestIndexEvidence,
} from "../../core/contracts/ingest.ts";
import { isCurrentOwnershipLine, ownerRootFromIndexPath } from "../filehub/index-parse.ts";
import {
  compareBundleTree, manifestIdentityIssues, readBundleManifest, scanBundleTree,
  sha256FileNoFollow, type BundleTreeScan,
} from "../filehub/bundle.ts";
import { withIngestMutationLock } from "../lock.ts";
import { localStamp } from "../time.ts";
import { readJournal, readJournals, writeJournal, type IngestFileOps } from "./journal.ts";

export interface BundlePrepareInput {
  source: string; target: string; ownerRootRel: string; rootRelPath: string; entry: string;
  ownerKind: "project" | "area" | "resource"; ownerId: string; slug: string; indexPath: string; indexEntry: string;
}
export interface BundleIngestPlan {
  journal: Omit<IngestBundleJournalV3, "id" | "status" | "operation" | "createdAt" | "updatedAt">;
  manifest: AssetBundleManifestV1;
  manifestText: string;
}
export interface BundleCopyHooks { afterFile?: (path: string, copiedCount: number) => void; }
export type BundleBeginResult =
  | { kind: "created" | "duplicate" | "resume" | "resume-required" | "busy" | "failed" | "target-exists" | "conflict"; journal?: IngestBundleJournalV3; message?: string };
export interface BundleCopyOutcome { kind: "staged" | "failed"; journal: IngestBundleJournalV3; error?: Error; }
export type BundleCompleteResult =
  | { kind: "committed"; journal: IngestBundleJournalV3 }
  | { kind: "blocked"; journal: IngestBundleJournalV3; error: Error };

const safeSourceLabel = (source: string): string => `inbox/${basename(source)}`;
const sha256Text = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const throwIfScanFailed = (scan: BundleTreeScan, stage: string): void => {
  if (scan.state !== "ok") throw new Error(`bundle ${stage} failed: ${scan.detail ?? "tree is not readable"}`);
};

export function buildBundleManifest(input: {
  scan: BundleTreeScan; ownerKind: "project" | "area" | "resource"; ownerId: string; slug: string;
  rootRelPath: string; entry: string; sourceLabel: string; sourceVersion?: string;
}): AssetBundleManifestV1 {
  if (input.scan.state !== "ok" || !input.scan.aggregateSha256) throw new Error(`bundle preflight failed: ${input.scan.detail ?? "unreadable"}`);
  const members: BundleMember[] = [
    ...input.scan.directories.map((path): BundleMember => ({ path, kind: "dir" })),
    ...input.scan.files.map((f): BundleMember => ({ kind: "file", ...f })),
  ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  if (!members.some((m) => m.kind === "file" && m.path === input.entry)) throw new Error(`bundle entry not found in source tree: ${input.entry}`);
  return {
    schema_version: 1, kind: "asset-bundle", ownerKind: input.ownerKind, ownerId: input.ownerId,
    slug: input.slug, rootRelPath: input.rootRelPath, entry: input.entry,
    source: input.sourceVersion !== undefined ? { label: input.sourceLabel, version: input.sourceVersion } : { label: input.sourceLabel },
    members, aggregateSha256: input.scan.aggregateSha256,
  };
}

export function prepareBundlePlan(input: BundlePrepareInput): BundleIngestPlan {
  const scan = scanBundleTree(input.source);
  throwIfScanFailed(scan, "preflight");
  const entryFile = scan.files.find((f) => f.path === input.entry);
  if (!entryFile) throw new Error(`bundle entry must be a regular file inside source: ${input.entry}`);
  const manifest = buildBundleManifest({ scan, ...input, sourceLabel: safeSourceLabel(input.source) });
  const manifestText = serializeAssetBundleManifest(manifest);
  return {
    journal: {
      schema_version: 3, kind: "bundle", source: input.source, target: input.target, relPath: input.entry,
      ownerKind: input.ownerKind, ownerId: input.ownerId, slug: input.slug, indexPath: input.indexPath, indexEntry: input.indexEntry,
      sourcePolicy: "retain", manifestRelPath: bundleManifestRelPath(input.ownerRootRel, input.slug),
      manifestSha256: sha256Text(manifestText), aggregateSha256: manifest.aggregateSha256, sourceHash: entryFile.sha256,
    },
    manifest, manifestText,
  };
}

const sameIdentity = (j: IngestBundleJournalV3, p: BundleIngestPlan["journal"]): boolean =>
  j.source === p.source && j.target === p.target && j.relPath === p.relPath &&
  j.ownerKind === p.ownerKind && j.ownerId === p.ownerId && j.slug === p.slug &&
  j.indexPath === p.indexPath && j.indexEntry === p.indexEntry &&
  j.manifestSha256 === p.manifestSha256 && j.aggregateSha256 === p.aggregateSha256;

const pathsOverlap = (l: string, r: string): boolean => {
  const a = l.replace(/\/+$/, ""), b = r.replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

export function beginBundleIngest(root: string, plan: BundleIngestPlan, filehubRoot: string): BundleBeginResult {
  return withIngestMutationLock(root, () => {
    const journals = readJournals(root).records.filter((j): j is IngestBundleJournalV3 => j.schema_version === 3);
    for (const j of journals) {
      if (j.status === "failed" && (j.failedStep === "staged" || j.failedStep === "copying") && j.failureReason === "rolled back" && !j.gbrainEvidence && !j.indexEvidence) continue;
      if (j.status === "failed" && j.failedStep === "copying" && !existsSync(j.target) && !j.gbrainEvidence && !j.indexEvidence) continue;
      if (j.status === "committed") {
        const liveScan = existsSync(j.target) ? scanBundleTree(j.target) : undefined;
        if (!liveScan || liveScan.state !== "ok" || liveScan.aggregateSha256 !== j.aggregateSha256) continue;
      }
      if (sameIdentity(j, plan.journal)) {
        if (j.status === "committed") return { kind: "duplicate", journal: j };
        if (j.status === "copying") return { kind: "busy", journal: j, message: "bundle copy is already in progress" };
        if (j.status === "failed") {
          return j.failedStep === "copying"
            ? { kind: "resume-required", journal: j, message: `bundle copy failed previously; re-run "jspace add" after clearing partial target` }
            : { kind: "failed", journal: j };
        }
        return { kind: "resume", journal: j };
      }
      if (j.source === plan.journal.source || j.slug === plan.journal.slug || pathsOverlap(j.target, plan.journal.target)) {
        return { kind: "conflict", journal: j, message: `bundle overlaps an existing ${j.status} journal` };
      }
    }
    if (existsSync(plan.journal.target)) return { kind: "target-exists" };
    if (existsSync(resolve(filehubRoot, plan.journal.manifestRelPath))) {
      return { kind: "conflict", message: `bundle manifest already exists without journal: ${plan.journal.manifestRelPath}` };
    }
    try {
      mkdirSync(dirname(plan.journal.target), { recursive: true });
      mkdirSync(plan.journal.target);
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") return { kind: "target-exists" };
      throw err;
    }
    const now = localStamp();
    const journal: IngestBundleJournalV3 = {
      ...plan.journal, id: crypto.randomUUID(), status: "copying",
      operation: { token: crypto.randomUUID(), pid: process.pid }, createdAt: now, updatedAt: now,
    };
    try { writeJournal(root, journal); }
    catch (err) {
      try { if (lstatSync(plan.journal.target).isDirectory() && readdirSync(plan.journal.target).length === 0) rmdirSync(plan.journal.target); } catch { /* preserve */ }
      throw err;
    }
    return { kind: "created", journal };
  });
}

function writeFileExclusive(src: string, dst: string, member: { size: number; sha256: string; executable: boolean }): void {
  const srcFd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dstFd: number | null = null, created = false;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile() || st.size !== member.size) throw new Error(`bundle source changed during copy`);
    dstFd = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    created = true;
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let n = 0; (n = readSync(srcFd, chunk, 0, chunk.length, null)) > 0;) {
      for (let off = 0; off < n;) off += writeSync(dstFd, chunk, off, n - off);
    }
    closeSync(dstFd);
    dstFd = null;
    if (process.platform !== "win32") chmodSync(dst, member.executable ? 0o755 : 0o644);
    if (sha256FileNoFollow(dst) !== member.sha256) throw new Error(`bundle target member bytes mismatch`);
  } catch (err) {
    if (created) try { unlinkSync(dst); } catch { /* preserve */ }
    throw err;
  } finally {
    closeSync(srcFd);
    if (dstFd !== null) closeSync(dstFd);
  }
}

export function copyBundleTree(
  sourceRoot: string, targetRoot: string, manifest: AssetBundleManifestV1, hooks: BundleCopyHooks = {},
): { targetScan: BundleTreeScan; targetHash: string } {
  const before = scanBundleTree(sourceRoot);
  throwIfScanFailed(before, "source preflight");
  if (before.aggregateSha256 !== manifest.aggregateSha256) throw new Error("bundle source changed after begin; source and target were preserved");
  const targetSt = lstatSync(targetRoot);
  if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) throw new Error("bundle target root missing or invalid");

  let copiedCount = 0;
  for (const m of manifest.members) {
    const src = resolve(sourceRoot, m.path), dst = resolve(targetRoot, m.path);
    const ensureDir = (d: string): void => {
      try {
        const s = lstatSync(d);
        if (s.isSymbolicLink() || !s.isDirectory()) throw new Error(`bundle target path not directory: ${d}`);
      } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") mkdirSync(d);
        else throw e;
      }
    };
    if (m.kind === "dir") { ensureDir(dst); continue; }
    ensureDir(dirname(dst));
    if (existsSync(dst)) {
      const s = lstatSync(dst);
      if (s.isSymbolicLink() || !s.isFile()) throw new Error(`bundle target member conflicts: ${m.path}`);
      if (s.size === m.size && sha256FileNoFollow(dst) === m.sha256) continue;
      throw new Error(`bundle target member changed; refusing overwrite: ${m.path}`);
    }
    writeFileExclusive(src, dst, m);
    copiedCount++;
    hooks.afterFile?.(m.path, copiedCount);
  }

  const after = scanBundleTree(sourceRoot);
  throwIfScanFailed(after, "source recheck");
  if (after.aggregateSha256 !== manifest.aggregateSha256) throw new Error("bundle source changed during copy; source and target were preserved");
  const targetScan = scanBundleTree(targetRoot);
  throwIfScanFailed(targetScan, "target verification");
  const cmp = compareBundleTree(manifest, targetScan);
  if (targetScan.aggregateSha256 !== manifest.aggregateSha256 || cmp.missing.length || cmp.extra.length || cmp.changed.length) {
    throw new Error(`bundle target mismatch (missing ${cmp.missing.length}, extra ${cmp.extra.length}, changed ${cmp.changed.length})`);
  }
  const entry = targetScan.files.find((f) => f.path === manifest.entry);
  if (!entry) throw new Error(`bundle entry missing: ${manifest.entry}`);
  return { targetScan, targetHash: entry.sha256 };
}

export function runCreatedBundleCopy(
  root: string, journal: IngestBundleJournalV3, filehubRoot: string, hooks: BundleCopyHooks = {},
): BundleCopyOutcome {
  const token = journal.operation?.token;
  if (!token) throw new Error(`ingest ${journal.id}: copying journal has no operation token`);
  try {
    const rootRelPath = relative(filehubRoot, journal.target).replace(/\\/g, "/");
    const scan = scanBundleTree(journal.source);
    throwIfScanFailed(scan, "source preflight");
    const manifest = buildBundleManifest({ ...journal, scan, rootRelPath, entry: journal.relPath, sourceLabel: safeSourceLabel(journal.source) });
    const manifestText = serializeAssetBundleManifest(manifest);
    if (manifest.aggregateSha256 !== journal.aggregateSha256 || sha256Text(manifestText) !== journal.manifestSha256) {
      throw new Error("bundle source members changed after copying plan");
    }
    const copied = copyBundleTree(journal.source, journal.target, manifest, hooks);
    const manAbs = resolve(filehubRoot, journal.manifestRelPath);
    mkdirSync(dirname(manAbs), { recursive: true });
    try { writeFileSync(manAbs, manifestText, { flag: "wx", mode: 0o644 }); }
    catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const existing = readFileSync(manAbs);
      if (sha256Text(existing) !== journal.manifestSha256 || existing.toString("utf-8") !== manifestText) {
        throw new Error("bundle manifest already exists with different bytes; refusing overwrite");
      }
    }
    const staged = withIngestMutationLock(root, () => {
      const cur = readJournal(root, journal.id);
      if (cur.schema_version !== 3 || cur.status !== "copying" || cur.operation?.token !== token) {
        throw new Error(`ingest ${journal.id}: copying taken over by another worker`);
      }
      const next: IngestBundleJournalV3 = { ...cur, status: "staged", targetHash: copied.targetHash, updatedAt: localStamp() };
      delete (next as { operation?: unknown }).operation;
      writeJournal(root, next);
      return next;
    });
    return { kind: "staged", journal: staged };
  } catch (err) {
    try {
      withIngestMutationLock(root, () => {
        const cur = readJournal(root, journal.id);
        if (cur.schema_version === 3 && cur.status === "copying" && cur.operation?.token === token) {
          writeJournal(root, { ...cur, status: "failed", failedStep: "copying", failureReason: (err as Error).message, updatedAt: localStamp() });
        }
      });
    } catch { /* keep copying journal */ }
    return { kind: "failed", journal: readJournal(root, journal.id) as IngestBundleJournalV3, error: err as Error };
  }
}

function assertBundleEvidence(id: string, j: IngestBundleJournalV3, ev: IngestBundleGbrainEvidence): void {
  if (
    ev.slug !== j.slug || ev.ownerKind !== j.ownerKind || ev.ownerId !== j.ownerId || ev.relPath !== j.relPath ||
    ev.assetKind !== "bundle" || ev.bundleManifest !== j.manifestRelPath ||
    ev.bundleSha256 !== j.aggregateSha256 || ev.bundleManifestSha256 !== j.manifestSha256 ||
    (ev.sourceSha256 !== undefined && ev.sourceSha256 !== j.targetHash)
  ) {
    throw new Error(`ingest ${id}: gbrain evidence does not match bundle plan`);
  }
}

export function recordBundleGbrainCheckpoint(root: string, id: string, ev: IngestBundleGbrainEvidence): IngestBundleJournalV3 {
  return withIngestMutationLock(root, () => {
    const j = readJournal(root, id);
    if (j.schema_version !== 3) throw new Error(`ingest ${id}: not a bundle journal`);
    if (j.status !== "staged") throw new Error(`ingest ${id}: cannot advance to gbrain from ${j.status}`);
    assertBundleEvidence(id, j, ev);
    const updated: IngestBundleJournalV3 = { ...j, status: "gbrain", gbrainEvidence: ev, updatedAt: localStamp() };
    writeJournal(root, updated);
    return updated;
  });
}

export function recordBundleIndexCheckpoint(root: string, id: string, ev: IngestIndexEvidence): IngestBundleJournalV3 {
  return withIngestMutationLock(root, () => {
    const j = readJournal(root, id);
    if (j.schema_version !== 3) throw new Error(`ingest ${id}: not a bundle journal`);
    if (j.status !== "gbrain") throw new Error(`ingest ${id}: cannot advance to index from ${j.status}`);
    const updated: IngestBundleJournalV3 = { ...j, status: "index", indexEvidence: ev, updatedAt: localStamp() };
    writeJournal(root, updated);
    return updated;
  });
}

export function completeBundleIngest(
  root: string, id: string, filehubRoot: string, readIndex: IngestFileOps["readIndex"], refreshed?: IngestBundleGbrainEvidence,
): BundleCompleteResult {
  return withIngestMutationLock(root, () => {
    const j = readJournal(root, id);
    if (j.schema_version !== 3) throw new Error(`ingest ${id}: not a bundle journal`);
    if (j.status !== "index") throw new Error(`ingest ${id}: cannot complete from ${j.status}`);
    const ev = refreshed ?? j.gbrainEvidence;
    if (!ev || !j.indexEvidence) throw new Error(`ingest ${id}: completion requires verified gbrain and index evidence`);
    assertBundleEvidence(id, j, ev);

    const block = (reason: string): BundleCompleteResult => {
      const blocked: IngestBundleJournalV3 = { ...j, status: "failed", failedStep: "index", failureReason: reason, updatedAt: localStamp() };
      try { writeJournal(root, blocked); } catch { /* keep durable */ }
      return { kind: "blocked", journal: blocked, error: new Error(reason) };
    };

    const read = readBundleManifest(filehubRoot, j.manifestRelPath);
    if (read.state !== "ok" || !read.manifest) return block(`bundle manifest unreadable (${read.state}): ${read.detail ?? ""}`.trim());
    if (read.manifestSha256 !== j.manifestSha256 || read.manifest.aggregateSha256 !== j.aggregateSha256) return block("bundle manifest changed after staging");
    const rootRelPath = relative(filehubRoot, j.target).replace(/\\/g, "/");
    const idIssues = manifestIdentityIssues(read.manifest, { ...j, rootRelPath, entry: j.relPath });
    if (idIssues.length) return block(idIssues.join("; "));
    const targetScan = scanBundleTree(j.target);
    if (targetScan.state !== "ok") return block(`bundle target unreadable: ${targetScan.detail ?? ""}`);
    const cmp = compareBundleTree(read.manifest, targetScan);
    if (targetScan.aggregateSha256 !== read.manifest.aggregateSha256 || cmp.missing.length || cmp.extra.length || cmp.changed.length) {
      return block("bundle target no longer matches its manifest");
    }
    const entry = targetScan.files.find((f) => f.path === j.relPath)?.sha256;
    if (entry !== j.targetHash || entry !== j.sourceHash) return block("bundle entry bytes no longer match staged identity");

    let indexContent: string;
    try { indexContent = readIndex(j.indexPath); } catch (err) { return block(`index ${j.indexPath} unreadable: ${(err as Error).message}`); }
    const expRel = `${rootRelPath}/${j.relPath}`;
    if (!isCurrentOwnershipLine(indexContent, j.indexEntry, { ownerRoot: ownerRootFromIndexPath(j.indexPath), relPath: expRel, slug: j.slug })) {
      return block(`index ${j.indexPath} missing exact ownership row for ${expRel} (${j.slug})`);
    }

    const committed: IngestBundleJournalV3 = { ...j, status: "committed", gbrainEvidence: ev, updatedAt: localStamp() };
    delete (committed as { failedStep?: unknown }).failedStep;
    delete (committed as { failureReason?: unknown }).failureReason;
    delete (committed as { operation?: unknown }).operation;
    try { writeJournal(root, committed); } catch (err) { return block(`could not persist committed state: ${(err as Error).message}`); }
    return { kind: "committed", journal: committed };
  });
}
