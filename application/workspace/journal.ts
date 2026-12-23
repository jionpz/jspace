// application/workspace/journal.ts — materialization journal (.jspace/state/
// materialized.json, gitignored). Records the last-applied actual file hashes
// so workspace diff can distinguish "bundle updated" from "user modified".
// Written by init and refreshed by upgrade/rollback; absence (old workbench /
// fresh clone) means "no known base". Recovery-critical: a damaged journal
// fails loud with a fix direction — never read as "no base".
//
// v2 (issue #39) carries the projection `links` section alongside `files`:
// the thin-link engine (projections.ts) owns it; per-file writers preserve
// whatever links are recorded so a file-only apply never erases them.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sharedWorkbenchProjectionDirs, workbenchProjectionDirs } from "../../adapters/harness/registry.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import {
  decodeMaterializedJournal,
  type MaterializedJournalV2,
  type MaterializedLinkEntry,
} from "../../core/contracts/materialized.ts";
import { materializedRels, sha256Of } from "./manifest.ts";
import { safeReadFile } from "./fs-helpers.ts";
import { localDate } from "../time.ts";
import { fail } from "../../core/shared/errors.ts";

/** Workbench-relative journal path — POSIX separators by contract, NOT `join`:
 *  a journal plan rel is written into the upgrade journal and re-validated on
 *  rollback (`validateRollbackRels` rejects `\`), so an OS-specific join would
 *  make every Windows upgrade unrecoverable. Mirrors the HUB_FILE/LOCAL_FILE
 *  literals in core/contracts/files.ts. */
export const MATERIALIZED_FILE = `${CONFIG_DIR}/state/materialized.json`;

export type MaterializedJournal = MaterializedJournalV2;
export type { MaterializedLinkEntry };

function parseJournal(root: string): unknown | null {
  const p = join(root, MATERIALIZED_FILE);
  const raw = safeReadFile(p);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    fail(`materialized journal ${p} is not valid JSON (${(e as Error).message}); repair it or run "jspace workspace upgrade" to restore`);
  }
}

export function readMaterializedJournal(root: string): MaterializedJournal | null {
  const p = join(root, MATERIALIZED_FILE);
  const parsed = parseJournal(root);
  if (parsed === null) return null; // absent = no known base (old workbench / fresh clone)
  if (isRecord(parsed) && parsed.schema_version === 1) {
    fail(
      `materialized journal ${p} uses retired schema v1 (no longer auto-migrated); migrate with jspace <= v1.0.45 or remove ${MATERIALIZED_FILE} and re-run "jspace workspace upgrade"`,
    );
  }
  const d = decodeMaterializedJournal(parsed);
  if (!d.ok) {
    fail(`materialized journal ${p} is damaged: ${d.issues.map((i) => i.message).join("; ")}; repair it or run "jspace workspace upgrade" to restore`);
  }
  return d.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function writeJournal(
  root: string,
  bundleVersion: string,
  files: Record<string, { sha256: string }>,
  links: Record<string, MaterializedLinkEntry>,
  disabledProjections?: readonly string[],
): void {
  const normalizedDisabled = disabledProjections
    ? [...new Set(disabledProjections.map((d) => d.trim()).filter(Boolean))].sort()
    : [];
  const j: MaterializedJournal = {
    schema_version: 2,
    asset_version: bundleVersion,
    applied_at: localDate(),
    files,
    links,
    ...(normalizedDisabled.length > 0 ? { disabled_projections: normalizedDisabled } : {}),
  };
  const p = join(root, MATERIALIZED_FILE);
  mkdirSync(dirname(p), { recursive: true });
  writeBytesAtomic(p, JSON.stringify(j, null, 2) + "\n");
}

/** Record the actual on-disk hashes of every materialized manifest file. This is
 *  accurate after init, upgrade and rollback alike (reads the tree, not the
 *  manifest). Files that are missing are omitted. `links` is the projection
 *  engine's result (init supplies it fresh; omitted = keep none). */
export function writeActualMaterializedJournal(
  root: string,
  manifest: DistributionManifestV1,
  links: Record<string, MaterializedLinkEntry> = {},
): void {
  const files: Record<string, { sha256: string }> = {};
  for (const f of manifest.files) {
    for (const rel of materializedRels(f.path)) {
      const content = safeReadFile(join(root, rel));
      if (content !== null) files[rel] = { sha256: sha256Of(content) };
    }
  }
  writeJournal(root, manifest.bundle_version, files, links);
}

export interface JournalUpdateOptions {
  /** Non-manifest regular files restored onto disk during `--rollback`
   *  (e.g. a retired seed/managed file that forward upgrade deleted via
   *  `remove`). Recording their restored on-disk sha256 back into `files`
   *  preserves ownership tracking so a subsequent `workspace upgrade`
   *  cleanly removes them instead of leaving orphans. */
  restoredNonManifestFiles?: ReadonlySet<string>;
  /** Projection link rels reverted back to directories by `--rollback`. */
  dropLinkRels?: ReadonlySet<string>;
}

/** Write an updated journal after an upgrade/rollback. Only files the upgrade
 *  actually wrote (create/update/migrate), or files matching the current bundle
 *  hash with no prior record (no-op fresh-clone baseline seeding), record/refresh
 *  their baseline hash. Preserved edits keep their prior recorded base — never
 *  promoted to the applied base. Unrecorded files whose hash does NOT match
 *  the bundle stay unrecorded (unknown origin, preserved). Recorded entries for
 *  files no longer in the bundle (e.g. preserved stale edits) are carried over
 *  unless removed in `appliedRels`. */
export function writeUpdatedMaterializedJournal(
  root: string,
  manifest: DistributionManifestV1,
  appliedRels: ReadonlySet<string>,
  assetVersion: string = manifest.bundle_version,
  opts?: JournalUpdateOptions,
): void {
  const prior = readMaterializedJournal(root);
  const files: Record<string, { sha256: string }> = {};
  const knownManifestRels = new Set<string>();
  for (const f of manifest.files) {
    for (const rel of materializedRels(f.path)) {
      knownManifestRels.add(rel);
      if (appliedRels.has(rel)) {
        const content = safeReadFile(join(root, rel));
        if (content !== null) files[rel] = { sha256: sha256Of(content) };
        continue;
      }
      if (prior?.files[rel] !== undefined) {
        files[rel] = prior.files[rel];
        continue;
      }
      // Fresh clone without prior baseline: if disk matches the bundle hash
      // byte-for-byte (verified no-op), record the baseline so future bundle
      // bumps detect unmodified files as `update` instead of skipping forever.
      const content = safeReadFile(join(root, rel));
      if (content !== null && sha256Of(content) === f.sha256) {
        files[rel] = { sha256: f.sha256 };
      }
    }
  }
  if (prior?.files) {
    for (const [rel, rec] of Object.entries(prior.files)) {
      if (knownManifestRels.has(rel) || appliedRels.has(rel)) continue;
      files[rel] = rec;
    }
  }
  if (opts?.restoredNonManifestFiles) {
    for (const rel of opts.restoredNonManifestFiles) {
      if (knownManifestRels.has(rel)) continue;
      const content = safeReadFile(join(root, rel));
      if (content !== null) files[rel] = { sha256: sha256Of(content) };
    }
  }
  const nextLinks: Record<string, MaterializedLinkEntry> = { ...(prior?.links ?? {}) };
  if (opts?.dropLinkRels) {
    for (const rel of opts.dropLinkRels) delete nextLinks[rel];
  }
  writeJournal(root, assetVersion, files, nextLinks, prior?.disabled_projections);
}

/** Replace only the journal's links section (thin-link engine apply). Files,
 *  disabled_projections and asset_version are carried from the current journal;
 *  when none exists yet the files map stays empty (init writes the full journal
 *  right after). */
export function writeJournalLinks(
  root: string,
  bundleVersion: string,
  links: Record<string, MaterializedLinkEntry>,
  disabledProjections?: readonly string[],
): void {
  const prior = readMaterializedJournal(root);
  writeJournal(
    root,
    bundleVersion,
    prior?.files ?? {},
    links,
    disabledProjections ?? prior?.disabled_projections,
  );
}

/** Update links, disabled_projections, and optionally drop stale file rels in
 *  one atomic journal rewrite (used by projection pruning / harness re-enable). */
export function writeJournalProjectionState(
  root: string,
  bundleVersion: string,
  links: Record<string, MaterializedLinkEntry>,
  disabledProjections: readonly string[],
  dropFileRels?: ReadonlySet<string>,
): void {
  const prior = readMaterializedJournal(root);
  const files: Record<string, { sha256: string }> = {};
  for (const [rel, rec] of Object.entries(prior?.files ?? {})) {
    if (dropFileRels?.has(rel)) continue;
    files[rel] = rec;
  }
  writeJournal(root, bundleVersion || prior?.asset_version || "0.0.0", files, links, disabledProjections);
}

/** Effective workbench projection dirs for a specific workbench: shared
 *  projections (`.agents/skills`) are always active; per-harness projections
 *  listed in `materialized.json`'s `disabled_projections` are excluded. */
export function effectiveSkillProjections(root: string): string[] {
  let disabled = new Set<string>();
  try {
    const journal = readMaterializedJournal(root);
    disabled = new Set(journal?.disabled_projections ?? []);
  } catch {
    /* damaged journal is surfaced separately; fall back to full set */
  }
  const shared = new Set(sharedWorkbenchProjectionDirs());
  return workbenchProjectionDirs().filter((dir) => shared.has(dir) || !disabled.has(dir));
}
