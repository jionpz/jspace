// scripts/skill-frontmatter.ts — parse SKILL.md frontmatter (name/description/triggers)
// and render the generated "Brain operations" block in templates/workbench/AGENTS.md.
//
// Single source of truth for skill routing: SKILL.md frontmatter. gen-assets
// calls renderAgentsBlocks() to regenerate:
//   - "Brain operations" resolver rows  <- frontmatter `triggers`
// The former "Skill Governance" list was removed (harness skill selectors read
// frontmatter directly).
// Markers (JSPACE-BRAIN-OPS) delimit the generated region;
// everything outside is hand-written prose preserved verbatim.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseMarkdown } from "../core/markdown/frontmatter.ts";
import { inspectManagedBlock, replaceManagedBlock } from "../core/markdown/managed-block.ts";

// Renamed from the historical TRELLIS-BRAIN-OPS (pre-jspace naming). Safe
// because (verified against gbrain source, src/core/check-resolvable.ts
// parseResolverEntries): the external gbrain resolver parses only `## heading`
// lines and `- **skill-name**: triggers` rows — never HTML comments — and a
// GitHub-wide code search for the old marker found no external consumer. The
// marker lives INSIDE the JSPACE:START/END block, which `workspace upgrade`
// replaces wholesale, so existing workbenches migrate on their next upgrade
// with no dual-marker shim. The OLD spelling survives only in the doctor
// residue check (checks/skills.ts), which must keep detecting legacy dumps.

export interface SkillFrontmatter {
  name: string;
  description: string;
  triggers: string[];
}

const BRAIN_BEGIN = "<!-- JSPACE-BRAIN-OPS:BEGIN -->";
const BRAIN_END = "<!-- JSPACE-BRAIN-OPS:END -->";

/**
 * Parse the frontmatter block between the two leading `---` fences.
 * Only name / description / triggers are consumed (the fields gen-assets needs);
 * all other keys are ignored. Returns null when the file has no frontmatter.
 */
export function parseSkillFrontmatter(raw: string): SkillFrontmatter | null {
  const parsed = parseMarkdown(raw);
  if (!parsed.hasFrontmatter) return null;
  return {
    name: parsed.fields.name ?? "",
    description: parsed.fields.description ?? "",
    triggers: parsed.lists.triggers ?? [],
  };
}

function renderBrainRows(skills: SkillFrontmatter[]): string {
  return skills
    .filter((s) => s.triggers.length > 0)
    .map((s) => `- **${s.name}**: ${s.triggers.join(" | ")}`)
    .join("\n");
}

/** Replace the content between begin/end markers (inclusive of the marker lines). */
function replaceBlock(content: string, begin: string, end: string, body: string): string {
  const state = inspectManagedBlock(content, begin, end);
  if (state.kind !== "ok") {
    throw new Error(`marker pair not found in templates/workbench/AGENTS.md (${begin})`);
  }
  return replaceManagedBlock(content, begin, end, `${begin}\n${body}\n${end}`);
}

/**
 * Single-source-of-truth guard for skill names. Each workbench skill's
 * SKILL.md frontmatter `name` must equal its skills-manifest.json entry name;
 * drift between the two (packing key vs rendered name) is a generation-time
 * error, never a silent bundle split. gen-assets calls this through
 * renderAgentsBlocks; check-skills (C3) reuses it so the invariant is enforced
 * both on regenerate and on demand.
 */
export function readWorkbenchSkills(repoRoot: string, skillNames: string[]): SkillFrontmatter[] {
  const skills: SkillFrontmatter[] = [];
  for (const name of skillNames) {
    const raw = readFileSync(join(repoRoot, "skills", name, "SKILL.md"), "utf-8");
    const fm = parseSkillFrontmatter(raw);
    if (!fm) throw new Error(`skills/${name}/SKILL.md has no frontmatter`);
    if (fm.name !== name) {
      throw new Error(
        `skills/${name}/SKILL.md frontmatter name "${fm.name}" does not match skills-manifest.json name "${name}"`,
      );
    }
    if (!fm.name || !fm.description) {
      throw new Error(`skills/${name}/SKILL.md frontmatter missing name/description`);
    }
    skills.push(fm);
  }
  return skills;
}

/**
 * Render the generated block of templates/workbench/AGENTS.md from each
 * workbench skill's SKILL.md frontmatter and write the result back to disk.
 * Returns the rendered AGENTS.md content (caller embeds the same bytes).
 *
 * Only the "Brain operations" resolver block is rendered — the former
 * "Skill Governance" block was removed (child C of the workbench context
 * wiring: harness skill selectors read the .claude/skills SKILL.md frontmatter
 * directly, so the in-AGENTS.md description list became redundant).
 */
export function renderAgentsBlocks(repoRoot: string, skillNames: string[]): string {
  const skills = readWorkbenchSkills(repoRoot, skillNames);
  const agentsPath = join(repoRoot, "templates", "workbench", "AGENTS.md");
  const agents = readFileSync(agentsPath, "utf-8");
  let rendered = agents;
  rendered = replaceBlock(rendered, BRAIN_BEGIN, BRAIN_END, renderBrainRows(skills));
  writeFileSync(agentsPath, rendered, "utf-8");
  return rendered;
}
