// application/workspace/workspace.test.ts — workspace diff/upgrade fixtures.
// Run: bun test application/workspace/workspace.test.ts
//
// legacy-migration-test: the legacy tests below deliberately keep old-name
// `jspace-bootstrap` rels (root skills/ copies and recorded journal paths) to
// cover real pre-rename workbenches upgrading to the `jspace-use` bundle.
// This is the approved `git grep jspace-bootstrap` exemption (implement Phase
// G7); the new-name rels they pair with are `jspace-use`.
import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { initWorkbench } from "./init.ts";
import { workspaceDiff, workspaceUpgrade } from "./workspace.ts";
import { readMarker, writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { ASSETS } from "../../cli/assets.generated.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { JSPACE_BLOCK_START } from "./agents-block.ts";
import { sha256Of } from "./manifest.ts";
import { mutationLockPath } from "../lock.ts";
import { readMaterializedJournal } from "./journal.ts";
import { pruneSkillProjections } from "./skill-maintenance.ts";
import type { UpgradeDeps } from "./workspace.ts";

const initDeps = {
  resolvePath,
  expandTilde,
  isCompiled,
  devRoot,
  materialize: materializeTree,
  manifest: BUNDLE_MANIFEST,
};
const upgradeDeps = {
  manifest: BUNDLE_MANIFEST as DistributionManifestV1,
  assets: ASSETS,
  readFile: (p: string): string | null => {
    try {
      return readFileSync(p, "utf-8");
    } catch {
      return null;
    }
  },
  writeFile: (p: string, c: string): void => writeBytesAtomic(p, c),
};

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "jspace-ws-"));
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(root, p);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        out[rel] = `link:${readlinkSync(p)}:${st.mtimeMs}`;
      } else if (st.isDirectory()) {
        out[rel] = `dir:${st.mtimeMs}`;
        walk(p);
      } else {
        out[rel] = `file:${st.size}:${st.mtimeMs}:${sha256Of(readFileSync(p, "utf-8"))}`;
      }
    }
  };
  walk(root);
  return out;
}

function oldWorkbench(root: string, templateVersion = "0.9.0"): void {
  mkdirSync(join(root, ".jspace"), { recursive: true });
  writeFileSync(
    join(root, ".jspace", "marker.json"),
    JSON.stringify(
      { schema_version: 1, product: "JSpace", workbench_id: "wb-old", template_version: templateVersion, created_at: "2026-01-01" },
      null,
      2,
    ) + "\n",
    "utf-8",
  );
  writeFileSync(join(root, "AGENTS.md"), "OLD AGENTS CONTENT", "utf-8");
}

/** A workbench with just a marker (no materialized journal), so upgrade treats
 *  unknown content as locally-owned and only applies create paths. */
function markerOnlyWorkbench(root: string, templateVersion = "0.9.0"): void {
  mkdirSync(join(root, ".jspace"), { recursive: true });
  writeFileSync(
    join(root, ".jspace", "marker.json"),
    JSON.stringify(
      { schema_version: 1, product: "JSpace", workbench_id: "wb-old", template_version: templateVersion, created_at: "2026-01-01" },
      null,
      2,
    ) + "\n",
    "utf-8",
  );
}

/** Synthetic bundle over explicit paths; exercises the reserved `managed`
 *  force-overwrite path and hub-schema migration, which the real (all-seed/
 *  user) bundle does not cover. */
function syntheticDeps(
  spec: { path: string; content: string; ownership: "managed" | "seed" | "user" }[],
  bundleVersion = "2.0.0",
): UpgradeDeps {
  const manifest: DistributionManifestV1 = {
    schema_version: 1,
    bundle_version: bundleVersion,
    files: spec.map((f) => ({ path: f.path, sha256: sha256Of(f.content), ownership: f.ownership })),
  };
  const assets: Record<string, string> = {};
  for (const f of spec) assets[f.path] = f.content;
  return {
    manifest,
    assets,
    readFile: (p: string): string | null => {
      try {
        return readFileSync(p, "utf-8");
      } catch {
        return null;
      }
    },
    writeFile: (p: string, c: string): void => writeBytesAtomic(p, c),
  };
}

test("fresh init -> workspace diff is all no-op", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const entries = (data as { entries: { action: string }[] }).entries;
  expect(entries.length).toBeGreaterThan(0);
  expect(entries.every((e) => e.action === "no-op")).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("AGENTS.md: outside-the-block edits are never touched (no-op, no upgrade)", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const original = readFileSync(join(root, "AGENTS.md"), "utf-8");
  writeFileSync(join(root, "AGENTS.md"), `# My own header\n\n${original}\n\n## My notes\n`, "utf-8");
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const e = (data as { entries: { rel: string; action: string }[] }).entries.find((x) => x.rel === "AGENTS.md");
  expect(e?.action).toBe("no-op"); // user content outside the block never triggers
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(result.lines.some((l) => l.includes("up to date"))).toBe(true);
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toContain("# My own header");
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toContain("## My notes");
  rmSync(root, { recursive: true, force: true });
});

test("AGENTS.md: stale block is refreshed block-only, user content preserved", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const current = readFileSync(join(root, "AGENTS.md"), "utf-8");
  // user header + a stale (old) block
  const staleBlock = current.replaceAll("# JSpace 工作台 - 本地工作控制平面", "# old title");
  writeFileSync(join(root, "AGENTS.md"), `# My own header\n\n${staleBlock}\n`, "utf-8");
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const e = (data as { entries: { rel: string; action: string }[] }).entries.find((x) => x.rel === "AGENTS.md");
  expect(e?.action).toBe("block-update");
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(result.lines.some((l) => l.includes("upgraded"))).toBe(true);
  const out = readFileSync(join(root, "AGENTS.md"), "utf-8");
  expect(out).toContain("# My own header"); // outside the block: preserved
  expect(out).toContain("# JSpace 工作台 - 本地工作控制平面"); // block refreshed
  expect(out).not.toContain("# old title");
  // second run is a no-op
  const again = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(again.lines.some((l) => l.includes("up to date"))).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("modified hub.json (user data) -> skip, upgrade proceeds, registry preserved", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const userHub =
    JSON.stringify(
      { schema_version: 1, domains: [{ id: "dev", path: "workspace/dev", tags: [] }], resources: [], projects: [] },
      null,
      2,
    ) + "\n";
  writeFileSync(join(root, ".jspace", "hub.json"), userHub, "utf-8");
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const e = (data as { entries: { rel: string; action: string }[] }).entries.find((x) => x.rel === ".jspace/hub.json");
  expect(e?.action).toBe("skip"); // user data: never overwritten
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(result.lines.some((l) => l.includes("up to date"))).toBe(true);
  expect(readFileSync(join(root, ".jspace", "hub.json"), "utf-8")).toBe(userHub);
  rmSync(root, { recursive: true, force: true });
});

test("deleted cron.json is not recreated by upgrade; deleted hub.json is (recovery)", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  rmSync(join(root, ".jspace", "cron.json"));
  rmSync(join(root, ".jspace", "hub.json"));
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(join(root, ".jspace", "cron.json"))).toBe(false); // deletion respected
  expect(existsSync(join(root, ".jspace", "hub.json"))).toBe(true); // recovery: empty registry recreated
  expect(result.lines.some((l) => l.includes("upgraded"))).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("seed edit preserved across successive upgrades (never refreshed once edited)", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const original = readFileSync(join(root, "AGENTS.md"), "utf-8");
  writeFileSync(join(root, "AGENTS.md"), `# My own header\n\n${original}\n`, "utf-8");
  rmSync(join(root, ".jspace", "hub.json")); // force a plan so the journal updates
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  const out = readFileSync(join(root, "AGENTS.md"), "utf-8");
  expect(out).toContain("# My own header"); // user content survives both upgrades
  expect(out).toContain(JSPACE_BLOCK_START);
  rmSync(root, { recursive: true, force: true });
});

test("--accept-conflicts force-overwrites managed edits, seed edits preserved", () => {
  const root = tmp();
  markerOnlyWorkbench(root);
  writeFileSync(join(root, ".gitignore"), "USER GITIGNORE", "utf-8"); // managed (synthetic)
  writeFileSync(join(root, "AGENTS.md"), "USER AGENTS", "utf-8"); // seed (synthetic)
  const deps = syntheticDeps([
    { path: "templates/workbench/.gitignore", content: "NEW GITIGNORE", ownership: "managed" },
    { path: "templates/workbench/AGENTS.md", content: "NEW AGENTS", ownership: "seed" },
  ]);
  // default: a managed conflict blocks the upgrade
  expect(() => workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, deps)).toThrow(/conflict/);
  // --accept-conflicts: managed overwritten, seed preserved
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, deps);
  expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe("NEW GITIGNORE");
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe("USER AGENTS");
  rmSync(root, { recursive: true, force: true });
});

test("hub schema gap with no registered migration -> upgrade fails, hub.json untouched", () => {
  const root = tmp();
  markerOnlyWorkbench(root);
  writeFileSync(
    join(root, ".jspace", "hub.json"),
    JSON.stringify({ schema_version: 1, domains: [{ id: "d", path: "workspace/d" }], resources: [], projects: [] }, null, 2) + "\n",
    "utf-8",
  );
  const deps = syntheticDeps([
    {
      path: "templates/workbench/.jspace/hub.json",
      content: JSON.stringify({ schema_version: 2, domains: [], resources: [], projects: [] }),
      ownership: "user",
    },
    { path: "templates/workbench/AGENTS.md", content: "NEW AGENTS", ownership: "seed" },
  ]);
  expect(() => workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, deps)).toThrow(/no registered migration/);
  expect(readFileSync(join(root, ".jspace", "hub.json"), "utf-8")).toContain('"schema_version": 1');
  expect(readFileSync(join(root, ".jspace", "hub.json"), "utf-8")).toContain('"id": "d"'); // user data untouched
  rmSync(root, { recursive: true, force: true });
});

test("dry-run with a no-migration hub gap reports [manual], not a fake [migrate]", () => {
  const root = tmp();
  markerOnlyWorkbench(root);
  writeFileSync(
    join(root, ".jspace", "hub.json"),
    JSON.stringify({ schema_version: 1, domains: [{ id: "d", path: "workspace/d" }], resources: [], projects: [] }, null, 2) + "\n",
    "utf-8",
  );
  const deps = syntheticDeps([
    {
      path: "templates/workbench/.jspace/hub.json",
      content: JSON.stringify({ schema_version: 2, domains: [], resources: [], projects: [] }),
      ownership: "user",
    },
  ]);
  // no deps.migrations registered -> no-migration gap; dry-run must not pretend
  // it would auto-migrate (the real upgrade refuses).
  const result = workspaceUpgrade(root, { dryRun: true, acceptConflicts: true }, deps);
  expect(result.lines.some((l) => l.includes("[manual] .jspace/hub.json"))).toBe(true);
  expect(result.lines.some((l) => l.includes("[migrate]"))).toBe(false);
  expect(result.lines.some((l) => l.includes("no registered migration"))).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("hub schema migration writes the migrated document, user data preserved, marker bumped", () => {
  const root = tmp();
  markerOnlyWorkbench(root);
  writeFileSync(
    join(root, ".jspace", "hub.json"),
    JSON.stringify({ schema_version: 1, domains: [{ id: "d", path: "workspace/d" }], resources: [], projects: [] }, null, 2) + "\n",
    "utf-8",
  );
  const deps = syntheticDeps([
    {
      path: "templates/workbench/.jspace/hub.json",
      content: JSON.stringify({ schema_version: 2, domains: [], resources: [], projects: [] }),
      ownership: "user",
    },
    { path: "templates/workbench/AGENTS.md", content: "NEW AGENTS", ownership: "seed" },
  ]);
  deps.migrations = {
    "1": (raw: Record<string, unknown>) => ({ ...raw, schema_version: 2, migrated_by: "v5" }),
  };
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, deps);
  expect(result.lines.some((l) => l.includes("upgraded"))).toBe(true);
  const hub = JSON.parse(readFileSync(join(root, ".jspace", "hub.json"), "utf-8"));
  expect(hub.schema_version).toBe(2);
  expect(hub.domains).toEqual([{ id: "d", path: "workspace/d" }]); // user data preserved
  expect(hub.migrated_by).toBe("v5"); // transform applied
  const m = readMarker(root);
  expect(m.status).toBe("ok");
  if (m.status === "ok") {
    expect(m.value.template_version).toBe("2.0.0");
  }
  rmSync(root, { recursive: true, force: true });
});

test("old fixture (no journal) -> upgrade creates missing files, seed content preserved, marker bumped", () => {
  const root = tmp();
  oldWorkbench(root);
  writeFileSync(join(root, "user-note.md"), "keep me", "utf-8");
  const result = workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(result.lines.some((l) => l.includes("upgraded"))).toBe(true);
  // without a materialization journal, existing content is preserved; the
  // JSPACE block is embedded (block-only), never a whole-file rewrite
  const agents = readFileSync(join(root, "AGENTS.md"), "utf-8");
  expect(agents).toContain("OLD AGENTS CONTENT");
  expect(agents).toContain(JSPACE_BLOCK_START);
  expect(existsSync(join(root, "README.md"))).toBe(true);
  expect(existsSync(join(root, ".jspace", "hub.json"))).toBe(true); // recovery: empty registry created
  // user-owned content untouched
  expect(readFileSync(join(root, "user-note.md"), "utf-8")).toBe("keep me");
  // marker bumped to the bundle version
  const m = readMarker(root);
  expect(m.status).toBe("ok");
  if (m.status === "ok") {
    expect(m.value.template_version).toBe(BUNDLE_MANIFEST.bundle_version);
  }
  // second run is a no-op
  const again = workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(again.lines.some((l) => l.includes("up to date"))).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("dry-run reports the plan without mutating", () => {
  const root = tmp();
  oldWorkbench(root);
  const before = readFileSync(join(root, "AGENTS.md"), "utf-8");
  const r = workspaceUpgrade(root, { dryRun: true, acceptConflicts: true }, upgradeDeps);
  expect(r.lines.some((l) => l.includes("would upgrade"))).toBe(true);
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe(before);
  expect(existsSync(join(root, ".jspace", "hub.json"))).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("modified workbench skill is never overwritten (seed, skip preserved)", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const skillRel = ".jspace/skills/jspace-use/SKILL.md";
  writeFileSync(join(root, skillRel), "USER SKILL", "utf-8");
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const e = (data as { entries: { rel: string; action: string }[] }).entries.find((x) => x.rel === skillRel);
  expect(e?.action).toBe("skip"); // seed: preserved, non-blocking
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(readFileSync(join(root, skillRel), "utf-8")).toBe("USER SKILL");
  rmSync(root, { recursive: true, force: true });
});

test("legacy workbench: unmodified old-name root skills/ copy is removed, upgrade creates jspace-use under .jspace/skills/", () => {
  const root = tmp();
  oldWorkbench(root);
  // simulate a pre-rename workbench that materialized the old official skill to
  // root skills/jspace-bootstrap/ (the pre-.jspace/skills layout)
  mkdirSync(join(root, "skills", "jspace-bootstrap"), { recursive: true });
  writeFileSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"), "OLD SKILL", "utf-8");
  // seed its materialized journal recording the legacy rel (unmodified == recorded)
  mkdirSync(join(root, ".jspace", "state"), { recursive: true });
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({
      schema_version: 2,
      asset_version: "1.0.6",
      applied_at: "2026-08-05",
      files: { "skills/jspace-bootstrap/SKILL.md": { sha256: sha256Of("OLD SKILL") } },
      links: {},
    }) + "\n",
  );
  // diff: new-name rel -> create, legacy old-name unmodified copy -> remove
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const entries = (data as { entries: { rel: string; action: string }[] }).entries;
  expect(entries.find((x) => x.rel === ".jspace/skills/jspace-use/SKILL.md")?.action).toBe("create");
  expect(entries.find((x) => x.rel === "skills/jspace-bootstrap/SKILL.md")?.action).toBe("remove");
  // upgrade: .jspace/skills/ lands, legacy unmodified copy is cleaned up
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(join(root, ".jspace", "skills", "jspace-use", "SKILL.md"))).toBe(true);
  expect(existsSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"))).toBe(false); // removed on upgrade
  rmSync(root, { recursive: true, force: true });
});

test("legacy workbench: modified old-name root skills/ copy is kept as stale, jspace-use still lands", () => {
  const root = tmp();
  oldWorkbench(root);
  mkdirSync(join(root, "skills", "jspace-bootstrap"), { recursive: true });
  writeFileSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"), "USER MODIFIED SKILL", "utf-8");
  // journal records the pristine seed hash; disk content differs -> modified
  mkdirSync(join(root, ".jspace", "state"), { recursive: true });
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({
      schema_version: 2,
      asset_version: "1.0.6",
      applied_at: "2026-08-05",
      files: { "skills/jspace-bootstrap/SKILL.md": { sha256: sha256Of("OLD SKILL") } },
      links: {},
    }) + "\n",
  );
  const { data } = workspaceDiff(root, BUNDLE_MANIFEST, true, ASSETS);
  const entries = (data as { entries: { rel: string; action: string }[] }).entries;
  expect(entries.find((x) => x.rel === "skills/jspace-bootstrap/SKILL.md")?.action).toBe("stale");
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"))).toBe(true); // user content kept
  expect(readFileSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"), "utf-8")).toBe("USER MODIFIED SKILL");
  expect(existsSync(join(root, ".jspace", "skills", "jspace-use", "SKILL.md"))).toBe(true); // new copy landed
  rmSync(root, { recursive: true, force: true });
});

test("remove during upgrade is backed up and restored by --rollback", () => {
  const root = tmp();
  oldWorkbench(root);
  // legacy old-name root copy that the jspace-use bundle will remove
  mkdirSync(join(root, "skills", "jspace-bootstrap"), { recursive: true });
  writeFileSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"), "OLD SKILL", "utf-8");
  mkdirSync(join(root, ".jspace", "state"), { recursive: true });
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({
      schema_version: 2,
      asset_version: "1.0.6",
      applied_at: "2026-08-05",
      files: { "skills/jspace-bootstrap/SKILL.md": { sha256: sha256Of("OLD SKILL") } },
      links: {},
    }) + "\n",
  );
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"))).toBe(false);
  expect(existsSync(join(root, ".jspace", "skills", "jspace-use", "SKILL.md"))).toBe(true); // new name landed
  // rollback restores the removed legacy copy from the upgrade backup
  const dir = join(root, ".jspace", "state", "upgrades");
  const ids = existsSync(dir) ? readdirSync(dir) : [];
  expect(ids.length).toBe(1);
  workspaceUpgrade(root, { rollbackId: ids[0], dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"))).toBe(true);
  expect(readFileSync(join(root, "skills", "jspace-bootstrap", "SKILL.md"), "utf-8")).toBe("OLD SKILL");
  rmSync(root, { recursive: true, force: true });
});

test("block-update during upgrade is backed up and restored by --rollback", () => {
  const root = tmp();
  oldWorkbench(root); // AGENTS.md = "OLD AGENTS CONTENT" (no block)
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toContain(JSPACE_BLOCK_START);
  const dir = join(root, ".jspace", "state", "upgrades");
  const ids = existsSync(dir) ? readdirSync(dir) : [];
  expect(ids.length).toBe(1);
  workspaceUpgrade(root, { rollbackId: ids[0], dryRun: false, acceptConflicts: true }, upgradeDeps);
  // rollback restores the whole pre-upgrade file (block embedded earlier is gone)
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe("OLD AGENTS CONTENT");
  rmSync(root, { recursive: true, force: true });
});

test("rollback --dry-run is a strict read-only preview (files, metadata, journal and lock unchanged)", () => {
  const root = tmp();
  oldWorkbench(root);
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps);
  const dir = join(root, ".jspace", "state", "upgrades");
  const ids = existsSync(dir) ? readdirSync(dir) : [];
  expect(ids.length).toBe(1);
  const lockPath = mutationLockPath(root);
  const snapshot = snapshotTree(root);

  const r = workspaceUpgrade(root, { rollbackId: ids[0], dryRun: true, acceptConflicts: true }, upgradeDeps);

  expect(r.lines[0]).toContain("dry-run: would roll back");
  expect(r.lines.some((line) => line.includes("[restore] AGENTS.md"))).toBe(true);
  expect(snapshotTree(root)).toEqual(snapshot);
  expect(existsSync(lockPath)).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("failed apply leaves a journal that --rollback restores", () => {
  const root = tmp();
  oldWorkbench(root);
  const before = readFileSync(join(root, "AGENTS.md"), "utf-8");
  const failing = {
    ...upgradeDeps,
    writeFile: (p: string, c: string): void => {
      if (p.endsWith("README.md")) throw new Error("injected failure");
      writeBytesAtomic(p, c);
    },
  };
  expect(() => workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, failing)).toThrow(/injected failure/);
  // upgrade journal exists with status failed
  const dir = join(root, ".jspace", "state", "upgrades");
  const ids = existsSync(dir) ? readdirSync(dir) : [];
  expect(ids.length).toBe(1);
  // rollback with normal deps restores the original content
  workspaceUpgrade(root, { rollbackId: ids[0], dryRun: false, acceptConflicts: true }, upgradeDeps);
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe(before);
  const journal = JSON.parse(readFileSync(join(dir, ids[0], "journal.json"), "utf-8"));
  expect(journal.status).toBe("rolled_back");
  // Windows regression: journal plan rels are portable POSIX paths. A `join`-built
  // rel (".jspace\\state\\materialized.json") made validateRollbackRels reject the
  // very journal the upgrade had just written, breaking rollback on Windows.
  for (const step of journal.plan as { rel: string }[]) {
    expect(step.rel).not.toContain("\\");
  }
  rmSync(root, { recursive: true, force: true });
});

test("rollback rejects a non-UUID id before touching any journal path (issue #8 #15)", () => {
  const root = tmp();
  try {
    expect(() => workspaceUpgrade(root, { rollbackId: "../../../tmp/pwn", dryRun: false, acceptConflicts: true }, upgradeDeps)).toThrow(/expected a UUID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback rejects a tampered journal plan rel with .. (issue #8 #15)", () => {
  const root = tmp();
  try {
    const id = "11111111-2222-4333-8444-555555555555";
    const upgradeDir = join(root, ".jspace", "state", "upgrades", id);
    mkdirSync(upgradeDir, { recursive: true });
    writeFileSync(join(upgradeDir, "journal.json"), JSON.stringify({
      schema_version: 1,
      id,
      from_version: "1.0.5",
      to_version: "1.0.6",
      status: "failed",
      plan: [{ action: "create", rel: "../../../.ssh/authorized_keys" }],
    }) + "\n");
    expect(() => workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: true }, upgradeDeps)).toThrow(/unsafe rel/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- workbench mutation lock coverage ----

/** Simulate a concurrent jspace process by planting a FRESH foreign lock. */
function plantForeignWorkbenchLock(root: string): void {
  const p = mutationLockPath(root);
  mkdirSync(join(root, ".jspace", "state", "locks"), { recursive: true });
  writeFileSync(p, "other-process");
}

test("upgrade fails on a held workbench lock without writing any seed", () => {
  const root = tmp();
  oldWorkbench(root);
  const before = readFileSync(join(root, "AGENTS.md"), "utf-8");
  plantForeignWorkbenchLock(root);

  expect(() => workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, upgradeDeps)).toThrow(/modifying this workbench/);
  expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe(before);
  expect(existsSync(join(root, ".jspace", "hub.json"))).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("dry-run preview creates no lock file", () => {
  const root = tmp();
  oldWorkbench(root);
  workspaceUpgrade(root, { dryRun: true, acceptConflicts: true }, upgradeDeps);
  expect(existsSync(mutationLockPath(root))).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("upgrade rejects retired V1 state files with explicit guidance and leaves tree untouched", () => {
  const root = tmp();
  oldWorkbench(root);
  const fh = mkdtempSync(join(tmpdir(), "jspace-ws-fh-"));
  mkdirSync(join(root, ".jspace", "state", "ingest"), { recursive: true });
  writeFileSync(
    join(root, ".jspace", "state", "ingest", "old.json"),
    JSON.stringify({ schema_version: 1, id: "old" }),
  );
  mkdirSync(join(fh, ".jspace-logs"), { recursive: true });
  writeFileSync(join(fh, ".jspace-logs", "legacy.APPLY.json"), JSON.stringify({ schema_version: 1 }));
  const before = snapshotTree(root);

  expect(() =>
    workspaceUpgrade(root, { dryRun: true, acceptConflicts: true }, { ...upgradeDeps, filehubRoot: fh }),
  ).toThrow(/retired V1 state detected.*ingest schema v1.*pending schema v1.*v1\.0\.45/);
  expect(snapshotTree(root)).toEqual(before);
  rmSync(fh, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test("fresh clone without materialized.json seeds no-op hashes on upgrade so next bundle bump updates unmodified files", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  // Remove gitignored materialized.json (simulating a fresh git clone).
  rmSync(join(root, ".jspace", "state", "materialized.json"));
  const seedUpgrade = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(seedUpgrade.lines.some((l) => l.includes("up to date"))).toBe(true);
  const seeded = readMaterializedJournal(root);
  expect(seeded).not.toBeNull();
  expect(seeded?.files[".gitignore"]?.sha256).toBeDefined();

  // Next bundle release moves .gitignore forward -> three-way diff sees unmodified baseline -> updates!
  const v2Deps = syntheticDeps([
    { path: "templates/workbench/.gitignore", content: "V2 GITIGNORE\n", ownership: "seed" },
  ], "9.9.9");
  const bumped = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, v2Deps);
  expect(bumped.lines.some((l) => l.includes("upgraded workspace to 9.9.9"))).toBe(true);
  expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe("V2 GITIGNORE\n");
  rmSync(root, { recursive: true, force: true });
});

test("rollback restores materialized.json asset_version to journal.from_version", () => {
  const root = tmp();
  markerOnlyWorkbench(root, "1.0.9");
  const v2Deps = syntheticDeps([
    { path: "templates/workbench/.gitignore", content: "V2 GITIGNORE\n", ownership: "seed" },
  ], "2.0.0");
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, v2Deps);
  expect(readMaterializedJournal(root)?.asset_version).toBe("2.0.0");
  const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
  workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, v2Deps);
  expect(readMaterializedJournal(root)?.asset_version).toBe("1.0.9");
  rmSync(root, { recursive: true, force: true });
});

test("dry-run excludes stale & unaccepted conflicts from actionable item count, and preserves divergent projection dirs unless --accept-conflicts", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  // 1. Add a stale modified file in journal not in v2 bundle
  const staleRel = "templates/workbench/.gitignore";
  void staleRel;
  // 2. Put a user-modified directory in .claude/skills/jspace-use (converge)
  const divergentDir = join(root, ".claude", "skills", "jspace-use");
  rmSync(divergentDir, { recursive: true, force: true });
  mkdirSync(divergentDir, { recursive: true });
  writeFileSync(join(divergentDir, "SKILL.md"), "user custom skill copy\n");

  const dry = workspaceUpgrade(root, { dryRun: true, acceptConflicts: false }, upgradeDeps);
  expect(dry.lines[0]).toContain("would upgrade 0 item(s)");
  expect(dry.lines.some((l) => l.includes("[preserve] .claude/skills/jspace-use"))).toBe(true);

  const realNoAccept = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(realNoAccept.warnings?.some((w) => w.includes(".claude/skills/jspace-use"))).toBe(true);
  expect(readFileSync(join(divergentDir, "SKILL.md"), "utf-8")).toBe("user custom skill copy\n");

  // With --accept-conflicts (and a managed change so an upgrade journal is created), the divergent dir is backed up & restorable!
  writeFileSync(join(root, ".gitignore"), "old", "utf-8");
  const managedDeps = syntheticDeps([
    { path: "templates/workbench/.gitignore", content: "new", ownership: "managed" },
    { path: "skills/jspace-use/SKILL.md", content: readFileSync(join(root, ".jspace", "skills", "jspace-use", "SKILL.md"), "utf-8"), ownership: "seed" },
  ], "2.1.0");
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, managedDeps);
  expect(lstatSync(divergentDir).isSymbolicLink()).toBe(true);
  const upId = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
  workspaceUpgrade(root, { rollbackId: upId, dryRun: false, acceptConflicts: false }, managedDeps);
  expect(lstatSync(divergentDir).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(divergentDir, "SKILL.md"), "utf-8")).toBe("user custom skill copy\n");
  rmSync(root, { recursive: true, force: true });
});

test("retired file upgrade -> rollback -> re-upgrade removes retired file cleanly with zero orphan", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const retiredRel = ".grok/hooks/jspace.json";
  const retiredContent = '{"hooks":{}}\n';
  mkdirSync(join(root, ".grok", "hooks"), { recursive: true });
  writeFileSync(join(root, retiredRel), retiredContent, "utf-8");
  const curJournal = readMaterializedJournal(root)!;
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({
      ...curJournal,
      asset_version: "2.3.1",
      files: { ...curJournal.files, [retiredRel]: { sha256: sha256Of(retiredContent) } },
    }, null, 2) + "\n",
  );

  // Forward upgrade removes the retired file and prunes empty .grok parents.
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(existsSync(join(root, ".grok"))).toBe(false);
  expect(readMaterializedJournal(root)?.files[retiredRel]).toBeUndefined();

  // Rollback restores both the file on disk AND its recorded baseline hash.
  const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
  workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(readFileSync(join(root, retiredRel), "utf-8")).toBe(retiredContent);
  expect(readMaterializedJournal(root)?.files[retiredRel]?.sha256).toBe(sha256Of(retiredContent));

  // Re-upgrade removes the retired file cleanly with zero orphan left behind.
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(existsSync(join(root, ".grok"))).toBe(false);
  expect(readMaterializedJournal(root)?.files[retiredRel]).toBeUndefined();
  rmSync(root, { recursive: true, force: true });
});

test("rollback restores backed-up retired projection dir after parent prune and drops stale link on divergent dir rollback", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  // Seed a physical copy matching SSOT under retired .grok/skills/jspace-use
  const ssotSkill = join(root, ".jspace", "skills", "jspace-use");
  const grokSkill = join(root, ".grok", "skills", "jspace-use");
  cpSync(ssotSkill, grokSkill, { recursive: true });
  // Seed a divergent physical copy under active .claude/skills/jspace-use
  const claudeSkill = join(root, ".claude", "skills", "jspace-use");
  rmSync(claudeSkill, { recursive: true, force: true });
  mkdirSync(claudeSkill, { recursive: true });
  writeFileSync(join(claudeSkill, "SKILL.md"), "user custom skill copy\n");
  // Trigger a managed upgrade so a journal is created alongside projection pruning.
  writeFileSync(join(root, ".gitignore"), "old", "utf-8");
  const fullUpgradeDeps: UpgradeDeps = {
    ...upgradeDeps,
    manifest: {
      ...upgradeDeps.manifest,
      bundle_version: "2.5.0",
      files: upgradeDeps.manifest.files.map((f) =>
        f.path === "templates/workbench/.gitignore"
          ? { ...f, sha256: sha256Of("new"), ownership: "managed" as const }
          : f,
      ),
    },
    assets: { ...upgradeDeps.assets, "templates/workbench/.gitignore": "new" },
  };
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, fullUpgradeDeps);
  expect(existsSync(join(root, ".grok"))).toBe(false);
  expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(true);
  expect(readMaterializedJournal(root)?.links[".claude/skills/jspace-use"]).toBeDefined();

  const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
  workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, fullUpgradeDeps);
  // Restored .grok/skills/jspace-use even though parent .grok/skills and .grok were pruned.
  expect(existsSync(join(grokSkill, "SKILL.md"))).toBe(true);
  // Divergent .claude/skills/jspace-use restored as directory AND stale link entry dropped.
  expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(claudeSkill, "SKILL.md"), "utf-8")).toBe("user custom skill copy\n");
  expect(readMaterializedJournal(root)?.links[".claude/skills/jspace-use"]).toBeUndefined();
  rmSync(root, { recursive: true, force: true });
});

test("rollback of create action prunes newly-created empty parent directories", () => {
  const root = tmp();
  markerOnlyWorkbench(root, "1.0.0");
  const v2Deps = syntheticDeps([
    { path: "templates/workbench/.custom-harness/hooks/jspace.json", content: "{}\n", ownership: "seed" },
  ], "2.0.0");
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, v2Deps);
  expect(existsSync(join(root, ".custom-harness", "hooks", "jspace.json"))).toBe(true);

  const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
  workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, v2Deps);
  expect(existsSync(join(root, ".custom-harness", "hooks", "jspace.json"))).toBe(false);
  expect(existsSync(join(root, ".custom-harness", "hooks"))).toBe(false);
  expect(existsSync(join(root, ".custom-harness"))).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("no-op workspace upgrade converges stale template_version and asset_version without creating a journal", () => {
  const root = tmp();
  initWorkbench(root, false, initDeps);
  const markerPath = join(root, ".jspace", "marker.json");
  const m = readMarker(root);
  expect(m.status).toBe("ok");
  if (m.status === "ok") {
    writeBytesAtomic(markerPath, JSON.stringify({ ...m.value, template_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n");
  }
  const j = readMaterializedJournal(root)!;
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({ ...j, asset_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n",
  );

  // --dry-run must remain strictly read-only.
  workspaceUpgrade(root, { dryRun: true, acceptConflicts: false }, upgradeDeps);
  const afterDry = readMarker(root);
  expect(afterDry.status === "ok" && afterDry.value.template_version).toBe("2.3.1-2-g6cc4b2c");
  expect(readMaterializedJournal(root)?.asset_version).toBe("2.3.1-2-g6cc4b2c");

  // Divergent projection dir warning blocks bumping template_version.
  const divergentDir = join(root, ".claude", "skills", "jspace-use");
  rmSync(divergentDir, { recursive: true, force: true });
  mkdirSync(divergentDir, { recursive: true });
  writeFileSync(join(divergentDir, "SKILL.md"), "user custom skill copy\n");
  const blocked = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(blocked.warnings?.length).toBeGreaterThan(0);
  const afterWarn = readMarker(root);
  expect(afterWarn.status === "ok" && afterWarn.value.template_version).toBe("2.3.1-2-g6cc4b2c");
  expect(readMaterializedJournal(root)?.asset_version).toBe("2.3.1-2-g6cc4b2c");

  // Retired projection custom-file warning also blocks both template_version and asset_version bumps.
  rmSync(divergentDir, { recursive: true, force: true });
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  const mReset = readMarker(root);
  if (mReset.status === "ok") {
    writeBytesAtomic(markerPath, JSON.stringify({ ...mReset.value, template_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n");
  }
  const jReset = readMaterializedJournal(root)!;
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({ ...jReset, asset_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n",
  );
  mkdirSync(join(root, ".grok", "skills", "custom-user"), { recursive: true });
  writeFileSync(join(root, ".grok", "skills", "custom-user", "SKILL.md"), "user custom\n");
  const blockedRetired = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(blockedRetired.warnings?.length).toBeGreaterThan(0);
  const afterRetiredWarn = readMarker(root);
  expect(afterRetiredWarn.status === "ok" && afterRetiredWarn.value.template_version).toBe("2.3.1-2-g6cc4b2c");
  expect(readMaterializedJournal(root)?.asset_version).toBe("2.3.1-2-g6cc4b2c");
  rmSync(join(root, ".grok"), { recursive: true, force: true });

  // Restore clean projection symlink -> no-op upgrade converges both versions with zero upgrade journal.
  rmSync(divergentDir, { recursive: true, force: true });
  workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  const mRestored = readMarker(root);
  if (mRestored.status === "ok") {
    writeBytesAtomic(markerPath, JSON.stringify({ ...mRestored.value, template_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n");
  }
  const j2 = readMaterializedJournal(root)!;
  writeBytesAtomic(
    join(root, ".jspace", "state", "materialized.json"),
    JSON.stringify({ ...j2, asset_version: "2.3.1-2-g6cc4b2c" }, null, 2) + "\n",
  );
  const upDir = join(root, ".jspace", "state", "upgrades");
  const beforeUpgrades = existsSync(upDir) ? readdirSync(upDir).length : 0;

  const res = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
  expect(res.lines.some((l) => l.includes("up to date"))).toBe(true);
  const afterOk = readMarker(root);
  expect(afterOk.status === "ok" && afterOk.value.template_version).toBe(BUNDLE_MANIFEST.bundle_version);
  expect(readMaterializedJournal(root)?.asset_version).toBe(BUNDLE_MANIFEST.bundle_version);
  expect(existsSync(upDir) ? readdirSync(upDir).length : 0).toBe(beforeUpgrades);
  rmSync(root, { recursive: true, force: true });
});

test("rollback restores relink symlink backups (live and dangling) and regular-file projection remnants cleanly", () => {
  // 1. Live symlink backup (relink)
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const otherTarget = join(root, ".agents", "other-skill");
    mkdirSync(otherTarget, { recursive: true });
    writeFileSync(join(otherTarget, "SKILL.md"), "other\n");
    const claudeSkill = join(root, ".claude", "skills", "jspace-use");
    rmSync(claudeSkill, { recursive: true, force: true });
    symlinkSync("../../.agents/other-skill", claudeSkill);
    writeFileSync(join(root, ".gitignore"), "old", "utf-8");
    const managedDeps: UpgradeDeps = {
      ...upgradeDeps,
      manifest: {
        ...upgradeDeps.manifest,
        bundle_version: "2.5.0",
        files: upgradeDeps.manifest.files.map((f) =>
          f.path === "templates/workbench/.gitignore"
            ? { ...f, sha256: sha256Of("new"), ownership: "managed" as const }
            : f,
        ),
      },
      assets: { ...upgradeDeps.assets, "templates/workbench/.gitignore": "new" },
    };
    workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, managedDeps);
    const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
    workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, managedDeps);
    expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(true);
    expect(readlinkSync(claudeSkill).replace(/\\/g, "/")).toBe("../../.agents/other-skill");
    expect(readMaterializedJournal(root)?.links[".claude/skills/jspace-use"]).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  }

  // 2. Dangling symlink backup inside upgrades/<id>/before/
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const id = "22222222-3333-4444-8555-666666666666";
    const upDir = join(root, ".jspace", "state", "upgrades", id);
    const bak = join(upDir, "before", ".claude", "skills", "jspace-use");
    mkdirSync(dirname(bak), { recursive: true });
    symlinkSync("../../missing-target", bak);
    writeFileSync(
      join(upDir, "journal.json"),
      JSON.stringify({
        schema_version: 1,
        id,
        from_version: "2.3.1",
        to_version: "2.4.0",
        status: "applied",
        plan: [{ action: "remove", rel: ".claude/skills/jspace-use" }],
      }, null, 2) + "\n",
    );
    workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, upgradeDeps);
    const dest = join(root, ".claude", "skills", "jspace-use");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest).replace(/\\/g, "/")).toBe("../../missing-target");
    expect(readMaterializedJournal(root)?.links[".claude/skills/jspace-use"]).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  }

  // 3. Regular-file projection remnant (replace-remnant): restored as file, NOT recorded in journal.files, dropped from journal.links
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const claudeSkill = join(root, ".claude", "skills", "jspace-use");
    rmSync(claudeSkill, { recursive: true, force: true });
    writeFileSync(claudeSkill, "stray file\n");
    writeFileSync(join(root, ".gitignore"), "old", "utf-8");
    const managedDeps: UpgradeDeps = {
      ...upgradeDeps,
      manifest: {
        ...upgradeDeps.manifest,
        bundle_version: "2.5.0",
        files: upgradeDeps.manifest.files.map((f) =>
          f.path === "templates/workbench/.gitignore"
            ? { ...f, sha256: sha256Of("new"), ownership: "managed" as const }
            : f,
        ),
      },
      assets: { ...upgradeDeps.assets, "templates/workbench/.gitignore": "new" },
    };
    workspaceUpgrade(root, { dryRun: false, acceptConflicts: true }, managedDeps);
    const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
    workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, managedDeps);
    expect(lstatSync(claudeSkill).isFile()).toBe(true);
    expect(readFileSync(claudeSkill, "utf-8")).toBe("stray file\n");
    expect(readMaterializedJournal(root)?.files[".claude/skills/jspace-use"]).toBeUndefined();
    expect(readMaterializedJournal(root)?.links[".claude/skills/jspace-use"]).toBeUndefined();
    const dryNext = workspaceUpgrade(root, { dryRun: true, acceptConflicts: false }, upgradeDeps);
    expect(dryNext.lines.some((l) => l.includes("[remove] .claude/skills/jspace-use"))).toBe(false);
    expect(dryNext.lines.some((l) => l.includes("[replace-remnant] .claude/skills/jspace-use"))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }
});

const HISTORICAL_JSTACK_BRIDGE = `---
name: jspace-jstack
description: "Work inside a registered software Git repository using its self-contained AGENTS.md and optional personal JStack plugins. Do not run full JStack in the JSpace workbench root."
---

# JSpace ↔ JStack — optional engineering bridge

This reference describes a handoff, not an installer or an eighth default skill. Each target Git repository owns its self-contained \`AGENTS.md\`, tracker, and tests; developers may optionally install personal JStack plugins in their own harness.

## When to use

Use for implementation, refactoring, repository CI repair, code reviews and other software engineering tasks in a Git repository registered as a JSpace resource. Do not invoke JStack for unrelated research, inbox processing, reports, or asset filing.

## Routing and safety

1. Resolve the domain and resource in the workbench \`.jspace/hub.json\`; resolve its machine-local primary path using \`.jspace/local.json\`. Read the domain's README and the target repository's \`AGENTS.md\` before editing.
2. Follow the repository's self-contained engineering rules and checks. Never install or run the engineering workflow in the workbench root.
3. If personal JStack plugins (\`flow\` / \`spec\` / \`pstack\`) are installed in the user's harness, follow the \`route\` skill and its prescribed stages. Otherwise work directly from the repository's \`AGENTS.md\`, tracker, and tests and stop at \`PR-ready\` without fetching or installing a fallback globally.
4. Use repository tracker and tests as sources of truth; report gate evidence, failures and review status. A skill being installed is not proof that runtime hooks enforced every gate.
5. Return concrete artifacts (changes, test commands/results, branch, PR and CI evidence) to the workbench context. Do not merge or deploy unless the user explicitly authorized it.
6. For lasting memory, use JSpace's \`memory-writeback\` as the **sole authoritative gbrain writer**. JStack's archive/review may propose facts and pointers; do not write a second independent set of memory pages.
`;

test("fresh init omits .jspace/integrations.json; upgrade preserves existing user file and retires legacy jspace-jstack bridge", () => {
  expect(sha256Of(HISTORICAL_JSTACK_BRIDGE)).toBe(
    "64bad4ee31165369f9e688c777c1fb24f8ade112d4f2e9b57c82288230d317f9",
  );

  // 1. Fresh init no longer emits .jspace/integrations.json
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    expect(existsSync(join(root, ".jspace", "integrations.json"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  }

  // 2. Existing .jspace/integrations.json (both unmodified and modified) is preserved byte-for-byte on upgrade
  const defaultIntegrations =
    JSON.stringify({ schema_version: 1, integrations: { jstack: { enabled: false } } }, null, 2) + "\n";
  const modifiedIntegrations =
    JSON.stringify({ schema_version: 1, integrations: { jstack: { enabled: true } } }, null, 2) + "\n";
  for (const content of [defaultIntegrations, modifiedIntegrations]) {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const integrationsPath = join(root, ".jspace", "integrations.json");
    writeBytesAtomic(integrationsPath, content);
    const prior = readMaterializedJournal(root)!;
    writeBytesAtomic(
      join(root, ".jspace", "state", "materialized.json"),
      JSON.stringify(
        {
          ...prior,
          files: {
            ...prior.files,
            ".jspace/integrations.json": { sha256: sha256Of(defaultIntegrations) },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const dry = workspaceUpgrade(root, { dryRun: true, acceptConflicts: false }, upgradeDeps);
    expect(dry.lines.some((l) => l.includes("integrations.json"))).toBe(false);
    workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
    expect(existsSync(integrationsPath)).toBe(true);
    expect(readFileSync(integrationsPath, "utf-8")).toBe(content);
    rmSync(root, { recursive: true, force: true });
  }

  // 3. Unmodified legacy .jspace/skills/jspace-jstack + projection symlinks: pruned on dry-run/upgrade and restored on rollback
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const ssotDir = join(root, ".jspace", "skills", "jspace-jstack");
    const agentsLink = join(root, ".agents", "skills", "jspace-jstack");
    const claudeLink = join(root, ".claude", "skills", "jspace-jstack");
    mkdirSync(ssotDir, { recursive: true });
    writeFileSync(join(ssotDir, "SKILL.md"), HISTORICAL_JSTACK_BRIDGE, "utf-8");
    symlinkSync("../../.jspace/skills/jspace-jstack", agentsLink, "dir");
    symlinkSync("../../.jspace/skills/jspace-jstack", claudeLink, "dir");

    const officialSkillNames = [
      "jspace-use",
      "asset-ingest",
      "memory-recall",
      "memory-writeback",
      "weekly-review",
    ];
    const pruneDry = pruneSkillProjections(root, { officialSkillNames, dryRun: true });
    expect(pruneDry.removedEntries).toContain(".jspace/skills/jspace-jstack");
    expect(pruneDry.removedDangling).toContain(".agents/skills/jspace-jstack");
    expect(pruneDry.removedDangling).toContain(".claude/skills/jspace-jstack");
    expect(existsSync(ssotDir)).toBe(true);
    expect(lstatSync(agentsLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true);

    const upDry = workspaceUpgrade(root, { dryRun: true, acceptConflicts: false }, upgradeDeps);
    expect(upDry.lines.some((l) => l.includes("[remove-retired] .jspace/skills/jspace-jstack"))).toBe(true);
    expect(upDry.lines.some((l) => l.includes("[remove-dangling] .agents/skills/jspace-jstack"))).toBe(true);
    expect(upDry.lines.some((l) => l.includes("[remove-dangling] .claude/skills/jspace-jstack"))).toBe(true);
    expect(existsSync(ssotDir)).toBe(true);

    workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
    expect(existsSync(ssotDir)).toBe(false);
    expect(() => lstatSync(agentsLink)).toThrow();
    expect(() => lstatSync(claudeLink)).toThrow();

    const id = readdirSync(join(root, ".jspace", "state", "upgrades"))[0]!;
    workspaceUpgrade(root, { rollbackId: id, dryRun: false, acceptConflicts: false }, upgradeDeps);
    expect(readFileSync(join(ssotDir, "SKILL.md"), "utf-8")).toBe(HISTORICAL_JSTACK_BRIDGE);
    expect(lstatSync(agentsLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(agentsLink).replace(/\\/g, "/")).toBe("../../.jspace/skills/jspace-jstack");
    expect(readlinkSync(claudeLink).replace(/\\/g, "/")).toBe("../../.jspace/skills/jspace-jstack");
    rmSync(root, { recursive: true, force: true });
  }

  // 4. User-modified .jspace/skills/jspace-jstack/SKILL.md is preserved untouched with warning
  {
    const root = tmp();
    initWorkbench(root, false, initDeps);
    const ssotDir = join(root, ".jspace", "skills", "jspace-jstack");
    mkdirSync(ssotDir, { recursive: true });
    const customBody = "# custom local bridge\n";
    writeFileSync(join(ssotDir, "SKILL.md"), customBody, "utf-8");

    const officialSkillNames = [
      "jspace-use",
      "asset-ingest",
      "memory-recall",
      "memory-writeback",
      "weekly-review",
    ];
    const pruneDry = pruneSkillProjections(root, { officialSkillNames, dryRun: true });
    expect(pruneDry.removedEntries).not.toContain(".jspace/skills/jspace-jstack");
    expect(pruneDry.preserved.some((p) => p.rel === ".jspace/skills/jspace-jstack")).toBe(true);

    const up = workspaceUpgrade(root, { dryRun: false, acceptConflicts: false }, upgradeDeps);
    expect(up.warnings?.some((w) => w.includes(".jspace/skills/jspace-jstack"))).toBe(true);
    expect(readFileSync(join(ssotDir, "SKILL.md"), "utf-8")).toBe(customBody);
    rmSync(root, { recursive: true, force: true });
  }
});
