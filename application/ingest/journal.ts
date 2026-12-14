// application/ingest/journal.ts — durable ingest journal state machine.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import {
  decodeIngestJournalRecord,
  type IngestGbrainEvidence,
  type IngestIndexEvidence,
  type IngestJournal,
  type IngestJournalV2,
  type IngestStep,
} from "../../core/contracts/ingest.ts";
import type { ContractIssue } from "../../core/contracts/diagnostics.ts";
import { isCurrentOwnershipLine, ownerRootFromIndexPath } from "../filehub/index-parse.ts";
import { readJsonRecords } from "../fs.ts";
import { withIngestMutationLock, withIngestMutationLockAsync } from "../lock.ts";
import { localStamp } from "../time.ts";

export const INGEST_STATE_DIR = join(CONFIG_DIR, "state", "ingest");

export function sha256File(p: string): string {
  const h = createHash("sha256"), fd = openSync(p, "r");
  try {
    const buf = new Uint8Array(65536);
    for (let n = 0; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return h.digest("hex");
}

export interface IngestPlan {
  source: string; target: string; relPath: string; ownerKind: "project" | "area" | "resource";
  ownerId: string; slug: string; indexPath: string; indexEntry: string;
}
export interface IngestFileOps {
  copyFileExclusive: (src: string, dst: string) => void;
  unlink: (p: string) => void;
  readIndex: (relPath: string) => string;
}
export type BeginResult =
  | { kind: "created" | "duplicate" | "resume" | "cleanup-pending" | "failed"; journal: IngestJournalV2 }
  | { kind: "target-exists"; journal?: undefined };
export type CompleteResult =
  | { kind: "committed"; journal: IngestJournalV2 }
  | { kind: "cleanup-pending" | "blocked"; journal: IngestJournalV2; error: Error };
export type JournalWriter = (root: string, j: IngestJournalV2) => void;
export type IngestVerifier =
  | ((journal: IngestJournalV2) => Promise<IngestGbrainEvidence>)
  | ((journal: IngestJournalV2) => Promise<IngestIndexEvidence>);

const dir = (root: string): string => join(root, INGEST_STATE_DIR);
const withStamp = <T extends IngestJournal>(j: T): T => ({ ...j, updatedAt: localStamp() });
const isEexist = (err: unknown): boolean => (err as { code?: string; message?: string })?.code === "EEXIST" || (err as { message?: string })?.message?.includes("EEXIST") === true;

export function writeJournal(root: string, journal: IngestJournal): void {
  const decoded = decodeIngestJournalRecord(journal);
  if (!decoded.ok) throw new Error(`refusing to write invalid ingest journal: ${decoded.issues.map((i) => i.message).join("; ")}`);
  writeBytesAtomic(join(dir(root), `${journal.id}.json`), JSON.stringify(journal, null, 2) + "\n");
}

export function readJournals(root: string): { records: IngestJournal[]; issues: ContractIssue[] } {
  return readJsonRecords(dir(root), { ext: ".json", decode: decodeIngestJournalRecord, sort: (a, b) => a.createdAt.localeCompare(b.createdAt) });
}

export function readJournal(root: string, id: string): IngestJournal {
  const journal = readJournals(root).records.find((c) => c.id === id);
  if (!journal) throw new Error(`no ingest journal: ${id}`);
  return journal;
}

export function readJournalV2(root: string, id: string): IngestJournalV2 {
  const j = readJournal(root, id);
  if (j.schema_version !== 2) throw new Error(`ingest ${id}: requires schema-2 single-file journal`);
  return j;
}

const isCleanRollback = (j: IngestJournalV2): boolean =>
  j.status === "failed" && j.failedStep === "staged" && j.failureReason === "rolled back" && !j.gbrainEvidence && !j.indexEvidence;

export const isCleanupPending = (j: IngestJournal): boolean =>
  j.schema_version === 2 && j.status === "failed" && j.failedStep === "committed";

export const completeRetryCommand = (id: string): string => `re-run jspace add (journal ${id} cleanup pending)`;

function safeUnlinkIfIdentity(path: string, expectedHash: string, ops: IngestFileOps): { removed: boolean; changed: boolean } {
  if (!existsSync(path)) return { removed: false, changed: false };
  try { if (sha256File(path) !== expectedHash) return { removed: false, changed: true }; }
  catch { return { removed: false, changed: true }; }
  ops.unlink(path);
  return { removed: true, changed: false };
}

export function beginIngest(root: string, plan: IngestPlan, ops: IngestFileOps): BeginResult {
  return withIngestMutationLock(root, () => {
    const journals = readJournals(root).records.filter((j): j is IngestJournalV2 => j.schema_version === 2);
    if (!existsSync(plan.source)) {
      const cleanup = journals.find((j) => isCleanupPending(j) && j.source === plan.source && j.ownerKind === plan.ownerKind && j.ownerId === plan.ownerId && j.slug === plan.slug && j.target === plan.target);
      if (cleanup) return { kind: "cleanup-pending", journal: cleanup };
      throw new Error(`ingest: source not found: ${plan.source}`);
    }
    const sourceHash = sha256File(plan.source);
    const committed = journals.find((j) => {
      if (j.status !== "committed" || j.sourceHash !== sourceHash || j.ownerKind !== plan.ownerKind || j.ownerId !== plan.ownerId) return false;
      if (!existsSync(j.target)) return false;
      try { return sha256File(j.target) === sourceHash; } catch { return false; }
    });
    if (committed) return { kind: "duplicate", journal: committed };
    const cleanup = journals.find((j) => isCleanupPending(j) && j.source === plan.source && j.sourceHash === sourceHash && j.ownerKind === plan.ownerKind && j.ownerId === plan.ownerId && j.slug === plan.slug && j.target === plan.target);
    if (cleanup) return { kind: "cleanup-pending", journal: cleanup };

    const same = (j: IngestJournalV2): boolean =>
      j.source === plan.source && j.sourceHash === sourceHash && j.target === plan.target &&
      j.relPath === plan.relPath && j.ownerKind === plan.ownerKind && j.ownerId === plan.ownerId &&
      j.slug === plan.slug && j.indexPath === plan.indexPath && j.indexEntry === plan.indexEntry;

    const inProgress = journals.find((j) => (j.status === "staged" || j.status === "gbrain" || j.status === "index") && same(j));
    if (inProgress) return { kind: "resume", journal: inProgress };
    const failed = journals.find((j) => j.status === "failed" && !isCleanupPending(j) && !isCleanRollback(j) && j.source === plan.source && j.sourceHash === sourceHash);
    if (failed) return { kind: "failed", journal: failed };

    if (existsSync(plan.target)) return { kind: "target-exists" };
    try { ops.copyFileExclusive(plan.source, plan.target); }
    catch (err) { if (isEexist(err) || existsSync(plan.target)) return { kind: "target-exists" }; throw err; }

    let targetHash: string;
    try { targetHash = sha256File(plan.target); }
    catch (err) { throw new Error(`ingest: could not hash staged target ${plan.target}: ${(err as Error).message}`); }
    if (targetHash !== sourceHash) throw new Error(`ingest: staged target content differs from source (${plan.target}); both copies preserved`);

    const now = localStamp();
    const journal: IngestJournalV2 = { schema_version: 2, id: crypto.randomUUID(), ...plan, sourceHash, targetHash, status: "staged", createdAt: now, updatedAt: now };
    try { writeJournal(root, journal); }
    catch (err) {
      if (safeUnlinkIfIdentity(plan.target, sourceHash, ops).changed) {
        throw new Error(`ingest: journal write failed and staged target changed; both copies preserved: ${(err as Error).message}`);
      }
      throw err;
    }
    return { kind: "created", journal };
  });
}

export async function advanceIngest(root: string, id: string, step: "gbrain" | "index", verify: IngestVerifier): Promise<IngestJournalV2> {
  return withIngestMutationLockAsync(root, async () => {
    const j = readJournalV2(root, id);
    if (j.status === "failed") {
      throw new Error(isCleanupPending(j) ? `ingest ${id}: source cleanup pending; run "${completeRetryCommand(id)}" first` : `ingest ${id} is failed; resolve or roll back first`);
    }
    if (j.status !== (step === "gbrain" ? "staged" : "gbrain")) throw new Error(`ingest ${id}: cannot advance to ${step} from ${j.status}`);
    const ev = await verify(j);
    const updated = withStamp({ ...j, status: step, ...(step === "gbrain" ? { gbrainEvidence: ev as IngestGbrainEvidence } : { indexEvidence: ev as IngestIndexEvidence }) });
    writeJournal(root, updated);
    return updated;
  });
}

export function completeIngest(
  root: string,
  id: string,
  ops: IngestFileOps,
  write: JournalWriter = writeJournal,
  refreshedGbrainEvidence?: IngestGbrainEvidence,
  opts: { retainSource?: boolean; externalSource?: boolean } = {},
): CompleteResult {
  return withIngestMutationLock(root, () => {
    const j = readJournalV2(root, id), cleanupPending = isCleanupPending(j);
    if (j.status !== "index" && !cleanupPending) throw new Error(`ingest ${id}: cannot complete from ${j.status}`);
    const gb = refreshedGbrainEvidence ?? j.gbrainEvidence;
    if (!gb || !j.indexEvidence) throw new Error(`ingest ${id}: completion requires verified gbrain and index evidence`);
    if (gb.slug !== j.slug || gb.ownerKind !== j.ownerKind || gb.ownerId !== j.ownerId || gb.relPath !== j.relPath) {
      throw new Error(`ingest ${id}: refreshed gbrain evidence does not match journal plan`);
    }
    if (gb.sourceSha256 !== undefined && gb.sourceSha256 !== j.targetHash) {
      throw new Error(`ingest ${id}: refreshed gbrain evidence source_sha256 mismatches targetHash`);
    }
    if (j.gbrainEvidence?.sourceSha256 !== undefined && gb.sourceSha256 !== j.gbrainEvidence.sourceSha256) {
      throw new Error(`ingest ${id}: refreshed gbrain evidence source_sha256 does not match the recorded gbrain checkpoint`);
    }

    const block = (reason: string): CompleteResult => {
      const blocked = withStamp({ ...j, status: "failed" as const, failedStep: "index" as IngestStep, failureReason: reason });
      try { write(root, blocked); } catch { /* preserve durable state */ }
      return { kind: "blocked", journal: blocked, error: new Error(reason) };
    };

    if (!existsSync(j.target)) return block(`staged target is missing: ${j.target}; source and journal were preserved`);
    try { if (sha256File(j.target) !== j.targetHash) return block(`staged target changed after begin (${j.target}); both copies were preserved`); }
    catch (err) { return block(`staged target unreadable: ${(err as Error).message}`); }

    try {
      const content = ops.readIndex(j.indexPath);
      if (!isCurrentOwnershipLine(content, j.indexEntry, { ownerRoot: ownerRootFromIndexPath(j.indexPath), relPath: j.relPath, slug: j.slug })) {
        return block(`index ${j.indexPath} missing exact ownership row for ${j.relPath} (${j.slug}): ${j.indexEntry}`);
      }
    } catch (err) { return block(`index ${j.indexPath} unreadable: ${(err as Error).message}`); }

    const skipSourceCleanup = opts.retainSource === true || opts.externalSource === true;
    if (!skipSourceCleanup) {
      if (existsSync(j.source)) {
        try { if (sha256File(j.source) !== j.sourceHash) return block(`inbox source changed after begin (${j.source}); both copies were preserved`); }
        catch (err) { return block(`inbox source unreadable: ${(err as Error).message}`); }
      } else if (!cleanupPending) {
        return block(`inbox source disappeared before verified cleanup (${j.source}); target preserved`);
      }
    }

    let pending = j;
    if (!cleanupPending && !skipSourceCleanup) {
      pending = withStamp({ ...j, gbrainEvidence: gb, status: "failed", failedStep: "committed", failureReason: "source cleanup pending" });
      try { write(root, pending); }
      catch (err) { throw new Error(`ingest ${id}: could not record cleanup-pending: ${(err as Error).message}`); }
    }
    if (!skipSourceCleanup && existsSync(pending.source)) {
      try { ops.unlink(pending.source); }
      catch (err) {
        const rec = withStamp({ ...pending, failureReason: `source cleanup pending: ${(err as Error).message}` });
        try { write(root, rec); } catch { /* already durable */ }
        return { kind: "cleanup-pending", journal: rec, error: new Error((err as Error).message) };
      }
    }
    const committed = withStamp({ ...pending, gbrainEvidence: gb, status: "committed", failedStep: undefined, failureReason: undefined });
    try { write(root, committed); } catch (err) { return { kind: "cleanup-pending", journal: pending, error: new Error((err as Error).message) }; }
    return { kind: "committed", journal: committed };
  });
}

export function failIngest(root: string, id: string, reason: string, ops: IngestFileOps): IngestJournalV2 {
  return withIngestMutationLock(root, () => {
    const j = readJournalV2(root, id);
    if (j.status === "committed" || j.status === "failed") throw new Error(`ingest ${id} is already ${j.status}`);
    if (isCleanupPending(j)) throw new Error(`ingest ${id}: source cleanup pending; run "${completeRetryCommand(id)}" first`);
    const extra = j.status === "staged" && safeUnlinkIfIdentity(j.target, j.targetHash, ops).changed ? "; staged target changed and was preserved" : "";
    const failed = withStamp({ ...j, status: "failed" as const, failedStep: j.status as IngestStep, failureReason: reason + extra });
    writeJournal(root, failed);
    return failed;
  });
}

export function rollbackIngest(root: string, id: string, ops: IngestFileOps): IngestJournalV2 {
  return withIngestMutationLock(root, () => {
    const j = readJournalV2(root, id);
    if (j.status === "committed" || j.status === "failed") throw new Error(`ingest ${id} is already ${j.status}`);
    if (j.status === "gbrain" || j.status === "index") throw new Error(`ingest ${id}: gbrain page already written; continue or repair manually`);
    const { changed } = safeUnlinkIfIdentity(j.target, j.targetHash, ops);
    const failed = withStamp({ ...j, status: "failed" as const, failedStep: "staged" as const, failureReason: changed ? "rollback refused: staged target changed; both copies were preserved" : "rolled back" });
    writeJournal(root, failed);
    return failed;
  });
}

export const resumableJournals = (root: string): IngestJournalV2[] =>
  readJournals(root).records.filter((j): j is IngestJournalV2 => {
    if (j.schema_version !== 2 || (j.status !== "staged" && j.status !== "gbrain" && j.status !== "index") || !existsSync(j.source)) return false;
    try { return sha256File(j.source) === j.sourceHash; } catch { return false; }
  });
