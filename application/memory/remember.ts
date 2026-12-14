// application/memory/remember.ts — mechanized gbrain writeback via `jspace remember`.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { canonicalGbrainSlug } from "../../core/contracts/gbrain.ts";
import { isId } from "../../core/contracts/ids.ts";
import type { GbrainContentOrigin, GbrainDeps, GbrainErrorCode, GbrainPage, GbrainPageResult, GbrainPutInput, GbrainWriteReceipt } from "../../core/contracts/gbrain.ts";
import { provenanceTags, sanitizeTaskLeaf, uniqueTags } from "../../core/contracts/memory.ts";
import { CONTENT_ORIGINS } from "../../core/contracts/pending.ts";
import { findFrontmatterRange, parseMarkdown, serializeFrontmatter, stripFrontmatter, type ParsedMarkdown } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withPendingMutationLock } from "../lock.ts";
import { stageEnvelope } from "../pending/envelope.ts";
import { matchProjectFromCwd } from "../registry/project-cwd.ts";
import { localDate } from "../time.ts";

export const REMEMBER_KINDS = ["state", "decision", "lesson", "record", "knowledge", "profile"] as const;
export type RememberKind = (typeof REMEMBER_KINDS)[number];
export const EPISTEMIC_STATUSES = ["verified", "decision", "recommendation", "assumption", "hypothesis"] as const;
export type EpistemicStatus = (typeof EPISTEMIC_STATUSES)[number];
export const REMEMBER_STATE_HEADINGS = ["## 这个项目是什么·解决什么", "## 现在到哪了", "## 下一步", "## 执行层"] as const;

export interface RememberArgs {
  kind: RememberKind;
  project?: string;
  slug?: string;
  task?: string;
  body: string;
  supersedes?: string;
  epistemic?: EpistemicStatus;
  rationale?: string;
  evidence?: string;
  constraints?: string;
  alternatives?: string;
  reevaluate?: string;
  sourceHarness?: string;
  embedSkip?: boolean;
  allowReplace?: boolean;
  expectedRevision?: string;
  cron?: boolean;
  origin: GbrainContentOrigin;
  json?: boolean;
}
export interface RememberDeps { gbrain?: GbrainDeps; cwd?: string; nowDate?: string; sleepMs?: (ms: number) => Promise<void>; }

const TRANSIENT_CODES = new Set<GbrainErrorCode>(["lock", "timeout", "process_error", "unknown", "write_pending"]);
const RETRY_DELAYS_MS = [150, 350, 750] as const;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function resolveBodyInput(raw: string, cwd: string): string {
  const t = raw.trim();
  if (!t.startsWith("@")) return raw;
  const ref = t.slice(1).trim();
  if (!ref) fail("--body @<file> requires a file path");
  const abs = isAbsolute(ref) ? ref : resolve(cwd, ref);
  if (!existsSync(abs)) fail(`body file not found: ${ref}`);
  return readFileSync(abs, "utf-8");
}

function sanitizeLeaf(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "note";
  return line.replace(/^#+\s*/, "").trim().replace(/[\s_]+/g, "-").replace(/[^a-zA-Z0-9\-\u4e00-\u9fff]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase()).slice(0, 48) || "entry";
}

export function taskCheckpointLeaf(taskId: string): string {
  const leaf = sanitizeTaskLeaf(taskId);
  if (!leaf) fail(`invalid --task id: ${taskId}`);
  return leaf;
}

// A legacy spelling and its canonical form can name two distinct pages.
// Only generated destinations may be normalized without the caller's consent.
export function writeSlugError(flag: "--slug" | "--supersedes", slug: string): string | null {
  const canonical = canonicalGbrainSlug(slug.trim());
  if (!canonical) return `${flag} requires a non-empty slug`;
  if (slug === canonical) return null;
  const guidance = flag === "--slug"
    ? `verify that ${JSON.stringify(canonical)} is the intended page; it may be a different identity`
    : "inspect the legacy page; changing its spelling may target a different page";
  return `${flag} must use lowercase Unicode NFC without surrounding whitespace; ${guidance}`;
}

function resolveSlugAndTags(
  kind: RememberKind,
  projectId: string | undefined,
  explicitSlug: string | undefined,
  taskId: string | undefined,
  bodyText: string,
  dateStr: string,
) {
  const leaf = sanitizeLeaf(bodyText), exp = explicitSlug;
  const taskLeaf = taskId?.trim() ? taskCheckpointLeaf(taskId) : undefined;
  switch (kind) {
    case "state": {
      if (!projectId) fail("remember state requires --project <id> (or run inside a bound project directory)");
      if (taskLeaf) {
        const slug = exp || `records/project/${projectId}/${taskLeaf}`;
        if (!/^records\/project\/[^/]+\/[^/]+$/.test(slug)) fail(`task checkpoint slug must match records/project/<id>/<leaf>: ${slug}`);
        return { slug, routingTag: "knowledge", pageType: "record", frontmatterProject: projectId, mutable: true };
      }
      const slug = exp || `project/${projectId}/state`;
      if (!/^project\/[^/]+\/state$/.test(slug)) fail(`state slug must match project/<id>/state: ${slug}`);
      return { slug, routingTag: "project", pageType: "project-state", frontmatterProject: projectId, mutable: true };
    }
    case "decision": {
      if (!projectId && !exp) fail("remember decision requires --project <id> or explicit --slug");
      const slug = exp || `project/${projectId}/decisions/${dateStr}-${leaf}`;
      if (!/^project\/[^/]+\/decisions\/[^/]+$/.test(slug)) fail(`decision slug must match project/<id>/decisions/<leaf>: ${slug}`);
      return { slug, routingTag: "knowledge", pageType: "decision", frontmatterProject: projectId ?? slug.split("/")[1]!, mutable: false };
    }
    case "lesson": {
      const slug = exp || (projectId ? `project/${projectId}/lessons/${dateStr}-${leaf}` : `knowledge/lessons/${dateStr}-${leaf}`);
      const isProj = /^project\/[^/]+\/lessons\/[^/]+$/.test(slug), isKnow = /^knowledge\/[^/]+\/[^/]+$/.test(slug);
      if (!isProj && !isKnow) fail(`lesson slug must match project/<id>/lessons/<leaf> or knowledge/<domain>/<leaf>: ${slug}`);
      const owner = isProj ? slug.split("/")[1] : undefined;
      return { slug, routingTag: "knowledge", pageType: "lesson", ...(projectId ?? owner ? { frontmatterProject: projectId ?? owner } : {}), mutable: false };
    }
    case "record": {
      if (!projectId && !exp) fail("remember record requires --project <id> or explicit --slug");
      const defaultLeaf = taskLeaf ?? `${dateStr}-${leaf}`;
      const slug = exp || `records/project/${projectId}/${defaultLeaf}`;
      if (!/^records\/project\/[^/]+\/[^/]+$/.test(slug)) fail(`record slug must match records/project/<id>/<leaf>: ${slug}`);
      return { slug, routingTag: "knowledge", pageType: "record", frontmatterProject: projectId ?? slug.split("/")[2]!, mutable: Boolean(taskLeaf) };
    }
    case "knowledge": {
      const slug = exp || `knowledge/${projectId || "general"}/${dateStr}-${leaf}`;
      if (!/^knowledge\/[^/]+\/[^/]+$/.test(slug)) fail(`knowledge slug must match knowledge/<domain>/<leaf>: ${slug}`);
      return { slug, routingTag: "knowledge", pageType: "knowledge", ...(projectId ? { frontmatterProject: projectId } : {}), mutable: false };
    }
    case "profile": {
      const slug = exp || `profile/${leaf}`;
      if (!/^profile\/[^/]+$/.test(slug)) fail(`profile slug must match profile/<leaf>: ${slug}`);
      return { slug, routingTag: "profile", pageType: "profile", frontmatterProject: projectId || "workbench", mutable: false };
    }
  }
}

function appendStructuredSections(body: string, args: RememberArgs): string {
  const additions: string[] = [];
  const entries: Array<[string, string | undefined]> = [
    ["Rationale", args.rationale],
    ["Evidence", args.evidence],
    ["Constraints", args.constraints],
    ["Alternatives", args.alternatives],
    ["Re-evaluate When", args.reevaluate],
  ];
  for (const [heading, value] of entries) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    if (new RegExp(`^##\\s+${heading}\\b`, "im").test(body)) continue;
    additions.push(`## ${heading}\n${trimmed}`);
  }
  if (!additions.length) return body;
  return `${body.trimEnd()}\n\n${additions.join("\n\n")}`;
}

async function preReadWithRetry(
  gbrain: GbrainDeps,
  slug: string,
  sleepMs: (ms: number) => Promise<void>,
): Promise<GbrainPageResult> {
  let res = await gbrain.getPage(slug);
  for (let i = 0; i < RETRY_DELAYS_MS.length && !res.ok && TRANSIENT_CODES.has(res.code); i++) {
    await sleepMs(RETRY_DELAYS_MS[i]!);
    res = await gbrain.getPage(slug);
  }
  return res;
}

function backendOrigin(value: string | undefined): GbrainContentOrigin | undefined {
  return CONTENT_ORIGINS.find((origin) => value === origin || value === `cli:put_page:${origin}`);
}

function priorContentOrigin(page: GbrainPage, parsed: ParsedMarkdown): GbrainContentOrigin | undefined {
  // parseMarkdown collapses duplicate scalar keys and stores lists separately.
  // A tag-only edit must not choose between competing declarations.
  const range = findFrontmatterRange(page.content);
  const header = range ? page.content.slice(range.openLen, range.closeLineStart) : "";
  const declared = parsed.fields.content_origin;
  const count = header.match(/^(?:content_origin|'content_origin'|"content_origin")[ \t]*:/gm)?.length ?? 0;
  if (count !== (declared === undefined ? 0 : 1)) return undefined;
  const api = backendOrigin(page.origin);
  if (page.origin !== undefined && !api) return undefined;
  if (declared === undefined) return api;
  return CONTENT_ORIGINS.find((origin) => declared === origin && (!api || api === origin));
}

function addSupersededTag(rawContent: string, parsed: ParsedMarkdown): string {
  const nextTags = uniqueTags([
    ...parsed.tags.filter((t) => !t.startsWith("status:")),
    "status:superseded",
  ]);
  const fm = serializeFrontmatter(
    parsed.hasFrontmatter ? parsed.fields : {},
    { ...parsed.lists, tags: nextTags },
  );
  return fm + stripFrontmatter(rawContent);
}

async function markSuperseded(gbrain: GbrainDeps, input: GbrainPutInput): Promise<{ revision: string } | { reason: string }> {
  const receipt = await gbrain.putPage(input);
  if (!receipt.ok) return { reason: `${receipt.code}: ${receipt.message}` };
  if (receipt.state !== "committed" || receipt.requestId !== input.requestId ||
      ("slug" in receipt && receipt.slug !== undefined && receipt.slug !== input.slug) ||
      !receipt.revision?.trim() || receipt.revision === input.expectedRevision) {
    return { reason: "superseded tag receipt mismatch" };
  }
  const old = await gbrain.getPage(input.slug);
  if (!old.ok) return { reason: `superseded tag readback failed [${old.code}]` };
  const { page } = old;
  const parsed = parseMarkdown(page.content);
  const statuses = uniqueTags([...page.tags, ...parsed.tags]).filter((tag) => tag.startsWith("status:"));
  const mismatches: string[] = [];
  if (page.slug !== input.slug || page.revision !== receipt.revision) mismatches.push("slug or revision");
  if (stripFrontmatter(page.content) !== stripFrontmatter(input.content)) mismatches.push("body");
  if (statuses.length !== 1 || statuses[0] !== "status:superseded") mismatches.push("status");
  if (priorContentOrigin(page, parsed) !== input.contentOrigin) mismatches.push("content origin");
  if (parsed.fields.source !== parseMarkdown(input.content).fields.source) mismatches.push("source harness");
  return mismatches.length
    ? { reason: `superseded tag readback mismatch: ${mismatches.join(", ")}` }
    : { revision: receipt.revision };
}

export async function rememberMemory(root: string, args: RememberArgs, deps: RememberDeps = {}): Promise<CmdResult> {
  const origin = args.origin;
  if (!CONTENT_ORIGINS.includes(origin)) fail(`--origin must be explicitly set to one of ${CONTENT_ORIGINS.join(" | ")}`);
  if (args.project !== undefined && !isId(args.project)) fail("--project must be a canonical project ID (lowercase letters, digits and hyphens)");
  for (const [flag, value] of [["--slug", args.slug], ["--supersedes", args.supersedes]] as const) {
    if (value === undefined) continue;
    const error = writeSlugError(flag, value);
    if (error) fail(error);
  }
  const gbrain = deps.gbrain ?? realGbrain(undefined, undefined, undefined, { requirePageIdentity: true });
  const cwd = deps.cwd ?? root, dateStr = deps.nowDate ?? localDate();
  const sleepMs = deps.sleepMs ?? defaultSleep, json = args.json === true;
  const parsedInput = parseMarkdown(resolveBodyInput(args.body, cwd));
  let bodyText = parsedInput.body.trim();
  if (!bodyText) fail("--body content cannot be empty");

  const route = resolveSlugAndTags(
    args.kind,
    args.project ?? matchProjectFromCwd(root, cwd)?.projectId,
    args.slug,
    args.task,
    bodyText,
    dateStr,
  );
  const resolved = { ...route, slug: args.slug ?? canonicalGbrainSlug(route.slug) };
  if (args.kind === "state") {
    const lines = bodyText.split("\n").map((l) => l.trim()), missing = REMEMBER_STATE_HEADINGS.filter((h) => !lines.includes(h));
    if (missing.length) fail(`remember state requires 4-section skeleton; missing: ${missing.join(", ")}`);
  }

  const oldSlug = args.supersedes;
  if (oldSlug !== undefined) {
    if (oldSlug === resolved.slug) fail("--supersedes cannot target the same slug as the new page");
    const marker = `Supersedes: [[${oldSlug}]]`;
    if (!bodyText.includes(marker)) {
      const t = bodyText.trimStart(), ls = t.split("\n");
      bodyText = ls[0]?.startsWith("# ") ? `${ls[0]}\n\n${marker}\n\n${ls.slice(1).join("\n").trimStart()}` : `${marker}\n\n${t}`;
    }
  }
  bodyText = appendStructuredSections(bodyText, args);

  const provenanceTag = args.cron ? "source:cron" : "source:session";
  const epistemic = args.epistemic ?? (parsedInput.fields.epistemic_status as EpistemicStatus | undefined);
  const embedSkip = args.embedSkip === true || parsedInput.fields.embed_skip === "true";
  const sourceField = args.sourceHarness?.trim() || parsedInput.fields.source || "jspace-cli";
  const taskField = args.task?.trim() || parsedInput.fields.task;

  const frontmatter = serializeFrontmatter({
    type: resolved.pageType,
    source: sourceField,
    content_origin: origin,
    ...(resolved.frontmatterProject ? { project: resolved.frontmatterProject } : {}),
    ...(oldSlug ? { supersedes: oldSlug } : {}),
    ...(epistemic ? { epistemic_status: epistemic } : {}),
    ...(taskField ? { task: taskField } : {}),
    ...(embedSkip ? { embed_skip: "true" } : {}),
  }, { tags: [resolved.routingTag, provenanceTag] });
  const content = `${frontmatter}${bodyText.endsWith("\n") ? bodyText : `${bodyText}\n`}`;

  const existing = await preReadWithRetry(gbrain, resolved.slug, sleepMs);
  if (existing.ok && (existing.page.slug !== resolved.slug || !existing.page.revision.trim())) {
    const reason = "pre-read returned a different slug or missing revision; verify page identity before retrying";
    return {
      exitCode: 1, lines: [], errors: [`remember failed: ${resolved.slug}: ${reason}`],
      ...(json ? { data: { outcome: "failed", status: "failed", kind: args.kind, slug: resolved.slug, reason } } : {}),
    };
  }
  const approvedRevision = args.expectedRevision?.trim();
  if (args.expectedRevision !== undefined && !approvedRevision) fail("--expected-revision must be non-empty");
  if (approvedRevision && ((existing.ok && existing.page.revision !== approvedRevision) || (!existing.ok && existing.code === "not_found"))) {
    const reason = "approved revision is no longer current; read and approve the page again";
    return {
      exitCode: 1, lines: [], errors: [`remember conflict: ${resolved.slug}: ${reason}`],
      ...(json ? { data: { outcome: "conflict", status: "conflict", slug: resolved.slug, reason,
        ...(existing.ok ? { existingRevision: existing.page.revision } : {}) } } : {}),
    };
  }
  let expectedRevision: string | undefined, intent: "create" | "replace" = "create";
  if (existing.ok) {
    if (args.kind === "profile" && args.allowReplace && !approvedRevision) {
      const reason = "replacing a profile requires --expected-revision from the reviewed page";
      return {
        exitCode: 1, lines: [], errors: [`remember conflict: ${resolved.slug}: ${reason}`],
        ...(json ? { data: { outcome: "conflict", status: "conflict", kind: args.kind, slug: resolved.slug,
          existingRevision: existing.page.revision, reason } } : {}),
      };
    }
    if (!resolved.mutable && !args.allowReplace) {
      const data = {
        outcome: "conflict",
        status: "conflict",
        kind: args.kind,
        slug: resolved.slug,
        existingRevision: existing.page.revision,
        reason: "append-only slug already exists; use a distinct --slug, --supersedes, or pass --allow-replace",
      };
      return {
        exitCode: 1,
        errors: [`remember conflict: ${resolved.slug} already exists (rev=${existing.page.revision}); pass --allow-replace to overwrite or write a new slug`],
        lines: json ? [] : [`jspace: conflict: ${resolved.slug} already exists (rev=${existing.page.revision})`],
        ...(json ? { data } : {}),
      };
    }
    expectedRevision = existing.page.revision;
    intent = "replace";
  } else if (existing.code !== "not_found") {
    if (!TRANSIENT_CODES.has(existing.code)) {
      fail(`cannot pre-read ${resolved.slug}: [${existing.code}] ${existing.message}`);
    }
    const data = { outcome: "failed", status: "failed", code: existing.code, slug: resolved.slug, reason: `pre-read failed [${existing.code}]: ${existing.message}` };
    return {
      exitCode: 1,
      errors: [`remember pre-read failed [${existing.code}]: ${existing.message}`],
      lines: json ? [] : [`jspace: error: remember ${resolved.slug} pre-read failed [${existing.code}]: ${existing.message}`],
      ...(json ? { data } : {}),
    };
  }

  // Pin the prior page before committing its successor. Never lend the new
  // statement's origin to the old content, even when only changing a tag.
  const warnings: string[] = [];
  let supersededOld: { slug: string; status: "marked" | "already_superseded" | "not_found" | "failed"; revision?: string; reason?: string } | undefined;
  let oldMark: GbrainPutInput | undefined;
  if (oldSlug) {
    const old = await preReadWithRetry(gbrain, oldSlug, sleepMs);
    if (!old.ok) {
      if (old.code === "not_found") {
        supersededOld = { slug: oldSlug, status: "not_found" };
        warnings.push(`supersedes target ${oldSlug} not found in gbrain; new page committed without tagging old page`);
      } else {
        supersededOld = { slug: oldSlug, status: "failed", reason: `${old.code}: ${old.message}` };
      }
    } else {
      const { page } = old;
      const parsed = parseMarkdown(page.content);
      const priorOrigin = priorContentOrigin(page, parsed);
      if (page.slug !== oldSlug || !page.revision.trim()) {
        supersededOld = { slug: oldSlug, status: "failed", reason: "wrong slug or missing revision" };
      } else if (!priorOrigin) {
        supersededOld = { slug: oldSlug, status: "failed", reason: "missing, invalid or conflicting content origin" };
      } else if ([...page.tags, ...parsed.tags].includes("status:superseded")) {
        supersededOld = { slug: oldSlug, status: "already_superseded", revision: page.revision };
      } else {
        const markId = crypto.randomUUID();
        oldMark = {
          slug: oldSlug, content: addSupersededTag(page.content, parsed), contentOrigin: priorOrigin,
          requestId: markId, sourceId: markId, expectedRevision: page.revision,
        };
      }
    }
    if (supersededOld?.status === "failed") {
      const reason = `cannot supersede ${oldSlug}: ${supersededOld.reason}`;
      return {
        exitCode: 1, lines: [], errors: [`remember failed: ${reason}`],
        ...(json ? { data: { outcome: "failed", status: "failed", kind: args.kind, slug: resolved.slug, reason, supersededOld } } : {}),
      };
    }
  }

  const requestId = crypto.randomUUID();
  let lastCode: GbrainErrorCode = "unknown", lastError = "";
  let receipt: GbrainWriteReceipt | undefined;

  const unverifiableReceipt = (detail: string): CmdResult => {
    const reason = `write may have committed; cannot verify receipt: ${detail}`;
    return {
      exitCode: 1,
      errors: [`remember partial: ${resolved.slug} (${requestId}): ${reason}`],
      lines: [],
      ...(json ? { data: { outcome: "partial", status: "partial", kind: args.kind, slug: resolved.slug, reason, receipt: { requestId } } } : {}),
    };
  };

  for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
    if (i > 0) {
      await sleepMs(RETRY_DELAYS_MS[i - 1]!);
      const rec = await gbrain.getWriteRequest(requestId);
      if (!rec.ok && rec.code === "schema_error") return unverifiableReceipt(rec.message);
      if (rec.ok && rec.receipt.state === "committed") {
        receipt = rec.receipt;
        break;
      }
    }
    const res = await gbrain.putPage({
      slug: resolved.slug, content, requestId, contentOrigin: origin, sourceId: requestId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    });
    if (res.ok) {
      receipt = res;
      break;
    }
    if (res.code === "schema_error") return unverifiableReceipt(res.message);
    lastCode = res.code; lastError = res.message;
    if (res.code === "revision_conflict") {
      const data = { outcome: "conflict", status: "conflict", code: res.code, slug: resolved.slug, reason: res.message, receipt: { requestId, ...(expectedRevision ? { expectedRevision } : {}) } };
      return {
        exitCode: 1,
        errors: [`remember conflict [${res.code}]: ${res.message}`],
        lines: json ? [] : [`jspace: conflict: remember ${resolved.slug} [${res.code}]: ${res.message}`],
        ...(json ? { data } : {}),
      };
    }
    if (!TRANSIENT_CODES.has(res.code) || i === RETRY_DELAYS_MS.length) break;
  }

  if (!receipt && lastCode !== "unknown" && !TRANSIENT_CODES.has(lastCode)) {
    return {
      exitCode: 1,
      errors: [`remember failed [${lastCode}]: ${lastError}`],
      lines: json ? [] : [`jspace: error: remember ${resolved.slug} failed [${lastCode}]: ${lastError}`],
      ...(json ? { data: { outcome: "failed", status: "failed", code: lastCode, reason: lastError, slug: resolved.slug, receipt: { requestId } } } : {}),
    };
  }

  if (!receipt && (TRANSIENT_CODES.has(lastCode) || lastError !== "")) {
    // Check receipt once more before staging pending in case the last attempt committed.
    const rec = await gbrain.getWriteRequest(requestId);
    if (!rec.ok && rec.code === "schema_error") return unverifiableReceipt(rec.message);
    if (rec.ok && rec.receipt.state === "committed") {
      receipt = rec.receipt;
    } else if (TRANSIENT_CODES.has(lastCode) && (intent === "create" || expectedRevision !== undefined)) {
      const env = withPendingMutationLock(root, () => stageEnvelope(root, {
        requestId, producer: "remember", slug: resolved.slug, content, intent, contentOrigin: origin,
        ...(intent === "replace" && expectedRevision !== undefined ? { expectedRevision } : {}),
      }));
      const data = { outcome: "staged_pending", status: "pending", envelopeId: env.id, requestId, slug: resolved.slug, reason: lastError };
      return {
        exitCode: 1,
        errors: [`gbrain busy (${lastCode}); staged to pending: ${env.id}`],
        lines: json ? [] : [`jspace: remember staged to pending (envelope ${env.id}) for ${resolved.slug}`, `  reason: ${lastError}`],
        ...(json ? { data } : {}),
      };
    } else {
      return {
        exitCode: 1,
        errors: [`remember failed [${lastCode}]: ${lastError}`],
        lines: json ? [] : [`jspace: error: remember ${resolved.slug} failed [${lastCode}]: ${lastError}`],
        ...(json ? { data: { outcome: "failed", status: "failed", code: lastCode, reason: lastError, slug: resolved.slug, receipt: { requestId } } } : {}),
      };
    }
  }

  // Mandatory post-write readback verification.
  const committedRev = receipt?.revision;
  const readback = await gbrain.getPage(resolved.slug);
  if (!readback.ok) {
    const data = {
      outcome: "partial",
      status: "partial",
      kind: args.kind,
      slug: resolved.slug,
      intent,
      receipt: { requestId, ...(committedRev ? { revision: committedRev } : {}) },
      reason: `post-write readback failed [${readback.code}]: ${readback.message}`,
    };
    return {
      exitCode: 1,
      errors: [`remember partial: wrote ${resolved.slug} (${requestId}) but readback failed [${readback.code}]: ${readback.message}`],
      lines: json ? [] : [`jspace: partial: ${resolved.slug} written (${requestId}) but readback failed [${readback.code}]`],
      ...(json ? { data } : {}),
    };
  }
  const parsedReadback = parseMarkdown(readback.page.content);
  const readTags = uniqueTags([...readback.page.tags, ...parsedReadback.tags]);
  const sources = provenanceTags(readTags);
  // Older stores may omit origin or describe their transport. Only compare explicit content origins.
  const apiOrigin = backendOrigin(readback.page.origin);
  const mismatches: string[] = [];
  if (receipt?.state !== "committed" || receipt.requestId !== requestId || (receipt.slug !== undefined && receipt.slug !== resolved.slug)) mismatches.push("receipt");
  if (!committedRev || readback.page.revision !== committedRev) mismatches.push("revision");
  if (readback.page.slug !== resolved.slug) mismatches.push("slug");
  if (parsedReadback.body.trim() !== bodyText.replace(/\r\n/g, "\n").trim()) mismatches.push("body");
  if (!readTags.includes(resolved.routingTag)) mismatches.push("routing tag");
  if (sources.length !== 1 || sources[0] !== provenanceTag) mismatches.push("provenance tag");
  if ([apiOrigin, parsedReadback.fields.content_origin].some((v) => v !== undefined && v !== origin)) mismatches.push("content origin");
  if (parsedReadback.fields.source !== undefined && parsedReadback.fields.source !== sourceField) mismatches.push("source harness");
  if (mismatches.length) {
    const reason = `post-write readback mismatch: ${mismatches.join(", ")}`;
    const data = {
      outcome: "partial",
      status: "partial",
      kind: args.kind,
      slug: resolved.slug,
      intent,
      receipt: { requestId, expectedRevision: committedRev, readbackRevision: readback.page.revision },
      tags: readTags,
      reason,
    };
    return {
      exitCode: 1,
      errors: [`remember partial: ${resolved.slug} ${reason}`],
      lines: json ? [] : [`jspace: partial: ${resolved.slug} readback mismatch (rev=${readback.page.revision})`],
      ...(json ? { data } : {}),
    };
  }
  const verifiedRevision = readback.page.revision;

  if (oldMark) {
    const marked = await markSuperseded(gbrain, oldMark);
    if ("reason" in marked) {
      const data = {
        outcome: "partial", status: "partial", kind: args.kind, slug: resolved.slug, intent,
        revision: verifiedRevision, receipt: { requestId, revision: verifiedRevision },
        supersededOld: { slug: oldMark.slug, status: "failed", reason: marked.reason },
      };
      return {
        exitCode: 1,
        errors: [`remember partial: committed ${resolved.slug} but could not verify status:superseded on ${oldMark.slug}: ${marked.reason}`],
        lines: json ? [] : [`jspace: partial: committed ${resolved.slug}, could not verify ${oldMark.slug} superseded`],
        ...(json ? { data } : {}),
      };
    }
    supersededOld = { slug: oldMark.slug, status: "marked", revision: marked.revision };
  }

  const data = {
    outcome: "committed",
    status: "committed",
    kind: args.kind,
    slug: resolved.slug,
    intent,
    revision: verifiedRevision,
    receipt: { requestId, revision: verifiedRevision },
    tags: readTags,
    ...(resolved.frontmatterProject ? { project: resolved.frontmatterProject } : {}),
    ...(epistemic ? { epistemicStatus: epistemic } : {}),
    ...(supersededOld ? { supersededOld } : {}),
  };
  return {
    ...(warnings.length ? { warnings } : {}),
    lines: json
      ? []
      : [
          `jspace: ok: remembered ${args.kind} -> ${resolved.slug} (${intent}, rev=${verifiedRevision})`,
          `  tags=${readTags.join(",")}${resolved.frontmatterProject ? ` project=${resolved.frontmatterProject}` : ""}${epistemic ? ` epistemic=${epistemic}` : ""}`,
        ],
    ...(json ? { data } : {}),
  };
}
