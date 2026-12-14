import { parseJsonWithoutDuplicateKeys } from "../../core/shared/strict-json.ts";
import { spawnProcess, type SpawnOpts, type SpawnResult } from "../process/spawn.ts";
import type {
  GbrainDeps, GbrainBacklinksResult, GbrainErrorCode, GbrainFailure,
  GbrainLearnedQuestion, GbrainLearnedResult, GbrainListCursor, GbrainListResult, GbrainListRow,
  GbrainMorningNote, GbrainPageResult, GbrainPutResult, GbrainWriteRequestResult,
} from "../../core/contracts/gbrain.ts";

export type { GbrainDeps };
export type GbrainRun = (argv: string[], opts: SpawnOpts) => Promise<SpawnResult>;
export const GBRAIN_TIMEOUT_MS = 30_000;

export function resolveGbrainCliBin(envBin: string | undefined = process.env.GBRAIN_BIN): string {
  const trimmed = envBin?.trim();
  return trimmed ? trimmed : "gbrain";
}

const failure = (code: GbrainErrorCode, message: string, rawCode?: string): GbrainFailure =>
  ({ ok: false, code, message, ...(rawCode !== undefined ? { rawCode } : {}) });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (obj: Record<string, unknown>, key: string): string | undefined => typeof obj[key] === "string" ? obj[key] as string : undefined;
const num = (obj: Record<string, unknown>, key: string): number | undefined => typeof obj[key] === "number" && Number.isFinite(obj[key]) ? obj[key] as number : undefined;

function parseJson(text: string): unknown | undefined {
  const t = text.trim();
  if (!t) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

function rawErrorStatus(stdout: string, stderr: string): { rawCode?: string; message: string } {
  for (const text of [stdout, stderr]) {
    const p = parseJson(text);
    if (!isRecord(p)) continue;
    const rawCode = str(p, "code") ?? str(p, "error_code");
    const message = str(p, "message") ?? str(p, "error");
    if (rawCode !== undefined || message !== undefined) return { ...(rawCode !== undefined ? { rawCode } : {}), message: message ?? rawCode ?? "gbrain call failed" };
  }
  const line = `${stderr}\n${stdout}`.split("\n").map((s) => s.trim()).find((s) => s !== "");
  return { message: line?.slice(0, 500) ?? "gbrain call failed" };
}

function normalizeError(stdout: string, stderr: string): GbrainFailure {
  const { rawCode, message } = rawErrorStatus(stdout, stderr), key = (rawCode ?? message).toLowerCase();
  if (key.includes("page_not_found") || key === "not_found") return failure("not_found", message, rawCode);
  if (key.includes("revision_required")) return failure("revision_required", message, rawCode);
  if (key.includes("revision_conflict")) return failure("revision_conflict", message, rawCode);
  if (key.includes("idempotency_conflict")) return failure("idempotency_conflict", message, rawCode);
  if (key.includes("migrations_pending") || key.includes("schema_behind")) return failure("migrations_pending", `${message} (fix: run "gbrain apply-migrations --yes")`, rawCode);
  if (key.includes("write_pending") || key.includes("refresh_barrier_expired")) return failure("write_pending", message, rawCode);
  if (key.includes("lock")) return failure("lock", message, rawCode);
  if (key.includes("timeout") || key.includes("timed out")) return failure("timeout", message, rawCode);
  return failure("process_error", message, rawCode);
}

interface GbrainOptions {
  strictGetPage?: boolean;
  /** Require exact read identity for writeback, without the startup lifecycle policy. */
  requirePageIdentity?: boolean;
}

function parsePage(raw: unknown, expectedSlug: string, { strictGetPage: strict, requirePageIdentity }: GbrainOptions): GbrainPageResult {
  const c = isRecord(raw) && isRecord(raw.page) ? raw.page : raw;
  if (!isRecord(c)) return failure("schema_error", "get_page returned a non-object payload");
  if (requirePageIdentity && (c.slug !== expectedSlug ||
      (isRecord(raw) && "page" in raw && (!isRecord(raw.page) || Object.hasOwn(raw, "slug"))))) {
    return failure("schema_error", "get_page lacks an unambiguous matching slug");
  }
  const project = strict ? /^project\/([^/]+)\/state$/.exec(expectedSlug)?.[1] : undefined;
  if (strict && ((isRecord(raw) && "page" in raw && (!isRecord(raw.page) ||
      ["slug", "tags", "project", "status", "type"].some((key) => Object.hasOwn(raw, key)))) ||
      c.slug !== expectedSlug || (Object.hasOwn(c, "project") && c.project !== project) ||
      (Object.hasOwn(c, "status") && c.status !== "active") ||
      (Object.hasOwn(c, "type") && (typeof c.type !== "string" || !["project-state", "project", "note"].includes(c.type))) ||
      !Array.isArray(c.tags) || c.tags.length > 256 ||
      c.tags.some((t) => typeof t !== "string" || !t.trim() || t.length > 256 || t.trim() !== t))) {
    return failure("schema_error", "get_page lacks exact startup identity or lifecycle tags");
  }
  const revision = str(c, "revision"), contentHash = str(c, "content_hash") ?? str(c, "contentHash"), content = str(c, "content");
  if (content === undefined && (c.outline !== undefined || c.window !== undefined)) {
    return failure("schema_error", "get_page returned outline/window for a large page (page exceeds inline threshold); use a windowed read or reduce page size");
  }
  if (revision === undefined || contentHash === undefined || content === undefined) {
    return failure("schema_error", "get_page payload lacks revision, content_hash, or content");
  }
  const updatedAt = str(c, "updated_at_iso") ?? str(c, "updated_at") ?? str(c, "updatedAt");
  const trustTier = str(c, "trust_tier") ?? str(c, "trustTier");
  const type = str(c, "type"), title = str(c, "title"), origin = str(c, "origin");
  return {
    ok: true,
    page: {
      slug: str(c, "slug") ?? expectedSlug, revision, contentHash, content,
      tags: Array.isArray(c.tags) ? c.tags.filter((t): t is string => typeof t === "string") : [],
      ...(type !== undefined ? { type } : {}), ...(title !== undefined ? { title } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}), ...(origin !== undefined ? { origin } : {}), ...(trustTier !== undefined ? { trustTier } : {}),
    },
  };
}

function parseListRows(raw: unknown): GbrainListRow[] | null {
  const rows = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.rows) ? raw.rows : isRecord(raw) && Array.isArray(raw.pages) ? raw.pages : null;
  if (rows === null) return null;
  const out: GbrainListRow[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return null;
    const slug = str(row, "slug"), updatedAt = str(row, "updated_at_iso") ?? str(row, "updated_at"), sourceId = str(row, "source_id");
    if (slug === undefined || updatedAt === undefined) return null;
    out.push({ slug, type: str(row, "type") ?? "", title: str(row, "title") ?? "", updatedAt, ...(sourceId !== undefined ? { sourceId } : {}) });
  }
  return out;
}

// Absence is valid. An invalid or ambiguous identity on a committed write must
// reach readback as a mismatch, not disappear or trigger another put. No valid slug is empty.
function receiptSlug(raw: unknown, receipt: Record<string, unknown>, ambiguous = false): string | undefined {
  if (ambiguous) return "";
  let slug: string | undefined;
  const sources = isRecord(raw) && raw !== receipt ? [raw, receipt] : [receipt];
  for (const source of sources) {
    const request = source.write_request;
    for (const part of [source, source.outcome, request, isRecord(request) ? request.outcome : undefined]) {
      if (!isRecord(part) || part.slug === undefined) continue;
      if (typeof part.slug !== "string" || (slug !== undefined && part.slug !== slug)) return "";
      slug = part.slug;
    }
  }
  return slug;
}

function parsePut(raw: unknown, requestId: string, options: GbrainOptions, ambiguous?: boolean): GbrainPutResult {
  const c = isRecord(raw) && isRecord(raw.result) ? raw.result : raw;
  if (!isRecord(c)) return failure("schema_error", "put_page returned a non-object payload");
  const revision = str(c, "revision"), state = str(c, "state"), id = str(c, "request_id") ?? str(c, "requestId") ?? requestId;
  if (ambiguous && state !== "committed") return failure("schema_error", "put_page returned an ambiguous write state");
  if (state === "pending") return failure("write_pending", `put_page is pending (request_id=${id}); poll get_write_request before retrying`);
  if (revision === undefined || state === undefined) return failure("schema_error", "put_page payload lacks revision or state");
  const operation = str(c, "operation"), outcome = str(c, "outcome");
  const slug = options.requirePageIdentity ? receiptSlug(raw, c, ambiguous) : undefined;
  return {
    ok: true, requestId: id, state, revision, ...(slug !== undefined ? { slug } : {}),
    ...(operation !== undefined ? { operation } : {}), ...(outcome !== undefined ? { outcome } : {}),
  };
}

function parseBacklinks(raw: unknown): GbrainBacklinksResult {
  const c = isRecord(raw) && isRecord(raw.result) ? raw.result : raw;
  if (!isRecord(c) || !Array.isArray(c.rows)) return failure("schema_error", "get_backlinks payload lacks rows");
  const rows: { slug: string; title?: string }[] = [];
  for (const row of c.rows) {
    if (!isRecord(row) || typeof row.slug !== "string") return failure("schema_error", "get_backlinks contains an invalid row");
    rows.push({ slug: row.slug, ...(typeof row.title === "string" ? { title: row.title } : {}) });
  }
  const cov = isRecord(c.coverage) ? c.coverage : null;
  const covState = cov && typeof cov.state === "string" ? cov.state : "unknown";
  const coverage = cov ? { state: covState, degraded: typeof cov.degraded === "boolean" ? cov.degraded : covState !== "complete" } : { state: "unknown", degraded: true };
  return { ok: true, rows, total: num(c, "total") ?? rows.length, truncated: c.truncated === true, ...(typeof c.cursor === "string" ? { cursor: c.cursor } : {}), coverage };
}

const LEARNED_STATES = new Set(["pending", "kept", "undone", "answered", "expired"]);
const LEARNED_KINDS = new Set(["conflict_found", "duplicate_to_confirm", "promise_found", "fact_added", "page_filled", "you_wrote"]);
const LEARNED_REFERENCE_IDS = ["proposal_id", "fact_id", "loop_id", "version_id"] as const;
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const nativeId = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]*$/.test(value);

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isLearnedReference(ref: unknown): ref is Record<string, unknown> {
  return isRecord(ref) && nonEmptyString(ref.source_id) &&
    (ref.slug === undefined || nonEmptyString(ref.slug)) &&
    LEARNED_REFERENCE_IDS.every((key) => ref[key] === undefined || nativeId(ref[key])) &&
    (ref.slug !== undefined || LEARNED_REFERENCE_IDS.some((key) => ref[key] !== undefined));
}

function parseLearned(raw: unknown, sourceId: string, limit: number): GbrainLearnedResult {
  if (!isRecord(raw) || !Array.isArray(raw.items) || raw.count !== raw.items.length || raw.items.length > limit ||
      !isRecord(raw.window) || raw.window.default !== true || !validTimestamp(raw.window.since)) {
    return failure("schema_error", "gbrain learned returned an invalid Morning Note");
  }
  const backlog = raw.conflict_backlog;
  if (backlog !== null && (!isRecord(backlog) || typeof backlog.count !== "number" || !Number.isSafeInteger(backlog.count) || backlog.count < 1)) {
    return failure("schema_error", "gbrain learned returned an invalid conflict backlog");
  }
  const questions: GbrainLearnedQuestion[] = [];
  const seen = new Set<string>();
  let partial = raw.items.length === limit || backlog !== null;
  for (const item of raw.items) {
    if (!isRecord(item) || typeof item.kind !== "string" || !LEARNED_KINDS.has(item.kind) ||
        typeof item.state !== "string" || !LEARNED_STATES.has(item.state)) {
      return failure("schema_error", "gbrain learned returned an invalid item");
    }
    const { id, kind, created_at: createdAt, text, source_id: itemSource } = item;
    if (!nativeId(id) || seen.has(id) || !nonEmptyString(itemSource) ||
        !validTimestamp(createdAt) || !nonEmptyString(text) || !Array.isArray(item.evidence) || !item.evidence.length ||
        !item.evidence.every(isLearnedReference)) {
      return failure("schema_error", "gbrain learned returned an invalid item");
    }
    seen.add(id);
    if (item.state !== "pending" || (kind !== "conflict_found" && kind !== "duplicate_to_confirm")) continue;
    // GBrain's trusted local duplicate preview can include members from another source.
    if (itemSource !== sourceId || item.evidence.some((ref) => ref.source_id !== sourceId)) {
      partial = true;
      continue;
    }
    const evidence = item.evidence.map((ref) => {
      const slug = str(ref, "slug"), proposalId = str(ref, "proposal_id"), factId = str(ref, "fact_id");
      return {
        ...(slug !== undefined ? { slug } : {}), ...(proposalId !== undefined ? { proposalId } : {}),
        ...(factId !== undefined ? { factId } : {}),
      };
    });
    questions.push({ id, kind, createdAt, text, evidence });
  }
  return { ok: true, since: raw.window.since, coverage: partial ? "partial" : "complete", questions };
}

export function realGbrain(run: GbrainRun = spawnProcess, timeoutMs: number = GBRAIN_TIMEOUT_MS, bin: string = resolveGbrainCliBin(),
  options: GbrainOptions = {},
): GbrainDeps & GbrainMorningNote {
  const base: SpawnOpts = { cwd: process.cwd(), platform: process.platform, timeoutMs };
  async function call(method: string, args: Record<string, unknown>, callTimeoutMs?: number, sourceId?: string): Promise<{ ok: true; value: unknown; ambiguousReceipt?: true } | GbrainFailure> {
    const effectiveTimeoutMs = callTimeoutMs ?? timeoutMs;
    const sourceArgs = sourceId === undefined ? [] : ["--source", sourceId];
    const r = await run([bin, "call", ...sourceArgs, method, JSON.stringify(args)], { ...base, timeoutMs: effectiveTimeoutMs });
    if (r.timedOut) return failure("timeout", `gbrain ${method} timed out after ${effectiveTimeoutMs}ms`);
    if (r.exit !== 0) return normalizeError(r.stdout, r.stderr);
    const checkReceipt = options.requirePageIdentity && (method === "put_page" || method === "get_write_request");
    if (checkReceipt || (method === "get_page" && (options.strictGetPage || options.requirePageIdentity))) {
      try { return { ok: true, value: parseJsonWithoutDuplicateKeys(r.stdout) }; }
      catch {
        const value = checkReceipt ? parseJson(r.stdout) : undefined;
        if (value !== undefined) return { ok: true, value, ambiguousReceipt: true };
        return failure("schema_error", `gbrain ${method} returned invalid or ambiguous JSON`);
      }
    }
    const parsed = parseJson(r.stdout);
    return parsed === undefined ? failure("schema_error", `gbrain ${method} returned non-JSON stdout`) : { ok: true, value: parsed };
  }

  return {
    async previewLearned(sourceId, limit) {
      const r = await call("learned", { limit, dry_run: true }, undefined, sourceId);
      return r.ok ? parseLearned(r.value, sourceId, limit) : r;
    },
    async getPage(slug, opts = {}) {
      const r = await call("get_page", { slug, include_content: true }, opts.timeoutMs);
      return r.ok ? parsePage(r.value, slug, options) : r;
    },
    async listPages(opts = {}) {
      const limit = opts.limit ?? 100, sort = opts.sort ?? "updated_asc";
      if (opts.cursor !== undefined && sort === "updated_desc") return failure("schema_error", "list_pages: cursor is only valid with updated_asc");
      if (opts.offset !== undefined && sort === "updated_asc") return failure("schema_error", "list_pages: offset is only valid with updated_desc");
      const r = await call("list_pages", {
        limit, sort, ...(opts.type !== undefined ? { type: opts.type } : {}), ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
        ...(opts.cursor !== undefined ? { updated_after: opts.cursor.updatedAfter, updated_after_slug: opts.cursor.updatedAfterSlug } : {}),
        ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      }, opts.timeoutMs);
      if (!r.ok) return r;
      const coverage = isRecord(r.value) && isRecord(r.value.coverage) ? r.value.coverage : null;
      if (coverage && (coverage.degraded === true || (typeof coverage.state === "string" && coverage.state !== "complete"))) {
        return failure("schema_error", "list_pages returned incomplete coverage");
      }
      const rows = parseListRows(r.value);
      if (rows === null) return failure("schema_error", "list_pages returned an invalid row set");
      if (isRecord(r.value) && r.value.truncated === true && rows.length < limit) {
        return failure("schema_error", "list_pages was truncated without a usable continuation");
      }
      const filled = rows.length >= limit;
      if (sort === "updated_desc") {
        const nextOffset = filled ? (opts.offset ?? 0) + rows.length : undefined;
        return { ok: true, rows, ...(nextOffset !== undefined ? { nextOffset } : {}) } satisfies GbrainListResult;
      }
      const last = rows.at(-1);
      const nextCursor: GbrainListCursor | undefined = filled && last ? { updatedAfter: last.updatedAt, updatedAfterSlug: last.slug } : undefined;
      return { ok: true, rows, ...(nextCursor !== undefined ? { nextCursor } : {}) } satisfies GbrainListResult;
    },
    async putPage(input) {
      const r = await call("put_page", {
        slug: input.slug, content: input.content, request_id: input.requestId, content_origin: input.contentOrigin,
        ...(input.expectedRevision !== undefined ? { expected_revision: input.expectedRevision } : {}),
      });
      return r.ok ? parsePut(r.value, input.requestId, options, r.ambiguousReceipt) : r;
    },
    async getWriteRequest(requestId) {
      const r = await call("get_write_request", { request_id: requestId });
      if (!r.ok) return r;
      const c = isRecord(r.value) && isRecord(r.value.request) ? r.value.request : r.value;
      if (!isRecord(c)) return failure("schema_error", "get_write_request returned an invalid receipt");
      const receiptRequestId = str(c, "request_id") ?? str(c, "requestId"), state = str(c, "state");
      if (r.ambiguousReceipt && state !== "committed") return failure("schema_error", "get_write_request returned an ambiguous write state");
      if (receiptRequestId === undefined || state === undefined) return failure("schema_error", "get_write_request receipt lacks request_id or state");
      const rev = str(c, "revision"), op = str(c, "operation"), out = str(c, "outcome");
      const slug = options.requirePageIdentity ? receiptSlug(r.value, c, r.ambiguousReceipt) : str(c, "slug");
      return {
        ok: true,
        receipt: {
          requestId: receiptRequestId, state,
          ...(rev !== undefined ? { revision: rev } : {}), ...(op !== undefined ? { operation: op } : {}),
          ...(out !== undefined ? { outcome: out } : {}), ...(slug !== undefined ? { slug } : {}),
        },
      } satisfies GbrainWriteRequestResult;
    },
    async getBacklinks(slug, opts = {}) {
      const r = await call("get_backlinks", { slug, group: "page", limit: opts.limit ?? 100, ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}) });
      return r.ok ? parseBacklinks(r.value) : r;
    },
  };
}
