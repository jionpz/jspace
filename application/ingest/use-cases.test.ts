// application/ingest/use-cases.test.ts — end-to-end ingest use cases against
// an isolated workbench/filehub and a fake gbrain port.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { readJournal, readJournals } from "./journal.ts";
import { ingestRun } from "./use-cases.ts";

let workbench: string;
let filehub: string;
let inbox: string;
let projectRoot: string;

beforeEach(() => {
  workbench = mkdtempSync(join(tmpdir(), "jspace-ingest-uc-"));
  filehub = join(workbench, "filehub");
  inbox = join(filehub, "_inbox");
  projectRoot = join(filehub, "projects", "foo");
  mkdirSync(inbox, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(join(filehub, "areas", "books"), { recursive: true });
  writeFileSync(join(projectRoot, "index.md"), "# Index\n");
  writeFileSync(join(filehub, "areas", "books", "index.md"), "# Books\n");
  mkdirSync(join(workbench, ".jspace"), { recursive: true });
  writeFileSync(
    join(workbench, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [
        {
          id: "filehub",
          type: "filehub",
          domain: "files",
          entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }],
        },
      ],
      projects: [{ id: "foo", domain: "files", asset_rel_path: "projects/foo", status: "active" }],
    }),
  );
  writeFileSync(
    join(workbench, ".jspace", "local.json"),
    JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: { "filehub-path": filehub } }),
  );
});

afterEach(() => {
  rmSync(workbench, { recursive: true, force: true });
});

function sourceFile(name = "doc.txt", content = "ingestable content\n"): string {
  const path = join(inbox, name);
  writeFileSync(path, content, "utf-8");
  return path;
}

function pageFor(
  slug: string,
  content: string,
  over: Partial<Extract<GbrainPageResult, { ok: true }>["page"]> = {},
): Extract<GbrainPageResult, { ok: true }> {
  return {
    ok: true,
    page: {
      slug,
      revision: "revision-4",
      contentHash: "d".repeat(64),
      content,
      tags: ["asset", "source:session"],
      type: "note",
      ...over,
    },
  };
}

function assetPage(
  relPath: string,
  ownerId = "foo",
  ownerKind = "project",
  sourceSha256?: string,
): string {
  return [
    "---",
    "type: note",
    "source: codex",
    `project: ${ownerId}`,
    `owner_kind: ${ownerKind}`,
    "tags: [asset, source:session]",
    `rel_path: ${relPath}`,
    ...(sourceSha256 !== undefined ? [`source_sha256: ${sourceSha256}`] : []),
    "---",
    "# Doc",
    "",
    "## Pointer",
    relPath,
  ].join("\n");
}

const noSleep = async (): Promise<void> => {};

function statefulGbrain(
  opts: {
    putResponses?: Array<
      | { kind: "ok" }
      | { kind: "err"; code: "lock" | "timeout" | "idempotency_conflict" | "revision_conflict"; message: string }
    >;
    initialPages?: Record<string, { content: string; revision?: string; tags?: string[] }>;
  } = {},
): { deps: GbrainDeps; putCalls: Array<{ slug: string; requestId: string; content: string; expectedRevision?: string }> } {
  const pages = new Map<string, { content: string; revision: string; tags: string[] }>();
  for (const [slug, p] of Object.entries(opts.initialPages ?? {})) {
    pages.set(slug, { content: p.content, revision: p.revision ?? "rev-init", tags: p.tags ?? ["asset", "source:session"] });
  }
  const putCalls: Array<{ slug: string; requestId: string; content: string; expectedRevision?: string }> = [];
  const queue = [...(opts.putResponses ?? [])];
  let revSeq = 1;

  const deps: GbrainDeps = {
    getPage: async (slug) => {
      const p = pages.get(slug);
      if (!p) return { ok: false, code: "not_found", message: "page_not_found" };
      return pageFor(slug, p.content, { revision: p.revision, tags: p.tags });
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (input) => {
      putCalls.push({
        slug: input.slug,
        requestId: input.requestId,
        content: input.content,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      });
      const next = queue.shift() ?? { kind: "ok" as const };
      if (next.kind === "err") {
        return { ok: false, code: next.code, message: next.message };
      }
      const revision = `rev-${revSeq++}`;
      pages.set(input.slug, { content: input.content, revision, tags: ["asset", "source:session"] });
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
  return { deps, putCalls };
}

test("ingestRun single file stamps source_sha256, writes gbrain, updates index.md, and removes source", async () => {
  const source = sourceFile("report.txt", "hello single ingest\n");
  const pagePath = join(workbench, "page.md");
  writeFileSync(pagePath, assetPage("projects/foo/2026-10-18-report.txt"), "utf-8");
  const { deps, putCalls } = statefulGbrain();

  const res = await ingestRun(
    workbench,
    {
      file: source,
      target: "projects/foo/2026-10-18-report.txt",
      slug: "assets/foo/report",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-report.txt | document | 2026-10-18 | assets/foo/report |",
      pageFile: pagePath,
      origin: "inferred",
      json: true,
    },
    { gbrain: deps, sleepMs: noSleep },
  );

  expect(res.exitCode).toBeUndefined();
  expect((res.data as { outcome: string }).outcome).toBe("committed");
  expect(existsSync(source)).toBe(false);
  expect(existsSync(join(projectRoot, "2026-10-18-report.txt"))).toBe(true);
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0]!.content).toMatch(/^source_sha256: [0-9a-f]{64}$/m);
  const indexContent = readFileSync(join(projectRoot, "index.md"), "utf-8");
  expect(indexContent).toContain("| projects/foo/2026-10-18-report.txt | document | 2026-10-18 | assets/foo/report |");
  expect(readJournals(workbench).records[0]!.status).toBe("committed");
});

test("ingestRun bundle stamps bundle metadata, writes gbrain, updates index.md, and retains source", async () => {
  const bundleDir = join(inbox, "kit");
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, "README.md"), "# Kit\n", "utf-8");
  const pagePath = join(workbench, "bundle-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/kit/README.md"), "utf-8");
  const { deps, putCalls } = statefulGbrain();

  const res = await ingestRun(
    workbench,
    {
      file: bundleDir,
      bundle: true,
      entry: "README.md",
      target: "projects/foo/kit",
      slug: "assets/foo/kit",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| [[kit/README.md]] | bundle | 2026-10-24 | assets/foo/kit |",
      pageFile: pagePath,
      json: true,
    },
    { gbrain: deps, sleepMs: noSleep },
  );

  expect(res.exitCode).toBeUndefined();
  expect((res.data as { outcome: string }).outcome).toBe("committed");
  expect(existsSync(bundleDir)).toBe(true);
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0]!.content).toContain("asset_kind: bundle");
  expect(putCalls[0]!.content).toContain("bundle_root: projects/foo/kit");
  expect(putCalls[0]!.content).toMatch(/^bundle_sha256: [0-9a-f]{64}$/m);
  expect(readFileSync(join(projectRoot, "index.md"), "utf-8")).toContain("| [[kit/README.md]] | bundle | 2026-10-24 | assets/foo/kit |");
});

test("ingestRun preflight rejects invalid page-file before copying target or creating journal", async () => {
  const source = sourceFile("bad.txt", "content\n");
  const pagePath = join(workbench, "bad-page.md");
  writeFileSync(pagePath, "---\nproject: foo\ntags: [note]\nrel_path: projects/foo/2026-10-18-bad.txt\n---\n# Bad\n", "utf-8");
  const { deps } = statefulGbrain();

  await expect(
    ingestRun(
      workbench,
      {
        file: source,
        target: "projects/foo/2026-10-18-bad.txt",
        slug: "assets/foo/bad",
        ownerKind: "project",
        ownerId: "foo",
        indexLine: "| projects/foo/2026-10-18-bad.txt | document | 2026-10-18 | assets/foo/bad |",
        pageFile: pagePath,
      },
      { gbrain: deps, sleepMs: noSleep },
    ),
  ).rejects.toThrow(/must include asset/);

  expect(readJournals(workbench).records).toHaveLength(0);
  expect(existsSync(join(projectRoot, "2026-10-18-bad.txt"))).toBe(false);
  expect(existsSync(source)).toBe(true);
});

test("ingestRun rejects mismatching source_sha256 in page-file without advancing", async () => {
  const source = sourceFile("mismatch.txt", "content\n");
  const pagePath = join(workbench, "mismatch-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/2026-10-18-mismatch.txt", "foo", "project", "f".repeat(64)), "utf-8");
  const { deps, putCalls } = statefulGbrain();

  await expect(
    ingestRun(
      workbench,
      {
        file: source,
        target: "projects/foo/2026-10-18-mismatch.txt",
        slug: "assets/foo/mismatch",
        ownerKind: "project",
        ownerId: "foo",
        indexLine: "| projects/foo/2026-10-18-mismatch.txt | document | 2026-10-18 | assets/foo/mismatch |",
        pageFile: pagePath,
      },
      { gbrain: deps, sleepMs: noSleep },
    ),
  ).rejects.toThrow(/must equal the journal targetHash/);
  expect(putCalls).toHaveLength(0);
});

test("ingestRun retries transient lock with stable requestId and succeeds", async () => {
  const source = sourceFile("retry.txt", "retry ok\n");
  const pagePath = join(workbench, "retry-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/2026-10-18-retry.txt"), "utf-8");
  const { deps, putCalls } = statefulGbrain({
    putResponses: [{ kind: "err", code: "lock", message: "db busy" }, { kind: "ok" }],
  });

  const res = await ingestRun(
    workbench,
    {
      file: source,
      target: "projects/foo/2026-10-18-retry.txt",
      slug: "assets/foo/retry",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-retry.txt | document | 2026-10-18 | assets/foo/retry |",
      pageFile: pagePath,
    },
    { gbrain: deps, sleepMs: noSleep },
  );

  expect(res.exitCode).toBeUndefined();
  expect(putCalls).toHaveLength(2);
  expect(putCalls[0]!.requestId).toBe(putCalls[1]!.requestId);
  expect(existsSync(source)).toBe(false);
});

test("ingestRun stages pending on exhausted transient locks, then drains & commits on re-run", async () => {
  const source = sourceFile("locked.txt", "locked content\n");
  const pagePath = join(workbench, "locked-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/2026-10-18-locked.txt"), "utf-8");

  const runArgs = {
    file: source,
    target: "projects/foo/2026-10-18-locked.txt",
    slug: "assets/foo/locked",
    ownerKind: "project" as const,
    ownerId: "foo",
    indexLine: "| projects/foo/2026-10-18-locked.txt | document | 2026-10-18 | assets/foo/locked |",
    pageFile: pagePath,
    json: true,
  };

  const firstMock = statefulGbrain({
    putResponses: [
      { kind: "err", code: "lock", message: "busy 1" },
      { kind: "err", code: "lock", message: "busy 2" },
      { kind: "err", code: "lock", message: "busy 3" },
    ],
  });
  const first = await ingestRun(workbench, runArgs, { gbrain: firstMock.deps, sleepMs: noSleep });
  expect(first.exitCode).toBe(1);
  expect((first.data as { outcome: string }).outcome).toBe("staged_pending");
  expect(firstMock.putCalls).toHaveLength(3);
  const reqId = firstMock.putCalls[0]!.requestId;
  expect(firstMock.putCalls.every((c) => c.requestId === reqId)).toBe(true);
  expect(existsSync(source)).toBe(true);
  expect(readJournals(workbench).records[0]!.status).toBe("staged");
  const envs = readEnvelopes(workbench).records;
  expect(envs).toHaveLength(1);
  expect(envs[0]!.requestId).toBe(reqId);
  expect(envs[0]!.status).toBe("staged");

  const secondMock = statefulGbrain();
  const second = await ingestRun(workbench, runArgs, { gbrain: secondMock.deps, sleepMs: noSleep });
  expect(second.exitCode).toBeUndefined();
  expect((second.data as { outcome: string }).outcome).toBe("committed");
  expect(secondMock.putCalls).toHaveLength(1);
  expect(secondMock.putCalls[0]!.requestId).toBe(reqId);
  expect(readEnvelopes(workbench).records[0]!.status).toBe("applied");
  expect(existsSync(source)).toBe(false);
});

test("ingestRun refuses unrelated existing page on create and recovers matching interrupted page", async () => {
  const source1 = sourceFile("conflict.txt", "new stuff\n");
  const page1 = join(workbench, "conflict-page.md");
  writeFileSync(page1, assetPage("projects/foo/2026-10-18-conflict.txt"), "utf-8");
  const conflictMock = statefulGbrain({
    initialPages: {
      "assets/foo/conflict": { content: assetPage("projects/foo/2026-10-18-old.txt") },
    },
  });
  const conflictRes = await ingestRun(
    workbench,
    {
      file: source1,
      target: "projects/foo/2026-10-18-conflict.txt",
      slug: "assets/foo/conflict",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-conflict.txt | document | 2026-10-18 | assets/foo/conflict |",
      pageFile: page1,
      json: true,
    },
    { gbrain: conflictMock.deps, sleepMs: noSleep },
  );
  expect(conflictRes.exitCode).toBe(1);
  expect((conflictRes.data as { outcome: string }).outcome).toBe("gbrain_conflict");
  expect(conflictMock.putCalls).toHaveLength(0);
  expect(existsSync(source1)).toBe(true);

  const source2 = sourceFile("resume.txt", "resume body\n");
  const page2 = join(workbench, "resume-page.md");
  const raw2 = assetPage("projects/foo/2026-10-18-resume.txt");
  writeFileSync(page2, raw2, "utf-8");
  const lockMock = statefulGbrain({
    putResponses: Array.from({ length: 5 }, () => ({ kind: "err" as const, code: "lock" as const, message: "db busy" })),
  });
  const staged = await ingestRun(
    workbench,
    {
      file: source2,
      target: "projects/foo/2026-10-18-resume.txt",
      slug: "assets/foo/resume",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-resume.txt | document | 2026-10-18 | assets/foo/resume |",
      pageFile: page2,
      json: true,
    },
    { gbrain: lockMock.deps, sleepMs: noSleep },
  );
  expect(staged.exitCode).toBe(1);
  rmSync(join(workbench, ".jspace", "state", "pending"), { recursive: true, force: true });
  const journal = readJournals(workbench).records.find((j) => j.slug === "assets/foo/resume")!;
  const stamped = assetPage("projects/foo/2026-10-18-resume.txt", "foo", "project", journal.targetHash);
  const resumeMock = statefulGbrain({
    initialPages: { "assets/foo/resume": { content: stamped } },
  });
  const resumeRes = await ingestRun(
    workbench,
    {
      file: source2,
      target: "projects/foo/2026-10-18-resume.txt",
      slug: "assets/foo/resume",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-resume.txt | document | 2026-10-18 | assets/foo/resume |",
      pageFile: page2,
      json: true,
    },
    { gbrain: resumeMock.deps, sleepMs: noSleep },
  );
  expect(resumeRes.exitCode).toBeUndefined();
  expect((resumeRes.data as { outcome: string }).outcome).toBe("committed");
  expect(resumeMock.putCalls).toHaveLength(0);
  expect(existsSync(source2)).toBe(false);
  expect(readJournal(workbench, journal.id).status).toBe("committed");
  expect(readJournals(workbench).records).toHaveLength(2);
});

test("ingestRun forwards --expected-revision to putPage and pending replace fallback", async () => {
  const source = sourceFile("move.txt", "moved content\n");
  const pagePath = join(workbench, "move-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/2026-10-18-move.txt"), "utf-8");
  const { deps, putCalls } = statefulGbrain({
    putResponses: [
      { kind: "err", code: "timeout", message: "t1" },
      { kind: "err", code: "timeout", message: "t2" },
      { kind: "err", code: "timeout", message: "t3" },
    ],
  });
  const res = await ingestRun(
    workbench,
    {
      file: source,
      target: "projects/foo/2026-10-18-move.txt",
      slug: "assets/foo/move",
      ownerKind: "project",
      ownerId: "foo",
      indexLine: "| projects/foo/2026-10-18-move.txt | document | 2026-10-18 | assets/foo/move |",
      pageFile: pagePath,
      expectedRevision: "rev-prev-7",
      json: true,
    },
    { gbrain: deps, sleepMs: noSleep },
  );
  expect(res.exitCode).toBe(1);
  expect(putCalls.every((c) => c.expectedRevision === "rev-prev-7")).toBe(true);
  const env = readEnvelopes(workbench).records[0]!;
  expect(env.intent).toBe("replace");
  expect(env.expectedRevision).toBe("rev-prev-7");
});

test("ingestRun enforces policy directory constraints so direct calls cannot bypass .jspace/policy.json", async () => {
  mkdirSync(join(filehub, ".jspace"), { recursive: true });
  writeFileSync(
    join(filehub, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual" },
      authorization: { governance_writer: "curator", allow_new_subcategories: false },
      exceptions: [],
      concepts: [
        {
          id: "specs",
          owner: "project:foo",
          label: "Specs",
          aliases: [],
          purpose: "Specs",
          parent_id: null,
          segment: "specs",
          child_axis: null,
          status: "active",
          replacement_id: null,
        },
      ],
    }),
  );
  const source = sourceFile("bypass.txt", "bypass-content\n");
  const pagePath = join(workbench, "bypass-page.md");
  writeFileSync(pagePath, assetPage("projects/foo/rogue/2026-10-18-bypass.txt"), "utf-8");
  const { deps } = statefulGbrain({});
  await expect(
    ingestRun(
      workbench,
      {
        file: source,
        target: "projects/foo/rogue/2026-10-18-bypass.txt",
        slug: "assets/foo/bypass",
        ownerKind: "project",
        ownerId: "foo",
        indexLine: "| projects/foo/rogue/2026-10-18-bypass.txt | document | 2026-10-18 | assets/foo/bypass |",
        pageFile: pagePath,
      },
      { gbrain: deps, sleepMs: noSleep },
    ),
  ).rejects.toThrow(/not an approved concept/);
  expect(existsSync(join(filehub, "projects", "foo", "rogue"))).toBe(false);
});
