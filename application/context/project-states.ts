// application/context/project-states.ts — bounded recent gbrain collectors for session-start.
import type { GbrainDeps, GbrainErrorCode, GbrainListResult, GbrainListRow } from "../../core/contracts/gbrain.ts";
import { classifyMemoryPage, hasInactiveStatus, memoryRole, uniqueTags } from "../../core/contracts/memory.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import {
  listProjectStates, parseStateCard, PROJECT_STATE_SLUG, stripFrontmatter,
  type ProjectOverview, type ProjectStateInventory,
} from "../gbrain/project-state-cards.ts";

export { listProjectStates, parseStateCard, type ProjectOverview, type ProjectStateInventory };

export const MAX_ACTIVE_PROJECTS = 8;
export const MAX_ACTIVE_PROFILES = 4;
export const MAX_RECENT_KNOWLEDGE = 5;
export const PROJECT_COLLECT_TIMEOUT_MS = 2000;
export const CONTEXT_READ_DEADLINE_MS = 4000;
export const CONTEXT_CANDIDATE_TOTAL = 32;
export const CANDIDATE_RESERVE_CHUNK = 12;
export const CONTEXT_CANDIDATE_LIMITS: Record<ContextCollectorKind, number> = { projects: 12, profiles: 8, knowledge: 12 };

const PAGE_SIZE: Record<ContextCollectorKind, number> = { projects: 100, profiles: 100, knowledge: 50 };
const MAX_PAGES = 2;
const PROFILE_SLUG = /^profile\/[^/]+$/;
const RECENT_KNOWLEDGE_SLUG = /^project\/[^/]+\/(?:decisions|lessons)\//;

export type ContextCollectorKind = "projects" | "profiles" | "knowledge";
export type ContextReadStatus = "complete" | "partial" | "failed";
export type ContextReadIssue =
  | { kind: "list_error"; code: GbrainErrorCode }
  | { kind: "later_list_error"; code: GbrainErrorCode }
  | { kind: "page_budget"; pages: number }
  | { kind: "row_budget"; rows: number }
  | { kind: "candidate_budget"; reads: number }
  | { kind: "deadline"; elapsedMs: number }
  | { kind: "desc_offset"; pages: number }
  | { kind: "page_drift"; detail: string }
  | { kind: "page_read_error"; count: number; codes: GbrainErrorCode[] }
  | { kind: "unexpected"; message: string };

export interface ContextReadStats { pagesRead: number; rowsScanned: number; candidatesRead: number; }
export interface ContextCollection<T> { items: T[]; status: ContextReadStatus; issues: ContextReadIssue[]; stats: ContextReadStats; }
export interface ContextReadSummary { status: ContextReadStatus; issues: ContextReadIssue[]; pagesRead: number; rowsScanned: number; }
export interface ContextReadBudget {
  readonly deadlineAt: number;
  hasTime(): boolean;
  remainingMs(): number;
  elapsedMs(): number;
  callTimeoutMs(): number;
  reserveCandidates(kind: ContextCollectorKind, wanted: number): number;
}
export interface ContextReadBudgetOptions {
  deadlineMs?: number; totalCandidates?: number; perCollector?: Partial<Record<ContextCollectorKind, number>>; now?: () => number;
}
export interface ProjectState { id: string; summary: string; updatedAt: string; }
export interface CollectActiveProjectsOptions { excludeProjectIds?: ReadonlySet<string>; budget?: ContextReadBudget; }
export interface ProfileState { theme: string; summary: string; updatedAt: string; }
export interface RecentKnowledgeEntry { slug: string; summary: string; updatedAt: string; }

export const toContextReadSummary = (c: ContextCollection<unknown>): ContextReadSummary =>
  ({ status: c.status, issues: c.issues, pagesRead: c.stats.pagesRead, rowsScanned: c.stats.rowsScanned });

export const failedCollection = <T>(message: string): ContextCollection<T> =>
  ({ items: [], status: "failed", issues: [{ kind: "unexpected", message }], stats: { pagesRead: 0, rowsScanned: 0, candidatesRead: 0 } });

export const failedReadSummary = (message: string): ContextReadSummary =>
  ({ status: "failed", issues: [{ kind: "unexpected", message }], pagesRead: 0, rowsScanned: 0 });

export function createContextReadBudget(opts: ContextReadBudgetOptions = {}): ContextReadBudget {
  const now = opts.now ?? (() => Date.now()), startedAt = now();
  const deadlineAt = startedAt + (opts.deadlineMs ?? CONTEXT_READ_DEADLINE_MS);
  const total = opts.totalCandidates ?? CONTEXT_CANDIDATE_TOTAL;
  const per: Record<ContextCollectorKind, number> = { ...CONTEXT_CANDIDATE_LIMITS, ...opts.perCollector };
  let usedTotal = 0;
  const used: Record<ContextCollectorKind, number> = { projects: 0, profiles: 0, knowledge: 0 };
  return {
    deadlineAt,
    hasTime: () => now() < deadlineAt,
    remainingMs: () => Math.max(0, deadlineAt - now()),
    elapsedMs: () => Math.max(0, now() - startedAt),
    callTimeoutMs: () => Math.max(1, Math.min(PROJECT_COLLECT_TIMEOUT_MS, Math.floor(deadlineAt - now()))),
    reserveCandidates(kind, wanted) {
      if (wanted <= 0) return 0;
      const avail = Math.min(wanted, total - usedTotal, per[kind] - used[kind]);
      if (avail <= 0) return 0;
      usedTotal += avail; used[kind] += avail;
      return avail;
    },
  };
}

export const parseNoteTags = (body: string): string[] => parseMarkdown(body).tags;
export const isArchivedGbrainNote = (body: string): boolean => parseNoteTags(body).includes("status:archived");

interface RecentSpec<T> {
  kind: ContextCollectorKind; tag: string; pageSize: number; maxPages: number; target: number;
  matches: (row: GbrainListRow) => boolean; acceptsBody: (body: string, row: GbrainListRow, apiTags: readonly string[]) => boolean; build: (row: GbrainListRow, content: string | undefined) => T;
}

async function collectRecent<T>(gbrain: GbrainDeps, budget: ContextReadBudget, spec: RecentSpec<T>): Promise<ContextCollection<T>> {
  const items: T[] = [], issues: ContextReadIssue[] = [], stats: ContextReadStats = { pagesRead: 0, rowsScanned: 0, candidatesRead: 0 };
  const seen = new Set<string>(), errCodes: GbrainErrorCode[] = [];
  let errCount = 0, usedSecondPage = false, drifted = false, lastBound: { updatedAt: string; slug: string } | undefined, offset: number | undefined;

  const finish = (status: ContextReadStatus): ContextCollection<T> => {
    if (errCount > 0) { issues.push({ kind: "page_read_error", count: errCount, codes: [...new Set(errCodes)] }); if (status === "complete") status = "partial"; }
    if (drifted) { issues.push({ kind: "page_drift", detail: "desc page boundary repeated or moved forward" }); if (status === "complete") status = "partial"; }
    if (usedSecondPage) { issues.push({ kind: "desc_offset", pages: stats.pagesRead }); if (status === "complete") status = "partial"; }
    return { items, status, issues, stats };
  };

  for (;;) {
    if (stats.pagesRead >= spec.maxPages) { issues.push({ kind: "page_budget", pages: stats.pagesRead }); return finish("partial"); }
    if (!budget.hasTime()) { issues.push({ kind: "deadline", elapsedMs: budget.elapsedMs() }); return finish(stats.pagesRead === 0 ? "failed" : "partial"); }

    let listed: GbrainListResult;
    try {
      listed = await gbrain.listPages({ tag: spec.tag, limit: spec.pageSize, sort: "updated_desc", ...(offset !== undefined ? { offset } : {}), timeoutMs: budget.callTimeoutMs() });
    } catch (e) { issues.push({ kind: "unexpected", message: e instanceof Error ? e.message : String(e) }); return finish(stats.pagesRead === 0 ? "failed" : "partial"); }
    if (!listed.ok) { issues.push(stats.pagesRead === 0 ? { kind: "list_error", code: listed.code } : { kind: "later_list_error", code: listed.code }); return finish(stats.pagesRead === 0 ? "failed" : "partial"); }

    stats.pagesRead++; stats.rowsScanned += listed.rows.length;
    if (listed.rows.length) {
      const first = listed.rows[0]!, last = listed.rows.at(-1)!;
      if (lastBound && ((first.updatedAt === lastBound.updatedAt && first.slug === lastBound.slug) || first.updatedAt > lastBound.updatedAt)) drifted = true;
      lastBound = { updatedAt: last.updatedAt, slug: last.slug };
    }

    const candidates: GbrainListRow[] = [];
    for (const r of listed.rows) {
      if (seen.has(r.slug)) { drifted = true; continue; }
      seen.add(r.slug);
      if (spec.matches(r)) candidates.push(r);
    }

    let idx = 0, halted = false, timedOut = false;
    while (idx < candidates.length && items.length < spec.target) {
      if (!budget.hasTime()) { issues.push({ kind: "deadline", elapsedMs: budget.elapsedMs() }); timedOut = true; break; }
      const wanted = Math.min(CANDIDATE_RESERVE_CHUNK, candidates.length - idx), reserved = budget.reserveCandidates(spec.kind, wanted);
      if (reserved === 0) { halted = true; break; }
      for (const row of candidates.slice(idx, idx + reserved)) {
        if (items.length >= spec.target) break;
        if (!budget.hasTime()) { issues.push({ kind: "deadline", elapsedMs: budget.elapsedMs() }); timedOut = true; break; }
        let content: string | undefined;
        let apiTags: string[] = [];
        try {
          const got = await gbrain.getPage(row.slug, { timeoutMs: budget.callTimeoutMs() });
          stats.candidatesRead++;
          if (got.ok) {
            content = got.page.content;
            apiTags = got.page.tags;
          }
          else { errCount++; errCodes.push(got.code); }
        } catch { stats.candidatesRead++; errCount++; errCodes.push("unknown"); }
        if (content !== undefined && !spec.acceptsBody(content, row, apiTags)) continue;
        if (items.length < spec.target) items.push(spec.build(row, content));
      }
      if (timedOut) break;
      idx += reserved;
      if (items.length >= spec.target) break;
      if (reserved < wanted) { halted = true; break; }
    }

    if (halted) { issues.push({ kind: "candidate_budget", reads: stats.candidatesRead }); return finish("partial"); }
    if (timedOut) return finish(stats.pagesRead === 0 ? "failed" : "partial");
    if (items.length >= spec.target || listed.nextOffset === undefined) return finish("complete");
    offset = listed.nextOffset; usedSecondPage = true;
  }
}

export const collectActiveProjects = (gbrain: GbrainDeps, opts: CollectActiveProjectsOptions = {}): Promise<ContextCollection<ProjectState>> =>
  collectRecent(gbrain, opts.budget ?? createContextReadBudget(), {
    kind: "projects", tag: "project", pageSize: PAGE_SIZE.projects, maxPages: MAX_PAGES, target: MAX_ACTIVE_PROJECTS,
    matches: (row) => { const m = PROJECT_STATE_SLUG.exec(row.slug); return m !== null && opts.excludeProjectIds?.has(m[1]!) !== true; },
    acceptsBody: (body, _row, apiTags) => !hasInactiveStatus(uniqueTags([...apiTags, ...parseNoteTags(body)])),
    build: (row, content) => ({ id: row.slug.slice("project/".length, -"/state".length), summary: content === undefined ? "" : summarizeStateCard(content), updatedAt: row.updatedAt }),
  });

export const collectActiveProfiles = (gbrain: GbrainDeps, opts: { budget?: ContextReadBudget } = {}): Promise<ContextCollection<ProfileState>> =>
  collectRecent(gbrain, opts.budget ?? createContextReadBudget(), {
    kind: "profiles", tag: "profile", pageSize: PAGE_SIZE.profiles, maxPages: MAX_PAGES, target: MAX_ACTIVE_PROFILES,
    matches: (row) => PROFILE_SLUG.test(row.slug),
    acceptsBody: (body, _row, apiTags) => {
      const merged = uniqueTags([...apiTags, ...parseNoteTags(body)]);
      return !hasInactiveStatus(merged) && !merged.includes("weekly");
    },
    build: (row, content) => ({ theme: row.slug.slice("profile/".length), summary: content === undefined ? "" : summarizeProfilePage(content), updatedAt: row.updatedAt }),
  });

export const summarizeProfilePage = (body: string): string => {
  const first = stripFrontmatter(body).split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#"));
  return first ? (first.length > 80 ? `${first.slice(0, 80)}…` : first) : "";
};

export function summarizeStateCard(body: string): string {
  const lines = stripFrontmatter(body).split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const idx = lines.findIndex((l) => l.startsWith("## 现在到哪了"));
  if (idx >= 0) {
    for (let i = idx + 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (l.startsWith("##")) break;
      if (l.length) return l.length > 80 ? `${l.slice(0, 80)}…` : l;
    }
  }
  const first = lines.find((l) => !l.startsWith("#") && !l.startsWith("- [[") && !l.startsWith("**"));
  return first ? (first.length > 80 ? `${first.slice(0, 80)}…` : first) : "";
}

export const collectRecentKnowledge = (gbrain: GbrainDeps, opts: { budget?: ContextReadBudget } = {}): Promise<ContextCollection<RecentKnowledgeEntry>> =>
  collectRecent(gbrain, opts.budget ?? createContextReadBudget(), {
    kind: "knowledge", tag: "knowledge", pageSize: PAGE_SIZE.knowledge, maxPages: MAX_PAGES, target: MAX_RECENT_KNOWLEDGE,
    matches: (row) => RECENT_KNOWLEDGE_SLUG.test(row.slug) || memoryRole(row.slug) === "knowledge",
    acceptsBody: (body, row, apiTags) => classifyMemoryPage(row.slug, uniqueTags([...apiTags, ...parseNoteTags(body)])) === "canonical",
    build: (row, content) => ({ slug: row.slug, summary: content === undefined ? "" : summarizeProfilePage(content), updatedAt: row.updatedAt }),
  });
