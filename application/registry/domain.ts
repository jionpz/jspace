// application/registry/domain.ts — domain add/list/remove use cases.
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { writeHubAtomic } from "../../adapters/fs/workbench-state.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { decodeHub } from "../../core/contracts/hub.ts";
import { isId } from "../../core/contracts/ids.ts";
import { normalizePortablePath } from "../../core/contracts/paths.ts";
import { fail, rejectErrors } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { assertHubValid, loadHub } from "../workspace/state.ts";
import { cleanTags, confinedWithin, findIndex, isWithin } from "./helpers.ts";

const PURGE_TRASH_SEGS = [CONFIG_DIR, "state", "trash"] as const;
const TRASH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DOMAIN_PURPOSE = "本域由 jspace project domain add 创建，尚未填充用途；请按需补充管理方式/工作流。";

const DOMAIN_PROJECTS_SECTION = `\n## 本域进行中的项目\n\n| 项目 | 资产目录 | 状态 |\n|---|---|---|\n| <项目id> | filehub/projects/<项目>/ | 进行中 |\n\n> 跟踪新项目三步(资产协议,见工作台 README「资产管理」):\n> ① 资产层建 filehub/projects/<项目>/index.md(dashboard);\n> ② 本表挂一行;\n> ③ 记忆层建实体(gbrain,记录项目事实与指针)。\n`;

export function domainList(root: string, json: boolean): CmdResult {
  const hub = loadHub(root);
  if (json) return { lines: [], data: { domains: hub.domains } };
  return { lines: hub.domains.length ? hub.domains.map((d) => `${d.id}  ${d.path}`) : ["jspace: ok: no domains"] };
}

export function writeDomainSkeleton(domainDir: string, domainId: string, purpose: string, tags: string[]): { created: string[]; nearestExisting: string } {
  const created: string[] = [];
  let nearestExisting = domainDir;
  while (!existsSync(nearestExisting) && nearestExisting !== dirname(nearestExisting)) nearestExisting = dirname(nearestExisting);
  mkdirSync(domainDir, { recursive: true });
  const readme = join(domainDir, "README.md");
  if (!existsSync(readme)) {
    writeFileSync(readme, `# ${domainId} domain\n\n本域由 jspace project domain add 创建，尚未填充内容；请按需补充管理方式/工作流。\n${DOMAIN_PROJECTS_SECTION}`, "utf-8");
    created.push(readme);
  }
  const meta = join(domainDir, "domain.json");
  if (!existsSync(meta)) {
    writeFileSync(meta, JSON.stringify({ id: domainId, purpose, summary: purpose, tags }, null, 2) + "\n", "utf-8");
    created.push(meta);
  }
  return { created, nearestExisting };
}

export function rollbackDomainSkeleton(domainDir: string, nearestExisting: string, created: string[]): void {
  for (const p of created) if (existsSync(p)) unlinkSync(p);
  let cur = domainDir;
  while (cur !== nearestExisting) { try { rmdirSync(cur); } catch { break; } cur = dirname(cur); }
}

export function domainAdd(root: string, domainId: string, pathOpt: string | undefined, tagsRaw: string[] | undefined, purposeOpt: string | undefined, dryRun: boolean): CmdResult {
  const run = () => {
    if (!isId(domainId)) fail(`invalid domain id: ${domainId} (lowercase letters, digits, hyphens)`);
    const domainPath = normalizePortablePath(pathOpt || `workspace/${domainId}`), tags = cleanTags(tagsRaw), purpose = (purposeOpt ?? "").trim() || DEFAULT_DOMAIN_PURPOSE;
    if (isAbsolute(domainPath)) fail("--path must be relative inside the workbench");
    if (domainPath.split("/").some((s) => s === "." || s === "..")) fail(`--path must not contain . or ..: ${domainPath}`);
    const domainDir = resolve(resolve(root, domainPath));
    if (!isWithin(domainDir, root) || domainDir === root) fail(`--path must resolve inside workbench: ${domainPath}`);
    if (existsSync(domainDir) && !statSync(domainDir).isDirectory()) fail(`domain path is not a directory: ${domainPath}`);
    const hub = loadHub(root);
    if (hub.domains.some((d) => d.id === domainId)) fail(`duplicate domain id: ${domainId}`);
    if (dryRun) return { lines: [`jspace: ok: would add domain: ${domainId} (${domainPath})`] };

    const { created, nearestExisting } = writeDomainSkeleton(domainDir, domainId, purpose, tags);
    hub.domains.push({ id: domainId, path: domainPath, ...(tags.length ? { tags } : {}) });
    const check = decodeHub(hub);
    if (!check.ok) { rollbackDomainSkeleton(domainDir, nearestExisting, created); rejectErrors(check.issues.map((i) => i.message)); }
    try { writeHubAtomic(root, hub); } catch (e) { rollbackDomainSkeleton(domainDir, nearestExisting, created); throw e; }
    return { lines: [`jspace: ok: added domain: ${domainId} (${domainPath})`] };
  };
  return dryRun ? run() : withWorkbenchMutationLock(root, run);
}

export function domainRemove(root: string, id: string, purge: boolean, dryRun: boolean): CmdResult {
  const exec = (): { result: CmdResult; trash: string[] } => {
    const hub = loadHub(root), index = findIndex(hub.domains, id);
    if (index === null) fail(`no such domain: ${id}`);
    const refs = hub.resources.filter((r) => r.domain === id).map((r) => r.id);
    if (refs.length) fail(`domain ${id} is referenced by resources: ${refs.join(", ")} (remove them first)`);
    const projRefs = hub.projects.filter((p) => p.domain === id).map((p) => p.id);
    if (projRefs.length) fail(`domain ${id} is referenced by projects: ${projRefs.join(", ")} (reassign or remove them first)`);
    const domainPath = hub.domains[index]!.path;
    let purgeTarget: { domainDir: string; realDir: string } | undefined;
    if (purge) {
      if (!domainPath) fail(`domain ${id} has no usable path to purge`);
      const domainDir = resolve(resolve(root, domainPath)), realRoot = realpathSync(root), realDir = confinedWithin(domainDir, root);
      if (!realDir || realDir === realRoot) fail(`refusing to purge directory outside workbench root: ${domainPath}`);
      const affected = hub.domains.filter((o) => {
        if (o.id === id || !o.path) return false;
        const od = resolve(resolve(root, o.path)), or = confinedWithin(od, root);
        return isWithin(od, domainDir) || (or !== null && isWithin(or, realDir));
      }).map((o) => `${o.id} (${o.path})`);
      if (affected.length) fail(`refusing to purge domain ${id} (${domainPath}): overlaps ${affected.join(", ")}`);
      purgeTarget = { domainDir, realDir };
    }
    const suffix = !purge && domainPath ? ` (kept directory ${domainPath})` : "";
    if (dryRun) return { result: { lines: [`jspace: ok: would remove domain: ${id}${suffix}`] }, trash: [] };

    hub.domains.splice(index, 1);
    assertHubValid(hub);
    writeHubAtomic(root, hub);
    const trash: string[] = [];
    if (purgeTarget && existsSync(purgeTarget.domainDir)) {
      const trashPath = join(root, ...PURGE_TRASH_SEGS, `${id}-${Date.now()}-${process.pid}`);
      try { mkdirSync(dirname(trashPath), { recursive: true }); renameSync(purgeTarget.realDir, trashPath); trash.push(trashPath); }
      catch { rmSync(purgeTarget.realDir, { recursive: true, force: true }); }
    }
    return { result: { lines: [`jspace: ok: removed domain: ${id}${suffix}`] }, trash };
  };
  if (dryRun) return exec().result;
  if (purge && existsSync(join(root, ...PURGE_TRASH_SEGS))) {
    const dir = join(root, ...PURGE_TRASH_SEGS), now = Date.now();
    for (const n of readdirSync(dir)) try { if (now - statSync(join(dir, n)).mtimeMs > TRASH_MAX_AGE_MS) rmSync(join(dir, n), { recursive: true, force: true }); } catch { /* skip */ }
  }
  const outcome = withWorkbenchMutationLock(root, exec);
  for (const p of outcome.trash) try { rmSync(p, { recursive: true, force: true }); } catch { /* skip */ }
  return outcome.result;
}
