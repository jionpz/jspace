// application/memory/check.test.ts — contract tests for cross-store memory namespace/frontmatter audit.
import { expect, test } from "bun:test";
import type { GbrainDeps, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import { memoryCheck, renderMemoryCheck } from "./check.ts";

function fakeGbrain(
  pages: Array<{ slug: string; content: string; tags?: string[]; updatedAt?: string }>,
  listFail?: { code: "timeout"; message: string },
): GbrainDeps {
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  return {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const p = bySlug.get(slug);
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: {
          slug,
          revision: "r1",
          contentHash: "h",
          content: p.content,
          tags: p.tags ?? [],
          updatedAt: p.updatedAt ?? "2026-12-07T00:00:00Z",
        },
      };
    },
    listPages: async () =>
      listFail
        ? { ok: false, code: listFail.code, message: listFail.message }
        : {
            ok: true,
            rows: pages.map((p) => ({ slug: p.slug, updatedAt: p.updatedAt ?? "2026-12-07T00:00:00Z" })),
          },
    putPage: async () => ({ ok: false, code: "process_error", message: "read-only" }),
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };
}

test("valid state, decision, knowledge, and Monday weekly pages pass cleanly", async () => {
  const report = await memoryCheck(
    fakeGbrain([
      {
        slug: "project/alpha/state",
        content: [
          "---",
          "type: project-state",
          "project: alpha",
          "source: jspace-cli",
          "tags: [project, source:session]",
          "---",
          "## 这个项目是什么·解决什么",
          "Core product.",
          "## 现在到哪了",
          "Done.",
          "## 下一步",
          "Ship.",
          "## 执行层",
          "Issues.",
        ].join("\n"),
      },
      {
        slug: "project/alpha/decisions/2026-12-07-arch",
        content: "---\ntype: decision\nproject: alpha\nsource: jspace-cli\ntags: [knowledge, source:session]\n---\n# Arch\n",
      },
      {
        slug: "records/consolidate/2026-12-07",
        content: "---\ntype: consolidate\nproject: workbench\nsource: jspace-cli\ntags: [weekly, source:cron]\n---\n# Weekly\n",
      },
    ]),
    null,
    { knownOwners: { projects: ["alpha"], domains: ["work"] } },
  );

  expect(report.status).toBe("ok");
  expect(report.findings).toHaveLength(0);
  expect(renderMemoryCheck(report).exitCode).toBeUndefined();
});

test("flags unsupported slugs, missing frontmatter/tags/provenance, missing state headings, and unknown owners", async () => {
  const report = await memoryCheck(
    fakeGbrain([
      { slug: "project/alpha/weird/unknown", content: "---\nsource: x\n---\n" },
      {
        slug: "project/alpha/state",
        content: "---\nproject: beta\ntags: [source:session, source:cron]\n---\n## 现在到哪了\nOnly one heading\n",
      },
      {
        slug: "knowledge/eng/unknown-proj",
        content: "---\nproject: ghost-proj\nsource: jspace-cli\ntags: [knowledge, source:session]\n---\n# Note\n",
      },
      {
        slug: "records/retro/2026-12-08",
        content: "---\nproject: workbench\nsource: jspace-cli\ntags: [weekly, source:cron]\n---\n# Tuesday retro\n",
      },
    ]),
    null,
    { knownOwners: { projects: ["alpha"], domains: ["work"] } },
  );

  const codes = report.findings.map((f) => f.code);
  expect(codes).toContain("memory.slug.unsupported");
  expect(codes).toContain("memory.project.mismatch");
  expect(codes).toContain("memory.provenance.invalid");
  expect(codes).toContain("memory.routing_tag.missing");
  expect(codes).toContain("memory.state.skeleton_missing");
  expect(codes).toContain("memory.project.unknown");
  expect(codes).toContain("memory.weekly.non_monday");
});

test("historical pages before enforcementSince do not trigger current-window metadata errors", async () => {
  const report = await memoryCheck(
    fakeGbrain([
      {
        slug: "profile/old-prefs",
        content: "# Legacy pre-enforcement note\n",
        updatedAt: "2026-09-01T00:00:00Z",
      },
    ]),
    null,
    { knownOwners: { projects: [], domains: [] } },
  );

  expect(report.status).toBe("ok");
  expect(report.counts.historical_metadata_pages).toBe(1);
});

test("reports partial coverage when knownOwners omitted or gbrain fails", async () => {
  const noOwners = await memoryCheck(fakeGbrain([]), null);
  expect(noOwners.coverage.owners.state).toBe("unknown");

  const down = await memoryCheck(fakeGbrain([], { code: "timeout", message: "down" }), null, {
    knownOwners: { projects: [], domains: [] },
  });
  expect(down.status).toBe("partial");
  expect(down.coverage.pages.state).toBe("unknown");
});
