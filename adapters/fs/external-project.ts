// No Git subprocess, remote lookup, or fallback to a lexical prefix. The first
// .git boundary is final, even if corrupt, unreadable, or not authorized.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { decodePendingEnvelope, ENVELOPE_EXT, type PendingWriteEnvelopeV2 } from "../../core/contracts/pending.ts";
import { parseJsonWithoutDuplicateKeys } from "../../core/shared/strict-json.ts";

function localPath(path: string): boolean {
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(path)) return false;
  return process.platform === "win32"
    ? /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(":")
    : path.startsWith("/") && !path.startsWith("//");
}

export function physicalDirectory(path: string): string | null {
  if (!localPath(path)) return null;
  const real = realpathSync.native(path);
  return localPath(real) && statSync(real).isDirectory() ? real : null;
}

function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  if (process.platform !== "win32" || left.toLowerCase() !== right.toLowerCase()) return false;
  // A Windows volume can have case-sensitive directories.
  const a = statSync(left, { bigint: true }), b = statSync(right, { bigint: true });
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

export function matchesDirectory(path: string, root: string): boolean {
  try {
    const real = physicalDirectory(path);
    return real !== null && samePath(real, root);
  } catch { return false; }
}

export function nearestGitRoot(cwd: string): string | null {
  let dir = physicalDirectory(cwd);
  while (dir) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function line(file: string): string {
  const st = lstatSync(file);
  if (!st.isFile() || st.size > 4096) throw new Error("invalid git metadata");
  const text = readFileSync(file, "utf-8").replace(/\r?\n$/, "");
  if (!text || /[\r\n\0]/.test(text)) throw new Error("invalid git metadata");
  return text;
}

function resolvePointer(base: string, pointer: string): string {
  if (isAbsolute(pointer) && !localPath(pointer)) throw new Error("foreign path");
  const target = realpathSync.native(resolve(base, pointer));
  if (!localPath(target)) throw new Error("foreign path");
  return target;
}

// Only inspect Git metadata *after* the root has matched. A linked checkout
// must point to an admin directory that also points back to this .git file.
export function validGitRoot(root: string): boolean {
  const marker = join(root, ".git");
  const st = lstatSync(marker);
  let admin = marker, common = marker;
  if (st.isFile()) {
    const path = /^gitdir: (.+)$/.exec(line(marker))?.[1];
    if (!path) return false;
    admin = resolvePointer(root, path);
    if (!samePath(resolvePointer(admin, line(join(admin, "gitdir"))), marker)) return false;
    common = resolvePointer(admin, line(join(admin, "commondir")));
  } else if (!st.isDirectory()) return false;
  return /^(?:ref: refs\/[^\s]+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(line(join(admin, "HEAD"))) &&
    lstatSync(join(common, "objects")).isDirectory() && lstatSync(join(common, "refs")).isDirectory();
}

// The normal inventory reader tolerates unreadable directories and duplicate
// JSON keys. Neither can be interpreted as "no replacement pending" in a hook.
export function* startupEnvelopes(dir: string): Generator<PendingWriteEnvelopeV2> {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new Error("invalid pending directory");
  let remaining = 4 * 1024 * 1024;
  const files = readdirSync(dir);
  if (files.length > 1024) throw new Error("pending scan budget exceeded");
  for (const name of files) {
    if (!name.endsWith(ENVELOPE_EXT)) continue;
    const file = join(dir, name);
    const before = lstatSync(file);
    remaining -= before.size;
    if (!before.isFile() || remaining < 0) throw new Error("invalid or oversized pending inventory");
    const parsed = decodePendingEnvelope(parseJsonWithoutDuplicateKeys(readFileSync(file, "utf-8")));
    if (!parsed.ok || parsed.value.id + ENVELOPE_EXT !== name) throw new Error("damaged pending envelope");
    yield parsed.value;
  }
}
