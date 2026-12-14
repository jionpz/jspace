// application/lock.ts — O_EXCL file lock primitives and workbench/pending/ingest mutation locks.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "../core/shared/errors.ts";

export interface LockFs {
  openSync: (p: string, flags: string) => number;
  writeSync: (fd: number, content: string) => void;
  closeSync: (fd: number) => void;
  readFileSync: (p: string) => string;
  statSync: (p: string) => { mtimeMs: number };
  unlinkSync: (p: string) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  existsSync: (p: string) => boolean;
  now: () => number;
}
export interface ExclusiveLock { readonly held: boolean; release: () => void; }
export interface MutationLockDeps {
  fs?: LockFs;
  now?: () => number;
  token?: string;
  retryDelaysMs?: readonly number[];
  sleepMs?: (ms: number) => Promise<void>;
}

export const MUTATION_LOCK_STALE_MS = 30_000;
export const PENDING_MUTATION_LOCK_STALE_MS = 120_000;
export const INGEST_MUTATION_LOCK_STALE_MS = 120_000;
export const REVIEW_MUTATION_LOCK_STALE_MS = 60_000;

const realFs: LockFs = { openSync, writeSync, closeSync, readFileSync: (p) => readFileSync(p, "utf-8"), statSync, unlinkSync, renameSync, existsSync, now: Date.now };
const isEexist = (e: unknown): boolean => (e as { code?: string; message?: string })?.code === "EEXIST" || String((e as { message?: string })?.message ?? "").includes("EEXIST");
const REAL_TOKEN_RE = /^(\d+):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isDeadLocalHolder(token: string): boolean {
  const m = REAL_TOKEN_RE.exec(token.trim());
  if (!m) return false;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function acquireLock(path: string, token: string, staleMs: number, fs: LockFs = realFs): ExclusiveLock | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    let created = false, fd: number | undefined;
    try {
      fd = fs.openSync(path, "wx"); created = true; fs.writeSync(fd, token);
      return {
        held: true,
        release: () => { try { if (fs.existsSync(path) && fs.readFileSync(path) === token) fs.unlinkSync(path); } catch { /* ignore */ } },
      };
    } catch (e) {
      if (!isEexist(e)) { if (created) try { fs.unlinkSync(path); } catch { /* gone */ } throw e; }
      try {
        const age = fs.now() - fs.statSync(path).mtimeMs;
        const holder = fs.readFileSync(path);
        const deadPid = fs.renameSync !== undefined && isDeadLocalHolder(holder);
        if (age < staleMs && !deadPid) return null;
        if (fs.renameSync) {
          // Atomic rename reclaim prevents two concurrent reclaimers from unlinking a winner's fresh lock.
          const reclaimPath = `${path}.reclaim.${randomUUID()}`;
          fs.renameSync(path, reclaimPath);
          try { fs.unlinkSync(reclaimPath); } catch { /* ignore */ }
        } else {
          if (fs.readFileSync(path) !== holder) continue;
          fs.unlinkSync(path);
        }
      } catch {
        // If another reclaimer moved/unlinked it first, retry openSync("wx") cleanly.
        continue;
      }
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return null;
}

export const acquireLockWithClock = (path: string, token: string, staleMs: number, now: () => number, fs: LockFs = realFs): ExclusiveLock | null =>
  acquireLock(path, token, staleMs, { ...fs, now });

export const mutationLockPath = (root: string): string => join(root, ".jspace", "state", "locks", "mutation.lock");
export const pendingMutationLockPath = (root: string): string => join(root, ".jspace", "state", "locks", "pending.lock");
export const ingestMutationLockPath = (root: string): string => join(root, ".jspace", "state", "locks", "ingest.lock");
export const reviewMutationLockPath = (root: string): string => join(root, ".jspace", "state", "locks", "review.lock");

const held = new Set<string>();
function tryAcquireMut(lockPath: string, key: string, noun: string, staleMs: number, deps: MutationLockDeps): ExclusiveLock | null {
  mkdirSync(dirname(lockPath), { recursive: true });
  if (held.has(lockPath)) throw new Error(`internal: nested ${noun} mutation lock for ${key}`);
  const fs = deps.fs ?? realFs;
  const lock = acquireLockWithClock(lockPath, deps.token ?? `${process.pid}:${randomUUID()}`, staleMs, deps.now ?? fs.now, fs);
  if (lock) held.add(lockPath);
  return lock;
}

function acquireMut(lockPath: string, key: string, noun: string, staleMs: number, deps: MutationLockDeps): ExclusiveLock {
  const lock = tryAcquireMut(lockPath, key, noun, staleMs, deps);
  if (!lock) fail(`another jspace process is modifying this ${noun} (lock: ${lockPath}); retry after stale timeout (${staleMs / 1000}s)`);
  return lock;
}

async function acquireMutAsync(lockPath: string, key: string, noun: string, staleMs: number, deps: MutationLockDeps): Promise<ExclusiveLock> {
  const delays = deps.retryDelaysMs ?? (deps.fs ? [] : [25, 50]);
  const sleep = deps.sleepMs ?? defaultSleep;
  for (let i = 0; i <= delays.length; i++) {
    const lock = tryAcquireMut(lockPath, key, noun, staleMs, deps);
    if (lock) return lock;
    if (i < delays.length) await sleep(delays[i]!);
  }
  fail(`another jspace process is modifying this ${noun} (lock: ${lockPath}); retry after stale timeout (${staleMs / 1000}s)`);
}

const withLockSync = <T>(lockPath: string, key: string, noun: string, staleMs: number, fn: () => T, deps: MutationLockDeps): T => {
  const lock = acquireMut(lockPath, key, noun, staleMs, deps);
  try { return fn(); } finally { lock.release(); held.delete(lockPath); }
};
const withLockAsync = async <T>(lockPath: string, key: string, noun: string, staleMs: number, fn: () => Promise<T>, deps: MutationLockDeps): Promise<T> => {
  const lock = await acquireMutAsync(lockPath, key, noun, staleMs, deps);
  try { return await fn(); } finally { lock.release(); held.delete(lockPath); }
};

export const withWorkbenchMutationLock = <T>(root: string, fn: () => T, deps: MutationLockDeps = {}): T =>
  withLockSync(mutationLockPath(root), root, "workbench", MUTATION_LOCK_STALE_MS, fn, deps);
export const withPendingMutationLock = <T>(root: string, fn: () => T, deps: MutationLockDeps = {}): T =>
  withLockSync(pendingMutationLockPath(root), root, "workbench pending state", PENDING_MUTATION_LOCK_STALE_MS, fn, deps);
export const withPendingMutationLockAsync = <T>(root: string, fn: () => Promise<T>, deps: MutationLockDeps = {}): Promise<T> =>
  withLockAsync(pendingMutationLockPath(root), root, "workbench pending state", PENDING_MUTATION_LOCK_STALE_MS, fn, deps);
export const withIngestMutationLock = <T>(root: string, fn: () => T, deps: MutationLockDeps = {}): T =>
  withLockSync(ingestMutationLockPath(root), root, "workbench ingest state", INGEST_MUTATION_LOCK_STALE_MS, fn, deps);
export const withIngestMutationLockAsync = <T>(root: string, fn: () => Promise<T>, deps: MutationLockDeps = {}): Promise<T> =>
  withLockAsync(ingestMutationLockPath(root), root, "workbench ingest state", INGEST_MUTATION_LOCK_STALE_MS, fn, deps);
export const withReviewMutationLock = <T>(root: string, fn: () => T, deps: MutationLockDeps = {}): T =>
  withLockSync(reviewMutationLockPath(root), root, "workbench review state", REVIEW_MUTATION_LOCK_STALE_MS, fn, deps);
export const withReviewMutationLockAsync = <T>(root: string, fn: () => Promise<T>, deps: MutationLockDeps = {}): Promise<T> =>
  withLockAsync(reviewMutationLockPath(root), root, "workbench review state", REVIEW_MUTATION_LOCK_STALE_MS, fn, deps);
