import { parseMarkdown } from "../markdown/frontmatter.ts";

export type MemoryRole =
  | "project-state" | "project-decision" | "project-lesson" | "project-record"
  | "knowledge" | "profile" | "asset" | "weekly-consolidate" | "weekly-retro" | "unknown-owned";

export interface ParsedMemoryMarkdown { fields: Record<string, string>; tags: string[]; lists: Record<string, string[]>; body: string; }

export function parseMemoryMarkdown(raw: string): ParsedMemoryMarkdown {
  const { fields, tags, lists, body } = parseMarkdown(raw);
  return { fields, tags, lists, body };
}

export const uniqueTags = (tags: readonly string[]): string[] => [...new Set(tags.filter((t) => t.length > 0))];
export const provenanceTags = (tags: readonly string[]): string[] => tags.filter((t) => t === "source:session" || t === "source:cron");
export const memoryOwnerEquals = (left: string | undefined, right: string | undefined): boolean =>
  left !== undefined && right !== undefined && left.toLowerCase() === right.toLowerCase();
export const lifecycleTags = (tags: readonly string[]): string[] => tags.filter((t) => t.startsWith("status:"));

export function supersedesTargets(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/^\s*supersedes:\s*\[\[([^\]|#]+)(?:\|[^\]]+)?\]\]\s*$/gim)) out.push(m[1].trim());
  return [...new Set(out)];
}

export const declaresSupersedes = (body: string, target: string): boolean => supersedesTargets(body).includes(target);

export function memoryRole(slug: string): MemoryRole | null {
  if (/^project\/[^/]+\/state$/.test(slug)) return "project-state";
  if (/^project\/[^/]+\/decisions\/[^/]+$/.test(slug)) return "project-decision";
  if (/^project\/[^/]+\/lessons\/[^/]+$/.test(slug)) return "project-lesson";
  if (/^records\/project\/[^/]+\/[^/]+$/.test(slug)) return "project-record";
  if (/^knowledge\/[^/]+\/[^/]+$/.test(slug)) return "knowledge";
  if (/^profile\/[^/]+$/.test(slug)) return "profile";
  if (/^assets\/[^/]+\/[^/]+$/.test(slug)) return "asset";
  if (/^records\/consolidate\/\d{4}-\d{2}-\d{2}$/.test(slug)) return "weekly-consolidate";
  if (/^records\/retro\/\d{4}-\d{2}-\d{2}$/.test(slug)) return "weekly-retro";
  if (/^(project|knowledge|profile|assets|records)\//.test(slug)) return "unknown-owned";
  return null;
}

export const isWeeklyRole = (role: MemoryRole): boolean => role === "weekly-consolidate" || role === "weekly-retro";
export const isKnowledgeRole = (role: MemoryRole): boolean =>
  role === "project-decision" || role === "project-lesson" || role === "project-record" || role === "knowledge";

export const DERIVED_SLUG_ROOTS = ["atoms/", "extracts/"] as const;
export type CanonicalMemoryRole = Exclude<MemoryRole, "weekly-consolidate" | "weekly-retro" | "unknown-owned">;
export const isCanonicalRole = (role: MemoryRole | null): role is CanonicalMemoryRole =>
  role !== null && role !== "weekly-consolidate" && role !== "weekly-retro" && role !== "unknown-owned";

export const INACTIVE_STATUS_TAGS: ReadonlySet<string> = new Set(["status:superseded", "status:deprecated", "status:archived"]);
export const PROJECTION_TAGS = ["weekly"] as const;
export const hasInactiveStatus = (tags: readonly string[]): boolean => tags.some((t) => INACTIVE_STATUS_TAGS.has(t));
export const hasProjectionTag = (tags: readonly string[]): boolean => tags.some((t) => (PROJECTION_TAGS as readonly string[]).includes(t));
export const isDerivedSlug = (slug: string): boolean => DERIVED_SLUG_ROOTS.some((r) => slug.startsWith(r));

export type MemoryPageClass = "canonical" | "derived" | "projection" | "inactive" | "unclassified";

export function classifyMemoryPage(slug: string, tags: readonly string[]): MemoryPageClass {
  if (isDerivedSlug(slug)) return "derived";
  if (hasInactiveStatus(tags)) return "inactive";
  const role = memoryRole(slug);
  if (role === "weekly-consolidate" || role === "weekly-retro") return "projection";
  if (hasProjectionTag(tags)) return "projection";
  return isCanonicalRole(role) ? "canonical" : "unclassified";
}

export const isCanonicalAnswer = (slug: string, tags: readonly string[]): boolean => classifyMemoryPage(slug, tags) === "canonical";
export const normalizeTopic = (title: string): string => title.replace(/\s+/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
export const derivedSourceSlug = (fields: Readonly<Record<string, string>>): string | undefined => {
  const v = fields.source_slug;
  return v !== undefined && v.trim() !== "" ? v.trim() : undefined;
};

export function sanitizeTaskLeaf(taskId: string): string | null {
  const cleaned = taskId
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-zA-Z0-9\-\u4e00-\u9fff]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .slice(0, 48);
  return cleaned ? `checkpoint-${cleaned}` : null;
}
