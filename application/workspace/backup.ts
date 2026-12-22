// application/workspace/backup.ts — machine-independent workbench export,
// integrity verification, and clean-environment disaster recovery restore
// (`jspace workspace export | verify-backup | restore`).
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { RETIRED_WORKBENCH_PROJECTION_DIRS } from "../../adapters/harness/registry.ts";
import { readWorkbenchState, writeBytesAtomic, writeLocalAtomic } from "../../adapters/fs/workbench-state.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { CONFIG_DIR, LOCAL_FILE } from "../../core/contracts/files.ts";
import { portabilityIssues } from "../../core/contracts/paths.ts";
import { primaryPathForResourceType, resolveEffectiveRegistry } from "../../core/registry/effective.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { isRestrictedDir, isRestrictedPath } from "../filehub/path-policy.ts";
import { applyProjectionLinks, manifestSkillNames } from "./projections.ts";
import { writeActualMaterializedJournal } from "./journal.ts";
import { skillProjections } from "./manifest.ts";
import { freshLocal, loadHub } from "./state.ts";

export interface ExportManifestEntry {
  rel: string;
  sha256: string;
  bytes: number;
}

export interface ExportManifestV1 {
  schema_version: 1;
  exported_at: string;
  bundle_version: string;
  filehub_included: boolean;
  filehub_binding_key: string | null;
  memory_status: "included" | "external_not_included";
  rpo_note: string;
  sensitive_entries_skipped?: number;
  files: ExportManifestEntry[];
}

export const EXPORT_MANIFEST_FILE = "export-manifest.json";

const EXCLUDED_TOP_DIRS = new Set([".git", "node_modules"]);
const EXCLUDED_WB_RELS = new Set([
  LOCAL_FILE,
  `${CONFIG_DIR}/state/locks`,
  `${CONFIG_DIR}/state/upgrades`,
  `${CONFIG_DIR}/state/materialized.json`,
  `${CONFIG_DIR}/state/briefing.json`,
]);

function isWithin(childAbs: string, parentAbs: string): boolean {
  const rel = relative(parentAbs, childAbs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function sha256AndBytes(absPath: string): { sha256: string; bytes: number } {
  const h = createHash("sha256");
  const fd = openSync(absPath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  try {
    for (;;) {
      const n = readSyncChunk(fd, buf);
      if (n <= 0) break;
      h.update(n === buf.length ? buf : buf.subarray(0, n));
      total += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: h.digest("hex"), bytes: total };
}

function readSyncChunk(fd: number, buf: Buffer): number {
  return readSync(fd, buf, 0, buf.length, null);
}

function resolveFilehubRootLocal(root: string): string | null {
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok") return null;
  const local = reads.local.status === "ok" ? reads.local.value : null;
  const effective = resolveEffectiveRegistry(reads.hub.value, local, { pathExists: existsSync });
  return primaryPathForResourceType(effective, "filehub");
}

function copyBinaryAtomic(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = join(dirname(dst), `.${basename(dst)}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`);
  try {
    copyFileSync(src, tmp);
    renameSync(tmp, dst);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function assertDirEmptyOrMissing(dirAbs: string, label: string): void {
  if (!existsSync(dirAbs)) return;
  const lst = lstatSync(dirAbs);
  if (!lst.isDirectory()) fail(`${label} exists and is not a directory: ${dirAbs}`);
  if (readdirSync(dirAbs).length > 0) fail(`${label} already exists and is not empty: ${dirAbs}`);
}

interface CollectOptions {
  rootAbs: string;
  section: "workbench" | "filehub" | "gbrain";
  skipSubtreeAbs?: string | null;
  projectionPrefixes?: readonly string[];
}

function collectPortableFiles(opts: CollectOptions) {
  const rootReal = realpathSync(opts.rootAbs);
  const skipReal = opts.skipSubtreeAbs && existsSync(opts.skipSubtreeAbs) ? realpathSync(opts.skipSubtreeAbs) : null;
  const files: Array<{ srcAbs: string; rel: string }> = [];
  let sensitiveSkipped = 0;

  const portableRel = (root: string, abs: string) => relative(root, abs).replace(/\\/g, "/");
  const excluded = (rel: string) => EXCLUDED_TOP_DIRS.has(rel.split("/")[0]!) ||
    (opts.section === "workbench" && [...EXCLUDED_WB_RELS].some((path) => rel === path || rel.startsWith(`${path}/`)));
  const sensitive = (rel: string, isDir: boolean) => {
    if (!(isDir ? isRestrictedDir(rel) : isRestrictedPath(rel))) return false;
    sensitiveSkipped++;
    return true;
  };

  const walk = (dirAbs: string, dirReal: string, ancestors: ReadonlySet<string>): void => {
    for (const name of readdirSync(dirReal).sort()) {
      if (name === ".DS_Store" || name === "__pycache__") continue;
      const abs = join(dirAbs, name);
      const srcAbs = join(dirReal, name);
      const relWithin = portableRel(opts.rootAbs, abs);
      const srcRel = portableRel(rootReal, srcAbs);
      if (excluded(relWithin) || excluded(srcRel)) continue;

      const lst = lstatSync(srcAbs);
      if (sensitive(relWithin, lst.isDirectory()) || (srcRel !== relWithin && sensitive(srcRel, lst.isDirectory()))) continue;
      if (skipReal && isWithin(srcAbs, skipReal)) continue;

      let targetReal = srcAbs;
      let stat = lst;
      if (lst.isSymbolicLink()) {
        if (opts.section === "workbench") {
          if (opts.projectionPrefixes?.some((p) => relWithin.startsWith(`${p}/`))) {
            // Thin-link skill projections are rebuilt on restore.
            continue;
          }
          if (RETIRED_WORKBENCH_PROJECTION_DIRS.some((p) => relWithin.startsWith(`${p}/`))) {
            // Retired harness projections are never exported.
            continue;
          }
          const rootSkillMatch = /^skills\/([^/]+)$/.exec(relWithin);
          if (rootSkillMatch) {
            try {
              const targetRealCheck = realpathSync(srcAbs);
              const canonical = join(rootReal, ".agents", "skills", rootSkillMatch[1]!);
              if (existsSync(canonical) && targetRealCheck === realpathSync(canonical)) {
                // Compatibility symlink pointing to canonical `.agents/skills/<name>`;
                // canonical files are exported once and symlink is recreated on restore.
                continue;
              }
            } catch {
              /* dangling symlink falls through to loud error below */
            }
          }
        }
        try {
          targetReal = realpathSync(srcAbs);
        } catch {
          fail(`cannot export dangling symlink at ${opts.section}/${relWithin}`);
        }
        if (skipReal && isWithin(targetReal, skipReal)) continue;
        if (!isWithin(targetReal, rootReal)) fail(`cannot export symlink escaping ${opts.section}: ${relWithin}`);
        const targetRel = portableRel(rootReal, targetReal);
        if (excluded(targetRel)) continue;
        stat = lstatSync(targetReal);
        if (sensitive(targetRel, stat.isDirectory())) continue;
      }
      if (stat.isDirectory()) {
        if (ancestors.has(targetReal)) fail(`cannot export directory cycle in ${opts.section}: ${relWithin}`);
        walk(abs, targetReal, new Set([...ancestors, targetReal]));
      } else if (stat.isFile()) {
        files.push({ srcAbs: targetReal, rel: `${opts.section}/${relWithin}` });
      }
    }
  };
  walk(opts.rootAbs, rootReal, new Set([rootReal]));
  return { files, sensitiveSkipped };
}

function filehubBindingKey(root: string): string | null {
  try {
    const hub = loadHub(root);
    const fh = hub.resources.find((r) => r.type === "filehub");
    if (!fh) return null;
    const pathEp = fh.entrypoints.find((ep) => ep.kind === "path" && ep.primary) ?? fh.entrypoints.find((ep) => ep.kind === "path");
    return pathEp && pathEp.kind === "path" ? pathEp.binding : null;
  } catch {
    return null;
  }
}

export interface ExportOptions {
  outDir: string;
  includeGbrain?: boolean;
  gbrainDataDir?: string;
  bundleVersion: string;
  json?: boolean;
}

export function exportWorkspace(root: string, opts: ExportOptions): CmdResult {
  const rootReal = realpathSync(root);
  const outAbs = resolve(opts.outDir);
  if (isWithin(outAbs, rootReal)) fail(`export --out must not live inside the workbench: ${outAbs}`);
  const fhRoot = resolveFilehubRootLocal(root);
  const fhReal = fhRoot && existsSync(fhRoot) ? realpathSync(fhRoot) : null;
  if (fhReal && isWithin(outAbs, fhReal)) fail(`export --out must not live inside filehub: ${outAbs}`);
  assertDirEmptyOrMissing(outAbs, "export destination");

  let gbrainDir: string | null = null;
  if (opts.includeGbrain) {
    const candidate = opts.gbrainDataDir?.trim() || process.env.GBRAIN_DATA_DIR?.trim() || "";
    if (!candidate || !existsSync(candidate)) {
      fail("--include-gbrain requires an existing --gbrain-dir <path> or $GBRAIN_DATA_DIR (never claiming an unexported gbrain backup)");
    }
    gbrainDir = realpathSync(candidate);
  }

  const projPrefixes = skillProjections();
  const wb = collectPortableFiles({
    rootAbs: rootReal,
    section: "workbench",
    skipSubtreeAbs: fhReal,
    projectionPrefixes: projPrefixes,
  });
  const fh = fhReal ? collectPortableFiles({ rootAbs: fhReal, section: "filehub" }) : null;
  const gb = gbrainDir ? collectPortableFiles({ rootAbs: gbrainDir, section: "gbrain" }) : null;
  const all = [...wb.files, ...(fh?.files ?? []), ...(gb?.files ?? [])];
  const sensitiveSkipped = wb.sensitiveSkipped + (fh?.sensitiveSkipped ?? 0) + (gb?.sensitiveSkipped ?? 0);

  mkdirSync(outAbs, { recursive: true });
  const manifestFiles: ExportManifestEntry[] = [];
  for (const item of all) {
    const issues = portabilityIssues(item.rel);
    if (issues.length > 0) fail(`non-portable export entry ${item.rel}: ${issues.join("; ")}`);
    const dst = join(outAbs, item.rel);
    copyBinaryAtomic(item.srcAbs, dst);
    const { sha256, bytes } = sha256AndBytes(dst);
    manifestFiles.push({ rel: item.rel, sha256, bytes });
  }

  const bindingKey = filehubBindingKey(root);
  const memoryStatus = gbrainDir ? "included" : "external_not_included";
  const manifest: ExportManifestV1 = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    bundle_version: opts.bundleVersion,
    filehub_included: fhReal !== null,
    filehub_binding_key: bindingKey,
    memory_status: memoryStatus,
    rpo_note:
      memoryStatus === "included"
        ? "gbrain snapshot included alongside workbench & filehub"
        : "gbrain is external and NOT included in this export; back up gbrain separately or re-export with --include-gbrain --gbrain-dir <dir> (recoverable knowledge can be re-ingested from filehub)",
    sensitive_entries_skipped: sensitiveSkipped,
    files: manifestFiles,
  };
  writeBytesAtomic(join(outAbs, EXPORT_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");

  const summary = {
    out_dir: outAbs,
    files: manifestFiles.length,
    workbench_files: wb.files.length,
    filehub_files: fh?.files.length ?? 0,
    gbrain_files: gb?.files.length ?? 0,
    sensitive_entries_skipped: sensitiveSkipped,
    filehub_included: manifest.filehub_included,
    memory_status: manifest.memory_status,
  };
  if (opts.json) return { lines: [], data: summary };
  return {
    lines: [
      `jspace: ok: exported ${manifestFiles.length} portable file(s) -> ${outAbs}`,
      `  workbench=${summary.workbench_files} filehub=${summary.filehub_files} gbrain=${summary.gbrain_files} (memory=${memoryStatus})`,
      ...(sensitiveSkipped > 0 ? [`  skipped ${sensitiveSkipped} sensitive file or directory entries (not backed up)`] : []),
      `  verify: jspace workspace verify-backup ${outAbs}`,
    ],
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export interface BackupVerificationResult {
  ok: boolean;
  checked: number;
  issues: string[];
  manifest?: ExportManifestV1;
}

export function checkBackupIntegrity(backupDir: string): BackupVerificationResult {
  const dirAbs = resolve(backupDir);
  const mfPath = join(dirAbs, EXPORT_MANIFEST_FILE);
  if (!existsSync(mfPath)) {
    return { ok: false, checked: 0, issues: [`missing ${EXPORT_MANIFEST_FILE} in ${dirAbs}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(mfPath, "utf-8"));
  } catch (e) {
    return { ok: false, checked: 0, issues: [`${EXPORT_MANIFEST_FILE} is not valid JSON: ${(e as Error).message}`] };
  }
  if (!isRecord(parsed) || parsed.schema_version !== 1 || !Array.isArray(parsed.files)) {
    return { ok: false, checked: 0, issues: [`invalid ${EXPORT_MANIFEST_FILE} schema (expected schema_version=1 + files array)`] };
  }
  const skipped = parsed.sensitive_entries_skipped;
  if (skipped !== undefined && (typeof skipped !== "number" || !Number.isSafeInteger(skipped) || skipped < 0)) {
    return { ok: false, checked: 0, issues: ["invalid sensitive entry count in backup manifest"] };
  }
  const mf = parsed as unknown as ExportManifestV1;
  const issues: string[] = [];
  const expectedRels = new Set<string>();
  let checked = 0;

  for (const entry of mf.files) {
    if (!isRecord(entry) || typeof entry.rel !== "string" || typeof entry.sha256 !== "string" || typeof entry.bytes !== "number") {
      issues.push("manifest contains malformed file entry");
      continue;
    }
    const pIssues = portabilityIssues(entry.rel);
    if (pIssues.length > 0) {
      issues.push(`non-portable rel "${entry.rel}": ${pIssues.join("; ")}`);
      continue;
    }
    expectedRels.add(entry.rel);
    const abs = join(dirAbs, entry.rel);
    if (!existsSync(abs)) {
      issues.push(`missing file: ${entry.rel}`);
      continue;
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      issues.push(`invalid non-file entry: ${entry.rel}`);
      continue;
    }
    const actual = sha256AndBytes(abs);
    checked++;
    if (actual.bytes !== entry.bytes) {
      issues.push(`size mismatch for ${entry.rel}: expected ${entry.bytes}, got ${actual.bytes}`);
    } else if (actual.sha256 !== entry.sha256) {
      issues.push(`checksum mismatch for ${entry.rel}: expected ${entry.sha256.slice(0, 12)}, got ${actual.sha256.slice(0, 12)}`);
    }
  }

  // Detect unexpected untracked files inside backup sections.
  for (const section of ["workbench", "filehub", "gbrain"] as const) {
    const secAbs = join(dirAbs, section);
    if (!existsSync(secAbs)) continue;
    const walk = (d: string): void => {
      for (const name of readdirSync(d).sort()) {
        const abs = join(d, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else {
          const rel = `${section}/${relative(secAbs, abs).replace(/\\/g, "/")}`;
          if (!expectedRels.has(rel)) issues.push(`unexpected unlisted file in backup: ${rel}`);
        }
      }
    };
    walk(secAbs);
  }

  return { ok: issues.length === 0, checked, issues, ...(issues.length === 0 ? { manifest: mf } : {}) };
}

export function verifyBackup(backupDir: string, json: boolean): CmdResult {
  const res = checkBackupIntegrity(backupDir);
  if (json) {
    return {
      lines: [],
      data: {
        ok: res.ok,
        checked: res.checked,
        issues: res.issues,
        ...(res.manifest ? { memory_status: res.manifest.memory_status, bundle_version: res.manifest.bundle_version, filehub_included: res.manifest.filehub_included, sensitive_entries_skipped: res.manifest.sensitive_entries_skipped } : {}),
      },
      ...(res.ok ? {} : { exitCode: 1 }),
    };
  }
  if (!res.ok) {
    return {
      lines: [],
      errors: [`backup verification failed (${res.issues.length} issue(s)):`, ...res.issues.map((i) => `  - ${i}`)],
      exitCode: 1,
    };
  }
  return {
    lines: [
      `jspace: ok: backup verified (${res.checked} file(s), memory=${res.manifest?.memory_status})`,
    ],
  };
}

export interface RestoreOptions {
  targetDir: string;
  filehubDir?: string;
  restoreGbrain?: boolean;
  gbrainTargetDir?: string;
  dryRun?: boolean;
  json?: boolean;
}

export function restoreWorkspace(
  backupDir: string,
  opts: RestoreOptions,
  deps: { manifest: DistributionManifestV1 },
): CmdResult {
  const startedAt = Date.now();
  const verification = checkBackupIntegrity(backupDir);
  if (!verification.ok || !verification.manifest) {
    fail(`cannot restore from invalid backup: ${verification.issues.join("; ")}`);
  }
  const mf = verification.manifest;
  const targetAbs = resolve(opts.targetDir);
  assertDirEmptyOrMissing(targetAbs, "restore target workbench");

  let fhTargetAbs: string | null = null;
  if (mf.filehub_included) {
    if (!opts.filehubDir?.trim()) {
      fail("backup includes filehub data; specify --filehub <target-dir> to restore it cleanly");
    }
    fhTargetAbs = resolve(opts.filehubDir);
    if (isWithin(fhTargetAbs, targetAbs) && fhTargetAbs === targetAbs) {
      fail("--filehub target must not be identical to workbench target --dir");
    }
    assertDirEmptyOrMissing(fhTargetAbs, "restore target filehub");
  }

  let gbTargetAbs: string | null = null;
  if (opts.restoreGbrain) {
    if (mf.memory_status !== "included") {
      fail(`backup memory_status is "${mf.memory_status}"; no gbrain snapshot was exported in ${backupDir}`);
    }
    if (!opts.gbrainTargetDir?.trim()) {
      fail("--restore-gbrain requires --gbrain-dir <target-dir>");
    }
    gbTargetAbs = resolve(opts.gbrainTargetDir);
    assertDirEmptyOrMissing(gbTargetAbs, "restore target gbrain");
  }

  const warnings = [
    ...(mf.memory_status === "external_not_included" ? [mf.rpo_note] : []),
    ...((mf.sensitive_entries_skipped ?? 0) > 0 ? [`${mf.sensitive_entries_skipped} sensitive entries were not backed up and cannot be restored`] : []),
  ];
  if (opts.dryRun) {
    const data = {
      dry_run: true,
      files: mf.files.length,
      target_dir: targetAbs,
      filehub_dir: fhTargetAbs,
      memory_status: mf.memory_status,
      gbrain_dir: gbTargetAbs,
    };
    return opts.json
      ? { lines: [], data, ...(warnings.length ? { warnings } : {}) }
      : {
          ...(warnings.length ? { warnings } : {}),
          lines: [
            `jspace: (dry-run) verified backup (${mf.files.length} file(s)); would restore workbench -> ${targetAbs}${fhTargetAbs ? `, filehub -> ${fhTargetAbs}` : ""}`,
          ],
        };
  }

  const dirAbs = resolve(backupDir);
  let restoredFiles = 0;
  try {
    mkdirSync(targetAbs, { recursive: true });
    if (fhTargetAbs) mkdirSync(fhTargetAbs, { recursive: true });
    if (gbTargetAbs) mkdirSync(gbTargetAbs, { recursive: true });

    for (const entry of mf.files) {
      const src = join(dirAbs, entry.rel);
      if (entry.rel.startsWith("workbench/")) {
        copyBinaryAtomic(src, join(targetAbs, entry.rel.slice("workbench/".length)));
        restoredFiles++;
      } else if (entry.rel.startsWith("filehub/") && fhTargetAbs) {
        copyBinaryAtomic(src, join(fhTargetAbs, entry.rel.slice("filehub/".length)));
        restoredFiles++;
      } else if (entry.rel.startsWith("gbrain/") && gbTargetAbs) {
        copyBinaryAtomic(src, join(gbTargetAbs, entry.rel.slice("gbrain/".length)));
        restoredFiles++;
      }
    }

    const local = freshLocal();
    if (fhTargetAbs && mf.filehub_binding_key) {
      local.bindings[mf.filehub_binding_key] = realpathSync(fhTargetAbs);
    }
    writeLocalAtomic(targetAbs, local);

    const officialNames = manifestSkillNames(deps.manifest);
    const officialSet = new Set(officialNames);
    const proj = applyProjectionLinks(targetAbs, {
      skillNames: officialNames,
      projectionDirs: skillProjections(),
      sweepResidue: true,
    });
    // Recreate root `skills/<name> -> ../.agents/skills/<name>` compatibility
    // symlinks for canonical user-authored skills under `.agents/skills/`.
    const restoredAgentsSkills = join(targetAbs, ".agents", "skills");
    if (existsSync(restoredAgentsSkills)) {
      for (const name of readdirSync(restoredAgentsSkills).sort()) {
        if (name.startsWith(".") || officialSet.has(name)) continue;
        const srcAbs = join(restoredAgentsSkills, name);
        let st;
        try { st = lstatSync(srcAbs); } catch { continue; }
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const compatAbs = join(targetAbs, "skills", name);
        try {
          lstatSync(compatAbs);
          continue;
        } catch {
          /* absent — create compatibility symlink */
        }
        mkdirSync(dirname(compatAbs), { recursive: true });
        const targetRel = join("..", ".agents", "skills", name);
        try {
          symlinkSync(targetRel, compatAbs, "dir");
        } catch {
          if (process.platform === "win32") {
            symlinkSync(resolve(srcAbs), compatAbs, "junction");
          }
        }
      }
    }
    writeActualMaterializedJournal(targetAbs, deps.manifest, proj.links);

    const rtoMs = Date.now() - startedAt;
    const summary = {
      target_dir: targetAbs,
      filehub_dir: fhTargetAbs,
      gbrain_dir: gbTargetAbs,
      installation_id: local.installation_id,
      restored_files: restoredFiles,
      memory_status: mf.memory_status,
      rto_ms: rtoMs,
    };
    if (opts.json) {
      return { lines: [], ...(warnings.length ? { warnings } : {}), data: summary };
    }
    return {
      lines: [
        `jspace: ok: restored ${restoredFiles} file(s) -> ${targetAbs} (rto=${rtoMs}ms, installation_id=${local.installation_id})`,
        ...(fhTargetAbs ? [`  filehub=${fhTargetAbs} (binding ${mf.filehub_binding_key ?? "none"})`] : []),
        `  memory_status=${mf.memory_status}`,
        `Next: jspace doctor --deep --dir ${targetAbs}`,
      ],
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (e) {
    // Best-effort cleanup of newly populated target dirs on failure? Only if empty beforehand.
    void rmSync;
    throw e;
  }
}
