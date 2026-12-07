// application/pending/envelope.ts — pending write repository. Envelopes live
// under the owning workbench at `.jspace/state/pending/<id>.APPLY.json`; a
// shared filehub is not a valid ownership boundary for deferred writes.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import {
  decodePendingEnvelope,
  ENVELOPE_EXT,
  type PendingIntent,
  type PendingWriteEnvelopeV2,
} from "../../core/contracts/pending.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import { sha256Of } from "../../core/shared/hash.ts";
import { withPendingMutationLock } from "../lock.ts";
import { localStamp } from "../time.ts";
import { readJsonRecords } from "../fs.ts";
import type { ContractIssue } from "../../core/contracts/diagnostics.ts";
import { fail } from "../../core/shared/errors.ts";

export const PENDING_STATE_DIR = join(CONFIG_DIR, "state", "pending");

export function envelopesDir(root: string): string {
  return join(root, PENDING_STATE_DIR);
}

export function envelopePath(root: string, id: string): string {
  return join(envelopesDir(root), `${id}${ENVELOPE_EXT}`);
}

export function readEnvelopes(root: string): {
  records: PendingWriteEnvelopeV2[];
  issues: ContractIssue[];
} {
  return readJsonRecords(envelopesDir(root), {
    ext: ENVELOPE_EXT,
    decode: decodePendingEnvelope,
    sort: (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  });
}

export function readEnvelope(root: string, id: string): PendingWriteEnvelopeV2 {
  if (id.trim() === "" || /[/\\]/.test(id) || id === "." || id === "..") {
    throw new Error(`no pending envelope: ${id}`);
  }
  const path = envelopePath(root, id);
  if (!existsSync(path)) throw new Error(`no pending envelope: ${id}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(`pending envelope damaged (${path}): ${(error as Error).message}`);
  }
  const decoded = decodePendingEnvelope(raw);
  if (!decoded.ok) {
    throw new Error(`pending envelope damaged (${path}): ${decoded.issues.map((i) => i.message).join("; ")}`);
  }
  if (decoded.value.id !== id) {
    throw new Error(`pending envelope damaged (${path}): id mismatch (${decoded.value.id} !== ${id})`);
  }
  return decoded.value;
}

export function writeEnvelope(root: string, env: PendingWriteEnvelopeV2): void {
  mkdirSync(envelopesDir(root), { recursive: true });
  writeBytesAtomic(envelopePath(root, env.id), JSON.stringify(env, null, 2) + "\n");
}

export interface StageEnvelopeInput {
  requestId?: string;
  producer: string;
  slug: string;
  content: string;
  intent: PendingIntent;
  contentOrigin: GbrainContentOrigin;
  expectedRevision?: string;
}

/** Stage a deferred write with a stable request identity. The id and request id
 *  intentionally match: one envelope is one retryable write intent. */
export function stageEnvelope(root: string, input: StageEnvelopeInput): PendingWriteEnvelopeV2 {
  if (input.intent === "replace" && input.expectedRevision === undefined) {
    throw new Error("pending replace requires expectedRevision");
  }
  if (input.intent === "create" && input.expectedRevision !== undefined) {
    throw new Error("pending create must not carry expectedRevision");
  }
  if (input.requestId !== undefined) {
    if (
      input.requestId.trim() === "" ||
      input.requestId !== input.requestId.trim() ||
      /[/\\]/.test(input.requestId) ||
      input.requestId === "." ||
      input.requestId === ".."
    ) {
      throw new Error(`invalid pending requestId: ${input.requestId}`);
    }
  }
  const requestId = input.requestId ?? crypto.randomUUID();
  const env: PendingWriteEnvelopeV2 = {
    schema_version: 2,
    id: requestId,
    requestId,
    intent: input.intent,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    contentHash: sha256Of(input.content),
    contentOrigin: input.contentOrigin,
    sourceId: `jspace:pending:${input.producer}:${requestId}`,
    producer: input.producer,
    slug: input.slug,
    content: input.content,
    status: "staged",
    retryCount: 0,
    createdAt: localStamp(),
  };
  writeEnvelope(root, env);
  return env;
}

export function ackEnvelope(root: string, id: string, note?: string): PendingWriteEnvelopeV2 {
  return withPendingMutationLock(root, () => {
    let env: PendingWriteEnvelopeV2;
    try {
      env = readEnvelope(root, id);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
    if (env.status === "acked") return env;
    if (env.status === "staged") {
      fail(`pending envelope ${id} is staged (retryable); run "jspace workspace pending apply" or "jspace doctor --fix" instead of ack`);
    }
    const next: PendingWriteEnvelopeV2 = {
      ...env,
      status: "acked",
      ...(note?.trim() ? { error: env.error ? `${env.error} | ack: ${note.trim()}` : `ack: ${note.trim()}` } : {}),
    };
    writeEnvelope(root, next);
    return next;
  });
}
