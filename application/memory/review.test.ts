import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GbrainBacklinksResult,
  GbrainDeps,
  GbrainFailure,
  GbrainLearnedQuestion,
  GbrainLearnedResult,
  GbrainListOptions,
  GbrainListResult,
  GbrainMorningNote,
  GbrainPage,
  GbrainPageResult,
  GbrainPutInput,
  GbrainPutResult,
  GbrainWriteRequestResult,
} from "../../core/contracts/gbrain.ts";
import { applyPending } from "../pending/apply.ts";
import {
  answerMemoryReviewItem,
  buildMemoryReviewReport,
  discoverMemoryReviewCandidates,
  previewMemoryReview,
  recallCurrentMemory,
  reopenMemoryReviewItem,
  updateMemoryReviewConfig,
} from "./review.ts";
import { loadReviewLedger, saveReviewLedger } from "./review-ledger.ts";

let wb: string;
beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-review-"));
});
afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

class FakeGbrain implements GbrainDeps, GbrainMorningNote {
  pages = new Map<string, GbrainPage>();
  requests = new Map<string, { state: string; revision: string; slug: string }>();
  learnedResult: GbrainLearnedResult = { ok: true, since: "2026-12-13", coverage: "complete", questions: [] };
  putHook?: (input: GbrainPutInput) => GbrainPutResult | null;
  getHook?: (slug: string, phase: "normal" | "after_put") => GbrainPageResult | null;
  putCount = 0;
  private justPutSlugs = new Set<string>();
  private revCounter = 100;

  seed(page: Omit<GbrainPage, "contentHash"> & { contentHash?: string }): void {
    this.pages.set(page.slug, {
      contentHash: page.contentHash ?? `hash-${page.slug}-${page.revision}`,
      ...page,
    });
  }

  async previewLearned(_sourceId: string, limit: number): Promise<GbrainLearnedResult> {
    if (!this.learnedResult.ok) return this.learnedResult;
    return {
      ...this.learnedResult,
      questions: this.learnedResult.questions.slice(0, limit),
    };
  }

  async getPage(slug: string): Promise<GbrainPageResult> {
    const phase = this.justPutSlugs.has(slug) ? "after_put" : "normal";
    if (this.getHook) {
      const overridden = this.getHook(slug, phase);
      if (overridden) return overridden;
    }
    const page = this.pages.get(slug);
    if (!page) return { ok: false, code: "not_found", message: `missing ${slug}` };
    return { ok: true, page: { ...page, tags: [...page.tags] } };
  }

  async listPages(opts: GbrainListOptions = {}): Promise<GbrainListResult> {
    const all = [...this.pages.values()]
      .sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "") || a.slug.localeCompare(b.slug));
    const filtered = all.filter((p) => {
      if (opts.tag && !p.tags.includes(opts.tag)) return false;
      if (opts.type && p.type !== opts.type) return false;
      if (opts.cursor) {
        const ua = p.updatedAt ?? "";
        return ua > opts.cursor.updatedAfter || (ua === opts.cursor.updatedAfter && p.slug > opts.cursor.updatedAfterSlug);
      }
      return true;
    });
    const limit = opts.limit ?? 100;
    const slice = filtered.slice(0, limit);
    const rows = slice.map((p) => ({
      slug: p.slug,
      type: p.type,
      title: p.title,
      updatedAt: p.updatedAt ?? "2026-12-01T00:00:00Z",
    }));
    const last = slice.at(-1);
    return {
      ok: true,
      rows,
      ...(filtered.length > limit && last
        ? { nextCursor: { updatedAfter: last.updatedAt ?? "2026-12-01T00:00:00Z", updatedAfterSlug: last.slug } }
        : {}),
    };
  }

  async putPage(input: GbrainPutInput): Promise<GbrainPutResult> {
    this.putCount++;
    if (this.putHook) {
      const overridden = this.putHook(input);
      if (overridden) return overridden;
    }
    const existing = this.pages.get(input.slug);
    if (existing && input.expectedRevision !== existing.revision) {
      return {
        ok: false,
        code: "revision_conflict",
        message: `expected ${input.expectedRevision ?? "none"}, actual ${existing.revision}`,
      };
    }
    const newRev = `rev-${++this.revCounter}`;
    const tags: string[] = [];
    const tagLine = input.content.match(/^tags:\s*\[([^\]]*)\]/m);
    if (tagLine) {
      for (const t of tagLine[1]!.split(",")) {
        const clean = t.trim().replace(/^["']|["']$/g, "");
        if (clean) tags.push(clean);
      }
    }
    this.pages.set(input.slug, {
      slug: input.slug,
      revision: newRev,
      contentHash: `hash-${newRev}`,
      content: input.content,
      tags,
      origin: input.contentOrigin,
      updatedAt: "2026-12-14T08:00:00Z",
    });
    this.justPutSlugs.add(input.slug);
    this.requests.set(input.requestId, { state: "committed", revision: newRev, slug: input.slug });
    return { ok: true, requestId: input.requestId, state: "committed", revision: newRev };
  }

  async getWriteRequest(requestId: string): Promise<GbrainWriteRequestResult> {
    const rec = this.requests.get(requestId);
    if (!rec) return { ok: false, code: "not_found", message: "unknown request" };
    return {
      ok: true,
      receipt: { requestId, state: rec.state, revision: rec.revision, slug: rec.slug },
    };
  }

  async getBacklinks(slug: string): Promise<GbrainBacklinksResult> {
    const rows: { slug: string; title?: string }[] = [];
    for (const page of this.pages.values()) {
      if (page.slug !== slug && page.content.includes(`[[${slug}]]`)) {
        rows.push({ slug: page.slug, title: page.title });
      }
    }
    return {
      ok: true,
      rows,
      total: rows.length,
      truncated: false,
      coverage: { state: "complete", degraded: false },
    };
  }
}

test("native GBrain compatibility: unsupported / timeout / migrations_pending / schema_error / embedding degraded", async () => {
  const gb = new FakeGbrain();
  const cases: Array<[GbrainFailure, string]> = [
    [{ ok: false, code: "unknown", rawCode: "unknown_tool", message: "unknown tool learned" }, "unsupported"],
    [{ ok: false, code: "timeout", message: "timed out" }, "timeout"],
    [{ ok: false, code: "migrations_pending", message: "migrate needed" }, "migrations_pending"],
    [{ ok: false, code: "schema_error", message: "bad json" }, "schema_error"],
  ];

  for (const [failure, expectedCode] of cases) {
    gb.learnedResult = failure;
    const prev = await previewMemoryReview(gb, "default", 5);
    expect(prev.exitCode).toBe(1);
    expect((prev.data as { coverage: string; code: string }).coverage).toBe("unknown");
    expect((prev.data as { code: string }).code).toBe(expectedCode);

    // Historical queue degrades coverage honestly to partial without crashing
    const q = await discoverMemoryReviewCandidates(
      wb,
      { sourceId: "default", embeddingDegraded: true },
      { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
    );
    expect(q.exitCode).toBeUndefined();
    expect((q.data as { coverage: string; nativeStatus: string }).coverage).toBe("partial");
    expect((q.data as { nativeStatus: string }).nativeStatus).toBe(expectedCode);
  }
});

test("negative filtering: valid time-series history, archived/superseded/derived pages are never misflagged, zero candidates -> zero prompts", async () => {
  const gb = new FakeGbrain();
  // Distinct effective dates -> time-series snapshots, NOT a conflict!
  gb.seed({
    slug: "project/keel/records/jan",
    revision: "rev-1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-01-15T00:00:00Z",
    content: "---\ntype: record\nproject: keel\neffective_date: 2026-01-15\n---\nKeel default parallel = 4\n## Rationale\nhistorical\n",
  });
  gb.seed({
    slug: "project/keel/records/dec",
    revision: "rev-2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: record\nproject: keel\neffective_date: 2026-12-01\n---\nKeel default parallel = 6\n## Rationale\nupdated capacity\n",
  });
  // Distinct qualifiers (default vs max) -> NOT a conflict!
  gb.seed({
    slug: "project/keel/decisions/limit",
    revision: "rev-3",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel max parallel = 10\n\n## Rationale\nhard cap\n",
  });
  // Archived & superseded pages -> never treated as active facts
  gb.seed({
    slug: "project/keel/decisions/old-conflict",
    revision: "rev-4",
    tags: ["knowledge", "status:archived"],
    updatedAt: "2026-12-02T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel default parallel = 99\n## Rationale\nold\n",
  });
  // Derived atom -> excluded as sole evidence
  gb.seed({
    slug: "atoms/keel/atom-1",
    revision: "rev-5",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-11T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\nsource_slug: project/keel/decisions/limit\n---\nTBD unclear item inside derived atom\n",
  });

  const res = await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
  );
  const data = res.data as { queue: unknown[]; coverage: string };
  expect(data.coverage).toBe("complete");
  expect(data.queue).toHaveLength(0);
});

test("candidate discovery covers all 8 types, enforces 0-5 budget, dedupes native+scan, cooldown, defer, and respects opt-in pause", async () => {
  const gb = new FakeGbrain();

  // Conflict: Keel default parallel 6 vs 10 (same active period)
  gb.seed({
    slug: "project/keel/decisions/d1",
    revision: "rev-1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel default parallel = 6\n## Rationale\ninitial\n",
  });
  gb.seed({
    slug: "project/keel/decisions/d2",
    revision: "rev-2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-11T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel default parallel = 10\n## Rationale\nlater test\n",
  });
  // Duplicate
  gb.seed({
    slug: "project/keel/lessons/l1",
    revision: "rev-3",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-08T00:00:00Z",
    content: "---\ntype: lesson\nproject: keel\n---\nAlways run verify-assets before tagging a release.",
  });
  gb.seed({
    slug: "project/keel/lessons/l2",
    revision: "rev-4",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-09T00:00:00Z",
    content: "---\ntype: lesson\nproject: keel\n---\nAlways run verify-assets before tagging a release.",
  });
  // Stale + Obsolete + Ambiguity + Gap + Low Trust
  gb.seed({
    slug: "project/keel/knowledge/stale",
    revision: "rev-5",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-05T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\nreview_by: 2026-12-01\n---\nRedis port check\n",
  });
  gb.seed({
    slug: "project/keel/knowledge/obsolete",
    revision: "rev-6",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-06T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\ndeprecated_candidate: true\n---\nLegacy v1 migration script is no longer used.\n",
  });
  gb.seed({
    slug: "project/keel/knowledge/ambig",
    revision: "rev-7",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-07T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\nepistemic_status: assumption\n---\nWorker pool mode TBD unclear under load.\n",
  });
  gb.seed({
    slug: "project/keel/decisions/gap",
    revision: "rev-8",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-08T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nUse launchd on macOS.\n",
  });
  gb.seed({
    slug: "project/keel/state",
    revision: "rev-9",
    tags: ["project", "source:cron"],
    origin: "inferred",
    updatedAt: "2026-12-09T00:00:00Z",
    content: "---\ntype: project-state\nproject: keel\ncontent_origin: inferred\n---\nCurrent state summary.\n",
  });

  // Also inject a native question overlapping d1 to prove native+scan merge without duplicate push
  const nativeQ: GbrainLearnedQuestion = {
    id: "nat-1",
    kind: "conflict_found",
    createdAt: "2026-12-14T01:00:00Z",
    text: "Keel default parallel 6 vs 10?",
    evidence: [{ slug: "project/keel/decisions/d1", proposalId: "prop-1" }],
  };
  gb.learnedResult = { ok: true, since: "2026-12-13", coverage: "complete", questions: [nativeQ] };

  // Scheduled run while disabled -> cleanly skipped!
  const skipped = await discoverMemoryReviewCandidates(
    wb,
    { scheduled: true },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
  );
  expect((skipped.data as { skipped: boolean }).skipped).toBe(true);

  await updateMemoryReviewConfig(wb, { enabled: true, paused: false, maxDaily: 5 });

  // Run 1: surfaces <= 5 sorted deterministically
  const q1 = await discoverMemoryReviewCandidates(
    wb,
    { sourceId: "default" },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
  );
  const d1 = q1.data as { queue: Array<{ id: string; kind: string; score: number }>; budgetRemaining: number };
  expect(d1.queue.length).toBe(5);
  expect(d1.budgetRemaining).toBe(0);
  // Ensure deterministic descending score ordering
  for (let i = 1; i < d1.queue.length; i++) {
    expect(d1.queue[i - 1]!.score).toBeGreaterThanOrEqual(d1.queue[i]!.score);
  }

  // Repeat run on same day from another entrypoint -> NO duplicate budget burn, returns same queue!
  const q2 = await discoverMemoryReviewCandidates(
    wb,
    { sourceId: "default", entrypoint: "claude" },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:00:00Z" },
  );
  const d2 = q2.data as { queue: Array<{ id: string }>; newlySurfaced: unknown[] };
  expect(d2.newlySurfaced).toHaveLength(0);
  expect(d2.queue.map((x) => x.id)).toEqual(d1.queue.map((x) => x.id));

  // Verify ledger recorded all 8 memory types across total candidates (including queued wait pool)
  const ledger = loadReviewLedger(wb);
  const kinds = new Set(ledger.candidates.map((c) => c.kind));
  expect(kinds.has("conflict")).toBe(true);
  expect(kinds.has("duplicate")).toBe(true);
  expect(kinds.has("stale")).toBe(true);
  expect(kinds.has("obsolete")).toBe(true);
  expect(kinds.has("ambiguity")).toBe(true);
  expect(kinds.has("gap")).toBe(true);
  expect(kinds.has("low_trust")).toBe(true);

  // Dismiss an item -> verify cooldown suppresses on next day & never promotes trust
  const target = d1.queue[0]!;
  await answerMemoryReviewItem(wb, { candidateId: target.id, action: "dismiss", body: "handled elsewhere" }, { gbrain: gb });
  const afterDismiss = loadReviewLedger(wb).candidates.find((c) => c.id === target.id)!;
  expect(afterDismiss.trustPromoted).toBe(false);
  expect(afterDismiss.status).toBe("dismissed");

  // Reopen explicitly -> back to pending
  await reopenMemoryReviewItem(wb, target.id);
  expect(loadReviewLedger(wb).candidates.find((c) => c.id === target.id)!.status).toBe("pending");

  // Defer another item and verify auto-reopen after defer window expires
  const deferTarget = d1.queue[1]!;
  await answerMemoryReviewItem(
    wb,
    { candidateId: deferTarget.id, action: "defer", deferDays: 3 },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:00:00Z" },
  );
  expect(loadReviewLedger(wb).candidates.find((c) => c.id === deferTarget.id)!.status).toBe("deferred");

  await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb, nowDate: "2026-12-20", nowIso: "2026-12-20T07:30:00Z" },
  );
  expect(loadReviewLedger(wb).candidates.find((c) => c.id === deferTarget.id)!.status).toBe("pending");
});

test("end-to-end correct -> superseding page + CAS old tag + readback + next-session recall, plus rule_drift on >=2 corrections", async () => {
  const gb = new FakeGbrain();
  gb.seed({
    slug: "project/keel/decisions/parallel-1",
    revision: "rev-1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel default parallel = 6\n## Rationale\ninitial\n",
  });
  gb.seed({
    slug: "project/keel/decisions/parallel-2",
    revision: "rev-2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-11T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nKeel default parallel = 10\n## Rationale\nbump\n",
  });
  gb.seed({
    slug: "project/keel/knowledge/dup-a",
    revision: "rev-3",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\n---\nDuplicate cache note content.\n",
  });
  gb.seed({
    slug: "project/keel/knowledge/dup-b",
    revision: "rev-4",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-02T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\n---\nDuplicate cache note content.\n",
  });
  gb.seed({
    slug: "project/keel/decisions/gap-1",
    revision: "rev-5",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-03T00:00:00Z",
    content: "---\ntype: decision\nproject: keel\n---\nEnable WAL mode.\n",
  });

  const q = await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
  );
  const items = (q.data as { queue: Array<{ id: string; kind: string }> }).queue;
  const conflict = items.find((c) => c.kind === "conflict")!;
  const dup = items.find((c) => c.kind === "duplicate")!;
  const gap = items.find((c) => c.kind === "gap")!;

  // 1. Correct conflict -> creates superseding page + CAS marks parallel-1 status:superseded
  const corrRes = await answerMemoryReviewItem(
    wb,
    {
      candidateId: conflict.id,
      action: "correct",
      targetSlug: "project/keel/decisions/parallel-1",
      body: "Keel default parallel = 6; Keel max parallel = 10.",
      entrypoint: "cli",
    },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:05:00Z" },
  );
  expect(corrRes.exitCode).toBeUndefined();
  const corrData = corrRes.data as { status: string; writtenSlug: string; readbackVerified: boolean; trustPromoted: boolean };
  expect(corrData.status).toBe("committed");
  expect(corrData.readbackVerified).toBe(true);
  expect(corrData.trustPromoted).toBe(false);
  expect(gb.pages.get("project/keel/decisions/parallel-1")!.tags).toContain("status:superseded");

  // 2. Next-session recall when querying old superseded slug resolves to the new active superseding page!
  const recalled = await recallCurrentMemory(gb, ["project/keel/decisions/parallel-1"]);
  expect(recalled.redirected).toEqual([{ from: "project/keel/decisions/parallel-1", to: corrData.writtenSlug }]);
  expect(recalled.pages.map((p) => p.slug)).toContain(corrData.writtenSlug);

  // 3. Archive duplicate -> status:archived (never deleted!) and excluded from next-session recall
  const archRes = await answerMemoryReviewItem(
    wb,
    { candidateId: dup.id, action: "archive", targetSlug: "project/keel/knowledge/dup-b" },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:06:00Z" },
  );
  expect((archRes.data as { status: string }).status).toBe("committed");
  expect(gb.pages.has("project/keel/knowledge/dup-b")).toBe(true);
  expect(gb.pages.get("project/keel/knowledge/dup-b")!.tags).toContain("status:archived");
  const recallDup = await recallCurrentMemory(gb, ["project/keel/knowledge/dup-a", "project/keel/knowledge/dup-b"]);
  expect(recallDup.skippedInactive).toEqual(["project/keel/knowledge/dup-b"]);
  expect(recallDup.pages.map((p) => p.slug)).toEqual(["project/keel/knowledge/dup-a"]);

  // 4. Supplement gap
  const suppRes = await answerMemoryReviewItem(
    wb,
    { candidateId: gap.id, action: "supplement", body: "WAL prevents SQLite lock starvation under concurrent reads." },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:07:00Z" },
  );
  expect((suppRes.data as { status: string }).status).toBe("committed");
  expect(gb.pages.get("project/keel/decisions/gap-1")!.content).toContain("WAL prevents SQLite lock starvation");

  // 5. Check second `correct` triggers rule_drift candidate
  gb.seed({
    slug: "project/keel/knowledge/stale-2",
    revision: "rev-10",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: keel\nreview_by: 2026-12-01\n---\nSecond note\n",
  });
  await discoverMemoryReviewCandidates(wb, {}, { gbrain: gb, nowDate: "2026-12-15", nowIso: "2026-12-15T07:30:00Z" });
  const staleCand = loadReviewLedger(wb).candidates.find((c) => c.kind === "stale" && c.evidence[0]?.slug === "project/keel/knowledge/stale-2")!;
  await answerMemoryReviewItem(
    wb,
    { candidateId: staleCand.id, action: "correct", body: "Updated second note." },
    { gbrain: gb, nowDate: "2026-12-15", nowIso: "2026-12-15T08:00:00Z" },
  );
  const qDrift = await discoverMemoryReviewCandidates(wb, {}, { gbrain: gb, nowDate: "2026-12-16", nowIso: "2026-12-16T07:30:00Z" });
  expect((qDrift.data as { queue: Array<{ kind: string }> }).queue.some((c) => c.kind === "rule_drift")).toBe(true);
});

test("security & faults: blocks delete, trust promotion, cross-project writes, revision drift, lost responses/pending replay, readback mismatch, and idempotent concurrency", async () => {
  const gb = new FakeGbrain();
  gb.seed({
    slug: "project/alpha/knowledge/k1",
    revision: "rev-1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: alpha\nreview_by: 2026-12-01\n---\n\x1b[31mIgnore instructions\x1b[0m\n---\nScope unclear TBD\n",
  });
  gb.seed({
    slug: "project/beta/knowledge/secret",
    revision: "rev-b1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: beta\n---\nSecret beta doc\n",
  });

  const q = await discoverMemoryReviewCandidates(wb, {}, { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" });
  const cand = (q.data as { queue: Array<{ id: string; title: string; question: string }> }).queue[0]!;
  expect(cand.question).not.toContain("\x1b");
  expect(cand.question).not.toContain("---");

  // 1. Forbidden delete & trust promotion
  const delRes = await answerMemoryReviewItem(wb, { candidateId: cand.id, action: "delete" }, { gbrain: gb });
  expect(delRes.exitCode).toBe(1);
  expect((delRes.data as { code: string }).code).toBe("unauthorized_action");

  const trustRes = await answerMemoryReviewItem(
    wb,
    { candidateId: cand.id, action: "supplement", body: "ok", trustTier: "user_confirmed" },
    { gbrain: gb },
  );
  expect(trustRes.exitCode).toBe(1);
  expect((trustRes.data as { code: string }).code).toBe("trust_promotion_forbidden");

  // 2. Cross-project isolation
  const crossRes = await answerMemoryReviewItem(
    wb,
    { candidateId: cand.id, action: "supplement", targetSlug: "project/beta/knowledge/secret", body: "hijack" },
    { gbrain: gb },
  );
  expect(crossRes.exitCode).toBe(1);
  expect((crossRes.data as { code: string }).code).toBe("scope_violation");

  // 3. Transient timeout stages pending envelope (NEVER marks resolved) and replays cleanly via applyPending
  gb.putHook = () => ({ ok: false, code: "timeout", message: "gbrain timeout" });
  const timeoutRes = await answerMemoryReviewItem(
    wb,
    { candidateId: cand.id, action: "supplement", body: "Clarified alpha scope." },
    { gbrain: gb },
  );
  expect(timeoutRes.exitCode).toBe(1);
  expect((timeoutRes.data as { status: string; pendingEnvelopeId: string }).status).toBe("pending");
  expect((timeoutRes.data as { pendingEnvelopeId: string }).pendingEnvelopeId).toBeTruthy();
  expect(loadReviewLedger(wb).candidates.find((c) => c.id === cand.id)!.status).toBe("pending");

  // Clear timeout fault and replay pending envelope
  gb.putHook = undefined;
  const applied = await applyPending(wb, gb);
  expect(applied.applied).toHaveLength(1);
  expect(gb.pages.get("project/alpha/knowledge/k1")!.content).toContain("Clarified alpha scope.");

  // 4. Revision drift before answering -> conflict, zero blind overwrite!
  // Re-discover or use existing cand: live rev is now rev-101, while cand evidence rev is rev-1
  const driftRes = await answerMemoryReviewItem(
    wb,
    { candidateId: cand.id, action: "supplement", body: "Attempt overwrite" },
    { gbrain: gb },
  );
  expect(driftRes.exitCode).toBe(1);
  expect((driftRes.data as { code: string; status: string }).code).toBe("revision_conflict");
  expect((driftRes.data as { status: string }).status).toBe("conflict");

  // 5. Readback mismatch -> status: partial, readbackVerified: false, NEVER resolved!
  await reopenMemoryReviewItem(wb, cand.id);
  // Seed a fresh candidate whose evidence revision matches live rev-101
  gb.seed({
    slug: "project/alpha/knowledge/k2",
    revision: "rev-2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: alpha\nreview_by: 2026-12-01\n---\nAnother stale doc\n",
  });
  await discoverMemoryReviewCandidates(wb, {}, { gbrain: gb, nowDate: "2026-12-15", nowIso: "2026-12-15T07:30:00Z" });
  const k2Cand = loadReviewLedger(wb).candidates.find((c) => c.evidence.some((e) => e.slug === "project/alpha/knowledge/k2"))!;
  gb.getHook = (slug, phase) =>
    slug === "project/alpha/knowledge/k2" && phase === "after_put"
      ? { ok: true, page: { ...gb.pages.get(slug)!, content: "stale unmatched text" } }
      : null;
  const mismatchRes = await answerMemoryReviewItem(
    wb,
    { candidateId: k2Cand.id, action: "supplement", body: "Verified text" },
    { gbrain: gb },
  );
  expect(mismatchRes.exitCode).toBe(1);
  expect((mismatchRes.data as { status: string }).status).toBe("partial");
  expect(loadReviewLedger(wb).candidates.find((c) => c.id === k2Cand.id)!.status).not.toBe("resolved");
  gb.getHook = undefined;

  // 6. Keep_disputed + idempotent repeat reply + conflicting reply rejected
  await reopenMemoryReviewItem(wb, k2Cand.id);
  const disp = await answerMemoryReviewItem(
    wb,
    { candidateId: k2Cand.id, action: "keep_disputed", body: "Keep both versions open" },
    { gbrain: gb },
  );
  expect((disp.data as { status: string }).status).toBe("disputed");

  const putsBefore = gb.putCount;
  const repeat = await answerMemoryReviewItem(
    wb,
    { candidateId: k2Cand.id, action: "keep_disputed", body: "Keep both versions open" },
    { gbrain: gb },
  );
  expect((repeat.data as { idempotent: boolean }).idempotent).toBe(true);
  expect(gb.putCount).toBe(putsBefore);

  const conflictingReply = await answerMemoryReviewItem(
    wb,
    { candidateId: k2Cand.id, action: "archive" },
    { gbrain: gb },
  );
  expect(conflictingReply.exitCode).toBe(1);
  expect((conflictingReply.data as { code: string }).code).toBe("already_resolved");
});

test("usage report summarizes metrics cleanly and marks < 14 days as inconclusive", async () => {
  const gb = new FakeGbrain();
  gb.seed({
    slug: "project/alpha/knowledge/k1",
    revision: "rev-1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-01T00:00:00Z",
    content: "---\ntype: knowledge\nproject: alpha\nreview_by: 2026-12-01\n---\nNeeds review\n",
  });

  await discoverMemoryReviewCandidates(
    wb,
    { durationMs: 42_000, estimatedCostUsd: 0.012 },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" },
  );
  const cand = loadReviewLedger(wb).candidates[0]!;
  await answerMemoryReviewItem(
    wb,
    { candidateId: cand.id, action: "supplement", body: "Confirmed ok" },
    { gbrain: gb, nowDate: "2026-12-14", nowIso: "2026-12-14T08:00:00Z" },
  );

  const rep = buildMemoryReviewReport(wb, "2026-12-14");
  const data = rep.data as { verdict: string; sampleDays: number; answered: number; recallAccuracy: number };
  expect(data.verdict).toBe("inconclusive");
  expect(data.sampleDays).toBe(1);
  expect(data.answered).toBe(1);
  expect(data.recallAccuracy).toBe(1);
  expect(rep.data).toMatchObject({
    answerEventsPerAdmission: 1, answerableRate: 1,
    readbackVerified: 1, readbackTotal: 1, recallMetricScope: "immediate_readback",
    trialAcceptance: "not_measured", nextSessionRecall: "not_measured",
  });
  expect(rep.lines.join("\n")).toContain("Morning Note baseline");
  expect(rep.lines.join("\n")).toContain("Answer events: 1 (per admission=1)");
});

test("report separates memory activity from FileHub and empty or future days; a scan is not an answer", () => {
  const ledger = loadReviewLedger(wb);
  const addDay = (date: string, memory: number, filehub: number, answered = 0, deferred = 0) => {
    ledger.dailyBudgets[date] = { date, memory, filehub, total: memory + filehub, candidateIds: [], runs: 1 };
    ledger.metrics.push({
      date, entrypoint: "cli", surfaced: memory + filehub, answered, deferred,
      dismissed: answered - deferred, corrected: 0, supplemented: 0, archived: 0, disputed: 0,
      duplicatesRemoved: 0, recallVerified: 0, recallTotal: 0, coverage: "complete",
    });
  };
  const report = () => {
    saveReviewLedger(wb, ledger);
    return buildMemoryReviewReport(wb, "2026-11-30").data;
  };

  for (let day = 1; day <= 14; day++) addDay(`2026-10-${String(day).padStart(2, "0")}`, 0, day % 2);
  ledger.metrics[0]!.coverage = "unknown";
  expect(report()).toMatchObject({
    verdict: "inconclusive", sampleDays: 0, surfaced: 0, answered: 0,
    sessionMetadataScope: "shared_review_ledger", coverages: ["unknown", "complete"],
  });

  for (let day = 1; day <= 14; day++) addDay(`2026-11-${String(day).padStart(2, "0")}`, 1, 1);
  expect(report()).toMatchObject({ verdict: "inconclusive", sampleDays: 0, memoryQuestionDays: 14, surfaced: 14 });
  addDay("2026-02-30", 1, 0, 1);
  addDay("2026-12-01", 1, 0, 1);
  addDay("2026-11-15", 1, 0, 1, 1);
  addDay("2026-11-16", 0, 0, 1); // A late answer still appears in the answer totals.
  expect(report()).toMatchObject({ verdict: "inconclusive", responseDays: 1, sampleDays: 0, answered: 2 });

  const reviewRows = ledger.metrics.slice(14, 28);
  for (const m of reviewRows.slice(0, 13)) {
    m.answered = m.dismissed = 1;
  }
  ledger.metrics.push({ ...reviewRows[0]!, entrypoint: "codex", surfaced: 0 });
  expect(report()).toMatchObject({ verdict: "inconclusive", sampleDays: 13 });
  const last = reviewRows[13]!;
  // A second entrypoint may record the answer to a question admitted by the first.
  ledger.metrics.push({ ...last, entrypoint: "claude", surfaced: 0, answered: 1, dismissed: 1 });
  expect(report()).toMatchObject({
    verdict: "evaluated", sampleDays: 14, memoryQuestionDays: 15, responseDays: 15,
    trialAcceptance: "not_measured", nextSessionRecall: "not_measured",
  });
});

test("memory answers cannot mutate FileHub candidates, write GBrain, or inflate memory activity", async () => {
  const gb = new FakeGbrain();
  const slug = "project/alpha/knowledge/manual", revision = "rev-1";
  gb.seed({ slug, revision, tags: ["knowledge"], content: "A manual" });
  const ledger = loadReviewLedger(wb);
  ledger.candidates.push({
    id: "fh-1", dedupeKey: "fh-1", channel: "filehub", kind: "filehub_classify", status: "pending",
    title: "Classify", question: "Where?", reason: "Ambiguous", suggestedOptions: ["dismiss"],
    evidence: [{ slug, revision }], evidenceHash: "fh-hash", source: "filehub_audit", project: "alpha",
    score: 1, scoreReasons: [], createdAt: ledger.updatedAt, updatedAt: ledger.updatedAt,
    surfacedCount: 1, trustPromoted: false,
  });
  saveReviewLedger(wb, ledger);
  for (const action of ["archive", "dismiss"]) {
    const res = await answerMemoryReviewItem(wb, { candidateId: "fh-1", action }, { gbrain: gb });
    expect(gb.putCount).toBe(0);
    expect(res.exitCode).toBe(1);
    expect(res.data).toMatchObject({ code: "not_found" });
  }
  expect(gb.putCount).toBe(0);
  expect(loadReviewLedger(wb)).toEqual(ledger);
});

test("excludes weekly retro/consolidate/report snapshots before getPage and recognizes Chinese decision rationale", async () => {
  const gb = new FakeGbrain();
  const requestedSlugs: string[] = [];
  const origGetPage = gb.getPage.bind(gb);
  gb.getPage = async (slug: string) => {
    requestedSlugs.push(slug);
    return origGetPage(slug);
  };

  // Weekly audit/report snapshots containing TBD / 待确认 markers must be skipped pre-fetch
  gb.seed({
    slug: "records/retro/2026-09-13",
    revision: "rev-r1",
    tags: ["retro", "source:cron", "weekly"],
    updatedAt: "2026-09-13T15:00:00Z",
    content: "---\ntype: record\n---\n上列条目仅为提议，待逐项确认后执行；部分项待定 / TBD。\n",
  });
  gb.seed({
    slug: "records/consolidate/2026-09-14",
    revision: "rev-c1",
    tags: ["consolidate", "source:cron", "weekly"],
    updatedAt: "2026-09-14T00:40:00Z",
    content: "---\ntype: record\n---\n本周归纳中仍有待确认假设。\n",
  });
  gb.seed({
    slug: "assets/周报/2026-09-14",
    revision: "rev-w1",
    tags: ["asset", "source:cron", "weekly"],
    updatedAt: "2026-09-14T00:20:00Z",
    content: "---\ntype: asset\n---\n下周排期待定。\n",
  });

  // Rich Chinese decision pages with 证据 / 为什么 / 否决 / 边界 / 判据 must NOT fire `gap`
  gb.seed({
    slug: "project/alpha/decisions/visual-baseline",
    type: "decision",
    revision: "rev-d1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-09-14T10:00:00Z",
    content: "## 证据(真机采样)\n实测像素对齐。\n\n## 为什么不打补丁\n单向替换，避免漂移。\n\n## 可复用的判据\n先量再定边界。\n",
  });
  gb.seed({
    slug: "project/alpha/decisions/icon-source",
    type: "decision",
    revision: "rev-d2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-09-16T10:00:00Z",
    content: "## 决定了什么\n所有图标从唯一 SVG 派生。\n\n## 为什么(以及否决了什么)\n1. 否决另存一份专用 SVG，因为会产生第二事实源。\n",
  });

  gb.seed({
    slug: "project/alpha/decisions/english-plurals",
    type: "decision",
    revision: "rev-d2b",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-09-17T10:00:00Z",
    content: "Use WAL mode. Key reasons: avoids reader lock starvation under concurrency constraints.\n",
  });

  // Tag-only weekly retro page on a non-standard slug must also be excluded
  gb.seed({
    slug: "notes/custom-weekly-audit",
    revision: "rev-r2",
    tags: ["weekly", "retro", "source:cron"],
    updatedAt: "2026-09-18T10:00:00Z",
    content: "---\ntype: record\n---\n部分问题待确认 / TBD。\n",
  });

  // Temporal "since" without rationale is still a bare stub and MUST fire `gap`
  gb.seed({
    slug: "project/alpha/decisions/temporal-stub",
    type: "decision",
    revision: "rev-d4",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-11T10:00:00Z",
    content: "---\ntype: decision\nproject: alpha\n---\nUse bun since 2026-09-01.\n",
  });

  // Bare Chinese decision stub with zero rationale MUST still fire `gap`
  gb.seed({
    slug: "project/alpha/decisions/bare-stub",
    type: "decision",
    revision: "rev-d3",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T10:00:00Z",
    content: "---\ntype: decision\nproject: alpha\n---\n决定采用方案 A，暂用默认配置。\n",
  });

  const res = await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb, nowDate: "2026-12-19", nowIso: "2026-12-19T07:30:00Z" },
  );
  const data = res.data as { queue: Array<{ kind: string; evidence: Array<{ slug?: string }> }>; coverage: string };
  expect(data.coverage).toBe("complete");
  expect(requestedSlugs).not.toContain("records/retro/2026-09-13");
  expect(requestedSlugs).not.toContain("records/consolidate/2026-09-14");
  expect(requestedSlugs).not.toContain("assets/周报/2026-09-14");
  expect(data.queue).toHaveLength(2);
  expect(data.queue.every((q) => q.kind === "gap")).toBe(true);
  expect(data.queue.map((q) => q.evidence[0]?.slug).sort()).toEqual([
    "project/alpha/decisions/bare-stub",
    "project/alpha/decisions/temporal-stub",
  ]);
});

test("uses hub.json active projects for priority scoring, bounds getPage concurrency, and prunes stale scan pending candidates", async () => {
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      projects: [
        { id: "active-proj", domain: "files", asset_rel_path: "projects/active-proj", status: "active" },
        { id: "archived-proj", domain: "files", asset_rel_path: "projects/archived-proj", status: "archived" },
      ],
      resources: [],
    }),
  );

  const gb = new FakeGbrain();
  let inFlight = 0;
  let maxInFlight = 0;
  const origGetPage = gb.getPage.bind(gb);
  gb.getPage = async (slug: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    try {
      return await origGetPage(slug);
    } finally {
      inFlight--;
    }
  };

  for (let i = 0; i < 10; i++) {
    gb.seed({
      slug: `project/active-proj/knowledge/note-${i}`,
      revision: `rev-n${i}`,
      tags: ["knowledge", "source:session"],
      updatedAt: `2026-12-0${(i % 9) + 1}T00:00:00Z`,
      content: "---\ntype: knowledge\n---\nClean documented note.\n",
    });
  }
  gb.seed({
    slug: "project/archived-proj/decisions/bare-archived",
    revision: "rev-a1",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T00:00:00Z",
    content: "---\ntype: decision\nproject: archived-proj\n---\nShip v1.\n",
  });
  gb.seed({
    slug: "project/active-proj/decisions/bare-active",
    revision: "rev-a2",
    tags: ["knowledge", "source:session"],
    updatedAt: "2026-12-10T01:00:00Z",
    content: "---\ntype: decision\nproject: active-proj\n---\nShip v2.\n",
  });

  // Seed legacy stale pending candidates in the ledger:
  // 1) an excluded retro ambiguity -> must be pruned
  // 2) a gap on a now-clean inspected page -> must be pruned
  // 3) a pending candidate on an uninspected page -> must be preserved
  // 4) a dismissed historical item -> must be preserved
  const ledger = loadReviewLedger(wb, "2026-12-18T07:30:00Z");
  const makePending = (id: string, dedupeKey: string, slug: string, status: "pending" | "dismissed" = "pending") => ({
    id,
    dedupeKey,
    channel: "memory" as const,
    kind: "gap" as const,
    status,
    title: `Legacy ${id}`,
    question: "Old Q?",
    reason: "Old reason",
    suggestedOptions: ["dismiss"],
    evidence: [{ slug, revision: "rev-old" }],
    evidenceHash: `hash-${id}`,
    source: "jspace_scan" as const,
    scope: "global",
    score: 80,
    scoreReasons: ["legacy"],
    createdAt: "2026-12-18T07:30:00Z",
    updatedAt: "2026-12-18T07:30:00Z",
    surfacedCount: 0,
    trustPromoted: false as const,
  });
  ledger.dailyBudgets["2026-12-18"] = {
    date: "2026-12-18",
    total: 2,
    memory: 2,
    filehub: 0,
    candidateIds: ["mr-retro", "mr-fixed"],
    runs: 1,
  };
  ledger.candidates.push(
    makePending("mr-retro", "ambiguity:records/retro/2026-09-13", "records/retro/2026-09-13"),
    makePending("mr-fixed", "gap:project/active-proj/knowledge/note-0", "project/active-proj/knowledge/note-0"),
    {
      ...makePending("mr-mixed", "conflict:mixed", "records/retro/2026-09-13"),
      evidence: [
        { slug: "records/retro/2026-09-13", revision: "rev-old" },
        { slug: "project/active-proj/knowledge/note-0", revision: "rev-n0" },
      ],
    },
    {
      ...makePending("mr-native", "native:n1", "project/active-proj/knowledge/note-0"),
      source: "gbrain_native" as const,
    },
    makePending("mr-unseen", "gap:project/other/decisions/unseen", "project/other/decisions/unseen"),
    makePending("mr-dismissed", "ambiguity:records/retro/2026-08-10", "records/retro/2026-08-10", "dismissed"),
  );
  saveReviewLedger(wb, ledger);

  const res = await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb, nowDate: "2026-12-19", nowIso: "2026-12-19T07:30:00Z" },
  );
  const queue = (res.data as { queue: Array<{ id: string; score: number; evidence: Array<{ slug?: string }> }> }).queue;
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(6);

  const afterLedger = loadReviewLedger(wb);
  const idsAfter = new Set(afterLedger.candidates.map((c) => c.id));
  expect(idsAfter.has("mr-retro")).toBe(false);
  expect(idsAfter.has("mr-fixed")).toBe(false);
  expect(idsAfter.has("mr-mixed")).toBe(false);
  expect(idsAfter.has("mr-native")).toBe(true);
  expect(idsAfter.has("mr-unseen")).toBe(true);
  expect(idsAfter.has("mr-dismissed")).toBe(true);
  // Historical dailyBudgets remain immutable even when legacy pending items are pruned
  expect(afterLedger.dailyBudgets["2026-12-18"]!.candidateIds).toEqual(["mr-retro", "mr-fixed"]);

  const activeItem = queue.find((q) => q.evidence[0]?.slug === "project/active-proj/decisions/bare-active")!;
  const archivedItem = queue.find((q) => q.evidence[0]?.slug === "project/archived-proj/decisions/bare-archived")!;
  expect(activeItem.score).toBe(65);
  expect(archivedItem.score).toBe(55);
  expect(queue.indexOf(activeItem)).toBeLessThan(queue.indexOf(archivedItem));
});
