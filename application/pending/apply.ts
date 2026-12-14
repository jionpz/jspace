// application/pending/apply.ts — pending envelope applier with receipt recovery & readback verification.
import { canonicalGbrainSlug, type GbrainDeps } from "../../core/contracts/gbrain.ts";
import type { PendingWriteEnvelopeV2 } from "../../core/contracts/pending.ts";
import { withPendingMutationLockAsync } from "../lock.ts";
import { localStamp } from "../time.ts";
import { sha256Of } from "../workspace/manifest.ts";
import { readEnvelope, readEnvelopes, writeEnvelope } from "./envelope.ts";

export const MAX_RETRY = 3;
export interface ApplyResult { applied: string[]; recovered: string[]; failed: string[]; terminal: string[]; skipped: string[]; }

const isTransient = (code: string): boolean =>
  code === "lock" || code === "timeout" || code === "process_error" || code === "unknown" || code === "write_pending";

function failOrRetry(root: string, env: PendingWriteEnvelopeV2, transient: boolean, error: string, res: ApplyResult): void {
  if (transient) {
    const retryCount = env.retryCount + 1;
    if (retryCount >= MAX_RETRY) {
      writeEnvelope(root, { ...env, retryCount, status: "terminal_failed", error });
      res.terminal.push(env.id);
    } else {
      writeEnvelope(root, { ...env, retryCount, error });
      res.failed.push(env.id);
    }
    return;
  }
  writeEnvelope(root, { ...env, status: "terminal_failed", error });
  res.terminal.push(env.id);
}

async function verifyReadback(gbrain: GbrainDeps, env: PendingWriteEnvelopeV2, committedRevision: string): Promise<{ ok: true } | { ok: false; terminal: boolean; error: string }> {
  const page = await gbrain.getPage(env.slug);
  if (!page.ok) return { ok: false, terminal: page.code === "not_found" || page.code === "schema_error", error: `readback failed (${page.code}): ${page.message}` };
  if (page.page.slug !== env.slug) return { ok: false, terminal: true, error: `readback returned slug ${page.page.slug}, expected ${env.slug}` };
  if (page.page.revision !== committedRevision) return { ok: false, terminal: true, error: `readback revision ${page.page.revision} does not match committed revision ${committedRevision}` };
  if (!page.page.contentHash.trim()) return { ok: false, terminal: true, error: "readback page has empty content_hash" };
  return { ok: true };
}

async function applyOne(root: string, gbrain: GbrainDeps, id: string, res: ApplyResult): Promise<void> {
  let env: PendingWriteEnvelopeV2;
  try {
    env = readEnvelope(root, id);
  } catch {
    res.failed.push(id);
    return;
  }
  if (env.status !== "staged") { res.skipped.push(env.id); return; }
  if (sha256Of(env.content) !== env.contentHash) {
    writeEnvelope(root, { ...env, status: "terminal_failed", error: "envelope content no longer matches contentHash" });
    res.terminal.push(env.id);
    return;
  }
  // Old remember envelopes may predate canonical identity validation. Never
  // replay or retarget one: a previous attempt could already have committed.
  if (env.producer === "remember" && (env.slug !== env.slug.trim() || env.slug !== canonicalGbrainSlug(env.slug))) {
    failOrRetry(root, env, false, "non-canonical remember slug; check the original receipt and stored page before any retry", res);
    return;
  }
  const receipt = await gbrain.getWriteRequest(env.requestId);
  if (receipt.ok && receipt.receipt.state === "committed") {
    const rev = receipt.receipt.revision;
    if (!rev) { writeEnvelope(root, { ...env, status: "terminal_failed", error: "committed write receipt has no revision" }); res.terminal.push(env.id); return; }
    const v = await verifyReadback(gbrain, env, rev);
    if (v.ok) { writeEnvelope(root, { ...env, status: "applied", appliedAt: localStamp(), committedRevision: rev, error: undefined }); res.recovered.push(env.id); }
    else failOrRetry(root, env, !v.terminal, `committed receipt could not be verified: ${v.error}`, res);
    return;
  }
  if (!receipt.ok && receipt.code !== "not_found") {
    failOrRetry(root, env, isTransient(receipt.code), `receipt lookup failed (${receipt.code}): ${receipt.message}`, res);
    return;
  }
  if (env.intent === "create") {
    const ex = await gbrain.getPage(env.slug);
    if (ex.ok) { writeEnvelope(root, { ...env, status: "terminal_failed", error: `page ${env.slug} already exists` }); res.terminal.push(env.id); return; }
    if (ex.code !== "not_found") { failOrRetry(root, env, isTransient(ex.code), `create preflight failed (${ex.code}): ${ex.message}`, res); return; }
  }
  const put = await gbrain.putPage({
    slug: env.slug, content: env.content, requestId: env.requestId, contentOrigin: env.contentOrigin, sourceId: env.sourceId,
    ...(env.intent === "replace" ? { expectedRevision: env.expectedRevision } : {}),
  });
  if (!put.ok) { failOrRetry(root, env, isTransient(put.code), `put failed (${put.code}): ${put.message}`, res); return; }
  const v = await verifyReadback(gbrain, env, put.revision);
  if (!v.ok) { failOrRetry(root, env, !v.terminal, v.error, res); return; }
  writeEnvelope(root, { ...env, status: "applied", appliedAt: localStamp(), committedRevision: put.revision, error: undefined });
  res.applied.push(env.id);
}

export async function applyPending(root: string, gbrain: GbrainDeps, targetId?: string, initial?: ReturnType<typeof readEnvelopes>): Promise<ApplyResult> {
  const res: ApplyResult = { applied: [], recovered: [], failed: [], terminal: [], skipped: [] };
  if (targetId !== undefined) { await withPendingMutationLockAsync(root, () => applyOne(root, gbrain, targetId, res)); return res; }
  for (const env of (initial ?? readEnvelopes(root)).records) {
    if (env.status !== "staged") { res.skipped.push(env.id); continue; }
    await withPendingMutationLockAsync(root, () => applyOne(root, gbrain, env.id, res));
  }
  return res;
}
