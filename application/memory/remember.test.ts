// application/memory/remember.test.ts — tests for `jspace remember`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainErrorCode, GbrainPageResult, GbrainPutInput } from "../../core/contracts/gbrain.ts";
import { parseMarkdown, stripFrontmatter } from "../../core/markdown/frontmatter.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { rememberMemory, type RememberArgs } from "./remember.ts";

let wb: string;
let repoDir: string;

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-remember-"));
  repoDir = join(wb, "repos", "alpha");
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "work", path: "workspace/work" }],
      resources: [
        {
          id: "alpha",
          type: "repo",
          domain: "work",
          entrypoints: [{ id: "path", kind: "path", binding: "alpha-path", primary: true }],
        },
      ],
      projects: [{ id: "alpha", domain: "work", asset_rel_path: "projects/alpha", status: "active" }],
    }),
  );
  writeFileSync(
    join(wb, ".jspace", "local.json"),
    JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: { "alpha-path": repoDir } }),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

function statefulGbrain(
  opts: {
    putErrors?: Array<{ code: GbrainErrorCode; message: string }>;
    getErrors?: Array<{ code: GbrainErrorCode; message: string }>;
    getWriteRequestOverride?: GbrainDeps["getWriteRequest"];
    failReadbackAfterPut?: boolean;
  } = {},
): {
  deps: GbrainDeps;
  pages: Map<string, { content: string; revision: string; tags: string[] }>;
  putCalls: GbrainPutInput[];
} {
  const pages = new Map<string, { content: string; revision: string; tags: string[] }>();
  const putCalls: GbrainPutInput[] = [];
  const errors = [...(opts.putErrors ?? [])];
  const getErrors = [...(opts.getErrors ?? [])];
  let seq = 1;
  let putSucceeded = false;

  const deps: GbrainDeps = {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const ge = getErrors.shift();
      if (ge) return { ok: false, code: ge.code, message: ge.message };
      if (opts.failReadbackAfterPut && putSucceeded) {
        return { ok: false, code: "timeout", message: "readback timed out" };
      }
      const p = pages.get(slug);
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: { slug, revision: p.revision, contentHash: "h", content: p.content, tags: p.tags },
      };
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (input) => {
      putCalls.push(input);
      const err = errors.shift();
      if (err) return { ok: false, code: err.code, message: err.message };
      const revision = `rev-${seq++}`;
      const { tags } = parseMarkdown(input.content);
      pages.set(input.slug, { content: input.content, revision, tags });
      putSucceeded = true;
      return { ok: true, requestId: input.requestId, state: "committed", revision };
    },
    getWriteRequest: opts.getWriteRequestOverride ?? (async () => ({ ok: false, code: "not_found", message: "not_found" })),
    getBacklinks: async () => ({
      ok: true,
      rows: [],
      total: 0,
      truncated: false,
      coverage: { state: "complete", degraded: false },
    }),
  };
  return { deps, pages, putCalls };
}

const VALID_STATE_BODY = [
  "## 这个项目是什么·解决什么",
  "Build lightweight knowledge continuity.",
  "",
  "## 现在到哪了",
  "Completed Tickets 01-03; building remember & brief.",
  "",
  "## 下一步",
  "Run cross-tool brief tests.",
  "",
  "## 执行层",
  "Track in .jstack-local/",
].join("\n");

test("remember rejects missing or invalid origin before body, GBrain or pending access", async () => {
  const { deps, putCalls } = statefulGbrain();
  let reads = 0;
  deps.getPage = async () => {
    reads++;
    return { ok: false, code: "not_found", message: "not_found" };
  };
  for (const origin of [undefined, "", "user_confirmed"]) {
    for (const body of ["@missing.md", "---\ncontent_origin: user_said\n---\nA suggestion"]) {
      // Simulate callers outside TypeScript that bypass the CLI parser.
      const args = { kind: "knowledge", body, cron: true, sourceHarness: "codex",
        ...(origin === undefined ? {} : { origin }) } as RememberArgs;
      await expect(rememberMemory(wb, args, { gbrain: deps })).rejects.toThrow(/--origin/);
    }
  }
  expect(reads).toBe(0);
  expect(putCalls).toHaveLength(0);
  expect(existsSync(join(wb, ".jspace", "state", "pending"))).toBe(false);
});

test("noncanonical explicit write targets are rejected before body, GBrain or pending access", async () => {
  const { deps, pages, putCalls } = statefulGbrain();
  const canonical = "knowledge/work/café";
  const get = deps.getPage, reads: string[] = [];
  deps.getPage = (slug) => { reads.push(slug); return get(slug); };
  pages.set(canonical, { content: "Current", revision: "current", tags: [] });
  pages.set("knowledge/work/Café", { content: "Legacy", revision: "prior", tags: [] });
  for (const spelling of ["knowledge/work/Café", "knowledge/work/cafe\u0301", "knowledge/work/café "]) {
    for (const body of ["@missing.md", "New"]) {
      const args = { kind: "knowledge", origin: "tool_output", body, allowReplace: true } as const;
      await expect(rememberMemory(wb, { ...args, slug: spelling }, { gbrain: deps }))
        .rejects.toThrow(/--slug.*lowercase.*NFC.*knowledge\/work\/café/);
      await expect(rememberMemory(wb, { ...args, slug: "knowledge/work/new", supersedes: spelling }, { gbrain: deps }))
        .rejects.toThrow(/--supersedes.*lowercase.*NFC/);
    }
  }
  expect(reads).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(readEnvelopes(wb).records).toHaveLength(0);
});

test("generated and explicit canonical identities are stable across pre-read, write, CAS and readback", async () => {
  const { deps, putCalls } = statefulGbrain();
  const get = deps.getPage, reads: string[] = [];
  deps.getPage = (slug) => { reads.push(slug); return get(slug); };
  const slug = "knowledge/alpha/2026-12-14-中文-note";
  const args = { kind: "knowledge", origin: "tool_output", body: "中文 Note", json: true } as const;
  const created = await rememberMemory(wb, { ...args, project: "alpha" }, { gbrain: deps, nowDate: "2026-12-14" });
  expect(created.data).toMatchObject({ status: "committed", slug, intent: "create" });
  const updated = await rememberMemory(wb, {
    ...args, slug, body: "中文 Update", allowReplace: true, expectedRevision: "rev-1",
  }, { gbrain: deps });
  expect(updated.data).toMatchObject({ status: "committed", slug, intent: "replace" });
  expect(putCalls.map((p) => p.slug)).toEqual([slug, slug]);
  expect(putCalls[1]!.expectedRevision).toBe("rev-1");
  expect(reads).toEqual([slug, slug, slug, slug]);
});

test("a legacy alias or missing revision on either pre-read stops both writes, even with replacement allowed", async () => {
  for (const target of ["knowledge/work/new", "knowledge/work/old"]) {
    for (const invalid of ["alias", "blank-revision"]) {
      const { deps, pages, putCalls } = statefulGbrain();
      const get = deps.getPage;
      const stored = invalid === "alias" ? target.toUpperCase() : target;
      pages.set(stored, { revision: invalid === "alias" ? "prior" : " ", content: "---\ncontent_origin: inferred\n---\nKeep", tags: [] });
      deps.getPage = (slug) => get(slug === target ? stored : slug);
      const result = await rememberMemory(wb, {
        kind: "knowledge", origin: "tool_output", body: "New", slug: "knowledge/work/new",
        supersedes: "knowledge/work/old", allowReplace: true, json: true,
      }, { gbrain: deps });
      expect(result.exitCode).toBe(1);
      expect(result.data).toMatchObject({ outcome: "failed", reason: expect.stringContaining("slug") });
      expect(putCalls).toHaveLength(0);
      expect(readEnvelopes(wb).records).toHaveLength(0);
    }
  }
});

test("each explicit origin reaches both the GBrain request and page independently of the harness", async () => {
  for (const origin of ["user_said", "tool_output", "inferred"] as const) {
    const { deps, putCalls } = statefulGbrain();
    const res = await rememberMemory(wb, {
      kind: "knowledge", origin, body: "Example", sourceHarness: "codex", json: true,
    }, { gbrain: deps });
    expect(res.data).toMatchObject({ status: "committed" });
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.contentOrigin).toBe(origin);
    expect(parseMarkdown(putCalls[0]!.content).fields).toMatchObject({ source: "codex", content_origin: origin });
  }
});

test("remember state infers project from cwd, validates 4-section skeleton, and performs CAS update", async () => {
  const { deps, pages, putCalls } = statefulGbrain();

  await expect(
    rememberMemory(wb, { kind: "state", origin: "tool_output", body: "## 现在到哪了\nIncomplete" }, { gbrain: deps, cwd: repoDir }),
  ).rejects.toThrow(/4-section skeleton/);

  const first = await rememberMemory(
    wb,
    { kind: "state", origin: "tool_output", body: VALID_STATE_BODY, json: true },
    { gbrain: deps, cwd: repoDir, sleepMs: async () => {} },
  );
  expect(first.exitCode).toBeUndefined();
  expect((first.data as { slug: string; intent: string }).slug).toBe("project/alpha/state");
  expect((first.data as { intent: string }).intent).toBe("create");
  expect(putCalls[0]!.expectedRevision).toBeUndefined();

  const saved = pages.get("project/alpha/state")!;
  const parsed = parseMarkdown(saved.content);
  expect(parsed.fields.project).toBe("alpha");
  expect(parsed.fields.source).toBe("jspace-cli");
  expect(parsed.tags).toEqual(["project", "source:session"]);

  // Second write pre-reads revision for CAS update.
  const second = await rememberMemory(
    wb,
    { kind: "state", origin: "tool_output", body: VALID_STATE_BODY.replace("building remember & brief", "verified"), json: true },
    { gbrain: deps, cwd: repoDir, sleepMs: async () => {} },
  );
  expect((second.data as { intent: string }).intent).toBe("replace");
  expect(putCalls[1]!.expectedRevision).toBe("rev-1");
});

test("remember decision/lesson/knowledge/profile resolve canonical slugs, @file, --supersedes, and --cron", async () => {
  const { deps, pages } = statefulGbrain();
  const bodyFile = join(wb, "decision.md");
  writeFileSync(bodyFile, "# Choose PGLite over custom store\n\nKeep zero daemons.");

  const dec = await rememberMemory(
    wb,
    {
      kind: "decision",
      origin: "user_said",
      project: "alpha",
      body: `@${bodyFile}`,
      supersedes: "project/alpha/decisions/2026-10-01-old",
      cron: true,
      json: true,
    },
    { gbrain: deps, nowDate: "2026-12-07", sleepMs: async () => {} },
  );
  expect(dec.data).toMatchObject({ status: "committed", supersededOld: { status: "not_found" } });
  expect(dec.warnings?.[0]).toContain("not found");
  const decSlug = (dec.data as { slug: string }).slug;
  expect(decSlug).toMatch(/^project\/alpha\/decisions\/2026-12-07-/);
  const decPage = parseMarkdown(pages.get(decSlug)!.content);
  expect(decPage.tags).toEqual(["knowledge", "source:cron"]);
  expect(decPage.fields.supersedes).toBe("project/alpha/decisions/2026-10-01-old");
  expect(pages.get(decSlug)!.content).toContain("Supersedes: [[project/alpha/decisions/2026-10-01-old]]");

  const lesson = await rememberMemory(
    wb,
    { kind: "lesson", origin: "inferred", body: "# Always read contracts first\nCheck before editing.", json: true },
    { gbrain: deps, cwd: wb, nowDate: "2026-12-07", sleepMs: async () => {} },
  );
  expect((lesson.data as { slug: string }).slug).toMatch(/^knowledge\/lessons\/2026-12-07-/);

  const prof = await rememberMemory(
    wb,
    { kind: "profile", origin: "user_said", slug: "profile/filing-prefs", body: "Prefer Chinese summaries.", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect((prof.data as { slug: string }).slug).toBe("profile/filing-prefs");
  expect(parseMarkdown(pages.get("profile/filing-prefs")!.content).tags).toEqual(["profile", "source:session"]);
});

test("remember stages to pending with deterministic requestId on exhausted transient gbrain locks", async () => {
  const { deps, putCalls } = statefulGbrain({
    putErrors: Array.from({ length: 5 }, () => ({ code: "lock", message: "db busy" })),
  });
  const res = await rememberMemory(
    wb,
    { kind: "knowledge", origin: "tool_output", slug: "knowledge/jspace/lock-rule", body: "Test lock fallback.", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(res.exitCode).toBe(1);
  expect((res.data as { outcome: string }).outcome).toBe("staged_pending");
  expect(putCalls).toHaveLength(4);
  expect(new Set(putCalls.map((c) => c.requestId)).size).toBe(1);

  const envelopes = readEnvelopes(wb).records;
  expect(envelopes).toHaveLength(1);
  expect(envelopes[0]!.slug).toBe("knowledge/jspace/lock-rule");
  expect(envelopes[0]!.contentOrigin).toBe("tool_output");
  expect(existsSync(join(wb, ".jspace", "state", "pending"))).toBe(true);
});

test("remember supports record, structured decision fields, --task isolation, and --embed-skip", async () => {
  const { deps, pages } = statefulGbrain();
  const dec = await rememberMemory(
    wb,
    {
      kind: "decision",
      origin: "user_said",
      project: "alpha",
      slug: "project/alpha/decisions/2026-12-08-auth-token",
      body: "# Rotate signing keys monthly",
      epistemic: "decision",
      rationale: "Limits blast radius if a token leaks.",
      evidence: "Security review #42",
      constraints: "Zero downtime during rotation",
      alternatives: "Static annual key",
      reevaluate: "When KMS auto-rotation ships",
      sourceHarness: "claude",
      embedSkip: true,
      json: true,
    },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(dec.exitCode).toBeUndefined();
  const savedDec = pages.get("project/alpha/decisions/2026-12-08-auth-token")!;
  const parsedDec = parseMarkdown(savedDec.content);
  expect(parsedDec.fields.epistemic_status).toBe("decision");
  expect(parsedDec.fields.source).toBe("claude");
  expect(parsedDec.fields.embed_skip).toBe("true");
  expect(savedDec.content).toContain("## Rationale\nLimits blast radius");
  expect(savedDec.content).toContain("## Evidence\nSecurity review #42");
  expect(savedDec.content).toContain("## Re-evaluate When\nWhen KMS auto-rotation ships");

  // Task-scoped checkpoint does not clobber project/alpha/state.
  const rec = await rememberMemory(
    wb,
    {
      kind: "record",
      origin: "tool_output",
      project: "alpha",
      task: "feat-42",
      body: "## Task Checkpoint\nWaiting on migration sign-off.",
      json: true,
    },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect((rec.data as { slug: string }).slug).toBe("records/project/alpha/checkpoint-feat-42");
  expect(pages.has("project/alpha/state")).toBe(false);
});

test("append-only kind refuses silent overwrite unless --allow-replace is passed", async () => {
  const { deps } = statefulGbrain();
  await rememberMemory(
    wb,
    { kind: "decision", origin: "user_said", project: "alpha", slug: "project/alpha/decisions/d1", body: "Original choice", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  const conflict = await rememberMemory(
    wb,
    { kind: "decision", origin: "user_said", project: "alpha", slug: "project/alpha/decisions/d1", body: "Overwrite attempt", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(conflict.exitCode).toBe(1);
  expect((conflict.data as { outcome: string }).outcome).toBe("conflict");

  const replaced = await rememberMemory(
    wb,
    { kind: "decision", origin: "user_said", project: "alpha", slug: "project/alpha/decisions/d1", body: "Intentional update", allowReplace: true, json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(replaced.exitCode).toBeUndefined();
  expect((replaced.data as { intent: string }).intent).toBe("replace");
});

test("pre-read transient failure never downgrades state write to create", async () => {
  const { deps, putCalls } = statefulGbrain({
    getErrors: Array.from({ length: 5 }, () => ({ code: "timeout", message: "db timeout" })),
  });
  const res = await rememberMemory(
    wb,
    { kind: "state", origin: "tool_output", project: "alpha", body: VALID_STATE_BODY, json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(res.exitCode).toBe(1);
  expect((res.data as { outcome: string }).outcome).toBe("failed");
  expect(putCalls).toHaveLength(0);
  expect(readEnvelopes(wb).records).toHaveLength(0);
});

test("retry recovers via getWriteRequest receipt and readback failure returns partial", async () => {
  const state = statefulGbrain({
    putErrors: [{ code: "write_pending", message: "pending" }],
    getWriteRequestOverride: async (requestId) => {
      // Simulate server actually committed the first request!
      state.pages.set("knowledge/jspace/rec", {
        content: "---\ntype: knowledge\ntags: [knowledge, source:session]\n---\nRecovered.\n",
        revision: "rev-receipt",
        tags: ["knowledge", "source:session"],
      });
      return { ok: true, receipt: { requestId, state: "committed", revision: "rev-receipt" } };
    },
  });
  const recovered = await rememberMemory(
    wb,
    { kind: "knowledge", origin: "tool_output", slug: "knowledge/jspace/rec", body: "Recovered.", json: true },
    { gbrain: state.deps, sleepMs: async () => {} },
  );
  expect(recovered.exitCode).toBeUndefined();
  expect((recovered.data as { revision: string }).revision).toBe("rev-receipt");
  expect(state.putCalls).toHaveLength(1);

  const partialGbrain = statefulGbrain({ failReadbackAfterPut: true });
  const partial = await rememberMemory(
    wb,
    { kind: "knowledge", origin: "tool_output", slug: "knowledge/jspace/partial", body: "Readback fails.", json: true },
    { gbrain: partialGbrain.deps, sleepMs: async () => {} },
  );
  expect(partial.exitCode).toBe(1);
  expect((partial.data as { outcome: string }).outcome).toBe("partial");
});

test("--supersedes marks existing old page as status:superseded via CAS and blocks self-supersede", async () => {
  const { deps, pages, putCalls } = statefulGbrain();
  await rememberMemory(
    wb,
    { kind: "decision", origin: "inferred", project: "alpha", slug: "project/alpha/decisions/old", body: "# Old choice\nKeep it.", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  await expect(
    rememberMemory(
      wb,
      { kind: "decision", origin: "user_said", project: "alpha", slug: "project/alpha/decisions/old", body: "Self", supersedes: "project/alpha/decisions/old" },
      { gbrain: deps, sleepMs: async () => {} },
    ),
  ).rejects.toThrow(/cannot target the same slug/);

  const res = await rememberMemory(
    wb,
    {
      kind: "decision",
      origin: "tool_output",
      project: "alpha",
      slug: "project/alpha/decisions/new",
      body: "# New choice\nReplace old.",
      supersedes: "project/alpha/decisions/old",
      json: true,
    },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(res.exitCode).toBeUndefined();
  expect((res.data as { supersededOld?: { status: string } }).supersededOld?.status).toBe("marked");
  expect(putCalls[1]!.contentOrigin).toBe("tool_output");
  expect(putCalls[2]).toMatchObject({ slug: "project/alpha/decisions/old", contentOrigin: "inferred", expectedRevision: "rev-1" });
  const tagged = parseMarkdown(pages.get("project/alpha/decisions/old")!.content);
  expect(tagged.tags).toContain("status:superseded");
  expect(tagged.fields.content_origin).toBe("inferred");
});

const correction = {
  kind: "decision", origin: "tool_output", project: "alpha", slug: "project/alpha/decisions/new",
  body: "Correction", supersedes: "project/alpha/decisions/old", json: true,
} as const;

const originalBody = "  Original\r\ncontent_origin: user_said\r\nNo final newline";

function priorDecision(header: string, apiOrigin?: string) {
  const g = statefulGbrain();
  const get = g.deps.getPage;
  const content = header ? `---\n${header}\n---\n${originalBody}` : originalBody;
  g.pages.set(correction.supersedes, { content, revision: "prior", tags: [] });
  g.deps.getPage = async (slug) => {
    const result = await get(slug);
    if (slug === correction.supersedes && result.ok) result.page.origin = apiOrigin;
    return result;
  };
  return g;
}

test("--supersedes accepts unambiguous backend origins and leaves the original body intact", async () => {
  for (const [header, origin] of [
    ["", "inferred"], ["", "cli:put_page:inferred"], ["content_origin: inferred", "cli:put_page:inferred"],
  ] as const) {
    const { deps, putCalls } = priorDecision(header, origin);
    const res = await rememberMemory(wb, correction, { gbrain: deps });
    expect(res.data).toMatchObject({ status: "committed", supersededOld: { status: "marked" } });
    expect(putCalls[1]).toMatchObject({ slug: correction.supersedes, contentOrigin: "inferred", expectedRevision: "prior" });
    expect(stripFrontmatter(putCalls[1]!.content)).toBe(originalBody);
  }
});

test("--supersedes refuses unknown, invalid, duplicate or contradictory prior origins before either write", async () => {
  for (const [header, apiOrigin] of [
    ["", undefined], ["", "cli:put_page:unknown"], ["content_origin: invalid", "inferred"],
    ["content_origin: [inferred]", "inferred"], ["content_origin: inferred\ncontent_origin: user_said", "user_said"],
    ['"content_origin": inferred\ncontent_origin: user_said', "user_said"], ["content_origin:", "inferred"],
    ["content_origin: inferred", "cli:put_page:user_said"], ["content_origin: tool_output", "user_said"],
  ] as const) {
    const { deps, putCalls } = priorDecision(header, apiOrigin);
    const res = await rememberMemory(wb, correction, { gbrain: deps });
    expect(res.exitCode).toBe(1);
    expect(res.data).toMatchObject({ status: "failed", supersededOld: { status: "failed", reason: expect.stringContaining("origin") } });
    expect(putCalls).toHaveLength(0);
    expect(readEnvelopes(wb).records).toHaveLength(0);
  }
});

test("--supersedes pins the checked revision and reports partial if the prior page changes", async () => {
  const { deps, pages } = priorDecision("content_origin: inferred", "inferred");
  const put = deps.putPage;
  deps.putPage = async (input) => {
    if (input.slug === correction.supersedes) {
      expect(input.expectedRevision).toBe("prior");
      return { ok: false, code: "revision_conflict", message: "concurrent edit" };
    }
    pages.set(correction.supersedes, { revision: "changed", content: "Concurrent edit", tags: [] });
    return put(input);
  };
  const res = await rememberMemory(wb, correction, { gbrain: deps });
  expect(res.exitCode).toBe(1);
  expect(res.data).toMatchObject({ status: "partial", supersededOld: { status: "failed" } });
  expect(pages.get(correction.supersedes)?.content).toBe("Concurrent edit");
  expect(pages.has(correction.slug)).toBe(true);
});

test("--supersedes never reports marked for a mismatched old-page receipt", async () => {
  for (const invalid of [
    { state: "pending" }, { requestId: "other" }, { slug: "other" }, { revision: "" }, { revision: "prior" },
  ]) {
    const { deps } = priorDecision("content_origin: inferred");
    const put = deps.putPage;
    deps.putPage = async (input) => {
      const result = await put(input);
      return input.slug === correction.supersedes && result.ok ? { ...result, ...invalid } : result;
    };
    const res = await rememberMemory(wb, correction, { gbrain: deps });
    expect(res.exitCode).toBe(1);
    expect(res.data).toMatchObject({ status: "partial", supersededOld: { status: "failed", reason: expect.stringContaining("receipt") } });
  }
});

test("--supersedes requires verified old-page identity, body, status and origin after marking", async () => {
  for (const variant of ["unreadable", "slug", "revision", "body", "missing-tag", "competing-tag", "header", "backend", "harness"]) {
    const { deps } = priorDecision("content_origin: inferred\nsource: codex");
    const get = deps.getPage;
    deps.getPage = async (slug) => {
      const result = await get(slug);
      if (slug !== correction.supersedes || !result.ok || result.page.revision === "prior") return result;
      const { page } = result;
      if (variant === "unreadable") return { ok: false, code: "timeout", message: "unavailable" };
      if (variant === "slug") page.slug = "other";
      if (variant === "revision") page.revision = "other";
      if (variant === "body") page.content += "altered";
      if (variant === "missing-tag") { page.tags = []; page.content = page.content.replace("status:superseded", "missing"); }
      if (variant === "competing-tag") page.tags = ["status:active"];
      if (variant === "header") page.content = page.content.replace("content_origin: inferred", "content_origin: tool_output");
      if (variant === "backend") page.origin = "cli:put_page:tool_output";
      if (variant === "harness") page.content = page.content.replace("source: codex", "source: other");
      return result;
    };
    const res = await rememberMemory(wb, correction, { gbrain: deps });
    expect(res.exitCode).toBe(1);
    expect(res.data).toMatchObject({ status: "partial", supersededOld: { status: "failed", reason: expect.stringContaining("readback") } });
  }
});

test("profile collisions preserve prior preferences unless explicitly replaced against the latest revision", async () => {
  const { deps, pages, putCalls } = statefulGbrain();
  const args = { kind: "profile", origin: "user_said", slug: "profile/filing-prefs", json: true } as const;
  const body = "Keep prior rule.\nKeep unrelated rule.";
  await rememberMemory(wb, { ...args, body }, { gbrain: deps });
  const conflict = await rememberMemory(wb, { ...args, body: "New rule." }, { gbrain: deps });
  expect(conflict.exitCode).toBe(1);
  expect(conflict.data).toMatchObject({ outcome: "conflict", existingRevision: "rev-1" });
  expect(putCalls).toHaveLength(1);
  expect(pages.get(args.slug)!.content).toContain(body);
  const unreviewed = await rememberMemory(wb, { ...args, body: "Unreviewed replacement.", allowReplace: true }, { gbrain: deps });
  expect(unreviewed.data).toMatchObject({ outcome: "conflict", reason: expect.stringContaining("--expected-revision") });
  const stale = await rememberMemory(wb, { ...args, body: "Stale merged draft.", allowReplace: true, expectedRevision: "rev-older" }, { gbrain: deps });
  expect(stale.data).toMatchObject({ outcome: "conflict", existingRevision: "rev-1" });
  expect(putCalls).toHaveLength(1);
  const update = await rememberMemory(wb, { ...args, body: body + "\nNew rule.", allowReplace: true, expectedRevision: "rev-1" }, { gbrain: deps });
  expect(update.data).toMatchObject({ status: "committed", intent: "replace" });
  expect(putCalls[1]!.expectedRevision).toBe("rev-1");
});

test("remember does not claim successful readback or retire a prior decision for ambiguous provenance", async () => {
  for (const cron of [true, false]) {
    const { deps, putCalls } = statefulGbrain();
    const get = deps.getPage;
    const old = "project/alpha/decisions/previous";
    await rememberMemory(wb, { kind: "decision", origin: "user_said", project: "alpha", slug: old, body: "Earlier" }, { gbrain: deps });
    deps.getPage = async (slug) => {
      const res = await get(slug);
      if (res.ok && slug !== old) res.page.tags = [cron ? "source:session" : "source:cron"];
      return res;
    };
    const res = await rememberMemory(wb, {
      kind: "decision", origin: "user_said", project: "alpha", body: "Updated", cron, supersedes: old, json: true,
    }, { gbrain: deps });
    expect(res.exitCode).toBe(1);
    expect(res.data).toMatchObject({ outcome: "partial", reason: expect.stringContaining("provenance") });
    expect(putCalls).toHaveLength(2);
  }
});

test("origin, source harness and cron mode are independent; readback must match the requested write", async () => {
  for (const variant of ["valid", "wrong-origin", "wrong-body", "wrong-slug", "missing-routing", "wrong-receipt"]) {
    const { deps, pages } = statefulGbrain();
    const get = deps.getPage, put = deps.putPage;
    deps.putPage = async (input) => {
      expect(input.contentOrigin).toBe("inferred");
      const res = await put(input);
      return res.ok && variant === "wrong-receipt" ? { ...res, requestId: "other" } : res;
    };
    deps.getPage = async (slug) => {
      const res = await get(slug);
      if (!res.ok) return res;
      res.page.tags = ["source:cron", "extra"];
      res.page.origin = variant === "wrong-origin" ? "cli:put_page:user_said" : "cli:put_page:inferred";
      if (variant === "wrong-body") res.page.content = res.page.content.replace("Tentative", "Stale");
      if (variant === "wrong-slug") res.page.slug = "knowledge/other/entry";
      if (variant === "missing-routing") res.page.content = "Tentative";
      return res;
    };
    const slug = "knowledge/work/entry";
    const res = await rememberMemory(wb, {
      kind: "knowledge", slug, body: "Tentative", sourceHarness: "codex", origin: "inferred", cron: true, json: true,
    }, { gbrain: deps });
    expect(parseMarkdown(pages.get(slug)!.content).fields).toMatchObject({ source: "codex", content_origin: "inferred" });
    if (variant === "valid") {
      expect(res.data).toMatchObject({ status: "committed", tags: expect.arrayContaining(["knowledge", "extra", "source:cron"]) });
    } else {
      expect(res.exitCode).toBe(1);
      expect(res.data).toMatchObject({ status: "partial" });
    }
  }
});

test("a case-only mismatch in the receipt or readback stays partial without retrying or retiring the old page", async () => {
  for (const mismatch of ["receipt", "readback"]) {
    const { deps, putCalls } = priorDecision("content_origin: inferred");
    const get = deps.getPage, put = deps.putPage;
    deps.putPage = async (input) => {
      const result = await put(input);
      return result.ok && mismatch === "receipt" ? { ...result, slug: input.slug.toUpperCase() } : result;
    };
    deps.getPage = async (slug) => {
      const result = await get(slug);
      if (result.ok && slug === correction.slug && mismatch === "readback") result.page.slug = slug.toUpperCase();
      return result;
    };
    const result = await rememberMemory(wb, correction, { gbrain: deps });
    expect(result.exitCode).toBe(1);
    expect(result.data).toMatchObject({ outcome: "partial" });
    expect(putCalls.map((p) => p.slug)).toEqual([correction.slug]);
    expect(readEnvelopes(wb).records).toHaveLength(0);
  }
});

test("a recovery receipt without a revision cannot adopt a previous page revision", async () => {
  const g = statefulGbrain({
    putErrors: [{ code: "write_pending", message: "busy" }],
    getWriteRequestOverride: async (requestId) => ({ ok: true, receipt: { requestId, state: "committed" } }),
  });
  const slug = "project/alpha/state";
  g.pages.set(slug, { revision: "previous", content: VALID_STATE_BODY, tags: ["project", "source:session"] });
  const result = await rememberMemory(wb, { kind: "state", origin: "tool_output", project: "alpha", body: VALID_STATE_BODY, json: true }, {
    gbrain: g.deps, sleepMs: async () => {},
  });
  expect(result.exitCode).toBe(1);
  expect(result.data).toMatchObject({ status: "partial" });
  expect(g.putCalls).toHaveLength(1);
});

test("explicit project spelling cannot redirect a generated memory destination", async () => {
  const { deps, putCalls } = statefulGbrain();
  deps.getPage = async () => { throw new Error("unexpected GBrain call"); };
  for (const project of ["Alpha", "alpha ", "../alpha"]) {
    await expect(rememberMemory(wb, {
      kind: "decision", origin: "tool_output", body: "synthetic decision", project,
    }, { gbrain: deps })).rejects.toThrow(/canonical project ID/);
  }
  expect(putCalls).toHaveLength(0);
});

test("ambiguous write responses retain the request ID without retry or pending replay", async () => {
  for (const direct of [true, false]) {
    const { deps, putCalls } = statefulGbrain({
      putErrors: [{ code: direct ? "schema_error" : "timeout", message: "uncertain response" }],
      getWriteRequestOverride: async () => ({ ok: false, code: "schema_error", message: "ambiguous receipt" }),
    });
    const result = await rememberMemory(wb, {
      kind: "knowledge", origin: "inferred", body: "temporary test", json: true,
    }, { gbrain: deps, sleepMs: async () => {} });
    expect(result.exitCode).toBe(1);
    expect(result.data).toMatchObject({
      status: "partial", reason: expect.stringContaining("may have committed"),
      receipt: { requestId: putCalls[0]?.requestId },
    });
    expect(putCalls).toHaveLength(1);
    expect(readEnvelopes(wb).records).toHaveLength(0);
  }
});
