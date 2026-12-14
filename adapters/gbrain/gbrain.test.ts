// adapters/gbrain/gbrain.test.ts — structured `gbrain call` adapter contract.
// The real CLI/store is never invoked; the process runner is injected.
import { expect, test } from "bun:test";
import type { SpawnOpts, SpawnResult } from "../process/spawn.ts";
import { realGbrain, resolveGbrainCliBin, type GbrainRun } from "./gbrain.ts";

type Call = { argv: string[]; opts: SpawnOpts };

function fakeRun(impl: (argv: string[], opts: SpawnOpts) => SpawnResult): { run: GbrainRun; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run: (argv, opts) => {
      calls.push({ argv, opts });
      return Promise.resolve(impl(argv, opts));
    },
  };
}

const okRes = (value: unknown): SpawnResult => {
  const stdout = typeof value === "string" ? value : JSON.stringify(value);
  return { exit: 0, output: stdout, stdout, stderr: "", timedOut: false, stalled: false, forced: false };
};

const failRes = (code: string, message: string): SpawnResult => ({
  exit: 1,
  output: "",
  stdout: "",
  stderr: JSON.stringify({ code, message }),
  timedOut: false,
  stalled: false,
  forced: false,
});

function argsOf(call: Call): Record<string, unknown> {
  return JSON.parse(call.argv[3] ?? "{}") as Record<string, unknown>;
}

const PAGE = {
  slug: "assets/foo/doc",
  revision: "revision-7",
  content_hash: "abc123",
  content: "---\ntitle: Doc\n---\nbody",
  tags: ["asset", "source:session"],
  type: "note",
  title: "Doc",
  updated_at_iso: "2026-10-18T10:00:00Z",
  origin: "cli:put_page:user_said",
  trust_tier: "agent_written",
};

const NOTE_TIME = "2026-12-08T06:00:00.000Z";
const noteQuestion = {
  id: "104", kind: "conflict_found", state: "pending", created_at: NOTE_TIME, source_id: "work",
  text: "Newer: 10\nOlder: 6", evidence: [{ source_id: "work", slug: "project/keel/state", proposal_id: "9", read: ["gbrain", "get", "project/keel/state"] }],
};

const note = (items: unknown[], conflict_backlog: unknown = null) => ({
  window: { since: NOTE_TIME, default: true }, count: items.length, items, conflict_backlog,
});

test("Morning Note preview uses dry_run and keeps only pending questions within the explicit source", async () => {
  const { run, calls } = fakeRun(() => okRes(note([
    noteQuestion,
    { ...noteQuestion, id: "105", state: "answered" },
    { ...noteQuestion, id: "106", kind: "fact_added" },
    { ...noteQuestion, id: "107", kind: "duplicate_to_confirm", text: "private text", evidence: [
      ...noteQuestion.evidence, { source_id: "personal", slug: "people/private" },
    ] },
  ])));
  const result = await realGbrain(run, 1250, "test-gbrain").previewLearned("work", 5);
  expect(calls.map(({ argv }) => argv)).toEqual([["test-gbrain", "call", "--source", "work", "learned", '{"limit":5,"dry_run":true}']]);
  expect(calls[0]!.opts.timeoutMs).toBe(1250);
  expect(result).toEqual({
    ok: true, since: NOTE_TIME, coverage: "partial", questions: [
      { id: "104", kind: "conflict_found", createdAt: NOTE_TIME, text: "Newer: 10\nOlder: 6", evidence: [{ slug: "project/keel/state", proposalId: "9" }] },
    ],
  });
});

test("Morning Note preview distinguishes empty, capped, backlogged, and invalid responses", async () => {
  const preview = (payload: unknown, limit = 5) => realGbrain(fakeRun(() => okRes(payload)).run).previewLearned("work", limit);
  expect(await preview(note([]))).toEqual({ ok: true, since: NOTE_TIME, coverage: "complete", questions: [] });
  expect(await preview(note([noteQuestion]), 1)).toMatchObject({ ok: true, coverage: "partial" });
  expect(await preview(note([], { count: 2 }))).toMatchObject({ ok: true, coverage: "partial" });
  expect(await preview(note([noteQuestion, noteQuestion]))).toMatchObject({ ok: false, code: "schema_error" });
  expect(await preview(note([noteQuestion, { ...noteQuestion, id: "105" }]), 1)).toMatchObject({ ok: false, code: "schema_error" });
  expect(await preview({ ok: true })).toMatchObject({ ok: false, code: "schema_error" });
  for (const payload of [
    { ...note([]), window: { since: "not a date", default: true } },
    note([], { count: -2 }),
    note([{ kind: "fact_added", state: "pending" }]),
    note([{ ...noteQuestion, state: "pnding" }]),
    note([{ ...noteQuestion, created_at: "1" }]),
    note([{ ...noteQuestion, created_at: "2026-02-30T06:00:00.000Z" }]),
    note([{ ...noteQuestion, evidence: [{ source_id: "work" }] }]),
    note([{ ...noteQuestion, evidence: [{ source_id: "work", slug: "project/keel/state", proposal_id: 9 }] }]),
    note([{ ...noteQuestion, evidence: [{ source_id: "work", fact_id: "not-a-native-id" }] }]),
  ]) {
    expect(await preview(payload)).toMatchObject({ ok: false, code: "schema_error" });
  }
});

test("getPage calls get_page with include_content and parses the typed page", async () => {
  const { run, calls } = fakeRun(() => okRes({ page: PAGE }));
  const g = realGbrain(run, 1234);
  const r = await g.getPage("assets/foo/doc");
  expect(r).toEqual({
    ok: true,
    page: {
      slug: "assets/foo/doc",
      revision: "revision-7",
      contentHash: "abc123",
      content: "---\ntitle: Doc\n---\nbody",
      tags: ["asset", "source:session"],
      type: "note",
      title: "Doc",
      updatedAt: "2026-10-18T10:00:00Z",
      origin: "cli:put_page:user_said",
      trustTier: "agent_written",
    },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.argv.slice(0, 3)).toEqual(["gbrain", "call", "get_page"]);
  expect(argsOf(calls[0]!)).toEqual({ slug: "assets/foo/doc", include_content: true });
  expect(calls[0]!.opts.timeoutMs).toBe(1234);
  expect(calls[0]!.opts.input).toBeUndefined();
});

test("writeback reads require an exact page identity without imposing startup metadata", async () => {
  const page = { ...PAGE, slug: "knowledge/foo", type: "knowledge", tags: undefined };
  const read = (payload: unknown, requirePageIdentity = true) =>
    realGbrain(fakeRun(() => okRes(payload)).run, 1000, "fake", { requirePageIdentity }).getPage(page.slug);
  for (const payload of [page, { page }]) {
    expect(await read(payload)).toMatchObject({ ok: true, page: { slug: page.slug } });
  }
  for (const slug of [undefined, null, 1, "", "knowledge/Foo"]) {
    const invalid = { ...page, slug };
    for (const payload of [invalid, { page: invalid }]) {
      expect(await read(payload)).toMatchObject({ ok: false, code: "schema_error" });
    }
  }
  for (const payload of [
    { slug: "knowledge/Foo", page }, { slug: page.slug, page: { ...page, slug: undefined } },
    { ...page, page: null }, JSON.stringify(page).replace('"slug":', '"sl\\u0075g":"knowledge/Foo","slug":'),
  ]) expect(await read(payload)).toMatchObject({ ok: false, code: "schema_error" });
  expect(await read({ ...page, slug: null }, false)).toMatchObject({ ok: true, page: { slug: page.slug } });
  expect(await read({ ...page, slug: "knowledge/Foo" }, false)).toMatchObject({ ok: true, page: { slug: "knowledge/Foo" } });
});

test("getPage normalizes page_not_found from JSON stderr", async () => {
  const { run } = fakeRun(() => failRes("page_not_found", "page not found"));
  const r = await realGbrain(run).getPage("missing");
  expect(r).toEqual({ ok: false, code: "not_found", message: "page not found", rawCode: "page_not_found" });
});

test("getPage timeout is typed and never hangs the hook", async () => {
  const { run } = fakeRun(() => ({ exit: 0, output: "", stdout: "", stderr: "", timedOut: true, stalled: false, forced: false }));
  const r = await realGbrain(run, 17).getPage("x");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe("timeout");
});

test("getPage rejects non-JSON or incomplete successful output as schema_error", async () => {
  const nonJson = await realGbrain(fakeRun(() => okRes("page body")).run).getPage("x");
  expect(nonJson.ok).toBe(false);
  if (!nonJson.ok) expect(nonJson.code).toBe("schema_error");

  const incomplete = await realGbrain(fakeRun(() => okRes({ slug: "x", revision: "revision-1" })).run).getPage("x");
  expect(incomplete.ok).toBe(false);
  if (!incomplete.ok) expect(incomplete.code).toBe("schema_error");

  const numericRevision = await realGbrain(
    fakeRun(() =>
      okRes({
        slug: "x",
        revision: 1,
        content_hash: "hash",
        content: "body",
      }),
    ).run,
  ).getPage("x");
  expect(numericRevision.ok).toBe(false);
  if (!numericRevision.ok) expect(numericRevision.code).toBe("schema_error");
});

test("putPage sends the full write intent and parses its receipt", async () => {
  const { run, calls } = fakeRun(() =>
    okRes({
      state: "committed",
      revision: "revision-8",
      request_id: "11111111-1111-4111-8111-111111111111",
      operation: "update",
      outcome: "created_or_updated",
    }),
  );
  const g = realGbrain(run, 5000);
  const r = await g.putPage({
    slug: "assets/foo/doc",
    content: "body",
    requestId: "11111111-1111-4111-8111-111111111111",
    contentOrigin: "tool_output",
    sourceId: "jspace:pending:test:1",
    expectedRevision: "revision-7",
  });
  expect(r).toEqual({
    ok: true,
    requestId: "11111111-1111-4111-8111-111111111111",
    state: "committed",
    revision: "revision-8",
    operation: "update",
    outcome: "created_or_updated",
  });
  expect(calls[0]!.argv.slice(0, 3)).toEqual(["gbrain", "call", "put_page"]);
  expect(argsOf(calls[0]!)).toEqual({
    slug: "assets/foo/doc",
    content: "body",
    request_id: "11111111-1111-4111-8111-111111111111",
    content_origin: "tool_output",
    expected_revision: "revision-7",
  });
});

test("writeback preserves a conflicting put slug for readback rather than retrying a committed write", async () => {
  const input = { slug: "knowledge/foo", content: "body", requestId: "req", sourceId: "test", contentOrigin: "tool_output" } as const;
  const put = (payload: unknown, requirePageIdentity = true) =>
    realGbrain(fakeRun(() => okRes(payload)).run, 1000, "fake", { requirePageIdentity }).putPage(input);
  const receipt = { state: "committed", revision: "r2", request_id: "req" };
  const expected = { ok: true, state: "committed", revision: "r2", requestId: "req" } as const;
  for (const slug of [input.slug, "knowledge/Foo"]) {
    const result = { ...receipt, slug }, received = { ...expected, slug };
    expect(await put(result)).toEqual(received);
    expect(await put({ result })).toEqual(received);
    expect(await put({ result: receipt, slug })).toEqual(received);
    expect(await put(result, false)).toEqual(expected);
  }
  expect(await put(receipt)).toEqual(expected);
  expect(await put({ state: "pending", slug: input.slug })).toMatchObject({ ok: false, code: "write_pending" });
});

test("writeback requires agreement across GBrain outcome and write_request slug copies", async () => {
  const input = { slug: "knowledge/foo", content: "body", requestId: "req", sourceId: "test", contentOrigin: "tool_output" } as const;
  const { slug } = input;
  const outcome = { slug, revision: "r2" };
  const request = { slug, state: "committed", request_id: "req", revision: "r2", outcome };
  const receipt = { ...request, write_request: request, metadata: { slug: "unrelated" } };
  const check = async (payload: unknown, expectedSlug: string) => {
    const { run, calls } = fakeRun(() => okRes(payload));
    const g = realGbrain(run, 1000, "fake", { requirePageIdentity: true });
    const expected = { ok: true, requestId: "req", state: "committed", revision: "r2", slug: expectedSlug } as const;
    expect(await g.putPage(input)).toEqual(expected);
    expect(calls).toHaveLength(1);
  };
  await check(receipt, slug);
  await check({ result: receipt }, slug);
  const other = "knowledge/Foo";
  for (const result of [
    { ...receipt, outcome: { ...outcome, slug: other } },
    { ...receipt, write_request: { ...request, slug: other } },
    { ...receipt, write_request: { ...request, outcome: { ...outcome, slug: other } } },
    { ...receipt, write_request: { ...request, outcome: { slug: null } } },
  ]) {
    await check(result, "");
    await check({ result }, "");
  }
  await check({ result: receipt, outcome: { slug: other } }, "");
  await check({ state: "committed", revision: "r2", request_id: "req", outcome: { slug: other } }, other);
});

test("invalid receipt identity stays a mismatch, including recovered commits", async () => {
  const input = { slug: "knowledge/foo", content: "body", requestId: "req", sourceId: "test", contentOrigin: "tool_output" } as const;
  const receipt = { state: "committed", request_id: input.requestId, revision: "r2", slug: input.slug };
  const invalid = { state: receipt.state, requestId: input.requestId, revision: receipt.revision, slug: "" };
  for (const method of ["put_page", "get_write_request"]) {
    const envelope = method === "put_page" ? "result" : "request";
    for (const payload of [
      { ...receipt, slug: null }, { [envelope]: { ...receipt, slug: 5 } }, { [envelope]: receipt, slug: "other" },
      JSON.stringify(receipt).replace('"slug":', '"sl\\u0075g":"other","slug":'),
    ]) {
      const { run, calls } = fakeRun(() => okRes(payload));
      const g = realGbrain(run, 1000, "fake", { requirePageIdentity: true });
      if (method === "put_page") expect(await g.putPage(input)).toEqual({ ok: true, ...invalid });
      else expect(await g.getWriteRequest(input.requestId)).toEqual({ ok: true, receipt: invalid });
      expect(calls).toHaveLength(1);
    }
  }
});

test("ambiguous receipt state cannot turn a possible commit into retryable pending", async () => {
  const payload = '{"state":"committed","state":"pending","request_id":"req","revision":"r2"}';
  const { run } = fakeRun(() => okRes(payload));
  const g = realGbrain(run, 1000, "fake", { requirePageIdentity: true });
  expect(await g.putPage({
    slug: "knowledge/foo", content: "body", requestId: "req", sourceId: "test", contentOrigin: "tool_output",
  })).toMatchObject({ ok: false, code: "schema_error" });
  expect(await g.getWriteRequest("req")).toMatchObject({ ok: false, code: "schema_error" });
});

test("putPage never forwards JSpace's local sourceId as gbrain source_id", async () => {
  // gbrain's source_id must name a registered source (lowercase alnum/hyphens);
  // JSpace's per-request provenance token is rejected by every version tested.
  const { run, calls } = fakeRun(() => okRes({ state: "committed", revision: "revision-1" }));
  const r = await realGbrain(run).putPage({
    slug: "knowledge/foo/bar",
    content: "body",
    requestId: "33333333-3333-4333-8333-333333333333",
    contentOrigin: "tool_output",
    sourceId: "jspace:pending:memory-writeback:33333333",
  });
  expect(r.ok).toBe(true);
  expect(argsOf(calls[0]!)).not.toHaveProperty("source_id");
});

test("putPage preserves semantic errors and does not retry another protocol", async () => {
  const { run, calls } = fakeRun(() => failRes("revision_conflict", "revision changed"));
  const r = await realGbrain(run).putPage({
    slug: "x",
    content: "body",
    requestId: "11111111-1111-4111-8111-111111111111",
    contentOrigin: "inferred",
    sourceId: "test",
    expectedRevision: "revision-1",
  });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe("revision_conflict");
  expect(calls).toHaveLength(1);
});

test("listPages uses updated_asc keyset and exposes a continuation cursor", async () => {
  const { run, calls } = fakeRun(() =>
    okRes([
      { slug: "a/one", type: "note", title: "One", updated_at_iso: "2026-10-18T10:00:00Z" },
      { slug: "a/two", type: "note", title: "Two", updated_at_iso: "2026-10-18T11:00:00Z" },
    ]),
  );
  const g = realGbrain(run, 2000);
  const r = await g.listPages({
    tag: "project",
    limit: 2,
    cursor: { updatedAfter: "2026-10-17T00:00:00Z", updatedAfterSlug: "a/zero" },
  });
  expect(r).toEqual({
    ok: true,
    rows: [
      { slug: "a/one", type: "note", title: "One", updatedAt: "2026-10-18T10:00:00Z" },
      { slug: "a/two", type: "note", title: "Two", updatedAt: "2026-10-18T11:00:00Z" },
    ],
    nextCursor: { updatedAfter: "2026-10-18T11:00:00Z", updatedAfterSlug: "a/two" },
  });
  expect(calls[0]!.argv.slice(0, 3)).toEqual(["gbrain", "call", "list_pages"]);
  expect(argsOf(calls[0]!)).toEqual({
    limit: 2,
    sort: "updated_asc",
    tag: "project",
    updated_after: "2026-10-17T00:00:00Z",
    updated_after_slug: "a/zero",
  });
});

test("listPages accepts a short empty page and does not invent a cursor", async () => {
  const r = await realGbrain(fakeRun(() => okRes([])).run).listPages({ tag: "project" });
  expect(r).toEqual({ ok: true, rows: [] });
});

test("listPages does not present a degraded empty response as complete", async () => {
  for (const insufficient of [{ coverage: { state: "partial", degraded: true } }, { truncated: true, cursor: "more" }]) {
    const g = realGbrain(fakeRun(() => okRes({ rows: [], ...insufficient })).run);
    expect(await g.listPages()).toMatchObject({ ok: false, code: "schema_error" });
  }
});

test("listPages rejects invalid row payloads", async () => {
  const r = await realGbrain(fakeRun(() => okRes([{ slug: "x" }])).run).listPages();
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe("schema_error");
});

test("getWriteRequest parses committed receipts and preserves not_found", async () => {
  const requestId = "11111111-1111-4111-8111-111111111111";
  const found = await realGbrain(
    fakeRun(() =>
      okRes({
        request: {
          request_id: requestId,
          state: "committed",
          revision: "revision-9",
          operation: "update",
          outcome: "created_or_updated",
          slug: "assets/foo/doc",
        },
      }),
    ).run,
  ).getWriteRequest(requestId);
  expect(found).toEqual({
    ok: true,
    receipt: {
      requestId,
      state: "committed",
      revision: "revision-9",
      operation: "update",
      outcome: "created_or_updated",
      slug: "assets/foo/doc",
    },
  });

  const missing = await realGbrain(fakeRun(() => failRes("not_found", "unknown request")).run).getWriteRequest(requestId);
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.code).toBe("not_found");
});

test("getBacklinks preserves cursor, truncation, total and coverage", async () => {
  const { run, calls } = fakeRun(() =>
    okRes({
      rows: [{ slug: "knowledge/new", title: "New" }, { slug: "knowledge/newer" }],
      total: 3,
      truncated: true,
      cursor: "next-page",
      coverage: { state: "degraded", degraded: true },
    }),
  );
  const r = await realGbrain(run).getBacklinks("knowledge/old", { limit: 2, cursor: "page-1" });
  expect(r).toEqual({
    ok: true,
    rows: [{ slug: "knowledge/new", title: "New" }, { slug: "knowledge/newer" }],
    total: 3,
    truncated: true,
    cursor: "next-page",
    coverage: { state: "degraded", degraded: true },
  });
  expect(calls[0]!.argv.slice(0, 3)).toEqual(["gbrain", "call", "get_backlinks"]);
  expect(argsOf(calls[0]!)).toEqual({
    slug: "knowledge/old",
    group: "page",
    limit: 2,
    cursor: "page-1",
  });
});

test("explicit bin arg overrides argv[0] for every operation", async () => {
  const { run, calls } = fakeRun((argv) => {
    const method = argv[2];
    if (method === "get_page") return okRes({ page: PAGE });
    if (method === "put_page") return okRes({ state: "committed", revision: "revision-1" });
    if (method === "list_pages") return okRes([]);
    if (method === "get_write_request") return okRes({ request_id: "r", state: "staged" });
    return okRes({ rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } });
  });
  const g = realGbrain(run, 1000, "/opt/kb/gbrain");
  await g.getPage("x");
  await g.putPage({
    slug: "x",
    content: "body",
    requestId: "r",
    contentOrigin: "inferred",
    sourceId: "test",
  });
  await g.listPages();
  await g.getWriteRequest("r");
  await g.getBacklinks("x");
  expect(calls.map((c) => c.argv[0])).toEqual([
    "/opt/kb/gbrain",
    "/opt/kb/gbrain",
    "/opt/kb/gbrain",
    "/opt/kb/gbrain",
    "/opt/kb/gbrain",
  ]);
});

test("resolveGbrainCliBin: $GBRAIN_BIN trimmed; blank/undefined falls back to bare gbrain", () => {
  expect(resolveGbrainCliBin("/tmp/custom-gbrain")).toBe("/tmp/custom-gbrain");
  expect(resolveGbrainCliBin("  /tmp/custom-gbrain  ")).toBe("/tmp/custom-gbrain");
  expect(resolveGbrainCliBin(undefined)).toBe("gbrain");
  expect(resolveGbrainCliBin("")).toBe("gbrain");
  expect(resolveGbrainCliBin("   ")).toBe("gbrain");
});

test("realGbrain default bin follows $GBRAIN_BIN at construction time", async () => {
  const prev = process.env.GBRAIN_BIN;
  const { run, calls } = fakeRun(() => okRes({ page: PAGE }));
  try {
    process.env.GBRAIN_BIN = "/tmp/custom-gbrain";
    const g = realGbrain(run);
    await g.getPage("x");
    expect(calls[0]!.argv[0]).toBe("/tmp/custom-gbrain");
  } finally {
    if (prev === undefined) delete process.env.GBRAIN_BIN;
    else process.env.GBRAIN_BIN = prev;
  }
});

test("listPages defaults to updated_asc and never sends an offset", async () => {
  const { run, calls } = fakeRun(() => okRes([]));
  await realGbrain(run, 2000).listPages({ tag: "project", limit: 10 });
  expect(argsOf(calls[0]!)).toEqual({ limit: 10, sort: "updated_asc", tag: "project" });
});

test("listPages explicit updated_desc sends offset and no keyset fields", async () => {
  const { run, calls } = fakeRun(() =>
    okRes([{ slug: "p/2", type: "note", title: "b", updated_at_iso: "2026-10-18T11:00:00Z" }]),
  );
  const r = await realGbrain(run, 2000).listPages({
    tag: "project",
    limit: 2,
    sort: "updated_desc",
    offset: 4,
  });
  expect(r).toEqual({
    ok: true,
    rows: [{ slug: "p/2", type: "note", title: "b", updatedAt: "2026-10-18T11:00:00Z" }],
  });
  expect(argsOf(calls[0]!)).toEqual({
    limit: 2,
    sort: "updated_desc",
    tag: "project",
    offset: 4,
  });
});

test("listPages desc continuation is an offset: full page continues, short page ends", async () => {
  const full = fakeRun(() =>
    okRes([
      { slug: "a/one", updated_at_iso: "2026-10-18T10:00:00Z" },
      { slug: "a/two", updated_at_iso: "2026-10-18T09:00:00Z" },
    ]),
  );
  const fullResult = await realGbrain(full.run).listPages({ limit: 2, sort: "updated_desc" });
  expect(fullResult.ok).toBe(true);
  if (fullResult.ok) {
    expect(fullResult.nextOffset).toBe(2);
    expect(fullResult.nextCursor).toBeUndefined();
  }

  const offsetPage = await realGbrain(full.run).listPages({ limit: 2, sort: "updated_desc", offset: 2 });
  if (offsetPage.ok) expect(offsetPage.nextOffset).toBe(4);

  const short = fakeRun(() => okRes([{ slug: "a/one", updated_at_iso: "2026-10-18T10:00:00Z" }]));
  const shortResult = await realGbrain(short.run).listPages({ limit: 2, sort: "updated_desc" });
  expect(shortResult.ok).toBe(true);
  if (shortResult.ok) expect(shortResult.nextOffset).toBeUndefined();
});

test("listPages rejects mixing an ascending cursor with a descending sort", async () => {
  const { run, calls } = fakeRun(() => okRes([]));
  const g = realGbrain(run);
  const mixed = await g.listPages({
    sort: "updated_desc",
    cursor: { updatedAfter: "2026-10-18T00:00:00Z", updatedAfterSlug: "a" },
  });
  expect(mixed.ok).toBe(false);
  if (!mixed.ok) expect(mixed.code).toBe("schema_error");
  const ascOffset = await g.listPages({ sort: "updated_asc", offset: 1 });
  expect(ascOffset.ok).toBe(false);
  if (!ascOffset.ok) expect(ascOffset.code).toBe("schema_error");
  expect(calls).toHaveLength(0);
});

test("per-call timeoutMs overrides the adapter default for that call only", async () => {
  const { run, calls } = fakeRun(() => okRes([]));
  const g = realGbrain(run, 30_000);
  await g.listPages({ timeoutMs: 120 });
  await g.getPage("x", { timeoutMs: 40 });
  await g.listPages();
  expect(calls.map((c) => c.opts.timeoutMs)).toEqual([120, 40, 30_000]);
});

test("getPage maps migrations_pending/schema_behind to a non-retryable code carrying the fix", async () => {
  for (const raw of ["migrations_pending", "schema_behind"]) {
    const { run } = fakeRun(() => failRes(raw, "brain schema is behind"));
    const r = await realGbrain(run).getPage("x");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("migrations_pending"); // one JSpace code for both backend spellings
      expect(r.rawCode).toBe(raw); // backend spelling stays visible to diagnostics
      expect(r.message).toContain("gbrain apply-migrations --yes");
    }
  }
});

test("putPage maps write_pending/refresh_barrier_expired to a retryable code", async () => {
  for (const raw of ["write_pending", "refresh_barrier_expired"]) {
    const { run } = fakeRun(() => failRes(raw, "write is still settling"));
    const r = await realGbrain(run).putPage({
      slug: "assets/foo/doc",
      content: "body",
      requestId: "req-1",
      contentOrigin: "tool_output",
      sourceId: "jspace:pending:test:1",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("write_pending");
      expect(r.rawCode).toBe(raw);
    }
  }
});

test("putPage reports a pending receipt as write_pending, not a schema error", async () => {
  const { run } = fakeRun(() => okRes({ state: "pending", request_id: "req-9" }));
  const r = await realGbrain(run).putPage({
    slug: "assets/foo/doc",
    content: "body",
    requestId: "req-1",
    contentOrigin: "tool_output",
    sourceId: "jspace:pending:test:1",
  });
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.code).toBe("write_pending");
    expect(r.message).toContain("req-9"); // the server-side request id, not the local one
    expect(r.message).toContain("get_write_request"); // tells the caller how to settle it
  }
});

test("getPage refuses an outline/window payload instead of returning empty content", async () => {
  const { run } = fakeRun(() =>
    okRes({ page: { slug: "big", revision: "r1", content_hash: "h1", outline: [{ heading: "a" }] } }),
  );
  const r = await realGbrain(run).getPage("big");
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.code).toBe("schema_error");
    expect(r.message).toContain("exceeds inline threshold");
  }
});

test("external startup can require trustworthy slug and lifecycle tags without changing ordinary reads", async () => {
  const expected = "project/alpha/state", page = { ...PAGE, slug: expected, type: "project-state", tags: ["project", "source:session"] };
  const read = (payload: unknown, strict = true) => realGbrain(fakeRun(() => okRes(payload)).run, 1000, "fake", { strictGetPage: strict }).getPage(expected);
  expect(await read(page)).toMatchObject({ ok: true, page: { slug: expected, tags: page.tags } });
  expect(await read({ page })).toMatchObject({ ok: true, page: { slug: expected, tags: page.tags } });
  const serialized = JSON.stringify(page);
  for (const payload of [
    { ...page, slug: null }, { ...page, slug: undefined }, { ...page, slug: "project/beta/state" },
    { ...page, tags: "status:archived" }, { ...page, tags: undefined }, { ...page, tags: ["project", false] },
    { ...page, tags: ["status:archived "] }, { slug: "project/beta/state", page },
    { ...page, type: ["profile"] }, { ...page, project: "beta" }, { ...page, status: "archived" },
    { type: "profile", page }, { project: "beta", page }, { status: "archived", page },
    serialized.replace('"slug":', '"sl\\u0075g":"project/beta/state","slug":'),
    serialized.replace('"tags":', '"tags":["status:archived"],"tags":'),
  ]) expect(await read(payload)).toMatchObject({ ok: false, code: "schema_error" });
  expect(await read({ ...page, slug: undefined, tags: undefined }, false)).toMatchObject({ ok: true, page: { slug: expected, tags: [] } });
});
