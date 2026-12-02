// application/registry/project.ts — `jspace project` use cases.
// Registers projects in the hub `projects` array. Projects are the logical
// owning ids that `ingest begin --project` resolves against; registering one
// removes the "not registered" warning and keeps derived slugs stable.
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { isId } from "../../core/contracts/ids.ts";
import { normalizePortablePath } from "../../core/contracts/paths.ts";
import { decodeHub, type Project } from "../../core/contracts/hub.ts";
import { writeHubAtomic } from "../../adapters/fs/workbench-state.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { loadHub } from "../workspace/state.ts";
import { listProjectStates, type ProjectOverview } from "../gbrain/project-state-cards.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";

/** Default owning domain: `filehub init --register` creates this when missing. */
const DEFAULT_DOMAIN = "files";

export function projectList(root: string, json: boolean): CmdResult {
  const hub = loadHub(root);
  if (json) {
    return { lines: [], data: { projects: hub.projects } };
  }
  if (hub.projects.length === 0) return { lines: ["jspace: ok: no projects"] };
  return { lines: hub.projects.map((p) => `${p.id}  ${p.domain}  ${p.status}`) };
}

/** Overview view (`project list --status`): every gbrain project state card
 *  (including code projects not registered in the hub) + hub-registered projects
 *  without a state card, flagged. Coverage decides what "no card" means: only a
 *  complete inventory may claim a hub project has no state card; a partial or
 *  failed scan leaves it unknown.
 */
export async function projectListStatus(root: string, json: boolean, gbrain: GbrainDeps): Promise<CmdResult> {
  const hub = loadHub(root);
  const inventory = await listProjectStates(gbrain);
  const complete = inventory.coverage.status === "complete";

  // Union: state cards first (recency-sorted by gbrain list), then hub projects
  // without a card. Code projects with a card but no hub entry appear via the
  // state-card set.
  const seen = new Set<string>();
  const cards: (ProjectOverview & {
    hubRegistered: boolean;
    /** True only for a card actually found in this scan. */
    hasStateCard: boolean;
    /** Whether the absence of a card is proven, or merely unconfirmed. */
    stateCardEvidence: "present" | "absent" | "unknown";
  })[] = [];
  for (const s of inventory.states) {
    seen.add(s.id);
    cards.push({
      ...s,
      hubRegistered: hub.projects.some((p) => p.id === s.id),
      hasStateCard: true,
      stateCardEvidence: "present",
    });
  }
  for (const p of hub.projects) {
    if (seen.has(p.id)) continue;
    cards.push({
      id: p.id,
      what: "",
      now: "",
      next: "",
      related: [],
      updatedAt: "",
      hubRegistered: true,
      hasStateCard: false,
      stateCardEvidence: complete ? "absent" : "unknown",
    });
  }

  if (json) return { lines: [], data: { projects: cards, coverage: inventory.coverage } };

  if (cards.length === 0) {
    return {
      lines:
        inventory.coverage.status === "complete"
          ? ["jspace: ok: no projects"]
          : ["jspace: ok: no projects found; 状态卡盘点不完整 — 结果不是全集"],
    };
  }
  const lines = cards.map((c) => {
    if (c.stateCardEvidence === "unknown") return `${c.id}  (状态卡是否存在未确认 — hub 已注册)`;
    if (!c.hasStateCard) return `${c.id}  (无状态卡 — hub 已注册)`;
    const skeleton = [c.what, c.now].filter((s) => s !== "").join(" — ");
    const rel = c.related.length > 0 ? `  [相关: ${c.related.join(", ")}]` : "";
    return `${c.id}  ${skeleton || "(无摘要)"}${rel}`;
  });
  if (!complete) {
    const detail = inventory.coverage.detail ?? inventory.coverage.status;
    lines.push(`（状态卡盘点不完整: ${detail}；本列表不是全集）`);
  }
  return { lines };
}

export function projectAdd(
  root: string,
  id: string,
  domainOpt: string | undefined,
  assetRelPathOpt: string | undefined,
  dryRun: boolean,
): CmdResult {
  return dryRun
    ? projectAddImpl(root, id, domainOpt, assetRelPathOpt, true)
    : withWorkbenchMutationLock(root, () => projectAddImpl(root, id, domainOpt, assetRelPathOpt, false));
}

function projectAddImpl(
  root: string,
  id: string,
  domainOpt: string | undefined,
  assetRelPathOpt: string | undefined,
  dryRun: boolean,
): CmdResult {
  if (!isId(id)) {
    fail(`invalid project id: ${id} (lowercase letters, digits, and hyphens)`);
  }
  const hub = loadHub(root);
  if (hub.projects.some((p) => p.id === id)) fail(`duplicate project id: ${id}`);

  const domain = (domainOpt ?? DEFAULT_DOMAIN).trim() || DEFAULT_DOMAIN;
  if (!hub.domains.some((d) => d.id === domain)) {
    fail(`no such domain: ${domain} (register one first: jspace domain add ${domain})`);
  }

  // The hub project contract requires asset_rel_path to begin with projects/ and
  // name a child path; default to the conventional project asset directory.
  const assetRelPath = normalizePortablePath(assetRelPathOpt?.trim() || `projects/${id}`);
  if (!assetRelPath.startsWith("projects/") || assetRelPath === "projects/") {
    fail(`--asset-rel-path must begin with projects/ and name a child path: ${assetRelPath}`);
  }

  const record: Project = { id, domain, asset_rel_path: assetRelPath, status: "active" };
  if (dryRun) {
    return {
      lines: [
        `jspace: ok: would add project: ${id} (domain=${domain}, asset_rel_path=${assetRelPath})`,
      ],
    };
  }
  hub.projects.push(record);
  // Re-encode + decode so the contract (id/domain ref/rel path/status) still holds
  // before writing disk — same invariant check the paired write performs.
  const check = decodeHub(hub);
  if (!check.ok) fail(check.issues.map((i) => i.message).join("; "));
  writeHubAtomic(root, hub);
  return { lines: [`jspace: ok: added project: ${id} (domain=${domain})`] };
}

export type ProjectStatus = "active" | "archived";

interface ProjectStatusChange {
  id: string;
  before: string;
  after: ProjectStatus;
  changed: boolean;
  dryRun: boolean;
}

/** Close or reopen a project in place. Only `status` changes: asset paths,
 *  files and gbrain pages keep working, and no navigation refresh is attempted
 *  inside this transaction (the caller is told to refresh explicitly). */
export function projectSetStatus(
  root: string,
  id: string,
  status: string,
  dryRun: boolean,
  json: boolean,
): CmdResult {
  return dryRun
    ? projectSetStatusImpl(root, id, status, dryRun, json)
    : withWorkbenchMutationLock(root, () => projectSetStatusImpl(root, id, status, dryRun, json));
}

function projectSetStatusImpl(
  root: string,
  id: string,
  status: string,
  dryRun: boolean,
  json: boolean,
): CmdResult {
  if (!isId(id)) {
    fail(`invalid project id: ${id} (lowercase letters, digits, and hyphens)`);
  }
  if (status !== "active" && status !== "archived") {
    fail(`invalid project status: ${status} (active or archived)`);
  }
  const after: ProjectStatus = status;
  const hub = loadHub(root);
  const project = hub.projects.find((candidate) => candidate.id === id);
  if (!project) fail(`no such project: ${id}; run "jspace project add ${id}" first`);
  const before = project.status;
  const changed = before !== after;
  const data: ProjectStatusChange = { id, before, after, changed, dryRun };

  if (dryRun || !changed) {
    if (json) return { lines: [], data };
    return {
      lines: [
        changed
          ? `jspace: ok: would set project ${id}: ${before} -> ${after} (dry-run)`
          : `jspace: ok: project ${id} already ${after}`,
      ],
    };
  }

  project.status = after;
  const check = decodeHub(hub);
  if (!check.ok) fail(check.issues.map((i) => i.message).join("; "));
  writeHubAtomic(root, hub);
  if (json) return { lines: [], data };
  return {
    lines: [
      `jspace: ok: project ${id}: ${before} -> ${after}`,
      "  asset paths, files and gbrain pages are unchanged",
      '  next: run "jspace filehub refresh" to update derived navigation',
    ],
  };
}
