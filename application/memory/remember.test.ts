// application/memory/remember.test.ts — tests for `jspace remember`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainErrorCode, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { rememberMemory } from "./remember.ts";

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
  opts: { putErrors?: Array<{ code: GbrainErrorCode; message: string }> } = {},
): {
  deps: GbrainDeps;
  pages: Map<string, { content: string; revision: string; tags: string[] }>;
  putCalls: Array<{ slug: string; requestId: string; expectedRevision?: string; content: string }>;
} {
  const pages = new Map<string, { content: string; revision: string; tags: string[] }>();
  const putCalls: Array<{ slug: string; requestId: string; expectedRevision?: string; content: string }> = [];
  const errors = [...(opts.putErrors ?? [])];
  let seq = 1;

  const deps: GbrainDeps = {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const p = pages.get(slug);
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: { slug, revision: p.revision, contentHash: "h", content: p.content, tags: p.tags },
      };
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (input) => {
      putCalls.push({
        slug: input.slug,
        requestId: input.requestId,
        content: input.content,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      });
      const err = errors.shift();
      if (err) return { ok: false, code: err.code, message: err.message };
      const revision = `rev-${seq++}`;
      const { tags } = parseMarkdown(input.content);
      pages.set(input.slug, { content: input.content, revision, tags });
      return { ok: true, requestId: input.requestId, state: "committed", revision };
    },
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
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

test("remember state infers project from cwd, validates 4-section skeleton, and performs CAS update", async () => {
  const { deps, pages, putCalls } = statefulGbrain();

  await expect(
    rememberMemory(wb, { kind: "state", body: "## 现在到哪了\nIncomplete" }, { gbrain: deps, cwd: repoDir }),
  ).rejects.toThrow(/4-section skeleton/);

  const first = await rememberMemory(
    wb,
    { kind: "state", body: VALID_STATE_BODY, json: true },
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
    { kind: "state", body: VALID_STATE_BODY.replace("building remember & brief", "verified"), json: true },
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
      project: "alpha",
      body: `@${bodyFile}`,
      supersedes: "project/alpha/decisions/2026-10-01-old",
      cron: true,
      json: true,
    },
    { gbrain: deps, nowDate: "2026-12-07", sleepMs: async () => {} },
  );
  const decSlug = (dec.data as { slug: string }).slug;
  expect(decSlug).toMatch(/^project\/alpha\/decisions\/2026-12-07-/);
  const decPage = parseMarkdown(pages.get(decSlug)!.content);
  expect(decPage.tags).toEqual(["knowledge", "source:cron"]);
  expect(decPage.fields.supersedes).toBe("project/alpha/decisions/2026-10-01-old");
  expect(pages.get(decSlug)!.content).toContain("Supersedes: [[project/alpha/decisions/2026-10-01-old]]");

  const lesson = await rememberMemory(
    wb,
    { kind: "lesson", body: "# Always read contracts first\nCheck before editing.", json: true },
    { gbrain: deps, cwd: wb, nowDate: "2026-12-07", sleepMs: async () => {} },
  );
  expect((lesson.data as { slug: string }).slug).toMatch(/^knowledge\/lessons\/2026-12-07-/);

  const prof = await rememberMemory(
    wb,
    { kind: "profile", slug: "profile/filing-prefs", body: "Prefer Chinese summaries.", json: true },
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
    { kind: "knowledge", slug: "knowledge/jspace/lock-rule", body: "Test lock fallback.", json: true },
    { gbrain: deps, sleepMs: async () => {} },
  );
  expect(res.exitCode).toBe(1);
  expect((res.data as { outcome: string }).outcome).toBe("staged_pending");
  expect(putCalls).toHaveLength(4);
  expect(new Set(putCalls.map((c) => c.requestId)).size).toBe(1);

  const envelopes = readEnvelopes(wb).records;
  expect(envelopes).toHaveLength(1);
  expect(envelopes[0]!.slug).toBe("knowledge/jspace/lock-rule");
  expect(existsSync(join(wb, ".jspace", "state", "pending"))).toBe(true);
});
