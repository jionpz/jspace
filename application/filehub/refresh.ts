// application/filehub/refresh.ts — rebuild derived filehub navigation blocks.
import { accessSync, constants, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { checkWritable, planManagedBlock, type BlockPlan } from "../registry/managed-readme.ts";
import { loadHub } from "../workspace/state.ts";
import { NAV_BLOCK_END, NAV_BLOCK_START, NAV_PROJECTS_BLOCK_END, NAV_PROJECTS_BLOCK_START, renderProjectsNavBlock, renderRootNavBlock, type NavInput } from "./navigation.ts";

export interface FilehubRefreshDeps { wbRoot: string; write?: (path: string, content: string, mode?: number) => void; }
interface FileResult { path: string; action: BlockPlan["action"]; error?: string; }

const readableIndex = (p: string): boolean => {
  try { const st = lstatSync(p); if (!st.isFile() || st.isSymbolicLink()) return false; accessSync(p, constants.R_OK); return true; }
  catch { return false; }
};

function directDirectories(p: string): string[] {
  let names: string[];
  try { const st = lstatSync(p); if (st.isSymbolicLink() || !st.isDirectory()) return []; }
  catch { return []; }
  try { names = readdirSync(p); } catch { return []; }
  return names.filter((n) => {
    if (n.startsWith(".")) return false;
    try { const st = lstatSync(join(p, n)); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
  });
}

function navInput(root: string, wbRoot: string): NavInput {
  const projects = loadHub(wbRoot).projects.map((p) => ({
    id: p.id, status: p.status,
    assetRelPath: p.asset_rel_path.replace(/\\/g, "/").replace(/\/+$/, ""),
    hasIndex: readableIndex(join(root, p.asset_rel_path, "index.md")),
  }));
  const areas = directDirectories(join(root, "areas")).map((id) => ({ id, hasIndex: readableIndex(join(root, "areas", id, "index.md")) }));
  const resources = directDirectories(join(root, "resources")).map((id) => ({ id, hasIndex: readableIndex(join(root, "resources", id, "index.md")) }));
  const registered = projects.map((p) => p.assetRelPath);
  const unregistered = directDirectories(join(root, "projects")).map((n) => `projects/${n}`).filter((rel) => !registered.some((o) => o === rel || o.startsWith(`${rel}/`)));
  let hasArchive = false;
  try { const st = lstatSync(join(root, "archive")); hasArchive = st.isDirectory() && !st.isSymbolicLink(); } catch { /* skip */ }
  return { projects, areas, resources, unregistered, hasArchive, hasArchiveIndex: hasArchive && readableIndex(join(root, "archive", "README.md")) };
}

export function filehubRefresh(deps: FilehubRefreshDeps, dryRun: boolean, json: boolean): CmdResult {
  const root = resolveFilehubRoot(deps.wbRoot);
  if (!root) fail("no registered filehub found; register one with: jspace project filehub init <path> --register");
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(root); } catch { fail(`filehub root not found: ${root}`); }
  if (!st.isDirectory()) fail(`not a directory: ${root}`);

  const input = navInput(root, deps.wbRoot);
  const plans: BlockPlan[] = [
    planManagedBlock(join(root, "projects", "README.md"), NAV_PROJECTS_BLOCK_START, NAV_PROJECTS_BLOCK_END, renderProjectsNavBlock(input)),
    planManagedBlock(join(root, "README.md"), NAV_BLOCK_START, NAV_BLOCK_END, renderRootNavBlock(input)),
  ];
  const results: FileResult[] = plans.map((plan) => {
    const err = checkWritable(plan);
    return err ? { path: plan.path, action: "conflict", error: err } : { path: plan.path, action: plan.action };
  });
  if (results.some((r) => r.error)) {
    return {
      exitCode: 1,
      lines: ["jspace: filehub refresh refused; nothing was written", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}${r.error ? ` — ${r.error}` : ""}`)],
      errors: results.filter((r) => r.error).map((r) => `${r.path}: ${r.error}`),
      ...(json ? { data: { changed: false, files: results } } : {}),
    };
  }
  const changed = plans.some((p) => p.action !== "no-op");
  if (dryRun) {
    return {
      lines: json ? [] : [changed ? "jspace: ok: would refresh filehub navigation (dry-run)" : "jspace: ok: no-op: filehub navigation already current (dry-run)", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}`)],
      ...(json ? { data: { root, changed, dryRun: true, files: results } } : {}),
    };
  }

  const write = deps.write ?? ((p: string, c: string, m?: number) => writeBytesAtomic(p, c, m));
  const written: string[] = [];
  for (const plan of plans) {
    if (plan.action === "no-op") continue;
    const problem = checkWritable(plan);
    if (problem) {
      return {
        exitCode: 1,
        lines: [`jspace: error: filehub refresh stopped at ${plan.path}: ${problem}`, ...written.map((w) => `  already written: ${w}`), "  re-run refresh after fixing the file"],
        errors: [`${plan.path}: ${problem}`],
        ...(json ? { data: { root, changed, partial: true, files: results } } : {}),
      };
    }
    try {
      if (plan.action === "create") mkdirSync(dirname(plan.path), { recursive: true });
      write(plan.path, plan.next as string, plan.mode);
    } catch (err) {
      return {
        exitCode: 1,
        lines: [`jspace: error: failed writing ${plan.path}: ${(err as Error).message}`, ...(written.length ? ["  re-run refresh to converge"] : [])],
        errors: [(err as Error).message],
        ...(json ? { data: { root, changed, ...(written.length ? { partial: true } : {}), files: results } } : {}),
      };
    }
    written.push(plan.path);
  }
  return {
    lines: json ? [] : [changed ? "jspace: ok: filehub navigation refreshed" : "jspace: ok: no-op: filehub navigation already current", ...results.map((r) => `  ${relative(root, r.path) || r.path}: ${r.action}`), "jspace: info: registry, assets and gbrain untouched (derived view only)"],
    ...(json ? { data: { root, changed, dryRun: false, files: results } } : {}),
  };
}
