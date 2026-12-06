// application/registry/inbox.ts — lightweight `_inbox` inspection and sha256 blocker state.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import {
  decodeInboxBlockers, INBOX_BLOCKER_CODES, INBOX_BLOCKERS_SCHEMA_VERSION, INBOX_BLOCKERS_STATE_REL,
  INBOX_RESIDENT_FILES, inboxEntryNameIssue, serializeInboxBlockers, SKIP_INBOX_TIDY_MARKER,
  type InboxBlockerCode, type InboxBlockerEntry, type InboxBlockersV1,
} from "../../core/contracts/inbox-blockers.ts";
import type { IngestBundleJournalV3, IngestJournal } from "../../core/contracts/ingest.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { resolveFilehubRoot } from "./filehub-lookup.ts";
import { resolveRealPath } from "./helpers.ts";

const INBOX_RESIDENT = new Set<string>(INBOX_RESIDENT_FILES);
const canonicalRoot = (p: string): string => { try { return resolveRealPath(p); } catch { return resolve(p); } };
const sha256Buf = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

export function locateInbox(root: string): string | null {
  const fhRoot = resolveFilehubRoot(root);
  return fhRoot ? join(fhRoot, "_inbox") : join(dirname(root), `${basename(root)}-inbox`);
}

export const isInboxPayload = (inbox: string, name: string): boolean =>
  !name.startsWith(".") && !INBOX_RESIDENT.has(name) && !existsSync(join(inbox, name, SKIP_INBOX_TIDY_MARKER));

export function countInbox(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) { if (n >= 10000) break; if (isInboxPayload(dir, name)) n++; }
  return n;
}

export const inboxBlockersPath = (root: string): string => join(root, INBOX_BLOCKERS_STATE_REL);
export type InboxBlockersRead = { state: "missing" } | { state: "damaged"; detail: string } | { state: "ok"; snapshot: InboxBlockersV1 };

export function readInboxBlockers(root: string): InboxBlockersRead {
  const path = inboxBlockersPath(root);
  if (!existsSync(path)) return { state: "missing" };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf-8")); } catch (e) { return { state: "damaged", detail: `invalid JSON (${(e as Error).message})` }; }
  const decoded = decodeInboxBlockers(raw);
  return decoded.ok ? { state: "ok", snapshot: decoded.value } : { state: "damaged", detail: decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; ") };
}

function computeEntrySha256(absPath: string): { kind: "file" | "dir"; sha256: string } | null {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(absPath); } catch { return null; }
  if (st.isSymbolicLink()) return null;
  if (st.isFile()) return { kind: "file", sha256: sha256Buf(readFileSync(absPath)) };
  if (!st.isDirectory()) return null;
  const rows: Array<{ rel: string; size: number; sha256: string }> = [];
  const walk = (abs: string, prefix: string): boolean => {
    for (const name of readdirSync(abs).sort((a, b) => a.localeCompare(b))) {
      if (name.startsWith(".")) continue;
      const childAbs = join(abs, name), rel = prefix ? `${prefix}/${name}` : name;
      let cst: ReturnType<typeof lstatSync>;
      try { cst = lstatSync(childAbs); } catch { return false; }
      if (cst.isSymbolicLink()) return false;
      if (cst.isDirectory()) { if (!walk(childAbs, rel)) return false; }
      else if (cst.isFile()) rows.push({ rel, size: cst.size, sha256: sha256Buf(readFileSync(childAbs)) });
    }
    return true;
  };
  if (!walk(absPath, "")) return null;
  const h = createHash("sha256");
  for (const r of rows) h.update(`${r.rel}\0${r.size}\0${r.sha256}\n`);
  return { kind: "dir", sha256: h.digest("hex") };
}

interface InboxFileView {
  name: string; size: number; mtime: string; dir: boolean;
  blocked?: { reason: InboxBlockerCode; missing: string; candidates?: string[]; stale: boolean };
  archived?: { state: "source_retained"; journalId: string; target: string; manifestRelPath: string };
}

export function inboxStatus(root: string, json: boolean, journals: readonly IngestJournal[]): CmdResult {
  const inbox = locateInbox(root);
  if (!inbox || !existsSync(inbox)) {
    return json ? { lines: [], data: { inbox: null, count: 0, files: [] } } : { lines: ["jspace: ok: no inbox to process"] };
  }
  const realInbox = canonicalRoot(inbox), committedBundles = new Map<string, IngestBundleJournalV3>();
  for (const j of journals) if (j.schema_version === 3 && j.status === "committed") committedBundles.set(canonicalRoot(j.source), j);

  const br = readInboxBlockers(root), warnings: string[] = [], recorded = new Map<string, InboxBlockerEntry>();
  if (br.state === "damaged") warnings.push(`inbox blocker state is damaged: ${br.detail}`);
  else if (br.state === "ok") {
    if (br.snapshot.inboxRoot !== realInbox && br.snapshot.inboxRoot !== resolve(inbox)) {
      warnings.push(`inbox blocker state belongs to another inbox (${br.snapshot.inboxRoot}); cached decisions ignored`);
    } else for (const e of br.snapshot.entries) recorded.set(e.name, e);
  }

  const files: InboxFileView[] = [];
  for (const name of readdirSync(inbox).sort((a, b) => a.localeCompare(b))) {
    if (!isInboxPayload(inbox, name)) continue;
    const abs = join(inbox, name);
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(abs); } catch { continue; }
    const view: InboxFileView = { name, size: st.size, mtime: st.mtime.toISOString(), dir: !st.isSymbolicLink() && st.isDirectory() };
    const archived = view.dir ? committedBundles.get(canonicalRoot(abs)) : undefined;
    if (archived) { view.archived = { state: "source_retained", journalId: archived.id, target: archived.target, manifestRelPath: archived.manifestRelPath }; files.push(view); continue; }
    const rec = recorded.get(name);
    if (rec) {
      const d = computeEntrySha256(abs);
      view.blocked = { reason: rec.reason, missing: rec.missing, ...(rec.candidates ? { candidates: rec.candidates } : {}), stale: !d || d.sha256 !== rec.sha256 };
    }
    files.push(view);
  }

  const blockedCount = files.filter((f) => f.blocked && !f.blocked.stale).length;
  const staleCount = files.filter((f) => f.blocked?.stale).length;
  const archivedCount = files.filter((f) => f.archived).length;
  const actionableCount = files.length - blockedCount - archivedCount;
  if (json) return { lines: [], data: { inbox, count: files.length, actionableCount, blockedCount, staleCount, archivedCount, warnings, files } };
  if (!files.length && !warnings.length) return { lines: [`jspace: ok: inbox empty (${inbox})`] };
  return {
    lines: [
      `jspace: inbox ${inbox} has ${files.length} file(s) (${actionableCount} actionable, ${blockedCount} blocked, ${archivedCount} archived):`,
      ...warnings.map((w) => `  WARN: ${w}`),
      ...files.map((f) => `  - ${f.dir ? "[dir] " : ""}${f.name} (${f.size}B, ${f.mtime})${
        f.archived ? ` [archived -> ${f.archived.target}]`
          : f.blocked ? (f.blocked.stale ? ` [stale-block(${f.blocked.reason}): content changed]` : ` [blocked(${f.blocked.reason}): ${f.blocked.missing}]`) : ""
      }`),
    ],
  };
}

export function inboxBlock(
  root: string, entry: string, reasonRaw: string, missingRaw: string, candidates: string[] | undefined,
  dryRun: boolean, json: boolean, _journals: readonly IngestJournal[],
): CmdResult {
  const issue = inboxEntryNameIssue(entry);
  if (issue) fail(issue);
  if (!(INBOX_BLOCKER_CODES as readonly string[]).includes(reasonRaw)) fail(`invalid blocker reason "${reasonRaw}" (expected ${INBOX_BLOCKER_CODES.join(" | ")})`);
  const reason = reasonRaw as InboxBlockerCode, missing = missingRaw.trim();
  if (!missing) fail("--missing must be a non-empty reason");
  const inbox = locateInbox(root);
  if (!inbox || !existsSync(inbox)) fail(`no inbox directory found for ${root}`);
  if (!isInboxPayload(inbox, entry)) fail(`entry "${entry}" is excluded from inbox payload`);
  const abs = join(inbox, entry);
  if (!existsSync(abs)) fail(`inbox entry does not exist: ${entry}`);
  const hashed = computeEntrySha256(abs);
  if (!hashed) fail(`cannot hash inbox entry (symlink or unreadable): ${entry}`);

  const realInbox = canonicalRoot(inbox);
  let nextEntry!: InboxBlockerEntry;
  withWorkbenchMutationLock(root, () => {
    const read = readInboxBlockers(root);
    if (read.state === "damaged") fail(`inbox blocker snapshot is damaged (${read.detail}); refusing to overwrite ${inboxBlockersPath(root)}`);
    nextEntry = { name: entry, kind: hashed.kind, sha256: hashed.sha256, reason, missing, ...(candidates?.length ? { candidates } : {}), updatedAt: new Date().toISOString() };
    if (dryRun) return;
    const existing = read.state === "ok" && read.snapshot.inboxRoot === realInbox ? read.snapshot.entries : [];
    writeBytesAtomic(inboxBlockersPath(root), serializeInboxBlockers({ schema_version: INBOX_BLOCKERS_SCHEMA_VERSION, inboxRoot: realInbox, entries: [...existing.filter((e) => e.name !== entry), nextEntry] }));
  });
  return json ? { lines: [], data: { entry: nextEntry, dryRun } } : { lines: [`jspace: ${dryRun ? "dry-run block" : "ok: blocked"} ${entry} (${reason}: ${missing})`] };
}

export function inboxRetry(root: string, entry: string, dryRun: boolean, json: boolean, _journals: readonly IngestJournal[]): CmdResult {
  const issue = inboxEntryNameIssue(entry);
  if (issue) fail(issue);
  let removed = false;
  withWorkbenchMutationLock(root, () => {
    const read = readInboxBlockers(root);
    if (read.state === "damaged") fail(`inbox blocker snapshot is damaged (${read.detail}); refusing to overwrite ${inboxBlockersPath(root)}`);
    if (read.state === "ok" && read.snapshot.entries.some((e) => e.name === entry)) {
      removed = true;
      if (!dryRun) {
        writeBytesAtomic(inboxBlockersPath(root), serializeInboxBlockers({ schema_version: INBOX_BLOCKERS_SCHEMA_VERSION, inboxRoot: read.snapshot.inboxRoot, entries: read.snapshot.entries.filter((e) => e.name !== entry) }));
      }
    }
  });
  return json
    ? { lines: [], data: { entry, cleared: removed, dryRun } }
    : { lines: [removed ? `jspace: ${dryRun ? "dry-run retry" : "ok: cleared blocker"} for ${entry}; run "jspace add _inbox/${entry} --to <owner>"` : `jspace: ok: no active blocker for ${entry}`] };
}
