// Explicit, passive project declarations. Never interpret prose, dereference
// evidence or read a clock here; source coverage belongs to the caller.
import { failure, isRecord, IssueCollector, readEnum, success, type DecodeResult } from "./diagnostics.ts";
import { isId } from "./ids.ts";
import { afterFrontmatterOffset, fenceCloses, fenceOpens } from "../markdown/managed-block.ts";

export const MAX_ATTENTION_DOCUMENT_BYTES = 256 * 1024;
const MAX_BLOCK_BYTES = 64 * 1024;
const MAX_ITEMS = 100;
const STATUSES = ["needs_user", "waiting", "in_progress", "done"] as const;
const TEXT_LIMITS = { id: 64, title: 180, owner: 80, impact: 512, recommendation: 512, evidence: 512 };
const FIELDS = [...Object.keys(TEXT_LIMITS), "status", "decideBy", "reviewAt"];
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\ufeff]/u;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export interface AttentionItem {
  id: string;
  status: (typeof STATUSES)[number];
  title: string;
  owner: string;
  impact?: string;
  recommendation?: string;
  decideBy?: string;
  reviewAt?: string;
  evidence?: string;
}
export interface AttentionDocument { schema_version: 1; items: AttentionItem[] }
export interface AttentionSource { projectId: string; sourcePath: string; document: AttentionDocument }
export interface AttentionPointer { projectId: string; sourcePath: string; owner: string; evidence?: string }
export interface AttentionGroup extends AttentionItem { projectIds: string[]; locations: AttentionPointer[] }
export interface AttentionConflict { id: string; projectIds: string[]; locations: AttentionPointer[]; variants: AttentionGroup[] }
export interface AttentionProjection { decisions: AttentionGroup[]; followups: AttentionGroup[]; conflicts: AttentionConflict[] }

function invalid(code: string, message: string): DecodeResult<never> {
  return failure([{ code: "attention." + code, path: "attention", message }]);
}

function tooLarge(text: string, bytes: number): boolean {
  return text.length > bytes || new TextEncoder().encode(text).length > bytes;
}

// Ignore examples inside ordinary code fences, frontmatter and comment blocks.
// Only a single dedicated fence is authoritative, even if both blocks agree.
function extractBlock(markdown: string): DecodeResult<string> {
  if (tooLarge(markdown, MAX_ATTENTION_DOCUMENT_BYTES)) return invalid("document.too-large", "source exceeds 256 KiB");
  let fence: ReturnType<typeof fenceOpens> = null;
  let comment = false;
  let start = -1;
  let block: string | undefined;
  const lines = markdown.slice(afterFrontmatterOffset(markdown)).split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence) {
      if (fenceCloses(line, fence)) {
        if (start >= 0) block = lines.slice(start, index).join("\n");
        start = -1;
        fence = null;
      }
      continue;
    }
    if (comment || /^ {0,3}<!--/.test(line)) {
      comment = !line.includes("-->");
      continue;
    }
    fence = fenceOpens(line);
    if (!fence || !/^ {0,3}(?:`{3,}|~{3,})[ \t]*jspace-attention\b/.test(line)) continue;
    if (!/^ {0,3}```[ \t]*jspace-attention[ \t]*$/.test(line)) return invalid("block.invalid", "invalid jspace-attention opener");
    if (block !== undefined) return invalid("block.duplicate", "multiple jspace-attention blocks");
    start = index + 1;
  }
  if (start >= 0) return invalid("block.unclosed", "unclosed jspace-attention block");
  if (block === undefined) return invalid("block.missing", "missing jspace-attention block");
  if (tooLarge(block, MAX_BLOCK_BYTES)) return invalid("block.too-large", "jspace-attention block exceeds 64 KiB");
  return success(block);
}

// JSON.parse accepts repeated keys (last wins), e.g. a second "items": []
// silently erasing decisions. Scan *valid* JSON only, decoding escaped keys.
function hasRepeatedKey(json: string): boolean {
  const objects: Set<string>[] = [];
  for (const [token, quoted, colon] of json.matchAll(/("(?:\\.|[^"\\])*")\s*(:?)|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon) {
      const keys = objects[objects.length - 1];
      const key = JSON.parse(quoted);
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function timestamp(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 29) return false;
  const date = TIMESTAMP.exec(value)?.[1];
  // Date.parse normalizes impossible local days (e.g. February 30).
  return !!date && Number.isFinite(Date.parse(value)) && new Date(date + "T00:00:00Z").toISOString().startsWith(date);
}

export function parseAttentionDocument(markdown: string): DecodeResult<AttentionDocument> {
  const block = extractBlock(markdown);
  if (!block.ok) return block;
  let value: unknown;
  try {
    value = JSON.parse(block.value);
    if (hasRepeatedKey(block.value)) return invalid("json.invalid", "duplicate JSON object key");
  } catch {
    return invalid("json.invalid", "expected strict JSON inside jspace-attention");
  }
  if (!isRecord(value) || Object.keys(value).some(key => key !== "schema_version" && key !== "items")) {
    return invalid("schema.invalid", "expected an object with schema_version and items only");
  }
  if (value.schema_version !== 1) return invalid("version.unsupported", "expected attention schema_version 1");
  if (!Array.isArray(value.items) || value.items.length > MAX_ITEMS) return invalid("schema.invalid", "expected an array of at most 100 items");

  const issues = new IssueCollector();
  const ids = new Set<string>();
  const code = "attention.schema.invalid";
  for (const [index, item] of value.items.entries()) {
    const path = `attention.items[${index}]`;
    if (!isRecord(item)) {
      issues.add(code, path, "expected an object");
      continue;
    }
    // Never echo untrusted field names, text, or JSON parser diagnostics.
    if (Object.keys(item).some(key => !FIELDS.includes(key))) issues.add(code, path, "unknown item field");
    const status = readEnum(issues, code, path + ".status", item.status, STATUSES);
    for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
      const required = field === "id" || field === "title" || field === "owner"
        || (status === "needs_user" && (field === "impact" || field === "recommendation"));
      const text = item[field];
      if (!required && text === undefined) continue;
      if (typeof text !== "string" || !text.trim() || text.length > limit || UNSAFE_TEXT.test(text)) {
        issues.add(code, path + "." + field, `expected non-empty single-line text up to ${limit} characters`);
      } else if (field === "id") {
        if (!isId(text)) issues.add(code, path + ".id", "expected a lowercase project-style id");
        else if (ids.has(text)) issues.add(code, path + ".id", "duplicate id in source");
        ids.add(text);
      }
    }
    for (const field of ["decideBy", "reviewAt"]) {
      const required = field === "reviewAt" && (status === "waiting" || status === "in_progress");
      if ((required || item[field] !== undefined) && !timestamp(item[field])) {
        issues.add(code, path + "." + field, "expected ISO timestamp with Z or explicit offset");
      }
    }
  }
  return issues.ok ? success({ schema_version: 1, items: value.items }) : failure(issues.issues);
}

type Located = { item: AttentionItem; location: AttentionPointer };

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const instant = (time?: string): number => time ? Date.parse(time) : Infinity;

// Same wording is not identity. The explicit id is necessary but not
// sufficient: disagreement about the decision or its deadline is a conflict.
// Local evidence, owners and recheck schedules may differ between projects.
function variantKey(item: AttentionItem): string {
  return JSON.stringify([item.status, item.title, item.impact, item.recommendation, instant(item.decideBy)]);
}

function pointers(rows: Located[]) {
  const unique = new Map<string, AttentionPointer>();
  for (const { location } of rows) unique.set(JSON.stringify(location), location);
  const locations = [...unique.values()];
  const projectIds = [...new Set(locations.map(location => location.projectId))].sort();
  return { locations, projectIds };
}

function priority(a: AttentionItem, b: AttentionItem): number {
  const due = (item: AttentionItem) => instant(item.status === "needs_user" ? item.decideBy : item.reviewAt);
  return due(a) - due(b) || compare(a.owner, b.owner) || compare(a.id, b.id);
}

export function projectAttention(sources: readonly AttentionSource[], now: Date): AttentionProjection {
  const byId = new Map<string, Located[]>();
  for (const { projectId, sourcePath, document } of sources) {
    for (const item of document.items) {
      const location: AttentionPointer = { projectId, sourcePath, owner: item.owner };
      if (item.evidence) location.evidence = item.evidence;
      const rows = byId.get(item.id) ?? [];
      rows.push({ item, location });
      byId.set(item.id, rows);
    }
  }

  const decisions: AttentionGroup[] = [];
  const followups: AttentionGroup[] = [];
  const conflicts: AttentionConflict[] = [];
  for (const [id, rows] of byId) {
    if (rows.every(({ item }) => item.status === "done")) continue;
    // Earliest review wins: one later reminder must not postpone another.
    rows.sort((a, b) => priority(a.item, b.item)
      || compare(a.location.projectId, b.location.projectId)
      || compare(a.location.sourcePath, b.location.sourcePath)
      || compare(a.item.evidence ?? "", b.item.evidence ?? "")
      || compare(a.item.decideBy ?? "", b.item.decideBy ?? "")
      || compare(a.item.reviewAt ?? "", b.item.reviewAt ?? "")
      || compare(variantKey(a.item), variantKey(b.item)));
    const buckets = new Map<string, Located[]>();
    for (const row of rows) {
      const key = variantKey(row.item);
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    const variants = [...buckets.values()].map(bucket => ({ ...bucket[0].item, ...pointers(bucket) }));
    const group = variants[0];
    if (variants.length > 1) conflicts.push({ id, ...pointers(rows), variants });
    else if (group.status === "needs_user") decisions.push(group);
    else if (instant(group.reviewAt) <= now.getTime()) followups.push(group);
  }
  decisions.sort(priority);
  followups.sort(priority);
  conflicts.sort((a, b) => compare(a.id, b.id));
  return { decisions, followups, conflicts };
}
