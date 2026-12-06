// application/registry/managed-readme.ts — byte-conservative managed blocks in
// user-owned Markdown (filehub README contract + derived navigation).
//
// Ownership rule: text between a marker pair belongs to JSpace; every byte
// outside it belongs to the user. A missing block is INSERTED (never a whole
// file rewrite), a damaged block is refused instead of guessed, and a write is
// re-validated against the bytes we read so a concurrent editor or sync client
// is never clobbered.
//
// Pure planning (no writes) + one explicit apply step, so a command can
// preflight every target file before touching any of them.

import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import {
  inspectManagedBlock,
  markerLineStarts,
  replaceManagedBlock,
  type BlockState,
} from "../../core/markdown/managed-block.ts";

export { inspectManagedBlock, markerLineStarts, replaceManagedBlock, type BlockState };

export interface FileIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

export type BlockAction = "create" | "insert" | "update" | "no-op";

export interface BlockPlan {
  path: string;
  action: BlockAction | "conflict";
  /** Proposed full file content; null for no-op and conflict. */
  next: string | null;
  identity: FileIdentity | null;
  mode?: number;
  conflict?: string;
}

/** Strict UTF-8 decode: null instead of U+FFFD substitution. */
export function decodeUtf8Strict(buf: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Plan one file. Never throws for a damaged/unreadable target: the caller
 *  aggregates conflicts and refuses the whole command before writing. */
export function planManagedBlock(
  path: string,
  start: string,
  end: string,
  block: string,
): BlockPlan {
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        path,
        action: "conflict",
        next: null,
        identity: null,
        conflict: `cannot read file: ${(error as Error).message}`,
      };
    }
  }
  if (st === null) {
    return { path, action: "create", next: `${block}\n`, identity: null };
  }
  if (st.isSymbolicLink()) {
    return {
      path,
      action: "conflict",
      next: null,
      identity: null,
      conflict: "refusing to write a symlinked file (replace it with a regular file first)",
    };
  }
  if (!st.isFile()) {
    return { path, action: "conflict", next: null, identity: null, conflict: "not a regular file" };
  }
  const current = decodeUtf8Strict(readFileSync(path));
  if (current === null) {
    return {
      path,
      action: "conflict",
      next: null,
      identity: null,
      conflict: "not valid UTF-8; refusing to rewrite it and lose bytes",
    };
  }
  const state = inspectManagedBlock(current, start, end);
  if (state.kind === "malformed") {
    return {
      path,
      action: "conflict",
      next: null,
      identity: null,
      conflict: `malformed markers (${state.reason}); fix them by hand`,
    };
  }
  const next = replaceManagedBlock(current, start, end, block);
  const identity: FileIdentity = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  if (next === current) {
    return { path, action: "no-op", next: null, identity, mode: st.mode };
  }
  return {
    path,
    action: state.kind === "ok" ? "update" : "insert",
    next,
    identity,
    mode: st.mode,
  };
}

/** Fail-closed checks shared by dry-run and apply, so a preview never promises
 *  a write the apply would refuse. Returns an error string instead of throwing. */
export function checkWritable(plan: BlockPlan): string | null {
  if (plan.action === "conflict") return plan.conflict ?? "conflict";
  if (plan.identity === null) {
    // A create plan must still be absent at write time: another process (or a
    // sync client) may have materialized the file since planning.
    try {
      lstatSync(plan.path);
      return "file appeared while planning (concurrent create); re-run to merge with it";
    } catch {
      return null;
    }
  }
  try {
    accessSync(plan.path, constants.W_OK);
  } catch {
    return "file is not writable (fix the file mode or ACL, then re-run)";
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(plan.path);
  } catch {
    return "file disappeared while planning (re-run the command)";
  }
  if (st.isSymbolicLink()) return "file became a symlink while planning";
  if (
    st.ino !== plan.identity.ino ||
    st.size !== plan.identity.size ||
    st.mtimeMs !== plan.identity.mtimeMs
  ) {
    return "file changed while planning (concurrent edit or sync); re-run to pick up the new content";
  }
  return null;
}
