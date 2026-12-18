// scripts/verify-assets.ts — unified asset verification:
//   1. Manifest source integrity (exists on disk, git-tracked, not gitignored)
//   2. Skills & doc integrity (frontmatter/triggers, references, retired overlap,
//      doc listing, weekly cron skill targets, unified skill sections)
//   3. Generated asset freshness (gen-assets leaves checked-in files unchanged)
//   4. Harness consistency (capabilities.yaml <-> code, seeds, templates, docs)
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getAdapter } from "../adapters/harness/index.ts";
import { harnessArgv } from "../adapters/harness/argv.ts";
import { cronHarnessNames, harnessNames } from "../adapters/harness/registry.ts";
import { RETIRED_SKILL_NAMES } from "../application/skills/retired.ts";
import { isId } from "../core/contracts/ids.ts";
import { decodeSkillsManifest } from "../core/contracts/skills.ts";
import { parseMarkdown } from "../core/markdown/frontmatter.ts";

const ROOT = resolve(import.meta.dir, "..");
const failures: string[] = [];

function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failures.push(`${name}: ${detail}`);
  else console.log(`  ok: ${name} — ${detail}`);
}

function walkMd(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMd(p));
    else if (entry.name.endsWith(".md")) out.push(p);
  }
  return out;
}

// ---- 1. Manifest integrity ---------------------------------------------------
{
  const manifest = JSON.parse(readFileSync(join(ROOT, "cli/manifest.json"), "utf-8")) as {
    files: { path: string }[];
  };
  let bad = 0;
  for (const { path: p } of manifest.files) {
    if (!existsSync(join(ROOT, p))) {
      failures.push(`manifest: missing on disk: ${p}`);
      bad++;
      continue;
    }
    try {
      execSync(`git ls-files --error-unmatch -- ${JSON.stringify(p)}`, { cwd: ROOT, stdio: "pipe" });
    } catch {
      failures.push(`manifest: not git-tracked: ${p}`);
      bad++;
    }
    try {
      execSync(`git check-ignore --no-index -q -- ${JSON.stringify(p)}`, { cwd: ROOT, stdio: "pipe" });
      failures.push(`manifest: gitignored: ${p}`);
      bad++;
    } catch {
      // not ignored
    }
  }
  if (bad === 0) check("1.manifest", true, `${manifest.files.length} paths tracked & clean`);
}

// ---- 2. Skills, references, docs & cron contract -----------------------------
const REQUIRED_SKILL_SECTIONS = [
  "## 触发 / 非目标", "## 输入与前置", "## 权威引用", "## 写集",
  "## 输出", "## 主流程", "## 完成证据", "## 失败与恢复", "## 转交",
];
const manifestRaw = JSON.parse(readFileSync(join(ROOT, "skills-manifest.json"), "utf-8")) as unknown;
const manifestDecoded = decodeSkillsManifest(manifestRaw);
if (!manifestDecoded.ok) {
  failures.push(`2.manifest: ${manifestDecoded.issues.map((i) => i.message).join("; ")}`);
} else {
  const manifest = manifestDecoded.value;
  const wbNames = manifest.workbench.map((s) => s.name);
  const globalNames = manifest.global.map((s) => s.name);
  const allSkillNames = [...wbNames, ...globalNames];

  const overlap = RETIRED_SKILL_NAMES.filter((n) => allSkillNames.includes(n));
  check("2a.retired-overlap", overlap.length === 0, overlap.length ? `overlap: ${overlap.join(", ")}` : `${RETIRED_SKILL_NAMES.length} retired names clean`);

  const skillsRoot = join(ROOT, "skills");
  let refCount = 0;
  for (const file of walkMd(skillsRoot)) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    const own = /^skills\/([^/]+)\//.exec(rel)?.[1] ?? "";
    const body = readFileSync(file, "utf-8");
    body.split(/\r?\n/).forEach((line, idx) => {
      for (const m of line.matchAll(/`([^`\n]+)`/g)) {
        const tok = m[1]!.trim();
        if (tok.includes("{") || tok.includes("<")) continue;
        if (tok.startsWith("~/.agents/skills/")) {
          const rest = tok.slice("~/.agents/skills/".length);
          const slash = rest.indexOf("/");
          if (slash !== -1 && rest.slice(slash + 1) !== "") {
            refCount++;
            failures.push(`2b.refs: user-level ref at ${rel}:${idx + 1}: \`${tok}\``);
          }
          continue;
        }
        let target: string | null = null;
        if (tok.startsWith("$SKILL_DIR/")) target = resolve(skillsRoot, own, tok.slice("$SKILL_DIR/".length));
        else if (tok.startsWith("references/")) target = resolve(skillsRoot, own, tok);
        else if (/^\.\.\/[\w-]+\//.test(tok)) target = resolve(skillsRoot, tok.slice(3));
        if (!target) continue;
        refCount++;
        const relToSkills = relative(skillsRoot, target);
        if (relToSkills.startsWith("..") || isAbsolute(relToSkills)) {
          failures.push(`2b.refs: escapes skills/ at ${rel}:${idx + 1}: \`${tok}\``);
        } else if (!existsSync(target)) {
          failures.push(`2b.refs: missing target skills/${relToSkills.replace(/\\/g, "/")} from ${rel}:${idx + 1}`);
        }
      }
    });
    if (/^skills\/[^/]+\/SKILL\.md$/.test(rel)) {
      const missingSecs = REQUIRED_SKILL_SECTIONS.filter((s) => !body.includes(s));
      check(`2c.sections.${own}`, missingSecs.length === 0, missingSecs.length ? `missing ${missingSecs.join(", ")}` : "all sections");
    }
  }
  check("2b.skill-refs", true, `checked ${refCount} references`);

  // Workbench AGENTS.md brain operations block
  const wbAgents = readFileSync(join(ROOT, "templates/workbench/AGENTS.md"), "utf-8");
  const brainMatch = wbAgents.match(/^<!-- JSPACE-BRAIN-OPS:BEGIN -->\n([\s\S]*?)\n<!-- JSPACE-BRAIN-OPS:END -->/m);
  if (!brainMatch) {
    failures.push("2d.brain-ops: missing JSPACE-BRAIN-OPS block in templates/workbench/AGENTS.md");
  } else {
    const rows = new Map(
      brainMatch[1].split("\n").filter((l) => l.startsWith("- **")).map((l) => {
        const m = l.match(/^- \*\*([\w-]+)\*\*: (.+)$/);
        return m ? [m[1], m[2]] : [l, "?"];
      }),
    );
    for (const name of wbNames) {
      const parsed = parseMarkdown(readFileSync(join(skillsRoot, name, "SKILL.md"), "utf-8"));
      const triggers = (parsed.lists.triggers ?? []).join(" | ");
      if (!parsed.hasFrontmatter || parsed.fields.name !== name) {
        failures.push(`2d.frontmatter: skills/${name}/SKILL.md name mismatch`);
      } else if (rows.get(name) !== triggers) {
        failures.push(`2d.brain-ops: row for ${name} != frontmatter triggers`);
      }
    }
    const extraRows = [...rows.keys()].filter((n) => !wbNames.includes(n));
    check("2d.brain-ops", extraRows.length === 0 && !wbAgents.includes("TRELLIS-SKILL-GOV"), extraRows.length ? `extra rows: ${extraRows.join(", ")}` : "matches manifest triggers");
  }

  // Doc skill listing sync (README.md + AGENTS.md)
  for (const docRel of ["README.md", "AGENTS.md"]) {
    const line = readFileSync(join(ROOT, docRel), "utf-8")
      .split("\n")
      .find((l) => l.includes("manifest 合计") && (l.includes("workbench 技能") || l.includes("skills/")));
    if (!line) {
      failures.push(`2e.doc-listing: ${docRel} missing skill listing line`);
      continue;
    }
    const found = new Set<string>();
    for (const m of line.matchAll(/`([a-z0-9][a-z0-9-]*)`/g)) if (isId(m[1])) found.add(m[1]);
    const wbSeg = line.match(/workbench 技能[：—]+([^；]+)/);
    if (wbSeg && wbSeg[1].includes(" / ")) {
      for (const p of wbSeg[1].split("/")) {
        const c = p.trim().replace(/`/g, "");
        if (isId(c)) found.add(c);
      }
    }
    const missing = allSkillNames.filter((n) => !found.has(n));
    const totalMatch = line.match(/manifest 合计\s*(\d+)\s*个?/);
    const totalClaim = totalMatch ? Number.parseInt(totalMatch[1], 10) : null;
    check(
      `2e.${docRel}`,
      missing.length === 0 && totalClaim === allSkillNames.length,
      missing.length ? `missing [${missing.join(", ")}]` : `lists ${allSkillNames.length} skills`,
    );
  }
}

// ---- 3. Generated asset freshness --------------------------------------------
{
  const generated = [
    "cli/assets.generated.ts",
    "cli/manifest.generated.ts",
    "cli/manifest.json",
    "cli/skills.generated.ts",
    "cli/global-skills.generated.ts",
    "adapters/harness/capabilities.generated.ts",
    "templates/workbench/AGENTS.md",
  ];
  const before = new Map(generated.map((f) => [f, readFileSync(join(ROOT, f), "utf-8")]));
  execSync("bun run scripts/gen-assets.ts", { cwd: ROOT, stdio: "inherit" });
  const changed = generated.filter((f) => readFileSync(join(ROOT, f), "utf-8") !== before.get(f));
  check("3.freshness", changed.length === 0, changed.length ? `stale: ${changed.join(", ")}` : "gen-assets is a no-op");
}

// ---- 4. Harness consistency (capabilities.yaml) ------------------------------
{
  const caps = Bun.YAML.parse(readFileSync(join(ROOT, "adapters/harness/capabilities.yaml"), "utf-8")) as {
    global_governance?: { source?: unknown; required_headings?: unknown };
    harnesses: Record<
      string,
      {
        cron_harness_enum_value?: string | null;
        headless?: string[] | null;
        mcp?: { via?: string };
        sessions?: { name?: string }[];
        session_start?: { path?: string };
        lifecycle?: Record<string, string>;
        supports_tool_restriction?: boolean;
        argv_flags?: { permission?: string };
        cron_env?: { allow_prefixes?: string[] };
        global_context?: { kind?: unknown; path?: unknown; override_path?: unknown };
      }
    >;
  };

  const capEnum = Object.values(caps.harnesses)
    .map((c) => c.cron_harness_enum_value)
    .filter((v): v is string => typeof v === "string")
    .sort();
  const derivedEnum = cronHarnessNames();
  check("4a.cron-enum", JSON.stringify(derivedEnum) === JSON.stringify(capEnum), `enum=${derivedEnum.join(",")}`);

  const cronJson = JSON.parse(readFileSync(join(ROOT, "templates/workbench/.jspace/cron.json"), "utf-8")) as {
    crons: { id?: string; harness?: string; tools?: string; target?: { kind?: string; skill?: string; entrypoint?: string; input?: string } }[];
  };
  const sm = manifestDecoded.ok ? manifestDecoded.value.workbench : [];
  const epBySkill = Object.fromEntries(sm.map((s) => [s.name, s.entrypoints ?? []]));
  for (const c of cronJson.crons) {
    check(`4b.cron.${c.id ?? "?"}`, !c.harness || caps.harnesses[c.harness] !== undefined, `harness=${c.harness}`);
    if (c.target?.kind === "skill") {
      const eps = epBySkill[c.target.skill ?? ""];
      check(`4b.target.${c.id ?? "?"}`, !!eps && eps.includes(c.target.entrypoint ?? ""), `${c.target.skill}.${c.target.entrypoint}`);
      if (typeof c.tools === "string" && !c.tools.split(",").map((x) => x.trim()).includes("Bash")) {
        failures.push(`4b.cron.${c.id}: weekly cron tools missing Bash`);
      }
    }
  }

  const SEED_EVENTS: Record<string, { seed: string; events: string[] }> = {
    claude: { seed: "templates/workbench/.claude/settings.json", events: ["SessionStart", "UserPromptSubmit"] },
    grok: { seed: "templates/workbench/.grok/hooks/jspace.json", events: ["SessionStart", "UserPromptSubmit", "PreCompact", "SessionEnd"] },
    cursor: { seed: "templates/workbench/.cursor/hooks.json", events: ["sessionStart"] },
    opencode: { seed: "templates/workbench/.opencode/plugins/jspace.ts", events: ["session.created", "session.idle", "experimental.session.compacting", "prompt", "experimental.idle"] },
  };
  for (const h of harnessNames()) {
    const cap = caps.harnesses[h]!;
    let resolved = true;
    try { getAdapter(h); } catch { resolved = false; }
    check(`4c.adapter.${h}`, resolved && !existsSync(join(ROOT, `adapters/harness/${h}.ts`)), "generic adapter");
    if (cap.headless?.length) {
      const prefix = ["/bin/x", ...cap.headless.slice(1)];
      const got = harnessArgv(h, "p", "darwin", "/bin/x").slice(0, prefix.length);
      check(`4c.argv.${h}`, JSON.stringify(got) === JSON.stringify(prefix), cap.headless.join(" "));
    }
    check(`4c.perm.${h}`, (cap.supports_tool_restriction === true) === (cap.argv_flags?.permission !== undefined), `permission flag match`);
    check(`4c.env.${h}`, cap.cron_env?.allow_prefixes !== undefined, "cron_env.allow_prefixes");
    const a = getAdapter(h);
    if (a.hookFilePath) {
      const hp = a.hookFilePath(join(ROOT, "templates/workbench"));
      check(`4c.hook.${h}`, hp !== null && existsSync(hp), `hook template exists`);
    }
    if (SEED_EVENTS[h]) {
      const body = readFileSync(join(ROOT, SEED_EVENTS[h]!.seed), "utf-8");
      const decl = (cap.sessions ?? []).map((s) => s.name);
      const ok = SEED_EVENTS[h]!.events.every((e) => body.includes(e) && decl.includes(e)) && decl.every((n) => !n || SEED_EVENTS[h]!.events.includes(n));
      check(`4c.events.${h}`, ok, `seed & capabilities sessions match`);
    }
  }

  const refDir = join(ROOT, "skills/jspace-use/references");
  const extraDocs = readdirSync(refDir)
    .filter((f) => f.startsWith("harness-") && f.endsWith(".md"))
    .map((f) => f.replace(/^harness-/, "").replace(/\.md$/, ""))
    .filter((k) => !caps.harnesses[k]);
  check("4d.harness-docs", extraDocs.length === 0, extraDocs.length ? `unknown: ${extraDocs.join(", ")}` : "harness docs consistent");

  const DISPLAY = ["Claude Code", "Grok Build", "OpenCode", "Pi", "Cursor", "Codex"];
  for (const p of ["README.md", "templates/workbench/AGENTS.md", "docs/PLATFORMS.md", "skills/jspace-use/references/harnesses.md"]) {
    if (!existsSync(join(ROOT, p))) continue;
    const text = readFileSync(join(ROOT, p), "utf-8");
    const missing = DISPLAY.filter((n) => !text.includes(n));
    check(`4e.names.${p}`, missing.length === 0, missing.length ? `missing ${missing.join(", ")}` : "all 6 harness names");
  }

  const reqTopics = ["安全与隐私红线", "决策原则", "维护约定"];
  const govHeads = caps.global_governance?.required_headings;
  const govText = readFileSync(join(ROOT, "skills/harness-config/references/governance.md"), "utf-8");
  check(
    "4f.global-governance",
    typeof caps.global_governance?.source === "string" &&
      Array.isArray(govHeads) &&
      reqTopics.every((t) => govHeads.includes(t) && govText.includes(t)),
    "governance source & topics",
  );
}

console.log("---");
if (failures.length > 0) {
  console.error(`verify-assets: ${failures.length} failure(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("verify-assets: ALL CHECKS PASS");
