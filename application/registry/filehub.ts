// application/registry/filehub.ts — filehub init & README contract upgrade use cases.
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PairedWriteError, writeBytesAtomic, writeHubAndLocal } from "../../adapters/fs/workbench-state.ts";
import { isId } from "../../core/contracts/ids.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { isFile } from "../fs.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { freshLocal, loadHub, loadLocal } from "../workspace/state.ts";
import { DEFAULT_DOMAIN_PURPOSE, rollbackDomainSkeleton, writeDomainSkeleton } from "./domain.ts";
import { extractFilehubContractBlock, inspectFilehubContractBlock, replaceFilehubContractBlock } from "./filehub-block.ts";
import { resolveFilehubRoot } from "./filehub-lookup.ts";
import { cleanTags, isWithin } from "./helpers.ts";

export { extractFilehubContractBlock, inspectFilehubContractBlock, replaceFilehubContractBlock, parseFilehubContractVersion, FILEHUB_BLOCK_START, FILEHUB_BLOCK_END, FILEHUB_CONTRACT_VERSION } from "./filehub-block.ts";

export interface FilehubDeps { resolvePath: (p: string) => string; expandTilde: (p: string) => string; filehubReadme: () => string; devRoot: () => string; wbRoot: string; }
export interface FilehubUpgradeDeps { resolvePath: (p: string) => string; expandTilde: (p: string) => string; filehubReadme: () => string; wbRoot: string; }

export function filehubUpgrade(pathArg: string | undefined, deps: FilehubUpgradeDeps, dryRun: boolean): CmdResult {
  const root = pathArg?.trim() ? deps.resolvePath(deps.expandTilde(pathArg)) : resolveFilehubRoot(deps.wbRoot);
  if (!root) fail("no registered filehub found; pass an explicit path or register with: jspace project filehub init <path> --register");
  let st: ReturnType<typeof statSync>;
  try { st = statSync(root); } catch { fail(`filehub root not found: ${root}`); }
  if (!st.isDirectory()) fail(`not a directory: ${root}`);

  const readme = join(root, "README.md"), template = deps.filehubReadme(), block = extractFilehubContractBlock(template);
  if (!block) fail("embedded filehub README missing JSPACE:FILEHUB contract block");

  let rStat: ReturnType<typeof lstatSync> | null = null;
  try { rStat = lstatSync(readme); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") fail(`cannot read filehub README: ${readme}`); }

  let action: "create-readme" | "create-block" | "update-block" | "no-op", next: string;
  if (!rStat) {
    action = "create-readme"; next = template;
  } else {
    if (rStat.isSymbolicLink()) fail(`refusing to write a symlinked README: ${readme} (replace with regular file first)`);
    if (!rStat.isFile()) fail(`not a file: ${readme}`);
    let current: string;
    try { current = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(readme)); }
    catch { fail(`filehub README is not valid UTF-8: ${readme}`); }
    const state = inspectFilehubContractBlock(current);
    if (state.kind === "malformed") fail(`filehub README has a malformed JSPACE:FILEHUB block (${state.reason}): ${readme}`);
    next = replaceFilehubContractBlock(current, block);
    action = next === current ? "no-op" : state.kind === "ok" ? "update-block" : "create-block";
  }
  const resources = join(root, "resources");
  let resourcesStat: ReturnType<typeof lstatSync> | null = null;
  try { resourcesStat = lstatSync(resources); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") fail(`cannot inspect filehub resources path: ${resources}`); }
  if (resourcesStat?.isSymbolicLink()) fail(`refusing to use a symlinked filehub resources path: ${resources}`);
  if (resourcesStat && !resourcesStat.isDirectory()) fail(`filehub resources path exists but is not a directory: ${resources}`);
  const resourcesMissing = resourcesStat === null;

  if (action === "no-op" && !resourcesMissing) return { lines: [`jspace: ok: no-op: filehub V9 structure and README contract are current (${readme})`, "jspace: info: assets untouched (only the README contract block is managed)"] };

  if (action !== "no-op" && rStat) {
    try { accessSync(readme, constants.W_OK); } catch { fail(`filehub README is not writable: ${readme}`); }
    let now: ReturnType<typeof lstatSync>;
    try { now = lstatSync(readme); } catch { fail(`filehub README disappeared while upgrading: ${readme}`); }
    if (now.isSymbolicLink()) fail(`refusing to write a symlinked README: ${readme}`);
    if (now.ino !== rStat.ino || now.size !== rStat.size || now.mtimeMs !== rStat.mtimeMs) fail(`filehub README changed while upgrading (concurrent edit): ${readme}`);
  }
  if (dryRun) return { lines: [`jspace: ok: would ${action}: ${readme} (dry-run, nothing written)`, ...(resourcesMissing ? [`jspace: ok: would create directory: ${resources} (dry-run, nothing written)`] : []), "jspace: info: assets untouched (only the README contract block is managed)"] };
  if (resourcesMissing) mkdirSync(resources);
  if (action !== "no-op") writeBytesAtomic(readme, next, rStat?.mode);
  return { lines: [`jspace: ok: ${action === "no-op" ? "no-op" : action + ": " + readme}`, ...(resourcesMissing ? [`jspace: ok: created directory: ${resources}`] : []), "jspace: info: assets untouched (only the README contract block is managed)"] };
}

function validateFilehubRegistration(wbRoot: string, domainOpt: string | undefined) {
  const hub = loadHub(wbRoot), existing = hub.resources.find((r) => r.type === "filehub");
  if (existing) fail(`filehub already registered: ${existing.id} (remove it first or reuse)`);

  const domain = (domainOpt ?? "files").trim() || "files";
  if (!isId(domain)) fail(`invalid domain id: ${domain}`);
  const domainPath = `workspace/${domain}`, domainExists = hub.domains.some((d) => d.id === domain);
  const domainDir = domainExists ? null : resolve(resolve(wbRoot, domainPath));
  if (domainDir && (!isWithin(domainDir, wbRoot) || domainDir === wbRoot)) fail(`domain path must resolve inside workbench: ${domainPath}`);

  const local = loadLocal(wbRoot) ?? freshLocal(), bindingKey = "filehub-path";
  if (local.bindings[bindingKey] !== undefined) fail(`binding already exists: ${bindingKey}`);
  return { hub, local, domain, domainPath, domainExists, domainDir, bindingKey };
}

function registerFilehubImpl(wbRoot: string, root: string, domainOpt: string | undefined, lines: string[], dryRun: boolean): void {
  const { hub, local, domain, domainPath, domainExists, domainDir, bindingKey } = validateFilehubRegistration(wbRoot, domainOpt);
  if (dryRun) {
    if (!domainExists) lines.push(`jspace: ok: would create domain: ${domain}`);
    lines.push(`jspace: ok: would register filehub resource (type=filehub, primary=${root})`);
    return;
  }

  let created: string[] = [], nearestExisting = join(wbRoot, "workspace");
  if (!domainExists) {
    ({ created, nearestExisting } = writeDomainSkeleton(domainDir!, domain, DEFAULT_DOMAIN_PURPOSE, []));
    hub.domains.push({ id: domain, path: domainPath });
    lines.push(`jspace: ok: created domain: ${domain}`);
  }
  local.bindings[bindingKey] = root;
  hub.resources.push({ id: "filehub", type: "filehub", domain, tags: cleanTags(["assets"]), entrypoints: [{ id: "path", kind: "path", binding: bindingKey, primary: true }], notes: "文件管理中心(资产层本体);归位/整理见 .jspace/skills/asset-ingest" });
  try { writeHubAndLocal(wbRoot, hub, local); }
  catch (e) {
    if (created.length) rollbackDomainSkeleton(resolve(wbRoot, domainPath), nearestExisting, created);
    if (e instanceof PairedWriteError) fail(e.message);
    throw e;
  }
  lines.push(`jspace: ok: registered filehub resource (type=filehub, primary=${root})`);
}

export function filehubInit(rootArg: string, register: boolean, domainOpt: string | undefined, deps: FilehubDeps, dryRun: boolean): CmdResult {
  const root = deps.resolvePath(deps.expandTilde(rootArg));
  if (existsSync(root) && !statSync(root).isDirectory()) fail(`not a directory: ${root}`);
  const resourcesPath = join(root, "resources");
  try {
    if (lstatSync(resourcesPath).isSymbolicLink()) fail(`refusing to use a symlinked filehub resources path: ${resourcesPath}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const lines: string[] = [], reg = () => dryRun ? registerFilehubImpl(deps.wbRoot, root, domainOpt, lines, true) : withWorkbenchMutationLock(deps.wbRoot, () => registerFilehubImpl(deps.wbRoot, root, domainOpt, lines, false));

  if (dryRun) {
    lines.push(`jspace: ok: would initialize filehub at ${root}`);
    if (register) reg();
    else lines.push(`jspace: hint: register later with: jspace project resource add filehub --type filehub --domain <domain> --path ${root}`);
    return { lines };
  }
  if (register) {
    // Validate registration preconditions BEFORE creating directories on disk.
    withWorkbenchMutationLock(deps.wbRoot, () => validateFilehubRegistration(deps.wbRoot, domainOpt));
  }
  mkdirSync(root, { recursive: true });
  for (const d of ["_inbox", "projects", "areas", "archive", "resources"]) mkdirSync(join(root, d), { recursive: true });
  const readme = join(root, "README.md");
  if (!isFile(readme)) { writeBytesAtomic(readme, deps.filehubReadme()); lines.push(`jspace: ok: initialized filehub at ${root}`); }
  else lines.push(`jspace: ok: filehub already initialized at ${root} (skeleton kept, nothing overwritten)`);
  const obs = existsSync(join(root, ".obsidian")) && statSync(join(root, ".obsidian")).isDirectory();
  lines.push(obs ? "jspace: info: existing Obsidian vault detected; structure is vault-compatible" : "jspace: info: not an Obsidian vault yet; open in Obsidian any time");
  if (register) reg();
  else lines.push(`jspace: hint: register later with: jspace project resource add filehub --type filehub --domain <domain> --path ${root}`);
  return { lines };
}
