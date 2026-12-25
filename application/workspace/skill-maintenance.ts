// application/workspace/skill-maintenance.ts — workbench user-skill migration
// (root `skills/<name>` -> canonical `.agents/skills/<name>` + compat symlink)
// and retired/stale harness skill projection cleanup.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  harnessNames,
  perHarnessProjectionMap,
  RETIRED_HARNESS_NAMES,
  RETIRED_HARNESS_SEED_RELS,
  RETIRED_WORKBENCH_PROJECTION_DIRS,
  sharedWorkbenchProjectionDirs,
  workbenchProjectionDirs,
} from "../../adapters/harness/registry.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import type { MaterializedLinkEntry } from "../../core/contracts/materialized.ts";
import { fail } from "../../core/shared/errors.ts";
import { skillRoot } from "../fs.ts";
import { RETIRED_SKILL_NAMES } from "../skills/retired.ts";
import {
  effectiveSkillProjections,
  readMaterializedJournal,
  writeJournalProjectionState,
} from "./journal.ts";
import { proveRetiredEntry } from "./projections.ts";

export interface RootSkillConflict {
  name: string;
  reason: string;
}

export interface MigrateRootSkillsOptions {
  officialSkillNames: readonly string[];
  globalSkillNames?: readonly string[];
  dryRun?: boolean;
}

export interface MigrateRootSkillsResult {
  migrated: string[];
  collapsed: string[];
  alreadyLinked: string[];
  skippedOfficial: string[];
  conflicts: RootSkillConflict[];
  lines: string[];
}

export interface PruneProjectionsOptions {
  officialSkillNames: readonly string[];
  retireHarnesses?: readonly string[];
  ackMissingHarnesses?: boolean;
  dryRun?: boolean;
  backupDir?: string;
  bundleVersion?: string;
}

export interface PruneProjectionsResult {
  removedEntries: string[];
  removedDangling: string[];
  removedDirs: string[];
  disabledDirs: string[];
  cleanedJournalKeys: string[];
  preserved: Array<{ rel: string; reason: string }>;
  notes: string[];
  lines: string[];
  changed: boolean;
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function isWithin(childAbs: string, parentAbs: string): boolean {
  const rel = relative(parentAbs, childAbs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function pointsInsideWorkbenchSubdirs(
  rawTarget: string,
  linkDirAbs: string,
  rootAbs: string,
  subdirs: readonly string[],
): boolean {
  const resolved = resolve(linkDirAbs, rawTarget);
  return subdirs.some((sub) => {
    const base = resolve(rootAbs, sub);
    return isWithin(resolved, base) && resolved !== base;
  });
}

export function isInternalDanglingSymlink(entryAbs: string, rootAbs: string): boolean {
  const lst = lstatOrNull(entryAbs);
  if (!lst || !lst.isSymbolicLink() || existsSync(entryAbs)) return false;
  let target: string;
  try {
    target = readlinkSync(entryAbs);
  } catch {
    return false;
  }
  return pointsInsideWorkbenchSubdirs(target, dirname(entryAbs), rootAbs, [
    `${CONFIG_DIR}/skills`,
    ".agents/skills",
  ]);
}

function topVisibleEntries(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => !n.startsWith(".") && n !== "__pycache__")
    .sort();
}

/** Strict byte-for-byte directory comparison INCLUDING dotfiles, empty subdirs,
 *  and symlink targets. Returns false on any unreadable or special entry so
 *  destructive duplicate collapse can never silently drop hidden/unique files. */
function snapshotDirStrict(base: string): Map<string, string> | null {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): boolean => {
    let entries: string[];
    try { entries = readdirSync(dir).sort(); } catch { return false; }
    for (const name of entries) {
      const abs = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const lst = lstatOrNull(abs);
      if (!lst) return false;
      if (lst.isSymbolicLink()) {
        try { out.set(r, `link:${readlinkSync(abs)}`); } catch { return false; }
      } else if (lst.isDirectory()) {
        out.set(r, "dir");
        if (!walk(abs, r)) return false;
      } else if (lst.isFile()) {
        try {
          const sha = createHash("sha256").update(readFileSync(abs)).digest("hex");
          out.set(r, `file:${sha}`);
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  };
  return walk(base, "") ? out : null;
}

function dirsIdenticalStrict(a: string, b: string): boolean {
  const sa = snapshotDirStrict(a);
  const sb = snapshotDirStrict(b);
  if (!sa || !sb || sa.size !== sb.size) return false;
  for (const [k, v] of sa) {
    if (sb.get(k) !== v) return false;
  }
  return true;
}

function moveDirectory(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw e;
    cpSync(src, dst, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

function createCompatSymlink(linkAbs: string, targetRel: string, targetAbs: string): void {
  mkdirSync(dirname(linkAbs), { recursive: true });
  try {
    symlinkSync(targetRel, linkAbs, "dir");
  } catch {
    if (process.platform === "win32") {
      symlinkSync(resolve(targetAbs), linkAbs, "junction");
      return;
    }
    throw new Error(`failed to create compatibility symlink ${linkAbs} -> ${targetRel}`);
  }
}

export function pruneEmptyParents(dirAbs: string, stopAtRootAbs: string): string[] {
  const removed: string[] = [];
  let cur = resolve(dirAbs);
  const stop = resolve(stopAtRootAbs);
  while (cur !== stop && isWithin(cur, stop)) {
    const lst = lstatOrNull(cur);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) break;
    try {
      if (readdirSync(cur).length > 0) break;
      rmdirSync(cur);
      removed.push(relative(stop, cur).replace(/\\/g, "/"));
    } catch {
      break;
    }
    cur = dirname(cur);
  }
  return removed;
}

function isSafeRemovableProjectionEntry(
  root: string,
  projRel: string,
  name: string,
  officialSet: ReadonlySet<string>,
): { safe: true } | { safe: false; reason: string } {
  const entryAbs = join(root, projRel, name);
  const lst = lstatOrNull(entryAbs);
  if (!lst) return { safe: true };
  if (lst.isSymbolicLink()) {
    let target: string;
    try {
      target = readlinkSync(entryAbs);
    } catch (e) {
      return { safe: false, reason: `unreadable symlink: ${(e as Error).message}` };
    }
    if (pointsInsideWorkbenchSubdirs(target, dirname(entryAbs), root, [`${CONFIG_DIR}/skills`])) {
      return { safe: true };
    }
    return { safe: false, reason: `symlink points outside .jspace/skills (${target})` };
  }
  if (!lst.isDirectory()) {
    return { safe: false, reason: "entry is not a symlink or directory" };
  }
  const entries = topVisibleEntries(entryAbs);
  if (entries.length === 0) return { safe: true };
  if (officialSet.has(name)) {
    const ssot = skillRoot(root, name);
    if (existsSync(ssot) && dirsIdenticalStrict(ssot, entryAbs)) return { safe: true };
  }
  const proof = proveRetiredEntry(entryAbs);
  if (proof.safe) return { safe: true };
  return { safe: false, reason: `contains custom or modified files (${proof.reason})` };
}

function backupEntryIfRequested(root: string, rel: string, backupDir?: string): void {
  if (!backupDir) return;
  const src = join(root, rel);
  const lst = lstatOrNull(src);
  if (!lst || lst.isSymbolicLink()) return;
  const dst = join(backupDir, "before", rel);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

/** Migrate user-authored physical directories under `<root>/skills/<name>` into
 *  canonical `<root>/.agents/skills/<name>`, leaving a relative compatibility
 *  symlink `skills/<name> -> ../.agents/skills/<name>`. Never touches official,
 *  global, or retired skill names, and never overwrites divergent destinations. */
export function migrateRootUserSkills(
  root: string,
  opts: MigrateRootSkillsOptions,
): MigrateRootSkillsResult {
  const dryRun = opts.dryRun === true;
  const migrated: string[] = [];
  const collapsed: string[] = [];
  const alreadyLinked: string[] = [];
  const skippedOfficial: string[] = [];
  const conflicts: RootSkillConflict[] = [];
  const lines: string[] = [];

  const rootSkillsDir = join(root, "skills");
  const rootLst = lstatOrNull(rootSkillsDir);
  if (!rootLst || !rootLst.isDirectory() || rootLst.isSymbolicLink()) {
    return { migrated, collapsed, alreadyLinked, skippedOfficial, conflicts, lines };
  }

  const reserved = new Set([
    ...opts.officialSkillNames,
    ...(opts.globalSkillNames ?? []),
    ...RETIRED_SKILL_NAMES,
  ]);
  const agentsSkillsDir = join(root, ".agents", "skills");

  for (const name of readdirSync(rootSkillsDir).sort()) {
    if (name.startsWith(".")) continue;
    const rootEntry = join(rootSkillsDir, name);
    const lst = lstatOrNull(rootEntry);
    if (!lst) continue;
    const destEntry = join(agentsSkillsDir, name);
    const relTarget = join("..", ".agents", "skills", name);

    if (reserved.has(name)) {
      skippedOfficial.push(name);
      lines.push(`jspace: warning: skipped reserved skill name skills/${name} (official/global/retired skills are not migrated as user skills)`);
      continue;
    }

    if (lst.isSymbolicLink()) {
      const destLst = lstatOrNull(destEntry);
      if (destLst && existsSync(rootEntry) && existsSync(destEntry)) {
        try {
          if (realpathSync(rootEntry) === realpathSync(destEntry)) {
            alreadyLinked.push(name);
            continue;
          }
        } catch {
          /* fall through */
        }
      }
      if (!existsSync(rootEntry)) {
        const hint = isInternalDanglingSymlink(rootEntry, root)
          ? "dangling internal symlink (run 'jspace workspace skills prune' to clean internal links)"
          : "external dangling symlink (left untouched)";
        conflicts.push({ name, reason: hint });
        continue;
      }
      let target = "";
      try { target = readlinkSync(rootEntry); } catch { /* ignore */ }
      conflicts.push({ name, reason: `symlink points to ${target || "unknown target"} (left untouched)` });
      continue;
    }

    if (!lst.isDirectory()) continue;

    const destLst = lstatOrNull(destEntry);
    if (!destLst) {
      if (!dryRun) {
        moveDirectory(rootEntry, destEntry);
        createCompatSymlink(rootEntry, relTarget, destEntry);
      }
      migrated.push(name);
      lines.push(
        dryRun
          ? `jspace: (dry-run) would migrate skills/${name} -> .agents/skills/${name} (leaving symlink skills/${name} -> ${relTarget})`
          : `jspace: ok: migrated skills/${name} -> .agents/skills/${name} (symlink skills/${name} -> ${relTarget})`,
      );
      continue;
    }

    if (!destLst.isSymbolicLink() && destLst.isDirectory() && dirsIdenticalStrict(rootEntry, destEntry)) {
      if (!dryRun) {
        rmSync(rootEntry, { recursive: true, force: true });
        createCompatSymlink(rootEntry, relTarget, destEntry);
      }
      collapsed.push(name);
      lines.push(
        dryRun
          ? `jspace: (dry-run) would replace duplicate skills/${name} with symlink -> ${relTarget}`
          : `jspace: ok: replaced duplicate skills/${name} with symlink -> ${relTarget}`,
      );
      continue;
    }

    conflicts.push({
      name,
      reason: `.agents/skills/${name} already exists with different content (preserved both)`,
    });
    lines.push(`jspace: warning: conflict at skills/${name}: .agents/skills/${name} already exists with different content (preserved both)`);
  }

  return { migrated, collapsed, alreadyLinked, skippedOfficial, conflicts, lines };
}

/** Remove retired harness projections (e.g. `.grok/skills`), optionally retire
 *  per-harness projections for active-catalog harnesses, acknowledge deleted
 *  per-harness projection dirs (when `ackMissingHarnesses` is true), and clean
 *  dangling internal skill symlinks. Never deletes unknown user content. */
export function pruneSkillProjections(
  root: string,
  opts: PruneProjectionsOptions,
): PruneProjectionsResult {
  const dryRun = opts.dryRun === true;
  const officialSet = new Set(opts.officialSkillNames);
  const removedEntries: string[] = [];
  const removedDangling: string[] = [];
  const removedDirs: string[] = [];
  const disabledDirs: string[] = [];
  const cleanedJournalKeys: string[] = [];
  const preserved: Array<{ rel: string; reason: string }> = [];
  const notes: string[] = [];
  const lines: string[] = [];

  let journal: ReturnType<typeof readMaterializedJournal> | null = null;
  try {
    journal = readMaterializedJournal(root);
  } catch {
    journal = null;
  }

  const nextLinks: Record<string, MaterializedLinkEntry> = { ...(journal?.links ?? {}) };
  const nextDisabled = new Set<string>(journal?.disabled_projections ?? []);
  const dropFileRels = new Set<string>();
  let linksChanged = false;
  let disabledChanged = false;

  const dropPrefixFromJournal = (projRel: string): void => {
    const prefix = `${projRel}/`;
    for (const rel of Object.keys(nextLinks)) {
      if (rel.startsWith(prefix)) {
        delete nextLinks[rel];
        cleanedJournalKeys.push(`links:${rel}`);
        linksChanged = true;
      }
    }
    for (const rel of Object.keys(journal?.files ?? {})) {
      if (rel.startsWith(prefix)) {
        dropFileRels.add(rel);
        cleanedJournalKeys.push(`files:${rel}`);
      }
    }
  };

  const sweepProjectionDir = (projRel: string): void => {
    const projAbs = join(root, projRel);
    const projLst = lstatOrNull(projAbs);
    if (!projLst || projLst.isSymbolicLink() || !projLst.isDirectory()) return;
    for (const name of readdirSync(projAbs).sort()) {
      const rel = `${projRel}/${name}`;
      const safety = isSafeRemovableProjectionEntry(root, projRel, name, officialSet);
      if (!safety.safe) {
        preserved.push({ rel, reason: safety.reason });
        lines.push(`jspace: warning: preserved ${rel} (${safety.reason})`);
        continue;
      }
      if (!dryRun) {
        backupEntryIfRequested(root, rel, opts.backupDir);
        rmSync(join(root, rel), { recursive: true, force: true });
      }
      removedEntries.push(rel);
      lines.push(
        dryRun
          ? `jspace: (dry-run) would remove retired projection ${rel}`
          : `jspace: ok: removed retired projection ${rel}`,
      );
    }
    if (!dryRun) {
      removedDirs.push(...pruneEmptyParents(projAbs, root));
    } else if (readdirSync(projAbs).every((n) => removedEntries.includes(`${projRel}/${n}`))) {
      removedDirs.push(projRel);
    }
  };

  // Class 1: retired harness projections (e.g. .grok/skills) and absent retired seed keys.
  for (const projRel of RETIRED_WORKBENCH_PROJECTION_DIRS) {
    sweepProjectionDir(projRel);
    dropPrefixFromJournal(projRel);
  }
  for (const seedRel of RETIRED_HARNESS_SEED_RELS) {
    if (!lstatOrNull(join(root, seedRel)) && journal?.files[seedRel] !== undefined) {
      dropFileRels.add(seedRel);
      cleanedJournalKeys.push(`files:${seedRel}`);
    }
  }
  // Clean empty retired parent dirs (e.g. .grok/hooks, .grok) when no seed file remains.
  if (!dryRun) {
    for (const seedRel of RETIRED_HARNESS_SEED_RELS) {
      if (!lstatOrNull(join(root, seedRel))) {
        const parent = join(root, dirname(seedRel));
        if (lstatOrNull(parent)) removedDirs.push(...pruneEmptyParents(parent, root));
      }
    }
  }

  // Class 2: explicit `--harness <name>` retirement + optional acknowledgement of deleted dirs.
  const harnessMap = perHarnessProjectionMap();
  const knownActiveHarnesses = new Set<string>(harnessNames());
  const retiredNames = new Set<string>(RETIRED_HARNESS_NAMES);
  const sharedSet = new Set(sharedWorkbenchProjectionDirs());
  const explicitlyRetiredDirs = new Set<string>();

  for (const rawHarness of opts.retireHarnesses ?? []) {
    const h = rawHarness.trim();
    if (!h) continue;
    if (retiredNames.has(h)) {
      notes.push(`harness "${h}" is already retired; cleaned any leftover projection entries`);
      continue;
    }
    if (!knownActiveHarnesses.has(h)) {
      fail(`unsupported harness "${h}" for projection prune (supported: ${[...knownActiveHarnesses, ...retiredNames].sort().join(", ")})`);
    }
    const dirs = harnessMap[h];
    if (!dirs || dirs.length === 0) {
      notes.push(`harness "${h}" uses shared .agents/skills and has no dedicated workbench projection directory to prune`);
      continue;
    }
    for (const dir of dirs) {
      if (sharedSet.has(dir)) continue;
      explicitlyRetiredDirs.add(dir);
      sweepProjectionDir(dir);
      dropPrefixFromJournal(dir);
      if (!nextDisabled.has(dir)) {
        nextDisabled.add(dir);
        disabledDirs.push(dir);
        disabledChanged = true;
      }
    }
  }

  if (opts.ackMissingHarnesses) {
    for (const dirs of Object.values(harnessMap)) {
      for (const dir of dirs) {
        if (sharedSet.has(dir) || nextDisabled.has(dir) || explicitlyRetiredDirs.has(dir)) continue;
        if (lstatOrNull(join(root, dir))) continue;
        const prefix = `${dir}/`;
        const hadJournalRef =
          Object.keys(journal?.links ?? {}).some((r) => r.startsWith(prefix)) ||
          Object.keys(journal?.files ?? {}).some((r) => r.startsWith(prefix));
        if (!hadJournalRef) continue;
        dropPrefixFromJournal(dir);
        nextDisabled.add(dir);
        disabledDirs.push(dir);
        disabledChanged = true;
        lines.push(
          dryRun
            ? `jspace: (dry-run) would acknowledge removed projection dir ${dir} (disabling future rebuild)`
            : `jspace: ok: acknowledged removed projection dir ${dir} (disabled future rebuild)`,
        );
      }
    }
  }

  // Class 2b: unrecorded retired official skill SSOT dirs under `.jspace/skills/<name>`.
  const willRemoveSsotAbs = new Set<string>();
  for (const name of RETIRED_SKILL_NAMES) {
    if (officialSet.has(name)) continue;
    const rel = `${CONFIG_DIR}/skills/${name}`;
    const abs = join(root, rel);
    if (!lstatOrNull(abs)) continue;
    if (Object.keys(journal?.files ?? {}).some((r) => r === rel || r.startsWith(`${rel}/`))) continue;
    const proof = proveRetiredEntry(abs);
    if (!proof.safe) {
      const reason = `contains custom or modified files (${proof.reason})`;
      preserved.push({ rel, reason });
      lines.push(`jspace: warning: preserved ${rel} (${reason})`);
      continue;
    }
    willRemoveSsotAbs.add(resolve(abs));
    if (!dryRun) {
      backupEntryIfRequested(root, rel, opts.backupDir);
      rmSync(abs, { recursive: true, force: true });
      removedDirs.push(...pruneEmptyParents(dirname(abs), root));
    }
    removedEntries.push(rel);
    lines.push(
      dryRun
        ? `jspace: (dry-run) would remove retired official skill ${rel}`
        : `jspace: ok: removed retired official skill ${rel}`,
    );
  }

  // Class 3: dangling internal skill symlinks in root skills/, .agents/skills/, and active projections.
  const activeProjDirs = workbenchProjectionDirs().filter(
    (dir) => sharedSet.has(dir) || !nextDisabled.has(dir),
  );
  const danglingScanDirs = ["skills", ...activeProjDirs];
  for (const dirRel of danglingScanDirs) {
    const dirAbs = join(root, dirRel);
    const dirLst = lstatOrNull(dirAbs);
    if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) continue;
    const isActiveOfficialProj = activeProjDirs.includes(dirRel);
    for (const name of readdirSync(dirAbs).sort()) {
      const rel = `${dirRel}/${name}`;
      const entryAbs = join(dirAbs, name);
      const lst = lstatOrNull(entryAbs);
      if (!lst || !lst.isSymbolicLink()) continue;
      let pointsToWillRemove = false;
      if (dryRun && willRemoveSsotAbs.size > 0) {
        try {
          const resolvedTarget = resolve(dirname(entryAbs), readlinkSync(entryAbs));
          pointsToWillRemove = [...willRemoveSsotAbs].some(
            (base) => resolvedTarget === base || isWithin(resolvedTarget, base),
          );
        } catch {
          pointsToWillRemove = false;
        }
      }
      if (existsSync(entryAbs) && !pointsToWillRemove) continue;
      // Active projection dir + live official SSOT: leave for projection relink.
      if (isActiveOfficialProj && officialSet.has(name) && existsSync(skillRoot(root, name))) {
        continue;
      }
      if (pointsToWillRemove || isInternalDanglingSymlink(entryAbs, root)) {
        // Windows junctions / directory symlinks throw EFAULT on `rmSync` without `recursive: true`.
        if (!dryRun) {
          if (opts.backupDir) {
            try {
              const target = readlinkSync(entryAbs);
              const bak = join(opts.backupDir, "before", rel);
              mkdirSync(dirname(bak), { recursive: true });
              symlinkSync(target, bak);
            } catch {
              /* best-effort symlink backup */
            }
          }
          rmSync(entryAbs, { recursive: true, force: true });
        }
        removedDangling.push(rel);
        if (nextLinks[rel] !== undefined) {
          delete nextLinks[rel];
          cleanedJournalKeys.push(`links:${rel}`);
          linksChanged = true;
        }
        lines.push(
          dryRun
            ? `jspace: (dry-run) would remove dangling internal skill link ${rel}`
            : `jspace: ok: removed dangling internal skill link ${rel}`,
        );
      } else {
        let target = "";
        try { target = readlinkSync(entryAbs); } catch { /* ignore */ }
        preserved.push({ rel, reason: `external dangling symlink -> ${target || "unknown"}` });
        lines.push(`jspace: warning: preserved external dangling symlink ${rel} -> ${target || "unknown"}`);
      }
    }
    if (!dryRun && dirRel === "skills") {
      removedDirs.push(...pruneEmptyParents(dirAbs, root));
    }
  }

  for (const dir of disabledDirs) {
    lines.push(
      dryRun
        ? `jspace: (dry-run) would mark projection ${dir} as disabled in materialized.json`
        : `jspace: ok: marked projection ${dir} as disabled in materialized.json`,
    );
  }
  for (const note of notes) lines.push(`jspace: info: ${note}`);

  const changed =
    removedEntries.length > 0 ||
    removedDangling.length > 0 ||
    removedDirs.length > 0 ||
    disabledDirs.length > 0 ||
    cleanedJournalKeys.length > 0;

  if (!dryRun && journal !== null && (linksChanged || disabledChanged || dropFileRels.size > 0)) {
    writeJournalProjectionState(
      root,
      opts.bundleVersion ?? journal.asset_version,
      nextLinks,
      [...nextDisabled],
      dropFileRels,
    );
  }

  return {
    removedEntries,
    removedDangling,
    removedDirs: [...new Set(removedDirs)],
    disabledDirs,
    cleanedJournalKeys,
    preserved,
    notes,
    lines,
    changed,
  };
}

/** Re-enable previously disabled workbench skill projection dirs for `harness`
 *  when the user opts back in via `jspace workspace harness init|wire`. */
export function reEnableHarnessProjections(
  root: string,
  harness: string,
  bundleVersion: string,
): { reEnabled: string[]; changed: boolean } {
  const dirs = perHarnessProjectionMap()[harness] ?? [];
  if (dirs.length === 0) return { reEnabled: [], changed: false };
  let journal: ReturnType<typeof readMaterializedJournal> | null = null;
  try {
    journal = readMaterializedJournal(root);
  } catch {
    return { reEnabled: [], changed: false };
  }
  if (!journal?.disabled_projections?.length) return { reEnabled: [], changed: false };
  const dirSet = new Set(dirs);
  const reEnabled = journal.disabled_projections.filter((d) => dirSet.has(d));
  if (reEnabled.length === 0) return { reEnabled: [], changed: false };
  const remaining = journal.disabled_projections.filter((d) => !dirSet.has(d));
  writeJournalProjectionState(root, bundleVersion, journal.links, remaining);
  return { reEnabled, changed: true };
}

export { effectiveSkillProjections };
