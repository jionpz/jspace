// application/registry/project.ts — project list/add/set-status use cases.
import { writeHubAtomic } from "../../adapters/fs/workbench-state.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { decodeHub, type Project } from "../../core/contracts/hub.ts";
import { isId } from "../../core/contracts/ids.ts";
import { normalizePortablePath } from "../../core/contracts/paths.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { listProjectStates, type ProjectOverview } from "../gbrain/project-state-cards.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { loadHub } from "../workspace/state.ts";

const DEFAULT_DOMAIN = "files";
export type ProjectStatus = "active" | "archived";

export function projectList(root: string, json: boolean): CmdResult {
  const hub = loadHub(root);
  if (json) return { lines: [], data: { projects: hub.projects } };
  return { lines: hub.projects.length ? hub.projects.map((p) => `${p.id}  ${p.domain}  ${p.status}`) : ["jspace: ok: no projects"] };
}

export async function projectListStatus(root: string, json: boolean, gbrain: GbrainDeps): Promise<CmdResult> {
  const hub = loadHub(root), inventory = await listProjectStates(gbrain), complete = inventory.coverage.status === "complete";
  const seen = new Set<string>();
  const cards: (ProjectOverview & { hubRegistered: boolean; hasStateCard: boolean; stateCardEvidence: "present" | "absent" | "unknown" })[] = [];
  for (const s of inventory.states) {
    seen.add(s.id);
    cards.push({ ...s, hubRegistered: hub.projects.some((p) => p.id === s.id), hasStateCard: true, stateCardEvidence: "present" });
  }
  for (const p of hub.projects) {
    if (seen.has(p.id)) continue;
    cards.push({ id: p.id, what: "", now: "", next: "", related: [], updatedAt: "", hubRegistered: true, hasStateCard: false, stateCardEvidence: complete ? "absent" : "unknown" });
  }
  if (json) return { lines: [], data: { projects: cards, coverage: inventory.coverage } };
  if (!cards.length) {
    return { lines: [complete ? "jspace: ok: no projects" : "jspace: ok: no projects found; 状态卡盘点不完整 — 结果不是全集"] };
  }
  const lines = cards.map((c) => {
    if (c.stateCardEvidence === "unknown") return `${c.id}  (状态卡是否存在未确认 — hub 已注册)`;
    if (!c.hasStateCard) return `${c.id}  (无状态卡 — hub 已注册)`;
    return `${c.id}  ${[c.what, c.now].filter(Boolean).join(" — ") || "(无摘要)"}${c.related.length ? `  [相关: ${c.related.join(", ")}]` : ""}`;
  });
  if (!complete) lines.push(`（状态卡盘点不完整: ${inventory.coverage.detail ?? inventory.coverage.status}；本列表不是全集）`);
  return { lines };
}

export function projectAdd(root: string, id: string, domainOpt: string | undefined, assetRelPathOpt: string | undefined, dryRun: boolean): CmdResult {
  const run = (): CmdResult => {
    if (!isId(id)) fail(`invalid project id: ${id} (lowercase letters, digits, hyphens)`);
    const hub = loadHub(root);
    if (hub.projects.some((p) => p.id === id)) fail(`duplicate project id: ${id}`);
    const domain = (domainOpt ?? DEFAULT_DOMAIN).trim() || DEFAULT_DOMAIN;
    if (!hub.domains.some((d) => d.id === domain)) fail(`no such domain: ${domain} (run: jspace project domain add ${domain})`);
    const assetRelPath = normalizePortablePath(assetRelPathOpt?.trim() || `projects/${id}`);
    if (!assetRelPath.startsWith("projects/") || assetRelPath === "projects/") fail(`--asset-rel-path must begin with projects/: ${assetRelPath}`);
    if (dryRun) return { lines: [`jspace: ok: would add project: ${id} (domain=${domain}, asset_rel_path=${assetRelPath})`] };
    const record: Project = { id, domain, asset_rel_path: assetRelPath, status: "active" };
    hub.projects.push(record);
    const check = decodeHub(hub);
    if (!check.ok) fail(check.issues.map((i) => i.message).join("; "));
    writeHubAtomic(root, hub);
    return { lines: [`jspace: ok: added project: ${id} (domain=${domain})`] };
  };
  return dryRun ? run() : withWorkbenchMutationLock(root, run);
}

export function projectSetStatus(root: string, id: string, status: string, dryRun: boolean, json: boolean): CmdResult {
  const run = (): CmdResult => {
    if (!isId(id)) fail(`invalid project id: ${id} (lowercase letters, digits, hyphens)`);
    if (status !== "active" && status !== "archived") fail(`invalid project status: ${status} (active or archived)`);
    const after: ProjectStatus = status, hub = loadHub(root), project = hub.projects.find((c) => c.id === id);
    if (!project) fail(`no such project: ${id}; run "jspace project add ${id}" first`);
    const before = project.status, changed = before !== after, data = { id, before, after, changed, dryRun };
    if (dryRun || !changed) {
      return json ? { lines: [], data } : { lines: [changed ? `jspace: ok: would set project ${id}: ${before} -> ${after} (dry-run)` : `jspace: ok: project ${id} already ${after}`] };
    }
    project.status = after;
    const check = decodeHub(hub);
    if (!check.ok) fail(check.issues.map((i) => i.message).join("; "));
    writeHubAtomic(root, hub);
    return json ? { lines: [], data } : {
      lines: [`jspace: ok: project ${id}: ${before} -> ${after}`, "  asset paths, files and gbrain pages are unchanged", '  next: run "jspace project filehub refresh" to update navigation'],
    };
  };
  return dryRun ? run() : withWorkbenchMutationLock(root, run);
}
