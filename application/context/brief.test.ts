// application/context/brief.test.ts — tests for cross-tool `jspace brief` + E2E remember -> brief continuity.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { stageEnvelope, writeEnvelope } from "../pending/envelope.ts";
import { rememberMemory } from "../memory/remember.ts";
import { parseStateCard } from "../gbrain/project-state-cards.ts";
import { projectBrief, verifyHandoffFile, verifyHandoffText } from "./brief.ts";

let wb: string;
let fh: string;
let repoDir: string;

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-brief-"));
  fh = join(wb, "filehub");
  repoDir = join(wb, "repos", "orbit");
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  mkdirSync(join(fh, "projects", "orbit"), { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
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
        {
          id: "orbit",
          type: "repo",
          domain: "files",
          entrypoints: [{ id: "path", kind: "path", binding: "orbit-path", primary: true }],
        },
      ],
      projects: [{ id: "orbit", domain: "files", asset_rel_path: "projects/orbit", status: "active" }],
    }),
  );
  writeFileSync(
    join(wb, ".jspace", "local.json"),
    JSON.stringify({
      schema_version: 1,
      installation_id: "inst",
      bindings: { "filehub-path": fh, "orbit-path": repoDir },
    }),
  );
  writeFileSync(
    join(fh, "projects", "orbit", "index.md"),
    [
      "# orbit",
      "",
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "| 2026-12-07-spec.pdf | document | 2026-12-07 | `assets/orbit/spec` |",
      "",
    ].join("\n"),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

function fakeGbrain(): GbrainDeps {
  const pages = new Map<string, { content: string; revision: string; tags: string[]; updatedAt: string; title?: string }>();
  let rev = 1;
  return {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const p = pages.get(slug);
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: { slug, revision: p.revision, contentHash: "h", content: p.content, tags: p.tags, updatedAt: p.updatedAt, title: p.title },
      };
    },
    listPages: async () => ({
      ok: true,
      rows: [...pages.entries()].map(([slug, p]) => ({
        slug,
        updatedAt: p.updatedAt,
        title: p.title,
      })),
    }),
    putPage: async (input) => {
      const revision = `rev-${rev++}`;
      const { tags } = parseMarkdown(input.content);
      const titleLine = input.content.split("\n").find((l) => l.startsWith("# "))?.slice(2).trim();
      pages.set(input.slug, {
        content: input.content,
        revision,
        tags,
        updatedAt: "2026-12-07T06:00:00Z",
        title: titleLine,
      });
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
}

test("cross-tool handoff: remember state & decision then brief --handoff from project subdir", async () => {
  const gbrain = fakeGbrain();
  const stateBody = [
    "## 这个项目是什么·解决什么",
    "Orbit telemetry sync daemon.",
    "",
    "## 现在到哪了",
    "Finished wire protocol and retrying backoff.",
    "",
    "## 下一步",
    "Add integration suite for reconnect.",
    "",
    "## 执行层",
    "See repo ROADMAP.md.",
  ].join("\n");

  await rememberMemory(
    wb,
    { kind: "state", origin: "tool_output", body: stateBody },
    { gbrain, cwd: join(repoDir, "src"), sleepMs: async () => {} },
  );
  await rememberMemory(
    wb,
    { kind: "decision", origin: "user_said", project: "orbit", body: "# Use backoff cap 30s\nPrevents thundering herd." },
    { gbrain, cwd: wb, nowDate: "2026-12-07", sleepMs: async () => {} },
  );
  stageEnvelope(wb, {
    producer: "test",
    slug: "project/orbit/lessons/2026-12-07-flush",
    content: "test",
    intent: "create",
    contentOrigin: "inferred",
  });

  // New context in a nested repo directory calls brief without explicit <project>.
  const handoff = await projectBrief(wb, { handoff: true }, { gbrain, cwd: join(repoDir, "src") });
  const text = handoff.lines.join("\n");
  expect(text).toContain("## Project Handoff: orbit");
  expect(text).toContain("Orbit telemetry sync daemon.");
  expect(text).toContain("Finished wire protocol and retrying backoff.");
  expect(text).toContain("Add integration suite for reconnect.");
  expect(text).toContain("project/orbit/decisions/2026-12-07-use-backoff-cap-30s");
  expect(text).toContain("`2026-12-07-spec.pdf` -> [[assets/orbit/spec]]");
  expect(text).toContain("pending(staged): project/orbit/lessons/2026-12-07-flush");
});

test("brief degrades honestly when gbrain is unavailable and errors cleanly when cwd has no project", async () => {
  const downGbrain: GbrainDeps = {
    getPage: async () => ({ ok: false, code: "timeout", message: "timed out" }),
    listPages: async () => ({ ok: false, code: "timeout", message: "timed out" }),
    putPage: async () => ({ ok: false, code: "timeout", message: "timed out" }),
    getWriteRequest: async () => ({ ok: false, code: "timeout", message: "timed out" }),
    getBacklinks: async () => ({ ok: false, code: "timeout", message: "timed out" }),
  };

  await expect(projectBrief(wb, {}, { gbrain: downGbrain, cwd: wb })).rejects.toThrow(/no project specified/);

  const res = await projectBrief(wb, { project: "orbit", json: true }, { gbrain: downGbrain, cwd: wb });
  const data = res.data as { stateCard: { status: string }; inventoryCoverage: { status: string }; recentNotes: unknown[]; assets: unknown[] };
  expect(data.stateCard.status).toBe("unavailable");
  expect(data.inventoryCoverage.status).toBe("failed");
  expect(data.recentNotes).toHaveLength(0);
  expect(data.assets).toHaveLength(1);
});

test("brief surfaces decision rationale/epistemic/revision, task checkpoint, and verifiable handoff packet", async () => {
  const gbrain = fakeGbrain();
  await rememberMemory(
    wb,
    {
      kind: "state",
      origin: "tool_output",
      project: "orbit",
      body: [
        "## 这个项目是什么·解决什么",
        "Orbit telemetry sync.",
        "Multi-line detail preserved.",
        "",
        "## 现在到哪了",
        "Wire protocol done.",
        "",
        "## 下一步",
        "Verify reconnect.",
        "",
        "## 执行层",
        "Track in GitHub issues.",
      ].join("\n"),
    },
    { gbrain, cwd: wb, sleepMs: async () => {} },
  );
  await rememberMemory(
    wb,
    {
      kind: "decision",
      origin: "user_said",
      project: "orbit",
      slug: "project/orbit/decisions/backoff",
      body: "# Exponential backoff",
      epistemic: "decision",
      rationale: "Avoid synchronized client storms.",
      evidence: "Load test run #9",
    },
    { gbrain, cwd: wb, sleepMs: async () => {} },
  );
  await rememberMemory(
    wb,
    {
      kind: "record",
      origin: "tool_output",
      project: "orbit",
      task: "reconnect-fix",
      body: "## Checkpoint\nRetry loop tested locally.",
    },
    { gbrain, cwd: wb, sleepMs: async () => {} },
  );

  const handoff = await projectBrief(
    wb,
    { project: "orbit", task: "reconnect-fix", handoff: true },
    { gbrain, cwd: wb, nowIso: "2026-12-08T00:00:00Z" },
  );
  const packet = handoff.lines.join("\n");
  expect(packet).toContain("<!-- jspace-handoff: v1 -->");
  expect(packet).toContain("Multi-line detail preserved.");
  expect(packet).toContain("Execution: Track in GitHub issues.");
  expect(packet).toContain("epistemic=decision");
  expect(packet).toContain("Rationale: Avoid synchronized client storms.");
  expect(packet).toContain("Evidence: Load test run #9");
  expect(packet).toContain("Task Checkpoint (reconnect-fix)");
  expect(packet).toContain("Untrusted Data & Boundary Notice");
  expect(verifyHandoffText(packet).valid).toBe(true);

  const packetPath = join(wb, "handoff.md");
  writeFileSync(packetPath, packet, "utf-8");
  expect(verifyHandoffFile(packetPath, wb).exitCode).toBeUndefined();

  writeFileSync(packetPath, packet.replace("Load test run #9", "Tampered evidence"), "utf-8");
  expect(verifyHandoffFile(packetPath, wb).exitCode).toBe(1);
});

test("parseStateCard extracts execution section and strips wikilink aliases", () => {
  const parsed = parseStateCard([
    "## 这个项目是什么·解决什么",
    "Line one.",
    "Line two.",
    "## 现在到哪了",
    "Active.",
    "## 下一步",
    "Ship.",
    "## 执行层",
    "Keel repo.",
    "## 相关项目",
    "- [[project/beta/state|Beta Project]]",
  ].join("\n"));
  expect(parsed.what).toBe("Line one. Line two.");
  expect(parsed.execution).toBe("Keel repo.");
  expect(parsed.related).toEqual(["beta"]);
});

test("a staged task replacement blocks just that checkpoint, including its copy in recent notes", async () => {
  const gbrain = fakeGbrain();
  const args = { kind: "record", origin: "tool_output", task: "Roll_Out", project: "orbit" } as const;
  await rememberMemory(wb, { ...args, body: "Obsolete checkpoint" }, { gbrain });
  await rememberMemory(wb, { ...args, task: "other", body: "Other checkpoint" }, { gbrain });
  const pending = await rememberMemory(wb, { ...args, body: "Private staged text", json: true }, {
    gbrain: { ...gbrain, putPage: async () => ({ ok: false, code: "lock", message: "busy" }) },
    sleepMs: async () => {},
  });
  expect(pending.data).toMatchObject({ outcome: "staged_pending", slug: "records/project/orbit/checkpoint-roll-out" });
  stageEnvelope(wb, {
    producer: "test", slug: "records/project/orbit-plus/checkpoint-roll-out",
    content: "Unrelated project", intent: "create", contentOrigin: "inferred",
  });

  const brief = await projectBrief(wb, { json: true, task: args.task }, { gbrain, cwd: repoDir });
  expect(brief.data).toMatchObject({
    taskCheckpoint: { status: "unavailable", detail: expect.stringContaining("pending") },
    blockers: [expect.stringContaining("pending(staged): records/project/orbit/checkpoint-roll-out")],
  });
  const packet = (await projectBrief(wb, { handoff: true, task: args.task }, { gbrain, cwd: repoDir })).lines.join("\n");
  expect(packet).not.toContain("Obsolete checkpoint");
  expect(packet).not.toContain("Private staged text");
  expect(packet).toContain("Other checkpoint");
  expect(verifyHandoffText(packet).valid).toBe(true);
  const other = await projectBrief(wb, { json: true, task: "other" }, { gbrain, cwd: repoDir });
  expect(other.data).toMatchObject({ taskCheckpoint: { status: "present", summary: "Other checkpoint" } });
});

test("inactive and weekly pages never become live state or checkpoint through a direct read", async () => {
  const stateSlug = "project/orbit/state", taskSlug = "records/project/orbit/checkpoint-test";
  for (const tag of ["status:superseded", "status:deprecated", "status:archived", "weekly"]) {
    const gbrain: GbrainDeps = {
      ...fakeGbrain(),
      listPages: async () => ({ ok: true, rows: [{ slug: taskSlug, updatedAt: "2026-12-09" }] }),
      getPage: async (slug) => ({
        ok: true,
        page: {
          slug, revision: "stale", contentHash: "h",
          tags: slug === stateSlug ? [tag] : [],
          content: slug === stateSlug ? "## 现在到哪了\nOLD STATE" : "---\ntags: [knowledge, " + tag + "]\n---\nOLD TASK",
        },
      }),
    };
    const brief = await projectBrief(wb, { project: "orbit", json: true, task: "test" }, { gbrain });
    expect(brief.data).toMatchObject({
      stateCard: { status: "unavailable" }, taskCheckpoint: { status: "unavailable" }, recentNotes: [],
    });
    expect(JSON.stringify(brief.data)).not.toContain("OLD");
  }
});

test.skipIf(process.platform === "win32")("real session-start CLI counts unresolved records only for this project and rejects inactive focus", () => {
  writeFileSync(join(wb, ".jspace", "marker.json"), "{}");
  const bin = join(wb, "fake-gbrain");
  const page = { slug: "project/orbit/state", revision: "old", content_hash: "h", tags: ["status:archived"], content: "## 现在到哪了\nStale direct read" };
  writeFileSync(bin, [
    "#!/bin/sh",
    'case "$2" in',
    "  list_pages) echo '[]' ;;",
    "  get_page) printf '%s\\n' '" + JSON.stringify(page) + "' ;;",
    "  *) exit 1 ;;",
    "esac",
  ].join("\n"), { mode: 0o755 });
  // Match the staged body, not "private" in a macOS /private/var workbench path.
  const privateBody = "Private checkpoint payload";
  for (const [i, status] of (["staged", "terminal_failed", "acked", "applied"] as const).entries()) {
    const env = stageEnvelope(wb, {
      producer: "test", slug: "records/project/orbit/checkpoint-" + i, content: privateBody, intent: "create", contentOrigin: "inferred",
    });
    writeEnvelope(wb, { ...env, status });
  }
  stageEnvelope(wb, {
    producer: "test", slug: "records/project/orbit-plus/checkpoint-other", content: privateBody, intent: "create", contentOrigin: "inferred",
  });
  const run = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "../../cli/main.ts"), "context", "session-start", "--plain", "--dir", wb], {
    cwd: repoDir, env: { HOME: wb, PATH: process.env.PATH, GBRAIN_BIN: bin },
  });
  expect(run.exitCode).toBe(0);
  const out = run.stdout.toString();
  expect(out).toContain('<focused-project id="orbit">');
  expect(out).toContain("资产索引: 1 项 | pending: 2");
  expect(out).not.toContain("Stale direct read");
  expect(out).not.toContain(privateBody);
  expect(out).not.toContain("记忆读取失败");
});

test.skipIf(process.platform === "win32")("session-start CLI withholds profiles and knowledge awaiting replacement", () => {
  writeFileSync(join(wb, ".jspace", "marker.json"), "{}");
  const bin = join(wb, "fake-gbrain");
  const candidates = ["profile/changing", "profile/stable", "knowledge/work/changing", "knowledge/work/stable"];
  const rows = candidates.map((slug) => ({ slug, updated_at_iso: "2026-12-12T00:00:00Z" }));
  const literals = candidates.map((slug) => {
    const content = slug.endsWith("/changing") ? "Obsolete material" : "Still current";
    const page = { slug, revision: "rev1", content_hash: "h", tags: [], content };
    return `    *${slug}*) printf '%s\\n' '${JSON.stringify(page)}' ;;`;
  });
  writeFileSync(bin, [
    "#!/bin/sh",
    'case "$2" in',
    "  list_pages) printf '%s\\n' '" + JSON.stringify(rows) + "' ;;",
    '  get_page) case "$3" in',
    ...literals,
    `    *) printf '%s\\n' '{"code":"page_not_found"}'; exit 1 ;;`,
    "  esac ;;",
    "  *) exit 1 ;;",
    "esac",
  ].join("\n"), { mode: 0o755 });
  for (const slug of ["profile/changing", "knowledge/work/changing"]) {
    stageEnvelope(wb, { producer: "test", slug, content: "Uncommitted material",
      intent: "replace", expectedRevision: "rev1", contentOrigin: "inferred" });
  }
  const run = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "../../cli/main.ts"), "context", "session-start", "--plain", "--dir", wb], {
    cwd: repoDir, env: { HOME: wb, PATH: process.env.PATH, GBRAIN_BIN: bin },
  });
  expect(run.exitCode).toBe(0);
  const out = run.stdout.toString();
  expect(out).toContain("偏好: stable");
  expect(out).toContain("近期沉淀: knowledge/work/stable");
  expect(out).not.toContain("Obsolete material");
  expect(out).not.toContain("Uncommitted material");
});
