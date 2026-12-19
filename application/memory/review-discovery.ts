// application/memory/review-discovery.ts — historical canonical GBrain scanning,
// time-series negative filtering, and explainable candidate ranking for #83.
import { createHash } from "node:crypto";
import type { GbrainPage } from "../../core/contracts/gbrain.ts";
import {
  computeEvidenceHash,
  isActiveLifecycleTag,
  sanitizeMemoryText,
  type MemoryReviewKind,
  type ReviewCandidate,
  type ReviewEvidence,
} from "../../core/contracts/memory-review.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";

export interface ScannedPageRecord {
  page: GbrainPage;
  updatedAt: string;
  sourceId?: string;
  parsed: ReturnType<typeof parseMarkdown>;
  isDerived: boolean;
  isActiveLifecycle: boolean;
  temporalKey: string;
  supersededTargets: string[];
}

export interface ClaimTuple {
  subject: string;
  qualifier: string;
  value: string;
  temporalKey: string;
  rawLine: string;
}

export function deterministicId(prefix: string, seed: string): string {
  const hash = createHash("sha256").update(seed, "utf-8").digest("hex").slice(0, 16);
  return `${prefix}-${hash}`;
}

/** Derived pages and immutable weekly audit/report snapshots are never active
 *  mutable facts and should be skipped before spawning per-page GBrain reads. */
export function isExcludedReviewSlug(slug: string): boolean {
  const norm = slug.normalize("NFC");
  return (
    norm.startsWith("atoms/") ||
    norm.startsWith("extracts/") ||
    norm.startsWith("records/retro/") ||
    norm.startsWith("records/consolidate/") ||
    norm.startsWith("assets/周报/")
  );
}

const RATIONALE_HEADING_RE =
  /^#{2,3}\s+.*(?:Rationale|Evidence|Constraints|Why|Trade-?offs?|Background|Context|Criteria|Alternatives|理由|约束|依据|证据|为什么|原因|背景|权衡|取舍|边界|判据|动机|方案对比|前提)/im;
const RATIONALE_PROSE_RE =
  /\b(?:because|rationale|reasons?|constraints?|evidence|trade-?offs?|therefore|rejected|alternatives?)\b|理由|原因|约束|依据|证据|为什么|因为|所以|由于|边界|判据|权衡|取舍|否决|不变量|前提|动机/i;

export function hasDecisionRationale(body: string): boolean {
  return RATIONALE_HEADING_RE.test(body) || RATIONALE_PROSE_RE.test(body);
}

/** Deterministic UUIDv4-shaped token derived from a seed (satisfies pending schema uuid check). */
export function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed, "utf-8").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function extractSupersededTargets(parsed: ReturnType<typeof parseMarkdown>): string[] {
  const targets = new Set<string>();
  const fmTarget = parsed.fields.supersedes?.trim();
  if (fmTarget) targets.add(fmTarget);
  const wikiRe = /Supersedes:\s*\[\[([^\]]+)\]\]/gi;
  for (let m = wikiRe.exec(parsed.body); m !== null; m = wikiRe.exec(parsed.body)) {
    const slug = m[1]?.trim();
    if (slug) targets.add(slug);
  }
  return [...targets];
}

function extractTemporalKey(page: GbrainPage, parsed: ReturnType<typeof parseMarkdown>): string {
  const explicit =
    parsed.fields.effective_date?.trim() ||
    parsed.fields.as_of?.trim() ||
    parsed.fields.observed_through?.trim() ||
    parsed.fields.date?.trim();
  if (explicit) return explicit.slice(0, 10);
  const slugDateMatch = page.slug.match(/(\d{4}-\d{2}-\d{2})/);
  if (parsed.fields.type === "record" || parsed.fields.type === "decision") {
    if (slugDateMatch) return slugDateMatch[1]!;
    if (page.updatedAt && parsed.fields.type === "record") return page.updatedAt.slice(0, 10);
  }
  return "";
}

/** Normalize scanned pages and annotate derived/lifecycle/superseded status. */
export function buildScannedRecords(
  pages: Array<{ page: GbrainPage; updatedAt: string; sourceId?: string }>,
): { records: ScannedPageRecord[]; supersededSet: Set<string>; backlinkCounts: Map<string, number> } {
  const supersededSet = new Set<string>();
  const backlinkCounts = new Map<string, number>();
  const records: ScannedPageRecord[] = [];

  for (const item of pages) {
    const parsed = parseMarkdown(item.page.content);
    const allTags = new Set([...item.page.tags, ...parsed.tags]);
    const isWeeklyAudit =
      isExcludedReviewSlug(item.page.slug) ||
      (allTags.has("weekly") && (allTags.has("retro") || allTags.has("consolidate")));
    const isDerived = isWeeklyAudit || Boolean(parsed.fields.source_slug);
    const supersededTargets = extractSupersededTargets(parsed);
    const active = isActiveLifecycleTag(item.page.tags);
    if (active) {
      for (const target of supersededTargets) supersededSet.add(target);
    }
    const wikiLinks = parsed.body.match(/\[\[([^\]]+)\]\]/g) ?? [];
    for (const link of wikiLinks) {
      const target = link.slice(2, -2).trim();
      if (target) backlinkCounts.set(target, (backlinkCounts.get(target) ?? 0) + 1);
    }
    records.push({
      page: item.page,
      updatedAt: item.updatedAt,
      sourceId: item.sourceId,
      parsed,
      isDerived,
      isActiveLifecycle: active,
      temporalKey: extractTemporalKey(item.page, parsed),
      supersededTargets,
    });
  }

  return { records, supersededSet, backlinkCounts };
}

/** Extract normalized `(subject, qualifier, value)` claims from prose/KV lines.
 *  Designed to distinguish e.g. `default` vs `max` qualifiers and avoid false conflicts. */
export function extractStructuredClaims(body: string, temporalKey: string): ClaimTuple[] {
  const claims: ClaimTuple[] = [];
  const lines = body
    .split("\n")
    .map((l) => l.trim().replace(/^[-*]\s+/, ""))
    .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("Supersedes:"));

  // Pattern 1: explicit key/qualifier/value e.g. "Keel default concurrency = 6", "Keel default parallel 6", "API timeout max: 30s"
  const patWithQual =
    /^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)?)\s+(default|max|min|limit|cap|默认|上限|下限)\s+([a-zA-Z_\u4e00-\u9fff]+)?\s*(?:=|:|is|为|\s)\s*([A-Za-z0-9_.-]+)$/i;
  // Pattern 2: "Keel parallel limit: 6" or "Keel concurrency = 6"
  const patDirect =
    /^([A-Za-z0-9_.-]+)\s+(default\s+[a-zA-Z_]+|[a-zA-Z_]+)\s*(?:=|:|is|为)\s*([A-Za-z0-9_.-]+)$/i;

  for (const line of lines) {
    let m = patWithQual.exec(line);
    if (m) {
      const subj = `${m[1]!.trim().toLowerCase()}${m[3] ? ` ${m[3].trim().toLowerCase()}` : ""}`;
      claims.push({
        subject: subj,
        qualifier: m[2]!.trim().toLowerCase(),
        value: m[4]!.trim().toLowerCase(),
        temporalKey,
        rawLine: line,
      });
      continue;
    }
    m = patDirect.exec(line);
    if (m) {
      const metric = m[2]!.trim().toLowerCase();
      const qualifier = metric.startsWith("default ") ? "default" : "current";
      claims.push({
        subject: `${m[1]!.trim().toLowerCase()} ${metric.replace(/^default\s+/, "")}`,
        qualifier,
        value: m[3]!.trim().toLowerCase(),
        temporalKey,
        rawLine: line,
      });
    }
  }
  return claims;
}

function isHistoricalEvolutionNotConflict(a: ScannedPageRecord, b: ScannedPageRecord): boolean {
  // Explicit different effective/as-of dates mean time-series snapshots, not simultaneous contradiction.
  const expA = a.parsed.fields.effective_date || a.parsed.fields.as_of || a.parsed.fields.observed_through || a.parsed.fields.date;
  const expB = b.parsed.fields.effective_date || b.parsed.fields.as_of || b.parsed.fields.observed_through || b.parsed.fields.date;
  if (expA && expB && expA.slice(0, 10) !== expB.slice(0, 10)) return true;
  if (
    (a.parsed.fields.type === "record" || b.parsed.fields.type === "record") &&
    a.temporalKey &&
    b.temporalKey &&
    a.temporalKey !== b.temporalKey
  ) {
    return true;
  }
  return false;
}

export interface DiscoverParams {
  records: ScannedPageRecord[];
  supersededSet: Set<string>;
  backlinkCounts: Map<string, number>;
  today: string;
  nowIso: string;
  staleDays?: number;
  correctionCountsByProject?: Map<string, number>;
  /** Active project IDs from hub.json; when provided, only registered active
   *  projects receive the active-project priority boost. */
  activeProjectIds?: ReadonlySet<string>;
}

function scoreCandidate(
  kind: MemoryReviewKind,
  opts: { activeProject: boolean; backlinks: number },
): { score: number; scoreReasons: string[] } {
  const base: Record<MemoryReviewKind, number> = {
    conflict: 90,
    obsolete: 78,
    duplicate: 75,
    low_trust: 70,
    stale: 65,
    ambiguity: 60,
    gap: 55,
    rule_drift: 52,
  };
  let score = base[kind];
  const scoreReasons = [`kind:${kind}(${base[kind]})`];
  if (opts.activeProject) {
    score += 10;
    scoreReasons.push("active_project(+10)");
  }
  if (opts.backlinks >= 2) {
    const bonus = Math.min(10, opts.backlinks * 3);
    score += bonus;
    scoreReasons.push(`reused(${opts.backlinks},+${bonus})`);
  }
  return { score, scoreReasons };
}

function pageProject(rec: ScannedPageRecord): string | undefined {
  if (rec.parsed.fields.project?.trim()) return rec.parsed.fields.project.trim();
  const m = rec.page.slug.match(/^(?:project|records\/project)\/([^/]+)/);
  return m?.[1];
}

function makeCandidate(params: {
  dedupeKey: string;
  kind: MemoryReviewKind;
  title: string;
  question: string;
  reason: string;
  suggestedOptions: string[];
  evidence: ReviewEvidence[];
  source?: "gbrain_native" | "jspace_scan";
  sourceId?: string;
  project?: string;
  topic?: string;
  score: number;
  scoreReasons: string[];
  nowIso: string;
}): ReviewCandidate {
  const evidenceHash = computeEvidenceHash(params.evidence);
  const id = deterministicId("mr", `${params.kind}|${params.dedupeKey}`);
  return {
    id,
    dedupeKey: params.dedupeKey,
    channel: "memory",
    kind: params.kind,
    status: "pending",
    title: sanitizeMemoryText(params.title, 120),
    question: sanitizeMemoryText(params.question, 260),
    reason: sanitizeMemoryText(params.reason, 220),
    suggestedOptions: params.suggestedOptions,
    evidence: params.evidence.map((e) => ({
      ...e,
      ...(e.snippet ? { snippet: sanitizeMemoryText(e.snippet, 160) } : {}),
    })),
    evidenceHash,
    source: params.source ?? "jspace_scan",
    ...(params.sourceId ? { sourceId: params.sourceId } : {}),
    ...(params.project ? { project: params.project } : {}),
    scope: params.project ?? "global",
    ...(params.topic ? { topic: params.topic } : {}),
    score: params.score,
    scoreReasons: params.scoreReasons,
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
    surfacedCount: 0,
    trustPromoted: false,
  };
}

/** Run historical candidate detection over normalized canonical pages with
 *  strict time-series and lifecycle negative filtering. */
export function discoverHistoricalCandidates(params: DiscoverParams): ReviewCandidate[] {
  const { records, supersededSet, backlinkCounts, today, nowIso, activeProjectIds } = params;
  const staleDays = params.staleDays ?? 90;
  const todayMs = Date.parse(`${today}T00:00:00.000Z`);
  const isActiveProject = (proj: string | undefined): boolean =>
    proj ? (activeProjectIds ? activeProjectIds.has(proj) : true) : false;

  // Only inspect active, non-derived, non-superseded canonical pages.
  const activeRecords = records.filter(
    (r) => !r.isDerived && r.isActiveLifecycle && !supersededSet.has(r.page.slug),
  );
  const out: ReviewCandidate[] = [];

  // 1. Conflicting claims (same scope + same subject/qualifier, NOT distinct valid dates)
  const claimsByScope = new Map<string, Array<{ rec: ScannedPageRecord; claim: ClaimTuple }>>();
  for (const rec of activeRecords) {
    const scope = pageProject(rec) ?? "global";
    const claims = extractStructuredClaims(rec.parsed.body, rec.temporalKey);
    for (const claim of claims) {
      const bucketKey = `${scope}|${claim.subject}|${claim.qualifier}`;
      const list = claimsByScope.get(bucketKey) ?? [];
      list.push({ rec, claim });
      claimsByScope.set(bucketKey, list);
    }
  }
  for (const [bucketKey, entries] of claimsByScope) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i]!;
        const b = entries[j]!;
        if (a.rec.page.slug === b.rec.page.slug) continue;
        if (a.claim.value === b.claim.value) continue;
        if (isHistoricalEvolutionNotConflict(a.rec, b.rec)) continue;
        const proj = pageProject(a.rec) ?? pageProject(b.rec);
        const slugs = [a.rec.page.slug, b.rec.page.slug].sort();
        const { score, scoreReasons } = scoreCandidate("conflict", {
          activeProject: isActiveProject(proj),
          backlinks: Math.max(backlinkCounts.get(slugs[0]!) ?? 0, backlinkCounts.get(slugs[1]!) ?? 0),
        });
        out.push(
          makeCandidate({
            dedupeKey: `conflict:${bucketKey}:${slugs.join("+")}`,
            kind: "conflict",
            title: `Conflicting value for ${a.claim.subject} (${a.claim.qualifier})`,
            question: `${a.claim.subject} (${a.claim.qualifier}) differs: ${a.claim.value} vs ${b.claim.value}. Which one is current?`,
            reason: `Active canonical pages ${slugs[0]} and ${slugs[1]} state different values in overlapping scope`,
            suggestedOptions: ["correct", "keep_disputed", "archive"],
            evidence: [
              {
                slug: a.rec.page.slug,
                revision: a.rec.page.revision,
                snippet: a.claim.rawLine,
                updatedAt: a.rec.updatedAt,
              },
              {
                slug: b.rec.page.slug,
                revision: b.rec.page.revision,
                snippet: b.claim.rawLine,
                updatedAt: b.rec.updatedAt,
              },
            ],
            sourceId: a.rec.sourceId ?? b.rec.sourceId,
            project: proj,
            score,
            scoreReasons,
            nowIso,
          }),
        );
      }
    }
  }

  // 2. Duplicate canonical pages (matching normalized body or matching normalized title)
  const seenBody = new Map<string, ScannedPageRecord>();
  for (const rec of activeRecords) {
    const scope = pageProject(rec) ?? "global";
    const normBody = rec.parsed.body.replace(/\s+/g, " ").trim().toLowerCase();
    if (normBody.length < 16) continue;
    const key = `${scope}|${createHash("sha256").update(normBody, "utf-8").digest("hex")}`;
    const first = seenBody.get(key);
    if (!first) {
      seenBody.set(key, rec);
      continue;
    }
    const slugs = [first.page.slug, rec.page.slug].sort();
    const proj = pageProject(rec) ?? pageProject(first);
    const { score, scoreReasons } = scoreCandidate("duplicate", {
      activeProject: isActiveProject(proj),
      backlinks: backlinkCounts.get(rec.page.slug) ?? 0,
    });
    out.push(
      makeCandidate({
        dedupeKey: `duplicate:${slugs.join("+")}`,
        kind: "duplicate",
        title: `Duplicate canonical memory: ${slugs[0]} / ${slugs[1]}`,
        question: `${slugs[0]} and ${slugs[1]} carry identical content. Archive the redundant page?`,
        reason: "Two active canonical pages in the same scope share identical body content",
        suggestedOptions: ["archive", "correct", "dismiss"],
        evidence: [
          { slug: first.page.slug, revision: first.page.revision, snippet: first.parsed.body, updatedAt: first.updatedAt },
          { slug: rec.page.slug, revision: rec.page.revision, snippet: rec.parsed.body, updatedAt: rec.updatedAt },
        ],
        sourceId: rec.sourceId,
        project: proj,
        score,
        scoreReasons,
        nowIso,
      }),
    );
  }

  // Per-page checks: stale, ambiguity, gap, low_trust, obsolete
  for (const rec of activeRecords) {
    const proj = pageProject(rec);
    const bl = backlinkCounts.get(rec.page.slug) ?? 0;
    const baseEv: ReviewEvidence = {
      slug: rec.page.slug,
      revision: rec.page.revision,
      snippet: rec.parsed.body,
      updatedAt: rec.updatedAt,
    };

    // 3. Stale: explicit review_by/reevaluate_after past today, or old mutable project-state
    const reviewBy = rec.parsed.fields.review_by || rec.parsed.fields.reevaluate_after;
    const reviewDue = Boolean(reviewBy && reviewBy.slice(0, 10) <= today);
    const updatedMs = Date.parse(rec.updatedAt);
    const ageDays = Number.isFinite(updatedMs) && Number.isFinite(todayMs) ? (todayMs - updatedMs) / 86_400_000 : 0;
    const oldState = rec.parsed.fields.type === "project-state" && ageDays >= staleDays;
    if (reviewDue || oldState) {
      const { score, scoreReasons } = scoreCandidate("stale", { activeProject: isActiveProject(proj), backlinks: bl });
      out.push(
        makeCandidate({
          dedupeKey: `stale:${rec.page.slug}`,
          kind: "stale",
          title: `Stale status check: ${rec.page.slug}`,
          question: `${rec.page.slug} ${reviewDue ? `passed review date (${reviewBy})` : `has not been updated in ${Math.floor(ageDays)} days`}. Is it still current?`,
          reason: reviewDue ? `Explicit review_by=${reviewBy} reached` : "Mutable state card has gone stale without re-verification",
          suggestedOptions: ["correct", "archive", "defer"],
          evidence: [baseEv],
          sourceId: rec.sourceId,
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }

    // 4. Obsolete: explicit deprecation signal without lifecycle tag
    if (
      rec.parsed.fields.deprecated_candidate === "true" ||
      /\b(?:no longer used|obsolete|deprecated)\b|已废弃|不再适用/i.test(rec.parsed.body)
    ) {
      const { score, scoreReasons } = scoreCandidate("obsolete", { activeProject: isActiveProject(proj), backlinks: bl });
      out.push(
        makeCandidate({
          dedupeKey: `obsolete:${rec.page.slug}`,
          kind: "obsolete",
          title: `Potentially obsolete memory: ${rec.page.slug}`,
          question: `${rec.page.slug} looks deprecated/no longer applicable. Archive it from active recall?`,
          reason: "Page signals obsolescence while still tagged as active in GBrain",
          suggestedOptions: ["archive", "correct", "dismiss"],
          evidence: [baseEv],
          sourceId: rec.sourceId,
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }

    // 5. Ambiguity: unresolved TBD / unclear / hypothesis markers
    if (
      rec.parsed.fields.epistemic_status === "assumption" ||
      rec.parsed.fields.epistemic_status === "hypothesis" ||
      /\b(?:TBD|unclear|todo|tbd)\b|待定|待确认|边界不清/i.test(rec.parsed.body)
    ) {
      const { score, scoreReasons } = scoreCandidate("ambiguity", { activeProject: isActiveProject(proj), backlinks: bl });
      out.push(
        makeCandidate({
          dedupeKey: `ambiguity:${rec.page.slug}`,
          kind: "ambiguity",
          title: `Clarify ambiguity in ${rec.page.slug}`,
          question: `${rec.page.slug} still contains open assumptions/TBD markers. Can you clarify the concrete scope or boundary?`,
          reason: "Unresolved assumption or TBD marker left in active canonical memory",
          suggestedOptions: ["supplement", "correct", "defer"],
          evidence: [baseEv],
          sourceId: rec.sourceId,
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }

    // 6. Gap: decision page lacking Rationale/Constraints/Evidence
    const isDecision = rec.parsed.fields.type === "decision" || rec.page.type === "decision";
    if (isDecision && !hasDecisionRationale(rec.parsed.body)) {
      const { score, scoreReasons } = scoreCandidate("gap", { activeProject: isActiveProject(proj), backlinks: bl });
      out.push(
        makeCandidate({
          dedupeKey: `gap:${rec.page.slug}`,
          kind: "gap",
          title: `Decision lacks rationale: ${rec.page.slug}`,
          question: `Decision ${rec.page.slug} has no recorded rationale or constraint. What was the key reason?`,
          reason: "Active decision page lacks recorded rationale/constraints for future sessions",
          suggestedOptions: ["supplement", "defer", "dismiss"],
          evidence: [baseEv],
          sourceId: rec.sourceId,
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }

    // 7. Low trust: inferred & unreviewed page that is reused or critical state
    const isInferred = rec.page.origin === "inferred" || rec.parsed.fields.content_origin === "inferred";
    const isUnreviewed = rec.parsed.fields.reviewed_by !== "human_review";
    const highReuse = bl >= 2 || Number(rec.parsed.fields.reuse_count ?? "0") >= 3 || rec.parsed.fields.type === "project-state";
    if (isInferred && isUnreviewed && rec.page.trustTier !== "user_confirmed" && highReuse) {
      const { score, scoreReasons } = scoreCandidate("low_trust", { activeProject: isActiveProject(proj), backlinks: bl });
      out.push(
        makeCandidate({
          dedupeKey: `low_trust:${rec.page.slug}`,
          kind: "low_trust",
          title: `Verify inferred reused memory: ${rec.page.slug}`,
          question: `${rec.page.slug} was inferred automatically and is frequently referenced. Does it match reality?`,
          reason: "Reused inferred memory has no human verification receipt",
          suggestedOptions: ["correct", "supplement", "archive"],
          evidence: [baseEv],
          sourceId: rec.sourceId,
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }
  }

  // 8. Rule drift: repeated human corrections in the same project warrant checking whether an explicit policy/preference rule should be updated
  if (params.correctionCountsByProject) {
    for (const [proj, count] of params.correctionCountsByProject) {
      if (count < 2) continue;
      const { score, scoreReasons } = scoreCandidate("rule_drift", {
        activeProject: isActiveProject(proj),
        backlinks: count,
      });
      out.push(
        makeCandidate({
          dedupeKey: `rule_drift:${proj}`,
          kind: "rule_drift",
          title: `Repeated corrections in project ${proj} (${count})`,
          question: `You corrected ${proj} memories ${count} times recently. Should an explicit preference or project convention be updated?`,
          reason: `${count} prior explicit corrections suggest possible rule/convention drift`,
          suggestedOptions: ["supplement", "dismiss", "defer"],
          evidence: [{ ownerId: proj, snippet: `${count} corrections recorded` }],
          project: proj,
          score,
          scoreReasons,
          nowIso,
        }),
      );
    }
  }

  return out;
}
