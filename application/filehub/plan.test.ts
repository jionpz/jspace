import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFilehubGovernancePlan } from "../../core/contracts/filehub-plan.ts";
import type { GbrainDeps, GbrainPageResult } from "../../core/contracts/gbrain.ts";
import {
  buildFilehubPlan,
  checkFilehubPlanItemPreconditions,
  checkFilehubPlanLevelPreconditions,
  checkFilehubPlanStaleness,
  renderFilehubPlan,
  saveFilehubPlan,
} from "./plan.ts";
import type { FilehubRegistryProject } from "./check.ts";

let root: string;
let wb: string;
let fh: string;
const PROJECTS: FilehubRegistryProject[] = [{ id: "alpha", asset_rel_path: "projects/alpha", status: "active" }];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-fh-plan-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  mkdirSync(wb, { recursive: true });
  mkdirSync(join(fh, "projects", "alpha"), { recursive: true });
  mkdirSync(join(fh, "areas", "research"), { recursive: true });
  mkdirSync(join(fh, "resources", "handbooks"), { recursive: true });
  mkdirSync(join(fh, "archive", "2025"), { recursive: true });
  mkdirSync(join(fh, "_inbox"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fakeGbrain(pages: Record<string, { content: string; tags?: string[]; revision?: string }>): GbrainDeps {
  return {
    getPage: async (slug): Promise<GbrainPageResult> => {
      const p = pages[slug];
      if (!p) return { ok: false, code: "not_found", message: "not_found" };
      return {
        ok: true,
        page: { slug, revision: p.revision ?? "r1", contentHash: "h", content: p.content, tags: p.tags ?? ["asset", "source:session"] },
      };
    },
    listPages: async () => ({
      ok: true,
      rows: Object.keys(pages).map((slug) => ({ slug, updatedAt: "2026-12-14T00:00:00Z" })),
    }),
    putPage: async () => ({ ok: false, code: "process_error", message: "read-only" }),
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };
}

test("buildFilehubPlan produces deterministic, read-only candidates with preconditions, scope filtering, and staleness detection", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  const writePolicy = (revision: number) =>
    writeFileSync(
      join(fh, ".jspace", "policy.json"),
      JSON.stringify({
        schema_version: 1,
        revision,
        scope: "filehub",
        defaults: { governance: "manual", dedupe: "reference" },
        authorization: { governance_writer: "curator", allow_new_subcategories: false },
        exceptions: [{ owner: "projects/alpha" as never, reason: "n/a" }].filter(() => false),
        concepts: [
          {
            id: "research",
            owner: "area:research",
            label: "研究",
            aliases: ["调研"],
            purpose: "Research",
            parent_id: null,
            segment: "研究",
            child_axis: null,
            status: "active",
            replacement_id: null,
          },
        ],
      }),
    );
  writePolicy(1);

  const handbook = "handbook-v1";
  writeFileSync(join(fh, "resources", "handbooks", "guide.pdf"), handbook);
  writeFileSync(
    join(fh, "resources", "handbooks", "index.md"),
    "| guide.pdf | document | 2026-12-14 | `assets/handbooks/guide` |\n",
  );
  // Alpha references handbooks guide.pdf
  writeFileSync(
    join(fh, "projects", "alpha", "index.md"),
    [
      "# Alpha",
      "<!-- JSPACE:ASSET-REFERENCES:START -->",
      `- [guide.pdf](../../resources/handbooks/guide.pdf) \`assets/handbooks/guide\` \`sha256:${sha(handbook)}\``,
      "<!-- JSPACE:ASSET-REFERENCES:END -->",
      "",
    ].join("\n"),
  );
  // Synonym dir + unindexed moved file in area:research
  mkdirSync(join(fh, "areas", "research", "调研"), { recursive: true });
  writeFileSync(join(fh, "areas", "research", "调研", "notes.md"), "moved-notes");
  writeFileSync(join(fh, "areas", "research", "index.md"), "# Research\n");

  const gbrain = fakeGbrain({
    "assets/handbooks/guide": {
      revision: "rev-guide-1",
      content: `---\nproject: handbooks\nowner_kind: resource\nrel_path: resources/handbooks/guide.pdf\nsource_sha256: ${sha(handbook)}\ntags: [asset, source:session]\n---\n`,
    },
  });

  const plan1 = await buildFilehubPlan(gbrain, { root: fh, projects: PROJECTS });
  const plan2 = await buildFilehubPlan(gbrain, { root: fh, projects: PROJECTS });
  expect(decodeFilehubGovernancePlan(plan1).ok).toBe(true);
  expect(plan1.planId).toBe(plan2.planId);
  expect(plan1.items.map((i) => i.id)).toEqual(plan2.items.map((i) => i.id));
  expect(plan1.items.some((i) => i.action === "merge_synonym_dir" && i.targetPath === "areas/research/研究")).toBe(true);
  expect(plan1.items.some((i) => i.action === "register_unindexed" && i.sourcePath === "areas/research/调研/notes.md")).toBe(true);
  expect(existsSync(join(wb, ".jspace", "state", "filehub-plans"))).toBe(false);

  // Scoped plan filters to owner
  const scoped = await buildFilehubPlan(gbrain, { root: fh, projects: PROJECTS }, { scope: "project:alpha" });
  expect(scoped.items).toHaveLength(0);
  const scopedArea = await buildFilehubPlan(gbrain, { root: fh, projects: PROJECTS }, { scope: "area:research" });
  expect(scopedArea.items.length).toBeGreaterThan(0);
  expect(scopedArea.items.every((i) => i.owner === "area:research")).toBe(true);

  // Explicit save persists under workbench state only
  const saved = saveFilehubPlan(wb, plan1);
  expect(existsSync(saved)).toBe(true);
  expect(decodeFilehubGovernancePlan(JSON.parse(readFileSync(saved, "utf-8"))).ok).toBe(true);
  expect(renderFilehubPlan(plan1, saved).lines[0]).toContain(plan1.planId);

  // Fresh snapshot is not stale
  expect((await checkFilehubPlanStaleness(fh, plan1, gbrain)).stale).toBe(false);

  // Editing source or policy revision triggers staleness detection
  writeFileSync(join(fh, "areas", "research", "调研", "notes.md"), "edited-notes");
  writePolicy(2);
  const staleness = await checkFilehubPlanStaleness(fh, plan1, gbrain);
  expect(staleness.stale).toBe(true);
  expect(staleness.reasons.some((r) => r.includes("policy revision changed"))).toBe(true);
  expect(staleness.reasons.some((r) => r.includes("source changed"))).toBe(true);
});

test("FH-C02 separates plan-level and per-item preconditions and snapshots directory expectedMemberHashes", async () => {
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(
    join(fh, ".jspace", "policy.json"),
    JSON.stringify({
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual" },
      authorization: { governance_writer: "curator", allow_new_subcategories: false },
      exceptions: [],
      concepts: [
        {
          id: "research",
          owner: "area:research",
          label: "研究",
          aliases: ["调研"],
          purpose: "Research",
          parent_id: null,
          segment: "研究",
          child_axis: null,
          status: "active",
          replacement_id: null,
        },
      ],
    }),
  );
  mkdirSync(join(fh, "areas", "research", "调研"), { recursive: true });
  writeFileSync(join(fh, "areas", "research", "调研", "a.md"), "alpha-notes");
  writeFileSync(join(fh, "areas", "research", "index.md"), "# Research\n");
  writeFileSync(join(fh, "top-stray.txt"), "top");
  mkdirSync(join(fh, "EmptyDir"), { recursive: true });

  const plan = await buildFilehubPlan(fakeGbrain({}), { root: fh, projects: PROJECTS });
  const synonymItem = plan.items.find((i) => i.action === "merge_synonym_dir");
  expect(synonymItem?.preconditions.expectedMemberHashes).toEqual({
    "areas/research/调研/a.md": sha("alpha-notes"),
  });
  expect(plan.items.some((i) => i.findingCode === "filehub.top_level.empty_dir")).toBe(true);
  expect(plan.items.some((i) => i.findingCode === "filehub.top_level.loose_file")).toBe(true);

  const planLevel = checkFilehubPlanLevelPreconditions(fh, plan);
  expect(planLevel.ok).toBe(true);

  // Simulated same-owner index progression keeps per-item check passing when expectedIndexShas tracks legitimate write
  writeFileSync(join(fh, "areas", "research", "index.md"), "# Research\n| 调研/a.md | document | 2026-12-16 | `assets/research/a` |\n");
  const updatedIdxSha = sha(readFileSync(join(fh, "areas", "research", "index.md"), "utf-8"));
  const staleWithoutProgress = await checkFilehubPlanItemPreconditions(fh, synonymItem!);
  expect(staleWithoutProgress.ok).toBe(false);
  const okWithProgress = await checkFilehubPlanItemPreconditions(fh, synonymItem!, {
    expectedIndexShas: new Map([["areas/research/index.md", updatedIdxSha]]),
  });
  expect(okWithProgress.ok).toBe(true);
});
