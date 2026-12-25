// application/workspace/projections.ts — thin-link skill projection engine (.jspace/skills SSOT).
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import type { MaterializedLinkEntry } from "../../core/contracts/materialized.ts";
import { diffDirs } from "../diagnostics/checks/shared.ts";
import { skillRoot } from "../fs.ts";
import { retiredSet } from "../skills/retired.ts";

export type ProjectionLinkMode = "link" | "junction" | "copy";
export interface LinkOp { rel: string; action: "create" | "relink" | "collapse" | "replace-remnant" | "converge" | "no-op"; target: string; mode?: ProjectionLinkMode; detail?: string; }
export interface ProjectionApplyResult { links: Record<string, MaterializedLinkEntry>; lines: string[]; preserved: string[]; backedUpRels: string[]; }
export interface RetiredUserSkillPreservation { name: string; reason: string; }
export interface RetiredUserSkillCleanup { removed: string[]; preserved: RetiredUserSkillPreservation[]; }
export interface ProjectionPlanOptions { skillNames: string[]; projectionDirs: readonly string[]; sweepResidue?: boolean; acceptConflicts?: boolean; backupDir?: string; plannedSkillNames?: ReadonlySet<string>; }
export type MisplacedEntryClass = "absent" | "link-local" | "link-foreign" | "link-dangling" | "link-other" | "copy-official" | "user-owned";
export interface MisplacedCleanup { removed: Array<{ name: string; class: MisplacedEntryClass }>; preserved: Array<{ name: string; class: MisplacedEntryClass }>; skipped: Array<{ name: string; class: MisplacedEntryClass }>; }

const RETIRED_HASHES: Readonly<Record<string, Set<string>>> = {
  "SKILL.md": new Set([
    "25a6a9f5c6b181a9fce29fa650fa0a97d645b23628b93f1cfc4c74764c0d249b", "2b7feacf23e3eb00fcfd13536cbe0f5ccf8921d123bfe19eb2af493ff3a15ee3",
    "3dab0b3b1c9d128703197c27e368bf9ce1da96b09d0df8fadd32f0032816d906", "64bad4ee31165369f9e688c777c1fb24f8ade112d4f2e9b57c82288230d317f9",
    "7cb3b504cb02f9c33d32a75a228a7e627ed09f8f7bdfa2501a0036ecffdd490e", "803f46b4c59c0184db1c91bea093d05c23aa5e8cd82df60659789cb1fd5c093d",
    "8455ea7ef302b5ffb86720f57d786c3f27a0bb15a22b777be98a97d1179f8016", "884e35352143dda38e012bb3c97283fb8d0807e2688528c022b396667003c1b6",
    "9ac8c36789c78cce7d07c16007c9cb1d15467987ef088f43661bf2aaae923c2a", "a1bd22ac85a5803e3588277062b5b0371f4777a4f441e91704137e7a1b0b21b1",
    "db873a31c8ae998746016e80e421701b3660a01dd2aeac9c952963eb67a0d834", "dbc27883519875dca658fd01480f719a6bf35331853161df89ac6f4d76ebdc40",
    "e35682a1291d96c9a915b0de408af5703f7a17c807f228f0f304e830730c2eda", "f418b78e30d40d420115678f6572d4f1659101e85883b4591dc78bb6bd1cbc7f",
    "fc338f3cd6ca53e0e426f424cd915696bc7d6f0e465034b0e0f6fc769e97407e",
  ]),
  "agents/openai.yaml": new Set(["d6fb2598ad72ff41a22e59ebe0f2ccc644791a816065176b3115bc0e2ee9e371"]),
  "references/example-bootstrap.md": new Set(["a7e9b0b0644d1fb17402c4b0b570f7daecd1b877e77552732ca9f64ff4d9e9df"]),
  "references/gbrain.md": new Set([
    "0d7053ffac87d4fd0e778cf40e9a2d66295dd00d557f55d828b39b05a99b30f1", "12905472c118603ca95920a18be21d6f8b51d5d1dd26c721ff19560b99ef3682",
    "2161ed8c3e9aa4fa44ead2e6d486cc6c110b9fe8fe4e1d26dbf0c9b5c1a22aa5", "2a101c539486add4d5e0ccde14347dbab76c95526d7f413f43bbadeb888b0c33",
    "380961bf70832dd0a8b4a5887e0da1fb647d564289afbd0cae05216abf3825ee", "64c63a1c12857e63e801dc2209c95b55b1a0602f57ac01549b9dc25c7d5789bc",
    "b067f3ab1e7c0b226868c2f65dd71f8a4a6d39fc1e7edf4418ca52f835cedf53", "ea0a756ec9ddf15341ff7251f9ace5c75aca64824f73a6214fe3c0605c2621a7",
  ]),
  "references/harnesses.md": new Set([
    "1ac7c176856fad40d4d858764004db7e8b2cad226f8a1dcbeb9355cf98ba4090", "35318bcbbae465a15f90b2280e150d693eb348a772e0f5a4474830952a569a4c",
    "5a8f4db5b5752681e309d27bf4679318cbad1a4f9829c24a2e26d767ec9eb3a9", "aeea3c2d77c8d204b0387ee37639c8b2f51139aa09b139df7c8e3d85ba16ec00",
    "b89338fcee6f56a46d4c116e27ce35cbb29d2b3f01e0fcdc048324845f2ed4e3", "e46b558f580d7dd88925828bb407c28e009b51235ab4880b90ef089ff126826c",
  ]),
  "references/headless-ops.md": new Set([
    "0d5e11027d00cca5d99e8e1538e58009243a898869b9d231b7406aec6dc0b6c1", "1fea930d72945e1609d2503667916877f20d9d4af9bbcf1c7a4acbeefc69b0f4",
    "a1aef844240e2ac0b07db93321e87026b0a9b59dd4db2e2ea8216ca1eedaaf58", "fa35f62bd7ba87bc4e9d29bec1af97567b2666523475982e90df5db84bb97c10",
  ]),
  "references/registry.md": new Set([
    "0b17b5292fc18d3bd2af43b9c76461c96a18fa344190ce86c9690b77a1ccdc91", "38c80a3dfed5b126481c9d6c2c99cd5cfd5ca49e262eb9cad049a2c2bc10eba2",
    "479c66d177329a574e564816697d13c47aee3ad811cef6eecdd3daa2f024139c", "8faf898a877d44440057bf128baa2fe9063b24229567648ae52cd57b41c347c0",
    "9d584e75c1db7890a6a9dc87d0bd8e51e39ba013d3c33e7be6a3dd6371c9cd42", "f652e7e6aec82c5bba7ca4ac2006a68a8f471735bcfd3bb4224c74f21545de1d",
    "fbab4b4399317e43f7bba1fad8f15b6e85be0b1b6eea2aa3d558868f94ee8283",
  ]),
};

type Proof = { safe: true } | { safe: false; reason: string };

function proveRetiredDir(dir: string): Proof {
  const visit = (absDir: string): Proof => {
    let entries;
    try { entries = readdirSync(absDir, { withFileTypes: true }); }
    catch (e) { return { safe: false, reason: `directory unreadable: ${(e as Error).message}` }; }
    for (const e of entries) {
      const abs = join(absDir, e.name), rel = relative(dir, abs).replace(/\\/g, "/");
      if (e.isSymbolicLink()) return { safe: false, reason: `unverified symlink: ${rel}` };
      if (e.isDirectory()) { const r = visit(abs); if (!r.safe) return r; continue; }
      if (!e.isFile()) return { safe: false, reason: `unsupported object: ${rel}` };
      const allowed = RETIRED_HASHES[rel];
      if (!allowed) return { safe: false, reason: `never shipped by retired official skill: ${rel}` };
      try { if (!allowed.has(createHash("sha256").update(readFileSync(abs)).digest("hex"))) return { safe: false, reason: `modified historical file: ${rel}` }; }
      catch (err) { return { safe: false, reason: `unreadable file ${rel}: ${(err as Error).message}` }; }
    }
    return { safe: true };
  };
  return visit(dir);
}

export function proveRetiredEntry(entryAbs: string): Proof {
  let lst;
  try { lst = lstatSync(entryAbs); } catch (e) { return { safe: false, reason: `entry unreadable: ${(e as Error).message}` }; }
  if (lst.isSymbolicLink()) {
    let target: string, real: string, tst;
    try { target = readlinkSync(entryAbs); } catch (e) { return { safe: false, reason: `symlink target unreadable: ${(e as Error).message}` }; }
    try { real = realpathSync(entryAbs); } catch { return { safe: false, reason: `symlink target missing: ${target}` }; }
    try { tst = statSync(real); } catch (e) { return { safe: false, reason: `symlink target unreadable: ${target}: ${(e as Error).message}` }; }
    if (!tst.isDirectory()) return { safe: false, reason: `symlink target not a directory: ${target}` };
    const p = proveRetiredDir(real);
    return p.safe ? p : { safe: false, reason: `symlink target is not a proven historical official copy (${target}): ${p.reason}` };
  }
  return lst.isDirectory() ? proveRetiredDir(entryAbs) : { safe: false, reason: "entry is not a directory" };
}

export function manifestSkillNames(manifest: DistributionManifestV1): string[] {
  const names = new Set<string>();
  for (const f of manifest.files) if (f.path.startsWith("skills/")) names.add(f.path.slice("skills/".length).split("/")[0]!);
  return [...names].sort();
}

function classifyEntry(entryAbs: string, ssotDir: string): LinkOp["action"] {
  let lst;
  try { lst = lstatSync(entryAbs); } catch { return "create"; }
  if (lst.isSymbolicLink()) {
    try { return realpathSync(entryAbs) === realpathSync(ssotDir) ? "no-op" : "relink"; } catch { return "relink"; }
  }
  if (lst.isFile()) return "replace-remnant";
  const entries = readdirSync(entryAbs).filter((n) => !n.startsWith(".") && n !== "__pycache__");
  if (entries.length === 0) return "collapse";
  const ssotNames = new Set(readdirSync(ssotDir));
  const unmanaged = entries.some((n) => !ssotNames.has(n));
  return !unmanaged && diffDirs(ssotDir, entryAbs).length === 0 ? "collapse" : "converge";
}

function createSymlink(entryAbs: string, linkText: string, targetAbs: string): ProjectionLinkMode {
  mkdirSync(dirname(entryAbs), { recursive: true });
  try { symlinkSync(linkText, entryAbs, "dir"); return "link"; } catch {
    if (process.platform === "win32") {
      try { symlinkSync(resolve(targetAbs), entryAbs, "junction"); return "junction"; } catch { /* fallback copy */ }
    }
  }
  cpSync(targetAbs, entryAbs, { recursive: true });
  return "copy";
}

export function planProjectionLinks(root: string, opts: ProjectionPlanOptions): LinkOp[] {
  const ops: LinkOp[] = [];
  for (const proj of opts.projectionDirs) {
    const projRoot = join(root, proj);
    for (const name of opts.skillNames) {
      const ssot = skillRoot(root, name);
      if (!existsSync(ssot) && !opts.plannedSkillNames?.has(name)) continue;
      const rel = `${proj}/${name}`, action = existsSync(ssot) ? classifyEntry(join(root, rel), ssot) : "create";
      ops.push({ rel, action, target: relative(projRoot, ssot), ...(action === "converge" ? { detail: "content differs from SSOT (preserved unless --accept-conflicts)" } : {}) });
    }
  }
  return ops;
}

export function applyProjectionLinks(root: string, opts: ProjectionPlanOptions): ProjectionApplyResult {
  const links: Record<string, MaterializedLinkEntry> = {}, lines: string[] = [], preserved: string[] = [], backedUpRels: string[] = [];
  const ops = planProjectionLinks(root, opts);
  for (const proj of opts.projectionDirs) {
    const projRoot = join(root, proj);
    if (!existsSync(projRoot)) mkdirSync(projRoot, { recursive: true });
    for (const op of ops.filter((o) => o.rel.startsWith(`${proj}/`))) {
      const entryAbs = join(root, op.rel);
      if (op.action === "no-op") { links[op.rel] = { target: op.target, mode: "link" }; continue; }
      if (op.action === "converge" && !opts.acceptConflicts) {
        preserved.push(op.rel);
        lines.push(`jspace: warning: preserved divergent user directory ${op.rel} (use --accept-conflicts to replace with dir link)`);
        continue;
      }
      if (opts.backupDir && existsSync(entryAbs)) {
        const bak = join(opts.backupDir, "before", op.rel);
        mkdirSync(dirname(bak), { recursive: true });
        cpSync(entryAbs, bak, { recursive: true, verbatimSymlinks: true });
        backedUpRels.push(op.rel);
      }
      rmSync(entryAbs, { recursive: true, force: true });
      const mode = createSymlink(entryAbs, op.target, resolve(projRoot, op.target));
      links[op.rel] = { target: op.target, mode };
      if (op.action === "converge") lines.push(`jspace: info: ${op.rel} replaced a divergent copy with a ${mode === "copy" ? "COPY" : "dir link"} to SSOT`);
      else if (mode === "copy") lines.push(`jspace: info: ${op.rel} materialized as COPY (symlink unavailable); snapshot only`);
    }
    if (opts.sweepResidue !== false) {
      const managedSet = new Set(opts.skillNames), retired = retiredSet(opts.skillNames);
      for (const name of readdirSync(projRoot)) {
        if (managedSet.has(name)) continue;
        const p = join(projRoot, name);
        let lst;
        try { lst = lstatSync(p); } catch { continue; }
        if (retired.has(name)) {
          if (opts.backupDir) {
            const rel = `${proj}/${name}`;
            const bak = join(opts.backupDir, "before", rel);
            mkdirSync(dirname(bak), { recursive: true });
            cpSync(p, bak, { recursive: true, verbatimSymlinks: true });
            backedUpRels.push(rel);
          }
          rmSync(p, { recursive: true, force: true });
          lines.push(`jspace: info: removed retired official skill ${proj}/${name}`);
        } else if (!lst.isSymbolicLink() && lst.isDirectory() && readdirSync(p).length === 0) rmSync(p, { recursive: true });
      }
    }
  }
  return { links, lines, preserved, backedUpRels };
}

export function ensureUserSkillLink(entryAbs: string, ssotDirAbs: string): { mode: ProjectionLinkMode; changed: boolean; divergent: boolean } {
  const action = classifyEntry(entryAbs, ssotDirAbs);
  if (action === "no-op") return { mode: "link", changed: false, divergent: false };
  rmSync(entryAbs, { recursive: true, force: true });
  return { mode: createSymlink(entryAbs, ssotDirAbs, ssotDirAbs), changed: true, divergent: action === "converge" };
}

export function removeRetiredUserSkills(userRoot: string, officialNow: readonly string[], dryRun = false): RetiredUserSkillCleanup {
  const retired = retiredSet(officialNow);
  if (!retired.size) return { removed: [], preserved: [] };
  let names: string[];
  try { names = readdirSync(userRoot); } catch { return { removed: [], preserved: [] }; }
  const removed: string[] = [], preserved: RetiredUserSkillPreservation[] = [];
  for (const name of names) {
    if (!retired.has(name)) continue;
    const proof = proveRetiredEntry(join(userRoot, name));
    if (!proof.safe) { preserved.push({ name, reason: proof.reason }); continue; }
    if (!dryRun) rmSync(join(userRoot, name), { recursive: true, force: true });
    removed.push(name);
  }
  return { removed: removed.sort(), preserved: preserved.sort((a, b) => a.name.localeCompare(b.name)) };
}

export const classifyUserSkillLink = (entryAbs: string, ssotDirAbs: string): LinkOp["action"] => classifyEntry(entryAbs, ssotDirAbs);

export function classifyMisplacedEntry(
  entryAbs: string, ownSsotAbs: string | null, isOfficialCopy: (entryAbs: string, name: string) => boolean, name: string,
): MisplacedEntryClass {
  let lst;
  try { lst = lstatSync(entryAbs); } catch { return "absent"; }
  if (lst.isSymbolicLink()) {
    let real: string;
    try { real = realpathSync(entryAbs); } catch { return "link-dangling"; }
    if (ownSsotAbs) try { if (real === realpathSync(ownSsotAbs)) return "link-local"; } catch { /* fall through */ }
    const parts = real.split(/[\\/]/), n = parts.length;
    return n >= 3 && parts[n - 3] === ".jspace" && parts[n - 2] === "skills" && parts[n - 1] === name ? "link-foreign" : "link-other";
  }
  if (!lst.isDirectory()) return "user-owned";
  return isOfficialCopy(entryAbs, name) ? "copy-official" : "user-owned";
}

export function removeMisplacedUserSkills(
  userRoot: string, names: readonly string[], classify: (name: string) => MisplacedEntryClass, dryRun = false,
): MisplacedCleanup {
  const out: MisplacedCleanup = { removed: [], preserved: [], skipped: [] };
  for (const name of names) {
    const cls = classify(name);
    if (cls === "link-local" || cls === "link-foreign" || cls === "copy-official") {
      if (!dryRun) rmSync(join(userRoot, name), { recursive: true, force: true });
      out.removed.push({ name, class: cls });
    } else if (cls === "user-owned") out.preserved.push({ name, class: cls });
    else if (cls !== "absent") out.skipped.push({ name, class: cls });
  }
  return out;
}
