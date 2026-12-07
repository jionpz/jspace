// application/registry/resource.ts — resource list/add/remove use cases.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { PairedWriteError, writeHubAndLocal, writeHubAtomic } from "../../adapters/fs/workbench-state.ts";
import type { PathEntrypoint, Resource, UrlEntrypoint } from "../../core/contracts/hub.ts";
import { isId } from "../../core/contracts/ids.ts";
import { resolveEffectiveRegistry } from "../../core/registry/effective.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { assertHubValid, freshLocal, loadHub, loadLocal } from "../workspace/state.ts";
import { cleanTags, findIndex } from "./helpers.ts";

export function resourceList(root: string, json: boolean): CmdResult {
  const effective = resolveEffectiveRegistry(loadHub(root), loadLocal(root), { pathExists: existsSync });
  if (json) {
    return {
      lines: [],
      data: {
        resources: effective.resources.map((r) => ({
          id: r.id, type: r.type, domain: r.domain, tags: r.tags ?? [], notes: r.notes ?? undefined,
          entrypoints: r.entrypoints.map((ep) =>
            ep.kind === "url"
              ? { id: ep.id, kind: "url", value: ep.value }
              : { id: ep.id, kind: "path", binding: ep.binding, primary: ep.primary ?? false, resolved_path: ep.resolved_path, resolution: ep.resolution },
          ),
        })),
      },
    };
  }
  return {
    lines: effective.resources.length
      ? effective.resources.map((r) => `${r.id}  ${r.domain}  ${r.entrypoints.map((ep) => (ep.kind === "url" ? ep.value : ep.resolved_path ?? ep.binding)).join(", ")}`)
      : ["jspace: ok: no resources"],
  };
}

export function resourceAdd(
  root: string, id: string, domain: string, typeOpt: string | undefined, pathOpt: string | undefined,
  urlOpt: string | undefined, tagsRaw: string[] | undefined, notes: string | undefined, dryRun: boolean,
): CmdResult {
  const run = (): CmdResult => {
    if (!isId(id)) fail(`invalid resource id: ${id} (lowercase letters, digits, and hyphens)`);
    const hub = loadHub(root), resourceType = (typeOpt ?? "project").trim() || "project", tags = cleanTags(tagsRaw);
    if (!hub.domains.some((d) => d.id === domain)) fail(`no such domain: ${domain}`);
    if (hub.resources.some((r) => r.id === id)) fail(`duplicate resource id: ${id}`);
    if (resourceType === "filehub" && hub.resources.some((r) => r.type === "filehub")) {
      fail("a filehub resource is already registered; the asset root must be unique (remove it before adding a new one)");
    }
    let entrypoint: PathEntrypoint | UrlEntrypoint;
    let localToWrite: ReturnType<typeof freshLocal> | null = null;
    if (pathOpt !== undefined) {
      const expanded = pathOpt === "~" ? homedir() : pathOpt.startsWith("~/") || pathOpt.startsWith("~\\") ? join(homedir(), pathOpt.slice(2)) : pathOpt;
      if (!isAbsolute(expanded)) fail("--path must be an absolute path");
      const normalized = resolve(expanded);
      const local = loadLocal(root) ?? freshLocal();
      const key = `${id}-path`;
      if (local.bindings[key] !== undefined) fail(`binding already exists: ${key} (remove the orphan binding first)`);
      local.bindings[key] = normalized;
      localToWrite = local;
      entrypoint = { id: "path", kind: "path", binding: key, primary: true };
    } else {
      if (urlOpt === undefined || urlOpt.trim() === "") fail("one of --path --url (non-empty) is required");
      entrypoint = { id: "url", kind: "url", value: urlOpt.trim() };
    }
    const record: Resource = { id, type: resourceType, domain, tags, entrypoints: [entrypoint], ...(notes ? { notes } : {}) };
    hub.resources.push(record);
    assertHubValid(hub);
    if (dryRun) return { lines: [`jspace: ok: would add resource: ${id}`] };
    if (localToWrite) {
      try { writeHubAndLocal(root, hub, localToWrite); } catch (e) { if (e instanceof PairedWriteError) fail(e.message); throw e; }
    } else {
      writeHubAtomic(root, hub);
    }
    return { lines: [`jspace: ok: added resource: ${id}`] };
  };
  return dryRun ? run() : withWorkbenchMutationLock(root, run);
}

export function resourceRemove(root: string, id: string, dryRun: boolean): CmdResult {
  const run = (): CmdResult => {
    const hub = loadHub(root), index = findIndex(hub.resources, id);
    if (index === null) fail(`no such resource: ${id}`);
    if (dryRun) return { lines: [`jspace: ok: would remove resource: ${id}`] };
    const removed = hub.resources[index]!;
    const removedBindings = removed.entrypoints.filter((ep) => ep.kind === "path").map((ep) => ep.binding);
    hub.resources.splice(index, 1);
    assertHubValid(hub);
    const local = loadLocal(root);
    if (local) {
      const refs = new Set(hub.resources.flatMap((r) => r.entrypoints.filter((ep) => ep.kind === "path").map((ep) => ep.binding)));
      for (const b of removedBindings) if (!refs.has(b)) delete local.bindings[b];
      try { writeHubAndLocal(root, hub, local); } catch (e) { if (e instanceof PairedWriteError) fail(e.message); throw e; }
    } else {
      writeHubAtomic(root, hub);
    }
    return { lines: [`jspace: ok: removed resource: ${id}`] };
  };
  return dryRun ? run() : withWorkbenchMutationLock(root, run);
}
