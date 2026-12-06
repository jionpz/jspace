// application/context/brief.ts — cross-tool project continuity brief (`jspace brief`).
// Aggregates verified project state, recent decisions/lessons, filehub asset
// pointers, and pending/inbox blockers without inventing unverified facts.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import type { CmdResult } from "../commands/command.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { parseStateCard } from "../gbrain/project-state-cards.ts";
import { listPageInventory } from "../gbrain/page-inventory.ts";
import { classifyMemoryPage } from "../../core/contracts/memory.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { parseOwnerIndex, type CurrentRow } from "../filehub/index-parse.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { readInboxBlockers } from "../registry/inbox.ts";
import { matchProjectFromCwd } from "../registry/project-cwd.ts";
import { fail } from "../../core/shared/errors.ts";

export interface BriefArgs {
  project?: string;
  handoff?: boolean;
  json?: boolean;
}

export interface BriefDeps {
  gbrain?: GbrainDeps;
  cwd?: string;
}

export interface ProjectBriefData {
  projectId: string;
  registered: boolean;
  domain?: string;
  status?: string;
  matchedFromCwd: boolean;
  boundPaths: string[];
  stateCard: {
    status: "present" | "absent" | "unavailable";
    what?: string;
    now?: string;
    next?: string;
    related?: string[];
    detail?: string;
  };
  recentNotes: Array<{ slug: string; kind: "decision" | "lesson"; title?: string; updatedAt: string }>;
  assets: CurrentRow[];
  blockers: string[];
}

function resolveBoundPathsForProject(root: string, projectId: string): string[] {
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok" || reads.local.status !== "ok") return [];
  const hub = reads.hub.value;
  const local = reads.local.value;
  const paths = new Set<string>();
  for (const res of hub.resources) {
    if (res.type === "filehub" || res.id !== projectId) continue;
    for (const ep of res.entrypoints) {
      if (ep.kind !== "path") continue;
      const v = local.bindings[ep.binding];
      if (typeof v === "string" && isAbsolute(v)) paths.add(v);
    }
  }
  for (const key of [`project:${projectId}`, projectId, `${projectId}-path`]) {
    const v = local.bindings[key];
    if (typeof v === "string" && isAbsolute(v)) paths.add(v);
  }
  return [...paths];
}

export async function collectProjectBrief(
  root: string,
  projectId: string,
  gbrain: GbrainDeps,
  matchedFromCwd: boolean,
): Promise<ProjectBriefData> {
  const reads = readWorkbenchState(root);
  const hubProj = reads.hub.status === "ok" ? reads.hub.value.projects.find((p) => p.id === projectId) : undefined;
  const boundPaths = resolveBoundPathsForProject(root, projectId);

  let stateCard: ProjectBriefData["stateCard"] = { status: "absent" };
  const stateGot = await gbrain.getPage(`project/${projectId}/state`);
  if (stateGot.ok) {
    const parsed = parseStateCard(stateGot.page.content);
    stateCard = {
      status: "present",
      what: parsed.what,
      now: parsed.now,
      next: parsed.next,
      related: parsed.related,
    };
  } else if (stateGot.code !== "not_found") {
    stateCard = { status: "unavailable", detail: `${stateGot.code}: ${stateGot.message}` };
  }

  const recentNotes: ProjectBriefData["recentNotes"] = [];
  const prefixDecision = `project/${projectId}/decisions/`;
  const prefixLesson = `project/${projectId}/lessons/`;
  const inv = await listPageInventory(gbrain, { tag: "knowledge", limit: 100, maxPages: 10, maxRows: 500 });
  const matchingRows = inv.rows
    .filter((r) => r.slug.startsWith(prefixDecision) || r.slug.startsWith(prefixLesson))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 8);
  for (const row of matchingRows) {
    const page = await gbrain.getPage(row.slug);
    if (!page.ok) continue;
    const { tags } = parseMarkdown(page.page.content);
    if (classifyMemoryPage(row.slug, [...page.page.tags, ...tags]) !== "canonical") continue;
    recentNotes.push({
      slug: row.slug,
      kind: row.slug.startsWith(prefixDecision) ? "decision" : "lesson",
      ...(row.title ? { title: row.title } : {}),
      updatedAt: row.updatedAt,
    });
    if (recentNotes.length >= 5) break;
  }

  let assets: CurrentRow[] = [];
  const fh = resolveFilehubRoot(root);
  if (fh) {
    const assetRel = hubProj?.asset_rel_path ?? `projects/${projectId}`;
    const indexPath = join(fh, assetRel, "index.md");
    if (existsSync(indexPath)) {
      assets = parseOwnerIndex(readFileSync(indexPath, "utf-8")).current;
    }
  }

  const blockers: string[] = [];
  try {
    for (const env of readEnvelopes(root).records) {
      if (env.status !== "staged" && env.status !== "terminal_failed") continue;
      if (env.slug.startsWith(`project/${projectId}/`) || env.slug.startsWith(`assets/${projectId}/`)) {
        blockers.push(`pending(${env.status}): ${env.slug} [${env.id}]`);
      }
    }
  } catch {
    /* ignore unreadable pending */
  }
  try {
    const br = readInboxBlockers(root);
    if (br.state === "ok") {
      for (const e of br.snapshot.entries) {
        if (e.candidates?.includes(`project:${projectId}`)) {
          blockers.push(`inbox(${e.reason}): ${e.name} — ${e.missing}`);
        }
      }
    }
  } catch {
    /* ignore unreadable inbox snapshot */
  }

  return {
    projectId,
    registered: hubProj !== undefined,
    ...(hubProj ? { domain: hubProj.domain, status: hubProj.status } : {}),
    matchedFromCwd,
    boundPaths,
    stateCard,
    recentNotes,
    assets,
    blockers,
  };
}

function renderTerminalBrief(d: ProjectBriefData): string[] {
  const header = `Project: ${d.projectId}${d.registered ? ` (${d.domain}, ${d.status})` : " (gbrain/unbound)"}${d.matchedFromCwd ? " [cwd]" : ""}`;
  const lines = [header];
  if (d.boundPaths.length > 0) lines.push(`Paths: ${d.boundPaths.join(", ")}`);
  if (d.stateCard.status === "present") {
    lines.push(`Goal: ${d.stateCard.what || "(not set)"}`);
    lines.push(`Now:  ${d.stateCard.now || "(not set)"}`);
    lines.push(`Next: ${d.stateCard.next || "(not set)"}`);
  } else if (d.stateCard.status === "absent") {
    lines.push(`State: absent (write with: jspace remember state --project ${d.projectId} --body @state.md)`);
  } else {
    lines.push(`State: unavailable (${d.stateCard.detail ?? "gbrain error"})`);
  }
  if (d.recentNotes.length > 0) {
    lines.push(`Recent decisions/lessons (${d.recentNotes.length}):`);
    for (const n of d.recentNotes) {
      lines.push(`  - [${n.kind}] ${n.slug}${n.title ? ` — ${n.title}` : ""} (${n.updatedAt.slice(0, 10)})`);
    }
  }
  if (d.assets.length > 0) {
    lines.push(`Assets (${d.assets.length}):`);
    for (const a of d.assets.slice(0, 8)) {
      lines.push(`  - ${a.path} -> ${a.slug} (${a.type}, ${a.date})`);
    }
    if (d.assets.length > 8) lines.push(`  ... +${d.assets.length - 8} more`);
  }
  if (d.blockers.length > 0) {
    lines.push(`Blockers (${d.blockers.length}):`);
    for (const b of d.blockers) lines.push(`  - ${b}`);
  }
  return lines;
}

function renderHandoffBrief(d: ProjectBriefData): string[] {
  const lines = [
    `## Project Handoff: ${d.projectId}`,
    `- Workbench status: ${d.registered ? `${d.domain} / ${d.status}` : "unregistered in hub.json"}`,
    ...(d.boundPaths.length > 0 ? [`- Repo paths: ${d.boundPaths.map((p) => `\`${p}\``).join(", ")}`] : []),
    "",
    "### Goal & Current State",
  ];
  if (d.stateCard.status === "present") {
    lines.push(`- What: ${d.stateCard.what || "(not set)"}`);
    lines.push(`- Now: ${d.stateCard.now || "(not set)"}`);
    lines.push(`- Next: ${d.stateCard.next || "(not set)"}`);
  } else {
    lines.push(`- State card: ${d.stateCard.status}${d.stateCard.detail ? ` (${d.stateCard.detail})` : ""}`);
  }
  lines.push("", "### Recent Decisions & Lessons");
  if (d.recentNotes.length === 0) {
    lines.push("- (none recorded)");
  } else {
    for (const n of d.recentNotes) {
      lines.push(`- [[${n.slug}]] (${n.kind}${n.title ? `: ${n.title}` : ""})`);
    }
  }
  lines.push("", "### Archived Asset Pointers");
  if (d.assets.length === 0) {
    lines.push("- (none indexed)");
  } else {
    for (const a of d.assets) {
      lines.push(`- \`${a.path}\` -> [[${a.slug}]] (${a.type}, ${a.date})`);
    }
  }
  if (d.blockers.length > 0) {
    lines.push("", "### Open Blockers");
    for (const b of d.blockers) lines.push(`- ${b}`);
  }
  return lines;
}

export async function projectBrief(
  root: string,
  args: BriefArgs,
  deps: BriefDeps = {},
): Promise<CmdResult> {
  const gbrain = deps.gbrain ?? realGbrain();
  const cwd = deps.cwd ?? root;
  const matched = args.project === undefined ? matchProjectFromCwd(root, cwd) : null;
  const projectId = args.project?.trim() || matched?.projectId;
  if (!projectId) {
    fail("no project specified and current directory is not bound to any registered project; pass <project>");
  }
  const brief = await collectProjectBrief(root, projectId, gbrain, matched !== null);
  if (args.json) return { lines: [], data: brief };
  return { lines: args.handoff ? renderHandoffBrief(brief) : renderTerminalBrief(brief) };
}
