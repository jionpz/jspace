// application/registry/project-cwd.ts — resolve the owning project from a working directory.
// Checks hub resources (excluding shared filehub), local bindings, and registered
// filehub project asset folders using longest realpath prefix match.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { ATTENTION_RESOURCE_TYPE, attentionSourceBindings } from "../../core/contracts/hub.ts";
import { primaryPathForResourceType, resolveEffectiveRegistry } from "../../core/registry/effective.ts";

export interface MatchedProject {
  projectId: string;
  matchedPath: string;
  source: "resource" | "binding" | "filehub";
}

function normalizeAbs(p: string): string {
  const abs = isAbsolute(p) ? p : resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isWithinDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export function matchProjectFromCwd(root: string, cwd: string): MatchedProject | null {
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok" || reads.local.status !== "ok") return null;

  const hub = reads.hub.value;
  const local = reads.local.value;
  const sourceBindings = attentionSourceBindings(hub);
  const cwdReal = normalizeAbs(cwd);
  const effective = resolveEffectiveRegistry(hub, local, { pathExists: existsSync });

  const candidates: MatchedProject[] = [];

  for (const res of effective.resources) {
    if (res.type === "filehub" || res.type === ATTENTION_RESOURCE_TYPE) continue;
    const directProject = hub.projects.find((p) => p.id === res.id);
    const domainProjects = hub.projects.filter((p) => p.domain === res.domain && p.status === "active");
    const inferredProject = directProject?.id ?? (domainProjects.length === 1 ? domainProjects[0]!.id : null);
    if (!inferredProject) continue;
    for (const ep of res.entrypoints) {
      if (ep.kind !== "path" || !ep.resolved_path) continue;
      candidates.push({
        projectId: inferredProject,
        matchedPath: normalizeAbs(ep.resolved_path),
        source: "resource",
      });
    }
  }

  for (const p of hub.projects) {
    for (const key of [`project:${p.id}`, p.id, `${p.id}-path`]) {
      if (sourceBindings.has(key)) continue;
      const bound = local.bindings[key];
      if (typeof bound === "string" && isAbsolute(bound)) {
        candidates.push({ projectId: p.id, matchedPath: normalizeAbs(bound), source: "binding" });
      }
    }
  }

  const fhRoot = primaryPathForResourceType(effective, "filehub");
  if (fhRoot) {
    for (const p of hub.projects) {
      candidates.push({
        projectId: p.id,
        matchedPath: normalizeAbs(join(fhRoot, p.asset_rel_path)),
        source: "filehub",
      });
    }
  }

  let best: MatchedProject | null = null;
  for (const cand of candidates) {
    if (!isWithinDir(cwdReal, cand.matchedPath)) continue;
    if (!best || cand.matchedPath.length > best.matchedPath.length) {
      best = cand;
    }
  }
  return best;
}
