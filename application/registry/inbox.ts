// application/registry/inbox.ts — lightweight `_inbox` inspection and sha256 blocker state.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import type { CmdResult } from "../commands/command.ts";
import type { IngestBundleJournalV3, IngestJournal } from "../../core/contracts/ingest.ts";
import {
  decodeInboxBlockers,
  INBOX_BLOCKER_CODES,
  INBOX_BLOCKERS_SCHEMA_VERSION,
  INBOX_BLOCKERS_STATE_REL,
  INBOX_RESIDENT_FILES,
  inboxEntryNameIssue,
  serializeInboxBlockers,
  SKIP_INBOX_TIDY_MARKER,
  type InboxBlockerCode,
  type InboxBlockerEntry,
  type InboxBlockersV1,
} from "../../core/contracts/inbox-blockers.ts";
import { fail } from "../../core/shared/errors.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { resolveFilehubRoot } from "./filehub-lookup.ts";
import { resolveRealPath } from "./helpers.ts";

export function locateInbox(root: string): string | null {
  const fhRoot = resolveFilehubRoot(root);
  if (fhRoot) return join(fhRoot, "_inbox");
  return join(dirname(root), `${basename(root)}-inbox`);
}

const INBOX_RESIDENT = new Set<string>(INBOX_RESIDENT_FILES);

export function isInboxPayload(inbox: string, name: string): boolean {
  if (name.startsWith(".")) return false;
  if (INBOX_RESIDENT.has(name)) return false;
  return !existsSync(join(inbox, name, SKIP_INBOX_TIDY_MARKER));
}

export function countInbox(dir: string): number {
  const MAX_INBOX_ENTRIES = 10000;
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (n >= MAX_INBOX_ENTRIES) break;
    if (!isInboxPayload(dir, name)) continue;
    n += 1;
  }
  return n;
}

export function inboxBlockersPath(root: string): string {
  return join(root, INBOX_BLOCKERS_STATE_REL);
}

export type InboxBlockersRead =
  | { state: "missing" }
  | { state: "damaged"; detail: string }
  | { state: "ok"; snapshot: InboxBlockersV1 };

export function readInboxBlockers(root: string): InboxBlockersRead {
  const path = inboxBlockersPath(root);
  if (!existsSync(path)) return { state: "missing" };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    return { state: "damaged", detail: `invalid JSON (${(error as Error).message})` };
  }
  const decoded = decodeInboxBlockers(raw);
  if (!decoded.ok) {
    return {
      state: "damaged",
      detail: decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
    };
  }
  return { state: "ok", snapshot: decoded.value };
}

function hashDirectoryTree(dirAbs: string): string | null {
  const rows: Array<{ rel: string; size: number; sha256: string }> = [];
  const walk = (abs: string, prefix: string): boolean => {
    for (const name of readdirSync(abs).sort((a, b) => a.localeCompare(b))) {
      if (name.startsWith(".")) continue;
      const childAbs = join(abs, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(childAbs);
      } catch {
        return false;
      }
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        if (!walk(childAbs, rel)) return false;
      } else if (st.isFile()) {
        const digest = createHash("sha256").update(readFileSync(childAbs)).digest("hex");
        rows.push({ rel, size: st.size, sha256: digest });
      }
    }
    return true;
  };
  if (!walk(dirAbs, "")) return null;
  const h = createHash("sha256");
  for (const row of rows) h.update(`${row.rel}\0${row.size}\0${row.sha256}\n`);
  return h.digest("hex");
}

function computeEntrySha256(absPath: string): { kind: "file" | "dir"; sha256: string } | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(absPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null;
  if (st.isFile()) {
    return { kind: "file", sha256: createHash("sha256").update(readFileSync(absPath)).digest("hex") };
  }
  if (st.isDirectory()) {
    const sha256 = hashDirectoryTree(absPath);
    return sha256 === null ? null : { kind: "dir", sha256 };
  }
  return null;
}

function canonicalInboxRoot(inbox: string): string {
  try {
    return resolveRealPath(inbox);
  } catch {
    return resolve(inbox);
  }
}

interface InboxFileView {
  name: string;
  size: number;
  mtime: string;
  dir: boolean;
  blocked?: {
    reason: InboxBlockerCode;
    missing: string;
    candidates?: string[];
    stale: boolean;
  };
  archived?: { state: "source_retained"; journalId: string; target: string; manifestRelPath: string };
}

export function inboxStatus(
  root: string,
  json: boolean,
  journals: readonly IngestJournal[],
): CmdResult {
  const inbox = locateInbox(root);
  if (!inbox || !existsSync(inbox)) {
    if (json) return { lines: [], data: { inbox: null, count: 0, files: [] } };
    return { lines: ["jspace: ok: no inbox to process (filehub not registered and no degraded staging dir)"] };
  }

  const realInbox = canonicalInboxRoot(inbox);
  const committedBundles = new Map<string, IngestBundleJournalV3>();
  for (const j of journals) {
    if (j.schema_version === 3 && j.status === "committed") {
      committedBundles.set(canonicalInboxRoot(j.source), j);
    }
  }

  const blockerRead = readInboxBlockers(root);
  const warnings: string[] = [];
  const recorded = new Map<string, InboxBlockerEntry>();
  if (blockerRead.state === "damaged") {
    warnings.push(`inbox blocker state is damaged: ${blockerRead.detail}`);
  } else if (blockerRead.state === "ok") {
    if (blockerRead.snapshot.inboxRoot !== realInbox && blockerRead.snapshot.inboxRoot !== resolve(inbox)) {
      warnings.push(
        `inbox blocker state belongs to another inbox (${blockerRead.snapshot.inboxRoot}); cached decisions ignored`,
      );
    } else {
      for (const e of blockerRead.snapshot.entries) recorded.set(e.name, e);
    }
  }

  const files: InboxFileView[] = [];
  for (const name of readdirSync(inbox).sort((a, b) => a.localeCompare(b))) {
    if (!isInboxPayload(inbox, name)) continue;
    const abs = join(inbox, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    const view: InboxFileView = {
      name,
      size: st.size,
      mtime: st.mtime.toISOString(),
      dir: !st.isSymbolicLink() && st.isDirectory(),
    };
    const archived = view.dir ? committedBundles.get(canonicalInboxRoot(abs)) : undefined;
    if (archived !== undefined) {
      view.archived = {
        state: "source_retained",
        journalId: archived.id,
        target: archived.target,
        manifestRelPath: archived.manifestRelPath,
      };
      files.push(view);
      continue;
    }
    const rec = recorded.get(name);
    if (rec !== undefined) {
      const digest = computeEntrySha256(abs);
      const stale = digest === null || digest.sha256 !== rec.sha256;
      view.blocked = {
        reason: rec.reason,
        missing: rec.missing,
        ...(rec.candidates !== undefined ? { candidates: rec.candidates } : {}),
        stale,
      };
    }
    files.push(view);
  }

  const blockedCount = files.filter((f) => f.blocked !== undefined && !f.blocked.stale).length;
  const staleCount = files.filter((f) => f.blocked?.stale === true).length;
  const archivedCount = files.filter((f) => f.archived !== undefined).length;
  const actionableCount = files.length - blockedCount - archivedCount;

  if (json) {
    return {
      lines: [],
      data: {
        inbox,
        count: files.length,
        actionableCount,
        blockedCount,
        staleCount,
        archivedCount,
        warnings,
        files,
      },
    };
  }

  if (files.length === 0 && warnings.length === 0) {
    return { lines: [`jspace: ok: inbox empty (${inbox})`] };
  }
  const lines = [
    `jspace: inbox ${inbox} has ${files.length} file(s) (${actionableCount} actionable, ${blockedCount} blocked, ${archivedCount} archived):`,
  ];
  for (const w of warnings) lines.push(`  WARN: ${w}`);
  for (const f of files) {
    const tag = f.dir ? "[dir] " : "";
    const suffix = f.archived
      ? ` [archived -> ${f.archived.target}]`
      : f.blocked
        ? f.blocked.stale
          ? ` [stale-block(${f.blocked.reason}): content changed, re-evaluate]`
          : ` [blocked(${f.blocked.reason}): ${f.blocked.missing}]`
        : "";
    lines.push(`  - ${tag}${f.name} (${f.size}B, ${f.mtime})${suffix}`);
  }
  return { lines };
}

export function inboxBlock(
  root: string,
  entry: string,
  reasonRaw: string,
  missingRaw: string,
  candidates: string[] | undefined,
  dryRun: boolean,
  json: boolean,
  _journals: readonly IngestJournal[],
): CmdResult {
  const issue = inboxEntryNameIssue(entry);
  if (issue !== null) fail(issue);
  if (!(INBOX_BLOCKER_CODES as readonly string[]).includes(reasonRaw)) {
    fail(`invalid blocker reason "${reasonRaw}" (expected ${INBOX_BLOCKER_CODES.join(" | ")})`);
  }
  const reason = reasonRaw as InboxBlockerCode;
  const missing = missingRaw.trim();
  if (!missing) fail("--missing must be a non-empty reason");

  const inbox = locateInbox(root);
  if (!inbox || !existsSync(inbox)) fail(`no inbox directory found for ${root}`);
  if (!isInboxPayload(inbox, entry)) fail(`entry "${entry}" is excluded from inbox payload`);

  const abs = join(inbox, entry);
  if (!existsSync(abs)) fail(`inbox entry does not exist: ${entry}`);
  const hashed = computeEntrySha256(abs);
  if (!hashed) fail(`cannot hash inbox entry (symlink or unreadable): ${entry}`);

  const realInbox = canonicalInboxRoot(inbox);
  let nextEntry!: InboxBlockerEntry;

  withWorkbenchMutationLock(root, () => {
    const read = readInboxBlockers(root);
    if (read.state === "damaged") {
      fail(`inbox blocker snapshot is damaged (${read.detail}); refusing to overwrite ${inboxBlockersPath(root)}`);
    }
    nextEntry = {
      name: entry,
      kind: hashed.kind,
      sha256: hashed.sha256,
      reason,
      missing,
      ...(candidates && candidates.length > 0 ? { candidates } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (dryRun) return;
    const existing = read.state === "ok" && read.snapshot.inboxRoot === realInbox ? read.snapshot.entries : [];
    const merged = [...existing.filter((e) => e.name !== entry), nextEntry];
    writeBytesAtomic(
      inboxBlockersPath(root),
      serializeInboxBlockers({
        schema_version: INBOX_BLOCKERS_SCHEMA_VERSION,
        inboxRoot: realInbox,
        entries: merged,
      }),
    );
  });

  if (json) return { lines: [], data: { entry: nextEntry, dryRun } };
  return {
    lines: [`jspace: ${dryRun ? "dry-run block" : "ok: blocked"} ${entry} (${reason}: ${missing})`],
  };
}

export function inboxRetry(
  root: string,
  entry: string,
  dryRun: boolean,
  json: boolean,
  _journals: readonly IngestJournal[],
): CmdResult {
  const issue = inboxEntryNameIssue(entry);
  if (issue !== null) fail(issue);

  let removed = false;
  withWorkbenchMutationLock(root, () => {
    const read = readInboxBlockers(root);
    if (read.state === "damaged") {
      fail(`inbox blocker snapshot is damaged (${read.detail}); refusing to overwrite ${inboxBlockersPath(root)}`);
    }
    if (read.state === "ok" && read.snapshot.entries.some((e) => e.name === entry)) {
      removed = true;
      if (dryRun) return;
      const nextEntries = read.snapshot.entries.filter((e) => e.name !== entry);
      writeBytesAtomic(
        inboxBlockersPath(root),
        serializeInboxBlockers({
          schema_version: INBOX_BLOCKERS_SCHEMA_VERSION,
          inboxRoot: read.snapshot.inboxRoot,
          entries: nextEntries,
        }),
      );
    }
  });

  if (json) return { lines: [], data: { entry, cleared: removed, dryRun } };
  return {
    lines: [
      removed
        ? `jspace: ${dryRun ? "dry-run retry" : "ok: cleared blocker"} for ${entry}; run "jspace add _inbox/${entry} --to <owner>"`
        : `jspace: ok: no active blocker for ${entry}`,
    ],
  };
}
