// application/diagnostics/fix.test.ts — tests for `jspace doctor --deep --fix [--dry-run]`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { SKILLS_MANIFEST } from "../../cli/skills.generated.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { initWorkbench } from "../workspace/init.ts";
import { skillProjections } from "../workspace/manifest.ts";
import { readEnvelopes, stageEnvelope } from "../pending/envelope.ts";
import { projectAdd } from "../registry/project.ts";
import { addAsset } from "../ingest/add.ts";
import { readJournals } from "../ingest/journal.ts";
import { ASSET_NAV_START, parseOwnerIndex } from "../filehub/index-parse.ts";
import type { CronHealthDeps } from "./deps.ts";
import { doctorCommandRun } from "./doctor.ts";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };
let wb: string;
let fh: string;

const stubCron: CronHealthDeps = {
  loadCrons: () => ({ crons: [{ id: "weekly", schedule: "0 9 * * 1", enabled: true, harness: "claude" }] }),
  installedCronIds: () => ["weekly"],
  linuxCronHealth: () => ({ crontab: "ok", service: "ok" }),
  officialSkillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
};

function fakeGbrain(failLock = false): GbrainDeps {
  const pages = new Map<string, string>();
  return {
    getPage: async (slug) => {
      const c = pages.get(slug);
      return c
        ? {
            ok: true,
            page: {
              slug,
              revision: "rev-1",
              contentHash: createHash("sha256").update(c).digest("hex"),
              content: c,
              tags: slug.startsWith("assets/") ? ["asset", "source:session"] : ["project", "source:session"],
            },
          }
        : { ok: false, code: "not_found", message: "not_found" };
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (input) => {
      if (failLock) return { ok: false, code: "lock", message: "locked" };
      pages.set(input.slug, input.content);
      return { ok: true, requestId: input.requestId, state: "committed", revision: "rev-1" };
    },
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "not_found" }),
    getBacklinks: async () => ({ ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } }),
  };
}

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-fix-"));
  fh = join(wb, "fh");
  initWorkbench(wb, false, initDeps);
  mkdirSync(join(fh, "_inbox"), { recursive: true });
  mkdirSync(join(wb, "workspace", "files"), { recursive: true });
  writeFileSync(join(wb, "workspace", "files", "README.md"), "# Files\n");
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [{ id: "filehub", type: "filehub", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }] }],
      projects: [{ id: "acme", domain: "files", asset_rel_path: "projects/acme", status: "active" }],
    }),
  );
  writeFileSync(
    join(wb, ".jspace", "local.json"),
    JSON.stringify({ schema_version: 1, installation_id: "i", bindings: { "filehub-path": fh } }),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

test("doctor --fix repairs nav block, broken skill links, syncs global skills, replays pending, and honors --dry-run", async () => {
  const brokenLink = join(wb, ".claude", "skills", "jspace-use");
  rmSync(brokenLink, { recursive: true, force: true });
  symlinkSync("/nonexistent/target", brokenLink);

  stageEnvelope(wb, {
    producer: "test",
    slug: "project/acme/decisions/2026-12-07-keep",
    content: "---\ntype: decision\nproject: acme\nsource: jspace-cli\ntags: [knowledge, source:session]\n---\n# Keep\n",
    intent: "create",
    contentOrigin: "user_said",
  });

  let syncedGlobal = false;
  const gbrain = fakeGbrain();
  const fixDeps = {
    gbrain: () => gbrain,
    skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
    projectionDirs: () => skillProjections(),
    syncGlobalSkills: (dryRun: boolean) => {
      if (!dryRun) syncedGlobal = true;
      return { lines: [dryRun ? "(dry-run) would install harness-config created=1" : "installed harness-config created=1"] };
    },
  };

  // Dry-run leaves broken link & staged envelope untouched.
  const dry = await doctorCommandRun(wb, stubCron, { fix: true, dryRun: true }, { fix: fixDeps });
  const dryActions = (dry.data as { fix: Array<{ kind: string; status: string }> }).fix;
  expect(dryActions.some((a) => a.status === "would_fix")).toBe(true);
  expect(syncedGlobal).toBe(false);
  expect(readEnvelopes(wb).records[0]!.status).toBe("staged");

  // Real apply repairs everything.
  const real = await doctorCommandRun(wb, stubCron, { fix: true, deep: true }, { gbrain: () => gbrain, fix: fixDeps });
  expect(syncedGlobal).toBe(true);
  expect(existsSync(join(fh, "README.md"))).toBe(true);
  expect(readFileSync(join(fh, "README.md"), "utf-8")).toContain("JSPACE:FILEHUB:NAV:START");
  expect(lstatSync(brokenLink).isSymbolicLink()).toBe(true);
  expect(existsSync(brokenLink)).toBe(true);
  expect(readEnvelopes(wb).records[0]!.status).toBe("applied");
  expect((real.data as { deep?: unknown }).deep).toBeDefined();
});

test("doctor --fix never overwrites malformed filehub markers or user-modified skill directory", async () => {
  // User-corrupted markers in filehub README
  writeFileSync(join(fh, "README.md"), "# My README\n<!-- JSPACE:FILEHUB:NAV:START -->\nunclosed\n");
  // Divergent regular directory in .claude/skills/jspace-use
  const userSkill = join(wb, ".claude", "skills", "jspace-use");
  rmSync(userSkill, { recursive: true, force: true });
  mkdirSync(userSkill, { recursive: true });
  writeFileSync(join(userSkill, "SKILL.md"), "user custom edits\n");

  const res = await doctorCommandRun(
    wb,
    stubCron,
    { fix: true },
    {
      fix: {
        gbrain: () => fakeGbrain(),
        skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
        projectionDirs: () => skillProjections(),
      },
    },
  );
  const actions = (res.data as { fix: Array<{ kind: string; status: string }> }).fix;
  expect(actions.find((a) => a.kind === "filehub_nav")?.status).toBe("skipped");
  expect(actions.find((a) => a.kind === "skill_links")?.status).toBe("skipped");
  expect(readFileSync(join(fh, "README.md"), "utf-8")).toContain("unclosed");
  expect(readFileSync(join(userSkill, "SKILL.md"), "utf-8")).toBe("user custom edits\n");
});

test("doctor --fix reconciles asset-ingest pending writes into ingest journal + index.md and fails on terminal_failed", async () => {
  projectAdd(wb, "alpha", undefined, undefined, false);
  const src = join(fh, "_inbox", "report.txt");
  writeFileSync(src, "pending-ingest-bytes");

  // First run fails on gbrain lock -> staged journal + staged pending envelope
  const lockedGbrain = fakeGbrain(true);
  const first = await addAsset(wb, { source: src, to: "alpha", json: true }, { gbrain: lockedGbrain, sleepMs: async () => {} });
  expect((first.data as { outcome: string }).outcome).toBe("staged_pending");
  expect(readJournals(wb).records[0]!.status).toBe("staged");

  // Now gbrain recovers and doctor --fix runs -> replays pending AND commits the ingest journal + index.md!
  const liveGbrain = fakeGbrain(false);
  const fixed = await doctorCommandRun(
    wb,
    stubCron,
    { fix: true },
    {
      fix: {
        gbrain: () => liveGbrain,
        skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
        projectionDirs: () => skillProjections(),
        syncGlobalSkills: () => ({ lines: ["(dry-run) would install harness-config@~/.agents/skills/harness-config skipped=1"] }),
      },
    },
  );
  expect(fixed.exitCode).toBeUndefined();
  expect(readEnvelopes(wb).records[0]!.status).toBe("applied");
  expect(readJournals(wb).records[0]!.status).toBe("committed");
  const alphaIdx = readFileSync(join(fh, "projects", "alpha", "index.md"), "utf-8");
  expect(alphaIdx).toContain("assets/alpha/report");
  expect(alphaIdx).toContain(ASSET_NAV_START);
  expect(parseOwnerIndex(alphaIdx).issues).toEqual([]);
  expect(existsSync(src)).toBe(false);

  // Dry-run global skills with skipped=1 only must report unchanged, not would_fix.
  const dry = await doctorCommandRun(
    wb,
    stubCron,
    { fix: true, dryRun: true },
    {
      fix: {
        gbrain: () => liveGbrain,
        skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
        projectionDirs: () => skillProjections(),
        syncGlobalSkills: () => ({ lines: ["(dry-run) would install harness-config@~/.agents/skills/harness-config skipped=1"] }),
      },
    },
  );
  const dryGs = (dry.data as { fix: Array<{ kind: string; status: string }> }).fix.find((a) => a.kind === "global_skills");
  expect(dryGs?.status).toBe("unchanged");

  // A pending envelope that hits terminal_failed must cause doctor --fix to fail (exitCode 1).
  const bad = stageEnvelope(wb, {
    producer: "memory-writeback",
    slug: "project/alpha/state",
    content: "stale",
    intent: "replace",
    expectedRevision: "rev-0",
    contentOrigin: "user_said",
  });
  const termRes = await doctorCommandRun(
    wb,
    stubCron,
    { fix: true },
    {
      fix: {
        gbrain: () => ({
          ...liveGbrain,
          putPage: async () => ({ ok: false, code: "revision_conflict", message: "conflict" }),
        }),
        skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
        projectionDirs: () => skillProjections(),
      },
    },
  );
  expect(termRes.exitCode).toBe(1);
  expect(readEnvelopes(wb).records.find((e) => e.id === bad.id)?.status).toBe("terminal_failed");
});
