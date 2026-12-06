// application/context/brief.ts — cross-tool project continuity brief (`jspace brief`).
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { classifyMemoryPage } from "../../core/contracts/memory.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { parseOwnerIndex, type CurrentRow } from "../filehub/index-parse.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { parseStateCard } from "../gbrain/project-state-cards.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { readInboxBlockers } from "../registry/inbox.ts";
import { matchProjectFromCwd } from "../registry/project-cwd.ts";

export interface BriefArgs { project?: string; handoff?: boolean; json?: boolean; }
export interface BriefDeps { gbrain?: GbrainDeps; cwd?: string; }
export interface ProjectBriefData {
  projectId: string; registered: boolean; domain?: string; status?: string; matchedFromCwd: boolean; boundPaths: string[];
  stateCard: { status: "present" | "absent" | "unavailable"; what?: string; now?: string; next?: string; related?: string[]; detail?: string };
  recentNotes: Array<{ slug: string; kind: "decision" | "lesson"; title?: string; updatedAt: string }>;
  assets: CurrentRow[]; blockers: string[];
}

function resolveBoundPaths(root: string, projectId: string): string[] {
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok" || reads.local.status !== "ok") return [];
  const { value: hub } = reads.hub, { value: local } = reads.local, paths = new Set<string>();
  for (const r of hub.resources) {
    if (r.type !== "filehub" && r.id === projectId) {
      for (const ep of r.entrypoints) {
        const v = ep.kind === "path" ? local.bindings[ep.binding] : undefined;
        if (typeof v === "string" && isAbsolute(v)) paths.add(v);
      }
    }
  }
  for (const k of [`project:${projectId}`, projectId, `${projectId}-path`]) {
    const v = local.bindings[k];
    if (typeof v === "string" && isAbsolute(v)) paths.add(v);
  }
  return [...paths];
}

export async function collectProjectBrief(root: string, projectId: string, gbrain: GbrainDeps, matchedFromCwd: boolean): Promise<ProjectBriefData> {
  const reads = readWorkbenchState(root), hubProj = reads.hub.status === "ok" ? reads.hub.value.projects.find((p) => p.id === projectId) : undefined;
  const boundPaths = resolveBoundPaths(root, projectId);
  let stateCard: ProjectBriefData["stateCard"] = { status: "absent" };
  const got = await gbrain.getPage(`project/${projectId}/state`);
  if (got.ok) stateCard = { status: "present", ...parseStateCard(got.page.content) };
  else if (got.code !== "not_found") stateCard = { status: "unavailable", detail: `${got.code}: ${got.message}` };

  const recentNotes: ProjectBriefData["recentNotes"] = [];
  const pDec = `project/${projectId}/decisions/`, pLes = `project/${projectId}/lessons/`;
  const inv = await listPageInventory(gbrain, { tag: "knowledge", limit: 100, maxPages: 10, maxRows: 500 });
  for (const r of inv.rows.filter((x) => x.slug.startsWith(pDec) || x.slug.startsWith(pLes)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8)) {
    const p = await gbrain.getPage(r.slug);
    if (!p.ok || classifyMemoryPage(r.slug, [...p.page.tags, ...parseMarkdown(p.page.content).tags]) !== "canonical") continue;
    recentNotes.push({ slug: r.slug, kind: r.slug.startsWith(pDec) ? "decision" : "lesson", ...(r.title ? { title: r.title } : {}), updatedAt: r.updatedAt });
    if (recentNotes.length >= 5) break;
  }

  let assets: CurrentRow[] = [];
  const fh = resolveFilehubRoot(root);
  if (fh) {
    const idx = join(fh, hubProj?.asset_rel_path ?? `projects/${projectId}`, "index.md");
    if (existsSync(idx)) assets = parseOwnerIndex(readFileSync(idx, "utf-8")).current;
  }
  const blockers: string[] = [];
  try {
    for (const e of readEnvelopes(root).records) {
      if ((e.status === "staged" || e.status === "terminal_failed") && (e.slug.startsWith(`project/${projectId}/`) || e.slug.startsWith(`assets/${projectId}/`))) {
        blockers.push(`pending(${e.status}): ${e.slug} [${e.id}]`);
      }
    }
  } catch { /* skip */ }
  try {
    const br = readInboxBlockers(root);
    if (br.state === "ok") {
      for (const e of br.snapshot.entries) if (e.candidates?.includes(`project:${projectId}`)) blockers.push(`inbox(${e.reason}): ${e.name} — ${e.missing}`);
    }
  } catch { /* skip */ }
  return { projectId, registered: !!hubProj, ...(hubProj ? { domain: hubProj.domain, status: hubProj.status } : {}), matchedFromCwd, boundPaths, stateCard, recentNotes, assets, blockers };
}

function renderTerminal(d: ProjectBriefData): string[] {
  const lines = [`Project: ${d.projectId}${d.registered ? ` (${d.domain}, ${d.status})` : " (gbrain/unbound)"}${d.matchedFromCwd ? " [cwd]" : ""}`];
  if (d.boundPaths.length) lines.push(`Paths: ${d.boundPaths.join(", ")}`);
  if (d.stateCard.status === "present") lines.push(`Goal: ${d.stateCard.what || "(not set)"}`, `Now:  ${d.stateCard.now || "(not set)"}`, `Next: ${d.stateCard.next || "(not set)"}`);
  else if (d.stateCard.status === "absent") lines.push(`State: absent (write with: jspace remember state --project ${d.projectId} --body @state.md)`);
  else lines.push(`State: unavailable (${d.stateCard.detail ?? "gbrain error"})`);
  if (d.recentNotes.length) {
    lines.push(`Recent decisions/lessons (${d.recentNotes.length}):`, ...d.recentNotes.map((n) => `  - [${n.kind}] ${n.slug}${n.title ? ` — ${n.title}` : ""} (${n.updatedAt.slice(0, 10)})`));
  }
  if (d.assets.length) {
    lines.push(`Assets (${d.assets.length}):`, ...d.assets.slice(0, 8).map((a) => `  - ${a.path} -> ${a.slug} (${a.type}, ${a.date})`), ...(d.assets.length > 8 ? [`  ... +${d.assets.length - 8} more`] : []));
  }
  if (d.blockers.length) lines.push(`Blockers (${d.blockers.length}):`, ...d.blockers.map((b) => `  - ${b}`));
  return lines;
}

function renderHandoff(d: ProjectBriefData): string[] {
  return [
    `## Project Handoff: ${d.projectId}`,
    `- Workbench status: ${d.registered ? `${d.domain} / ${d.status}` : "unregistered in hub.json"}`,
    ...(d.boundPaths.length ? [`- Repo paths: ${d.boundPaths.map((p) => `\`${p}\``).join(", ")}`] : []),
    "", "### Goal & Current State",
    ...(d.stateCard.status === "present" ? [`- What: ${d.stateCard.what || "(not set)"}`, `- Now: ${d.stateCard.now || "(not set)"}`, `- Next: ${d.stateCard.next || "(not set)"}`] : [`- State card: ${d.stateCard.status}${d.stateCard.detail ? ` (${d.stateCard.detail})` : ""}`]),
    "", "### Recent Decisions & Lessons",
    ...(d.recentNotes.length ? d.recentNotes.map((n) => `- [[${n.slug}]] (${n.kind}${n.title ? `: ${n.title}` : ""})`) : ["- (none recorded)"]),
    "", "### Archived Asset Pointers",
    ...(d.assets.length ? d.assets.map((a) => `- \`${a.path}\` -> [[${a.slug}]] (${a.type}, ${a.date})`) : ["- (none indexed)"]),
    ...(d.blockers.length ? ["", "### Open Blockers", ...d.blockers.map((b) => `- ${b}`)] : []),
  ];
}

export async function projectBrief(root: string, args: BriefArgs, deps: BriefDeps = {}): Promise<CmdResult> {
  const matched = args.project === undefined ? matchProjectFromCwd(root, deps.cwd ?? root) : null;
  const projectId = args.project?.trim() || matched?.projectId;
  if (!projectId) fail("no project specified and current directory is not bound to any registered project; pass <project>");
  const brief = await collectProjectBrief(root, projectId, deps.gbrain ?? realGbrain(), matched !== null);
  return args.json ? { lines: [], data: brief } : { lines: (args.handoff ? renderHandoff : renderTerminal)(brief) };
}
