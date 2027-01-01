// cli/assets-reachability.test.ts — materialized workbench reference reachability
// (skill-target reachability) + manifest/bundle consistency (machine-global skill scope).
// Scans every bundled .md that materializes into the workbench
// (templates/workbench/* + skills/**), resolves bundle-internal references
// (skills/…, references/…, scripts/…) and rejects dead repo-docs references.
// Lifecycle-matrix / bootstrap-safety wording checks live in
// cli/lifecycle-and-safety.test.ts (lifecycle-matrix / bootstrap-safety wording).
// Run: bun test cli/assets-reachability.test.ts
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { PENDING_STATE_DIR } from "../application/pending/envelope.ts";
import { HUB_FILE, LOCAL_FILE, MARKER_FILE } from "../core/contracts/files.ts";
import { INBOX_BLOCKERS_STATE_REL } from "../core/contracts/inbox-blockers.ts";
import { ENVELOPE_EXT } from "../core/contracts/pending.ts";
import { ASSETS } from "./assets.generated.ts";
import { GLOBAL_SKILLS } from "./global-skills.generated.ts";
import { SKILLS_MANIFEST } from "./skills.generated.ts";

/** Bundled .md files that land in the workbench (filehub is on-demand). */
function workbenchMds(): Array<[string, string]> {
  return Object.entries(ASSETS).filter(([key]) => {
    if (!key.endsWith(".md")) return false;
    if (key.startsWith("templates/filehub/")) return false;
    return key.startsWith("templates/workbench/") || key.startsWith("skills/");
  });
}

/** Machine-global skill .md files (GLOBAL_SKILLS, issue #37) — installed to the
 *  per-machine ~/.agents/skills/<name>/, never materialized into a workbench. */
function globalMds(): Array<[string, string]> {
  return Object.entries(GLOBAL_SKILLS).filter(([key]) => key.endsWith(".md"));
}

/** Every embedded file (workbench bundle + global skills). */
function allEmbeddedKeys(): string[] {
  return [...Object.keys(ASSETS), ...Object.keys(GLOBAL_SKILLS)];
}

/** Extract backtick paths and markdown link targets from an md body. */
function refsOf(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/`([^`\n]+)`/g)) out.push(m[1]);
  for (const m of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) out.push(m[1]);
  return out;
}

function resolve(key: string, ref: string): string | null {
  const clean = ref.split("#")[0].split("?")[0].trim().replace(/\/$/, "");
  if (!clean) return null;
  // <placeholder> / {a,b} patterns (e.g. skills/<jspace-skill>/,
  // references/harness-{claude,grok}.md) are not real paths
  if (clean.includes("<") || clean.includes(">") || clean.includes("{") || clean.includes("}")) return null;
  // Workbench materialized skills: `.jspace/skills/<name>/…` maps to the
  // bundled `skills/<name>/…` (same bytes after init/upgrade).
  if (clean.startsWith(".jspace/skills/")) return clean.replace(/^\.jspace\//, "");
  if (clean.startsWith("skills/")) return clean; // repo/workbench-relative
  // `references/X` and `scripts/X` are relative to the SKILL ROOT, not to the
  // referencing file's directory (e.g. skills/memory-recall/references/discipline.md
  // references `references/memory-acceptance.md`).
  if (key.startsWith("skills/")) {
    const skillRoot = key.split("/").slice(0, 2).join("/"); // skills/<name>
    if (clean.startsWith("references/") || clean.startsWith("scripts/")) return `${skillRoot}/${clean}`;
    // Cross-skill references `../<skill>/...` (references/x.md or SKILL.md) are
    // relative to the REFERENCING skill's root (matches check-skills C1), so
    // skills/memory-writeback/references/writeback.md -> `../jspace-use/references/gbrain.md`
    // resolves to skills/jspace-use/references/gbrain.md. `../SKILL.md` (parent
    // skill from a references/ file) is a different, file-dir-relative ref and is
    // intentionally left out of scope here.
    if (clean.startsWith("../")) {
      const m = clean.match(/^\.\.\/([\w-]+)(\/.*)?$/);
      if (!m) return null;
      const target = posix.normalize(`${skillRoot}/${clean}`);
      return target.startsWith("skills/") ? target : null; // never escape the skills tree
    }
  }
  // templates/workbench/* — a bare `references/…` is a template-ROOT-relative
  // link (e.g. AGENTS.md -> `references/registry.md`). The workbench template
  // ships no references/ dir, so such a link is dead unless a bundled file at
  // templates/workbench/references/… actually exists. Note: bare `scripts/…`
  // refs are prose mentions of the dev-repo generator (scripts/gen-assets.ts),
  // not paths, and are intentionally not checked here.
  if (key.startsWith("templates/workbench/") && clean.startsWith("references/")) {
    return `${key.split("/").slice(0, 2).join("/")}/${clean}`;
  }
  return null; // not a bundle-internal reference
}

test("every manifest workbench skill is bundled", () => {
  for (const s of SKILLS_MANIFEST.workbench) {
    expect(ASSETS[`skills/${s.name}/SKILL.md`], `missing bundled skill: ${s.name}`).toBeDefined();
  }
});

test("manifest global skills stay machine-global (separate GLOBAL_SKILLS map, install_path declared)", () => {
  const workbenchNames = new Set(SKILLS_MANIFEST.workbench.map((s) => s.name));
  for (const g of SKILLS_MANIFEST.global) {
    expect(workbenchNames.has(g.name), `${g.name} must not be a workbench skill`).toBe(false);
    expect(g.install_path, `${g.name} must declare an install_path`).toBeTruthy();
    expect(
      Object.keys(ASSETS).some((k) => k.startsWith(`skills/${g.name}/`)),
      `${g.name} must not be embedded in the workbench bundle (it must never materialize into a workbench)`,
    ).toBe(false);
    // issue #37: a declared global skill must have an acquisition path — every
    // global skill's files ship in GLOBAL_SKILLS so `skills install` can land it.
    const files = Object.keys(GLOBAL_SKILLS).filter((k) => k.startsWith(`skills/${g.name}/`));
    expect(files.length > 0, `global skill has no embedded files: ${g.name}`).toBe(true);
    expect(files.some((k) => k.endsWith("/SKILL.md")), `global skill missing SKILL.md: ${g.name}`).toBe(true);
  }
});

test("bundle-internal references resolve to an embedded file or dir", () => {
  const failures: string[] = [];
  const exists = (target: string) =>
    allEmbeddedKeys().some((k) => k === target || k.startsWith(`${target}/`)); // file or dir prefix
  for (const [key, body] of [...workbenchMds(), ...globalMds()]) {
    for (const ref of refsOf(body)) {
      const target = resolve(key, ref);
      if (target === null) continue;
      if (!exists(target)) failures.push(`${key}: unresolved ref \`${ref}\``);
    }
  }
  expect(failures).toEqual([]);
});

test("workbench templates never reference a bare references/… file (dead-link regression)", () => {
  // P0-3: AGENTS.md used to link `references/registry.md` / `references/gbrain.md`,
  // which do not exist in the template root (skills references live under
  // .jspace/skills/<skill>/references/). A bare references/… in a workbench
  // template must resolve to a bundled templates/workbench/references/… file —
  // there is none, so any occurrence fails loudly.
  const bad: string[] = [];
  for (const [key, body] of workbenchMds()) {
    if (!key.startsWith("templates/workbench/")) continue;
    for (const ref of refsOf(body)) {
      if (!/^references\//.test(ref.split("#")[0].trim())) continue;
      bad.push(`${key}: bare references/ link \`${ref}\``);
    }
  }
  expect(bad).toEqual([]);
});

test("migrated repo docs are not referenced from the materialized tree", () => {
  for (const [key, body] of workbenchMds()) {
    expect(body.includes("docs/MEMORY-ACCEPTANCE.md"), `${key} still references migrated doc`).toBe(false);
    expect(body.includes("docs/HEADLESS-OPS.md"), `${key} still references migrated doc`).toBe(false);
  }
});

test("docs/ references are external-only (explicit owner marker)", () => {
  const bad: string[] = [];
  for (const [key, body] of workbenchMds()) {
    for (const ref of refsOf(body)) {
      if (!ref.startsWith("docs/")) continue;
      const line = body.split("\n").find((l) => l.includes(ref)) ?? "";
      if (!/来源:|external|外部|官方|http|开发仓库|dev repo/i.test(line)) {
        bad.push(`${key}: non-external docs ref \`${ref}\``);
      }
    }
  }
  expect(bad).toEqual([]);
});

test("inbox batch log path is unified: skill writes, cron reads the same file (RE4)", () => {
  const expected = ".jspace-logs/inbox-batch.md";
  // writer: asset-ingest skill (bundled md)
  for (const key of ["skills/asset-ingest/SKILL.md", "skills/asset-ingest/references/batch.md"]) {
    expect(ASSETS[key], `${key} must exist`).toBeDefined();
    expect(ASSETS[key], `${key} must reference the batch log`).toContain(expected);
  }
  // reader: cron batch guard in execute.ts (source)
  const src = readFileSync(new URL("../application/automation/execute.ts", import.meta.url), "utf-8");
  expect(src).toContain("inbox-batch.md");
  expect(src).toContain(".jspace-logs");
});

test("daily checks ship with JSpace and only the optional bridge knows upstream layouts", () => {
  const playbook = ASSETS["skills/jspace-use/references/daily-playbook.md"];
  const bridge = ASSETS["skills/jspace-use/references/jstack-bridge.md"];
  expect(playbook).toBeDefined();
  expect(bridge).toBeDefined();
  for (const doc of [playbook!, bridge!]) {
    expect(doc).not.toMatch(/\/Users\/|\/home\/|jspace-work|192\.168\.|10\.0\./);
    expect(doc).not.toContain("jstack stats");
    expect(doc).not.toContain("可以自己合");
  }
  expect(ASSETS["templates/workbench/AGENTS.md"]).toContain(
    ".jspace/skills/jspace-use/references/daily-playbook.md",
  );
  expect(ASSETS["skills/jspace-use/SKILL.md"]).toContain("references/daily-playbook.md");
  expect(playbook).toContain("references/jstack-bridge.md");
  expect(bridge).toContain("here.md");
  expect(bridge).toContain(".claude/skills/route/SKILL.md");
  expect(bridge).not.toContain(".claude/skills/route/here.md");

  // A workbench with no personal plugins must never need an upstream path
  // to resolve a native entrypoint, a recurring job or a completion check.
  const leaks = workbenchMds()
    .filter(([key]) => key !== "skills/jspace-use/references/jstack-bridge.md")
    .filter(([, body]) => /<(?:pstack|matt)>|\.jstack-marketplace\/|\/jstack\/route\/here\.md/.test(body))
    .map(([key]) => key);
  expect(leaks).toEqual([]);
});

test("intake keeps aggregate commands out of project-only routes", () => {
  // Even brief <project> reads shared pending envelopes and lists knowledge
  // before filtering. Verifying an existing packet does not collect a brief.
  const entrypoints = [
    "templates/workbench/AGENTS.md",
    "skills/jspace-use/SKILL.md",
    "skills/jspace-use/references/daily-playbook.md",
    "skills/memory-recall/SKILL.md",
  ];
  const routes = entrypoints.flatMap((key) =>
    ASSETS[key]!.split("\n")
      .filter((line) => /`jspace (?:status\b|brief\b(?! --verify-handoff))/.test(line))
      .map((line) => [key, line.split("|")[1]?.trim()]),
  );
  expect(routes).toEqual([
    ["skills/jspace-use/SKILL.md", "全工作台待决盘点"],
    ["skills/jspace-use/SKILL.md", "全台健康"],
    ["skills/jspace-use/SKILL.md", "共享来源获准的项目简报"],
  ]);
});

test("brief and handoff share one complete read-scope checklist in the installed skill", () => {
  const skill = ASSETS["skills/jspace-use/SKILL.md"]!;
  const heading = "简报读取范围";
  const checklist = skill.split("### " + heading + "\n")[1]?.split("\n##")[0];
  expect(checklist).toBeDefined();
  for (const source of [
    HUB_FILE, LOCAL_FILE, MARKER_FILE, INBOX_BLOCKERS_STATE_REL,
    PENDING_STATE_DIR.replaceAll("\\", "/") + "/*" + ENVELOPE_EXT,
    "list_pages", "knowledge", "index.md",
  ]) {
    expect(checklist).toContain(source);
  }
  for (const ref of ["daily-playbook", "harnesses"]) {
    expect(ASSETS[`skills/jspace-use/references/${ref}.md`]).toContain(heading);
  }
});
