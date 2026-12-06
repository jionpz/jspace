// core/contracts/inbox-blockers.ts — lightweight sha256-backed inbox blocker snapshot.
import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readEnum,
  readRequiredString,
  readVersion,
  success,
  type DecodeResult,
} from "./diagnostics.ts";
import { isAbsolutePath } from "./paths.ts";

export const INBOX_BLOCKERS_SCHEMA_VERSION = 1;
export const INBOX_BLOCKERS_STATE_REL = ".jspace/state/inbox-blockers.json";

/** Top-level resident contract files of an inbox; never payload, never blocked. */
export const INBOX_RESIDENT_FILES = ["README.md", "AGENTS.md"] as const;
/** Marks a directory (and its contents) as intentionally exempt from tidying. */
export const SKIP_INBOX_TIDY_MARKER = ".skip-inbox-tidy";

export const INBOX_BLOCKER_CODES = ["owner_ambiguous", "source_unverified"] as const;
export type InboxBlockerCode = (typeof INBOX_BLOCKER_CODES)[number];

export interface InboxBlockerEntry {
  name: string;
  kind: "file" | "dir";
  sha256: string;
  reason: InboxBlockerCode;
  missing: string;
  candidates?: string[];
  updatedAt: string;
}

export interface InboxBlockersV1 {
  schema_version: 1;
  inboxRoot: string;
  entries: InboxBlockerEntry[];
}

const CODE = "inbox_blockers.invalid";
const SHA256_RE = /^[a-f0-9]{64}$/;
const RESIDENT_SET = new Set<string>(INBOX_RESIDENT_FILES);

export function inboxEntryNameIssue(name: string): string | null {
  if (name.length === 0 || name !== name.trim() || name === "." || name === ".." || /[\\/]/.test(name)) {
    return "entry name must be a single path segment";
  }
  if (name.startsWith(".") || RESIDENT_SET.has(name)) {
    return `entry "${name}" is resident/dot structure, never inbox payload`;
  }
  return null;
}

export function decodeInboxBlockers(raw: unknown): DecodeResult<InboxBlockersV1> {
  if (!isRecord(raw)) return failure([{ code: CODE, path: "(root)", message: "must be a JSON object" }]);
  const c = new IssueCollector();
  const ver = readVersion(c, CODE, "schema_version", raw.schema_version, [INBOX_BLOCKERS_SCHEMA_VERSION]);
  if (ver === undefined) return failure(c.issues);
  checkNoUnknownFields(raw, ["schema_version", "inboxRoot", "entries"], "(root)", CODE, c);

  const inboxRoot = readRequiredString(raw, "inboxRoot", "(root)", CODE, c);
  if (inboxRoot !== undefined && !isAbsolutePath(inboxRoot)) {
    c.add(CODE, "inboxRoot", "must be an absolute path");
  }

  const entries: InboxBlockerEntry[] = [];
  if (!Array.isArray(raw.entries)) {
    c.add(CODE, "entries", "must be an array");
  } else {
    const seen = new Set<string>();
    raw.entries.forEach((item, i) => {
      const p = `entries[${i}]`;
      if (!isRecord(item)) {
        c.add(CODE, p, "must be an object");
        return;
      }
      checkNoUnknownFields(
        item,
        ["name", "kind", "sha256", "reason", "missing", "candidates", "updatedAt"],
        p,
        CODE,
        c,
      );
      const name = readRequiredString(item, "name", p, CODE, c);
      if (name !== undefined) {
        const issue = inboxEntryNameIssue(name);
        if (issue !== null) c.add(CODE, `${p}.name`, issue);
        if (seen.has(name)) c.add(CODE, `${p}.name`, `duplicate entry "${name}"`);
        seen.add(name);
      }
      const kind = readEnum(c, CODE, `${p}.kind`, item.kind, ["file", "dir"] as const);
      const sha256 = readRequiredString(item, "sha256", p, CODE, c);
      if (sha256 !== undefined && !SHA256_RE.test(sha256)) {
        c.add(CODE, `${p}.sha256`, "must be a 64-char hex sha256 digest");
      }
      const reason = readEnum(c, CODE, `${p}.reason`, item.reason, INBOX_BLOCKER_CODES);
      const missing = readRequiredString(item, "missing", p, CODE, c);
      const updatedAt = readRequiredString(item, "updatedAt", p, CODE, c);
      let candidates: string[] | undefined;
      if (item.candidates !== undefined) {
        if (!Array.isArray(item.candidates) || !item.candidates.every((v) => typeof v === "string" && v.trim().length > 0)) {
          c.add(CODE, `${p}.candidates`, "must be an array of non-empty strings");
        } else {
          candidates = item.candidates.map((v) => v.trim());
        }
      }
      if (
        c.ok &&
        name !== undefined &&
        kind !== undefined &&
        sha256 !== undefined &&
        reason !== undefined &&
        missing !== undefined &&
        updatedAt !== undefined
      ) {
        entries.push({
          name,
          kind,
          sha256,
          reason,
          missing,
          ...(candidates !== undefined ? { candidates } : {}),
          updatedAt,
        });
      }
    });
  }

  return c.ok && inboxRoot !== undefined
    ? success({
        schema_version: 1,
        inboxRoot,
        entries: entries.sort((a, b) => a.name.localeCompare(b.name)),
      })
    : failure(c.issues);
}

export function serializeInboxBlockers(snapshot: InboxBlockersV1): string {
  const ordered: InboxBlockersV1 = {
    schema_version: 1,
    inboxRoot: snapshot.inboxRoot,
    entries: [...snapshot.entries].sort((a, b) => a.name.localeCompare(b.name)),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
