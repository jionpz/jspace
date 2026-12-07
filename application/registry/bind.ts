// application/registry/bind.ts — `jspace workspace bind <list|set|prune>` use cases.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { writeLocalAtomic } from "../../adapters/fs/workbench-state.ts";
import type { HubV1 } from "../../core/contracts/hub.ts";
import { isId } from "../../core/contracts/ids.ts";
import { decodeLocal } from "../../core/contracts/local.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { freshLocal, loadHub, loadLocal } from "../workspace/state.ts";

export interface BindEntry {
  key: string;
  path: string | null;
  declared: boolean;
  exists: boolean;
  usedBy: string[];
}

function expandAndResolve(rawPath: string, home = homedir()): string {
  const trimmed = rawPath.trim();
  if (!trimmed) fail("binding path must not be empty");
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? resolve(home, trimmed.slice(2))
        : trimmed;
  try {
    return realpathSync(expanded);
  } catch {
    let cur = expanded;
    const tail: string[] = [];
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      tail.unshift(basename(cur));
      cur = parent;
    }
    try {
      return resolve(realpathSync(cur), ...tail);
    } catch {
      return resolve(cur, ...tail);
    }
  }
}

function declaredBindings(hub: HubV1): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of hub.resources) {
    for (const ep of r.entrypoints) {
      if (ep.kind !== "path") continue;
      const list = map.get(ep.binding) ?? [];
      list.push(`${r.id}.${ep.id}`);
      map.set(ep.binding, list);
    }
  }
  return map;
}

export function bindList(root: string, json: boolean): CmdResult {
  const hub = loadHub(root);
  const local = loadLocal(root);
  const declared = declaredBindings(hub);
  const bindings = local?.bindings ?? {};
  const allKeys = new Set([...declared.keys(), ...Object.keys(bindings)]);
  const entries: BindEntry[] = [...allKeys]
    .sort()
    .map((key) => {
      const path = bindings[key] ?? null;
      return {
        key,
        path,
        declared: declared.has(key),
        exists: path !== null && existsSync(path),
        usedBy: declared.get(key) ?? [],
      };
    });

  if (json) {
    return {
      lines: [],
      data: {
        local_present: local !== null,
        installation_id: local?.installation_id ?? null,
        bindings: entries,
      },
    };
  }
  if (entries.length === 0) return { lines: ["jspace: ok: no path bindings declared"] };
  const lines = entries.map((e) => {
    const target = e.path ?? "<unbound>";
    const tag = !e.declared ? "orphan (not in hub.json)" : e.path === null ? "unbound" : e.exists ? "ok" : "missing on disk";
    const used = e.usedBy.length ? `  [${e.usedBy.join(", ")}]` : "";
    return `${e.key} = ${target}  (${tag})${used}`;
  });
  return { lines };
}

export function bindSet(root: string, key: string, rawPath: string, dryRun: boolean, json: boolean): CmdResult {
  if (!isId(key)) fail(`invalid binding key: ${key}`);
  const hub = loadHub(root);
  const declared = declaredBindings(hub);
  if (!declared.has(key)) {
    fail(`binding key "${key}" is not declared by any entrypoint in .jspace/hub.json`);
  }
  const resolved = expandAndResolve(rawPath);
  const warnings = existsSync(resolved) ? [] : [`binding target does not exist yet on disk: ${resolved}`];

  if (dryRun) {
    return json
      ? { lines: [], ...(warnings.length ? { warnings } : {}), data: { dry_run: true, key, path: resolved, exists: existsSync(resolved) } }
      : { lines: [`jspace: (dry-run) would bind ${key} = ${resolved}`], ...(warnings.length ? { warnings } : {}) };
  }

  return withWorkbenchMutationLock(root, () => {
    const base = loadLocal(root) ?? freshLocal();
    const next = {
      ...base,
      bindings: { ...base.bindings, [key]: resolved },
    };
    const check = decodeLocal(next);
    if (!check.ok) fail(`invalid local state: ${check.issues.map((i) => i.message).join("; ")}`);
    writeLocalAtomic(root, next);
    if (json) {
      return { lines: [], ...(warnings.length ? { warnings } : {}), data: { key, path: resolved, exists: existsSync(resolved) } };
    }
    return {
      lines: [`jspace: ok: bound ${key} = ${resolved}`],
      ...(warnings.length ? { warnings } : {}),
    };
  });
}

export function bindPrune(root: string, dryRun: boolean, json: boolean): CmdResult {
  const hub = loadHub(root);
  const declared = declaredBindings(hub);
  const inspect = () => {
    const local = loadLocal(root);
    if (!local) return { local: null, orphans: [] as string[] };
    const orphans = Object.keys(local.bindings).filter((k) => !declared.has(k)).sort();
    return { local, orphans };
  };

  if (dryRun) {
    const { orphans } = inspect();
    if (json) return { lines: [], data: { dry_run: true, pruned: orphans } };
    return {
      lines: orphans.length
        ? [`jspace: (dry-run) would prune ${orphans.length} unused binding(s): ${orphans.join(", ")}`]
        : ["jspace: ok: no unused bindings to prune"],
    };
  }

  return withWorkbenchMutationLock(root, () => {
    const { local, orphans } = inspect();
    if (!local || orphans.length === 0) {
      return json ? { lines: [], data: { pruned: [] } } : { lines: ["jspace: ok: no unused bindings to prune"] };
    }
    const nextBindings = { ...local.bindings };
    for (const k of orphans) delete nextBindings[k];
    writeLocalAtomic(root, { ...local, bindings: nextBindings });
    if (json) return { lines: [], data: { pruned: orphans } };
    return { lines: [`jspace: ok: pruned ${orphans.length} unused binding(s): ${orphans.join(", ")}`] };
  });
}
