// application/workspace/workspace.ts — `jspace workspace diff|upgrade` use cases.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readMarker, writeBytesAtomic, writeMarkerAtomic } from "../../adapters/fs/workbench-state.ts";
import { workbenchProjectionDirs } from "../../adapters/harness/registry.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { portabilityIssues } from "../../core/contracts/paths.ts";
import { ENVELOPE_EXT } from "../../core/contracts/pending.ts";
import { decodeUpgradeJournal, type UpgradeJournalV1 } from "../../core/contracts/upgrade.ts";
import { migrateHubSchema, type HubTransform, type MigrationOutcome } from "../../core/registry/migrations.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { withWorkbenchMutationLock } from "../lock.ts";
import { extractAgentsBlock, replaceAgentsBlock } from "./agents-block.ts";
import { safeReadFile } from "./fs-helpers.ts";
import { effectiveSkillProjections, MATERIALIZED_FILE, readMaterializedJournal, writeJournalLinks, writeUpdatedMaterializedJournal } from "./journal.ts";
import { diffBundle, materializedRels } from "./manifest.ts";
import { applyProjectionLinks, manifestSkillNames, planProjectionLinks } from "./projections.ts";
import { pruneEmptyParents, pruneSkillProjections } from "./skill-maintenance.ts";

export interface UpgradeDeps {
  manifest: DistributionManifestV1; assets: Record<string, string>;
  readFile: (p: string) => string | null; writeFile: (p: string, content: string) => void;
  migrations?: Record<string, HubTransform>; filehubRoot?: string | null;
}
export interface UpgradeOptions { dryRun: boolean; acceptConflicts: boolean; rollbackId?: string; }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const upgradeJournalPath = (root: string, id: string): string => join(root, CONFIG_DIR, "state", "upgrades", id, "journal.json");
const parseJson = (raw: string | null): unknown => { if (!raw) return null; try { return JSON.parse(raw); } catch { return null; } };
const isWithin = (child: string, parent: string): boolean => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

function setTemplateVersion(root: string, version: string): void {
  const m = readMarker(root);
  if (m.status !== "ok") fail("not an initialized JSpace workbench (missing .jspace/marker.json)");
  writeMarkerAtomic(root, { ...m.value, template_version: version });
}

function planHubMigration(root: string, deps: UpgradeDeps): { rel: string; outcome: MigrationOutcome } | null {
  const hubKey = deps.manifest.files.find((f) => materializedRels(f.path).includes(".jspace/hub.json"))?.path;
  if (!hubKey) return null;
  const bundleDoc = parseJson(deps.assets[hubKey] ?? null) as Record<string, unknown> | null;
  const installedDoc = parseJson(deps.readFile(join(root, ".jspace/hub.json"))) as Record<string, unknown> | null;
  if (!bundleDoc || !installedDoc || typeof installedDoc.schema_version !== "number" || typeof bundleDoc.schema_version !== "number") return null;
  if (installedDoc.schema_version >= bundleDoc.schema_version) return null;
  const outcome = migrateHubSchema(installedDoc, String(installedDoc.schema_version), String(bundleDoc.schema_version), deps.migrations);
  return outcome.status === "unchanged" ? null : { rel: ".jspace/hub.json", outcome };
}

export function workspaceDiff(root: string, manifest: DistributionManifestV1, json: boolean, assets?: Record<string, string>): CmdResult {
  const entries = diffBundle(root, manifest, {
    readFile: safeReadFile,
    recorded: readMaterializedJournal(root)?.files ?? {},
    bundleContent: assets === undefined ? undefined : (key) => assets[key] ?? null,
  });
  return json
    ? { lines: [], data: { bundle_version: manifest.bundle_version, entries } }
    : { lines: entries.length === 0 ? ["jspace: ok: workspace is up to date"] : entries.map((e) => `[${e.action}] ${e.rel} (${e.reason})`) };
}

function assertNoRetiredLegacyState(root: string, filehubRoot: string | null | undefined, readFile: (p: string) => string | null): void {
  const retired: string[] = [];
  const ingestDir = join(root, CONFIG_DIR, "state", "ingest");
  if (existsSync(ingestDir)) {
    for (const n of readdirSync(ingestDir).sort()) {
      const doc = n.endsWith(".json") ? (parseJson(readFile(join(ingestDir, n))) as { schema_version?: unknown } | null) : null;
      if (doc?.schema_version === 1) retired.push(`${CONFIG_DIR}/state/ingest/${n} (ingest schema v1)`);
    }
  }
  const upgradesDir = join(root, CONFIG_DIR, "state", "upgrades");
  if (existsSync(upgradesDir)) {
    for (const id of readdirSync(upgradesDir).sort()) {
      const rel = `${CONFIG_DIR}/state/upgrades/${id}/journal.json`;
      const plan = (parseJson(readFile(join(root, rel))) as { plan?: unknown } | null)?.plan;
      if (Array.isArray(plan) && plan.some((s) => (s as { action?: unknown })?.action === "delete")) retired.push(`${rel} (legacy upgrade action "delete")`);
    }
  }
  if (filehubRoot) {
    const legacyPending = join(filehubRoot, ".jspace-logs");
    if (existsSync(legacyPending)) {
      for (const n of readdirSync(legacyPending).sort()) if (n.endsWith(ENVELOPE_EXT)) retired.push(`.jspace-logs/${n} (pending schema v1)`);
    }
  }
  if (retired.length) fail(`retired V1 state detected (${retired.join(", ")}); migrate with jspace <= v1.0.45 or remove obsolete V1 state before running "jspace workspace upgrade"`);
}

function writeUpgradeJournal(root: string, id: string, journal: UpgradeJournalV1): void {
  const p = upgradeJournalPath(root, id);
  mkdirSync(dirname(p), { recursive: true });
  writeBytesAtomic(p, JSON.stringify({ ...journal, schema_version: 1 }, null, 2) + "\n");
}

function loadValidatedRollbackJournal(root: string, id: string): UpgradeJournalV1 {
  if (!UUID_RE.test(id)) fail(`invalid rollback id: ${id} (expected a UUID)`);
  const jp = upgradeJournalPath(root, id);
  let raw: string;
  try { raw = readFileSync(jp, "utf-8"); } catch { fail(`no upgrade journal: ${id} (${jp})`); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) { fail(`upgrade journal ${jp} is not valid JSON (${(e as Error).message}); fix it before rolling back`); }
  const d = decodeUpgradeJournal(parsed);
  if (!d.ok) fail(`upgrade journal ${jp} is damaged: ${d.issues.map((i) => i.message).join("; ")}; fix it before rolling back`);
  const rootAbs = resolve(root);
  for (const step of d.value.plan) {
    const issues = portabilityIssues(step.rel);
    if (issues.length) fail(`upgrade journal plan has an unsafe rel path "${step.rel}": ${issues.join("; ")}`);
    if (!isWithin(resolve(rootAbs, step.rel), rootAbs)) fail(`upgrade journal rel escapes the workbench: ${step.rel}`);
  }
  return d.value;
}

function safeLstat(p: string) {
  try { return lstatSync(p); } catch { return null; }
}

function runRollback(root: string, id: string, dryRun: boolean, deps: UpgradeDeps): CmdResult {
  const journal = loadValidatedRollbackJournal(root, id), backupDir = join(root, CONFIG_DIR, "state", "upgrades", id);
  if (dryRun) {
    const changes = journal.plan.map((s) => {
      if (s.action === "migrate-forward" || (s.rel === MATERIALIZED_FILE && s.action === "migrate")) return `[forward-only] ${s.rel}`;
      if (safeLstat(join(backupDir, "before", s.rel))) return `[restore] ${s.rel}`;
      return s.action === "create" ? `[remove] ${s.rel}` : `[leave] ${s.rel} (no backup recorded)`;
    });
    return { lines: [`jspace: dry-run: would roll back workspace upgrade ${id} (${changes.length} item(s)):`, ...changes, `jspace: dry-run: no files, journals, locks, or marker state were changed`] };
  }
  const priorLinks = new Set(Object.keys(readMaterializedJournal(root)?.links ?? {}));
  const projDirs = workbenchProjectionDirs();
  const isProjectionRel = (rel: string): boolean =>
    priorLinks.has(rel) || projDirs.some((d) => rel.startsWith(`${d}/`));
  const restoredNonManifestFiles = new Set<string>();
  const dropLinkRels = new Set<string>();
  for (const step of journal.plan) {
    if (step.action === "migrate-forward" || (step.rel === MATERIALIZED_FILE && step.action === "migrate")) continue;
    const before = join(backupDir, "before", step.rel);
    const beforeStat = safeLstat(before);
    if (beforeStat) {
      const dest = join(root, step.rel);
      if (beforeStat.isSymbolicLink()) {
        const target = readlinkSync(before);
        const targetAbs = resolve(dirname(dest), target);
        const targetRel = relative(resolve(root), targetAbs);
        const isDirTarget =
          safeLstat(targetAbs)?.isDirectory() === true ||
          (!targetRel.startsWith("..") && !isAbsolute(targetRel) && safeLstat(join(backupDir, "before", targetRel))?.isDirectory() === true);
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dirname(dest), { recursive: true });
        try {
          if (isDirTarget) symlinkSync(target, dest, "dir");
          else symlinkSync(target, dest);
        } catch (err) {
          if (process.platform === "win32" && isDirTarget) {
            symlinkSync(targetAbs, dest, "junction");
          } else {
            throw err;
          }
        }
        dropLinkRels.add(step.rel);
      } else if (beforeStat.isDirectory()) {
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(before, dest, { recursive: true, verbatimSymlinks: true });
        dropLinkRels.add(step.rel);
      } else {
        if (safeLstat(dest)?.isDirectory() || safeLstat(dest)?.isSymbolicLink()) {
          rmSync(dest, { recursive: true, force: true });
        }
        mkdirSync(dirname(dest), { recursive: true });
        deps.writeFile(dest, readFileSync(before, "utf-8"));
        if (isProjectionRel(step.rel)) {
          dropLinkRels.add(step.rel);
        } else {
          restoredNonManifestFiles.add(step.rel);
        }
      }
    } else if (step.action === "create") {
      const targetAbs = join(root, step.rel);
      try { unlinkSync(targetAbs); } catch { /* best-effort */ }
      pruneEmptyParents(dirname(targetAbs), root);
    }
  }
  writeUpdatedMaterializedJournal(
    root,
    deps.manifest,
    new Set(journal.plan.map((s) => s.rel)),
    journal.from_version,
    { restoredNonManifestFiles, dropLinkRels },
  );
  setTemplateVersion(root, journal.from_version);
  writeUpgradeJournal(root, id, { ...journal, status: "rolled_back" });
  return { lines: [`jspace: ok: rolled back workspace upgrade ${id}`] };
}

export function workspaceUpgrade(root: string, opts: UpgradeOptions, deps: UpgradeDeps): CmdResult {
  return opts.dryRun ? workspaceUpgradeImpl(root, opts, deps) : withWorkbenchMutationLock(root, () => workspaceUpgradeImpl(root, opts, deps));
}

function workspaceUpgradeImpl(root: string, opts: UpgradeOptions, deps: UpgradeDeps): CmdResult {
  if (opts.rollbackId !== undefined) return runRollback(root, opts.rollbackId, opts.dryRun, deps);
  assertNoRetiredLegacyState(root, deps.filehubRoot, deps.readFile);

  const priorJournal = readMaterializedJournal(root);
  const recorded = priorJournal?.files ?? {};
  const entries = diffBundle(root, deps.manifest, { readFile: deps.readFile, recorded, bundleContent: (k) => deps.assets[k] ?? null });
  const conflicts = entries.filter((e) => e.action === "conflict");
  const plan = entries.filter((e) =>
    e.action === "create" || e.action === "update" || e.action === "remove" || e.action === "block-update" ||
    (e.action === "conflict" && opts.acceptConflicts && e.ownership === "managed"),
  );
  const plannedSkillNames = new Set<string>();
  const skillPrefix = `${CONFIG_DIR}/skills/`;
  for (const e of plan) {
    if (e.rel.startsWith(skillPrefix)) {
      const skillName = e.rel.slice(skillPrefix.length).split("/")[0];
      if (skillName) plannedSkillNames.add(skillName);
    }
  }
  const hubMigration = planHubMigration(root, deps);
  const officialNames = manifestSkillNames(deps.manifest);
  const projOpts = {
    skillNames: officialNames,
    projectionDirs: effectiveSkillProjections(root),
    acceptConflicts: opts.acceptConflicts,
    plannedSkillNames,
  };
  const projAll = planProjectionLinks(root, projOpts);
  const projActionable = projAll.filter((o) => o.action !== "no-op" && (o.action !== "converge" || opts.acceptConflicts));
  const projPreserved = projAll.filter((o) => o.action === "converge" && !opts.acceptConflicts);
  const retiredPlan = pruneSkillProjections(root, {
    officialSkillNames: officialNames,
    dryRun: true,
    bundleVersion: deps.manifest.bundle_version,
  });

  if (opts.dryRun) {
    const stale = entries.filter((e) => e.action === "stale");
    const unacceptedConflicts = entries.filter((e) => e.action === "conflict" && (!opts.acceptConflicts || e.ownership !== "managed"));
    const mig = hubMigration?.outcome.status === "migrated", manual = hubMigration?.outcome.status === "no-migration";
    const retiredCount = retiredPlan.removedEntries.length + retiredPlan.removedDangling.length;
    const totalActionable = plan.length + (mig ? 1 : 0) + projActionable.length + retiredCount;
    return {
      lines: !totalActionable && !manual && !stale.length && !unacceptedConflicts.length && !projPreserved.length && !retiredPlan.cleanedJournalKeys.length
        ? ["jspace: ok: would upgrade: nothing to do"]
        : [
            `jspace: ok: would upgrade ${totalActionable} item(s):`,
            ...plan.map((e) => `[${e.action}] ${e.rel}`),
            ...projActionable.map((o) => `[${o.action}] ${o.rel} -> ${o.target}`),
            ...retiredPlan.removedEntries.map((rel) => `[remove-retired] ${rel}`),
            ...retiredPlan.removedDangling.map((rel) => `[remove-dangling] ${rel}`),
            ...(retiredCount === 0 && retiredPlan.cleanedJournalKeys.length > 0
              ? [`[prune-journal] ${retiredPlan.cleanedJournalKeys.length} stale projection/seed journal key(s)`]
              : []),
            ...(mig ? [`[migrate] ${hubMigration!.rel} (hub schema ${hubMigration!.outcome.from} -> ${hubMigration!.outcome.to})`] : []),
            ...(manual ? [`[manual] ${hubMigration!.rel} (hub schema ${hubMigration!.outcome.from} -> ${hubMigration!.outcome.to}; no registered migration — the real upgrade will refuse)`] : []),
            ...unacceptedConflicts.map((e) => `[conflict] ${e.rel} (${e.reason}; requires --accept-conflicts)`),
            ...projPreserved.map((o) => `[preserve] ${o.rel} (divergent user directory; use --accept-conflicts to link)`),
            ...retiredPlan.preserved.map((p) => `[preserve] ${p.rel} (${p.reason})`),
            ...stale.map((e) => `[stale] ${e.rel} (${e.reason}; kept)`),
          ],
    };
  }
  if (hubMigration?.outcome.status === "no-migration") fail(`workspace upgrade: hub.json schema ${hubMigration.outcome.from} -> ${hubMigration.outcome.to} has no registered migration; manual upgrade required (hub.json not modified)`);
  if (conflicts.length && !opts.acceptConflicts) fail(`workspace upgrade: ${conflicts.length} conflict(s) in: ${conflicts.map((e) => e.rel).join(", ")} (use --accept-conflicts to override)`);
  if (!plan.length && !hubMigration && !projActionable.length && !retiredPlan.changed) {
    // Fresh clone without materialized.json: seed baseline hashes for bundle-matching
    // no-op files + active links so the next release can three-way diff them.
    const hasConflict = entries.some((e) => e.action === "conflict");
    const canConverge = !hasConflict && !projPreserved.length && !retiredPlan.preserved.length;
    if (priorJournal === null && entries.some((e) => e.action === "no-op")) {
      writeUpdatedMaterializedJournal(root, deps.manifest, new Set());
      const curLinks = applyProjectionLinks(root, { ...projOpts, sweepResidue: false }).links;
      if (Object.keys(curLinks).length > 0) writeJournalLinks(root, deps.manifest.bundle_version, curLinks);
    } else if (
      canConverge &&
      priorJournal !== null &&
      priorJournal.asset_version !== deps.manifest.bundle_version
    ) {
      writeUpdatedMaterializedJournal(root, deps.manifest, new Set(), deps.manifest.bundle_version);
    }
    if (canConverge) {
      const m = readMarker(root);
      if (m.status === "ok" && m.value.template_version !== deps.manifest.bundle_version) {
        setTemplateVersion(root, deps.manifest.bundle_version);
      }
    }
    const warnings = [
      ...projPreserved.map((o) => `preserved divergent user directory ${o.rel} (use --accept-conflicts to replace with dir link)`),
      ...retiredPlan.preserved.map((p) => `preserved ${p.rel} (${p.reason})`),
    ];
    return {
      lines: [
        "jspace: ok: workspace is up to date",
        ...projPreserved.map((o) => `jspace: warning: preserved divergent user directory ${o.rel} (use --accept-conflicts to replace with dir link)`),
        ...retiredPlan.preserved.map((p) => `jspace: warning: preserved ${p.rel} (${p.reason})`),
      ],
      ...(warnings.length ? { warnings } : {}),
    };
  }
  if (hubMigration?.outcome.status === "migrated") plan.push({ action: "migrate", rel: hubMigration.rel, ownership: "user", reason: "hub schema migration" });

  const marker = readMarker(root);
  if (marker.status !== "ok") fail("not an initialized JSpace workbench (missing .jspace/marker.json)");
  const id = crypto.randomUUID(), backupDir = join(root, CONFIG_DIR, "state", "upgrades", id);
  const journal: UpgradeJournalV1 = { schema_version: 1, id, from_version: marker.value.template_version, to_version: deps.manifest.bundle_version, plan: plan.map((e) => ({ action: e.action, rel: e.rel })), status: "pending" };
  writeUpgradeJournal(root, id, journal);
  for (const { rel } of plan) { const cur = deps.readFile(join(root, rel)); if (cur !== null) writeBytesAtomic(join(backupDir, "before", rel), cur); }

  const pathByRel = new Map<string, string>();
  for (const f of deps.manifest.files) for (const rel of materializedRels(f.path)) pathByRel.set(rel, f.path);

  try {
    for (const e of plan) {
      if (e.action === "migrate") {
        const doc = hubMigration?.outcome.document;
        if (doc === undefined) throw new Error(`missing migrated document for ${e.rel}`);
        deps.writeFile(join(root, e.rel), JSON.stringify(doc, null, 2) + "\n");
      } else if (e.action === "block-update") {
        const key = pathByRel.get(e.rel), content = key ? deps.assets[key] : undefined;
        if (content === undefined) throw new Error(`missing bundle asset for ${e.rel}`);
        const block = extractAgentsBlock(content), cur = deps.readFile(join(root, e.rel));
        if (!block || cur === null) throw new Error(`missing AGENTS.md or JSPACE block for ${e.rel}`);
        deps.writeFile(join(root, e.rel), replaceAgentsBlock(cur, block));
      } else if (e.action === "remove") {
        const targetAbs = join(root, e.rel);
        try { unlinkSync(targetAbs); } catch { /* already gone */ }
        pruneEmptyParents(dirname(targetAbs), root);
      } else {
        const key = pathByRel.get(e.rel), content = key ? deps.assets[key] : undefined;
        if (content === undefined) throw new Error(`missing bundle asset for ${e.rel}`);
        deps.writeFile(join(root, e.rel), content);
      }
    }
    const proj = applyProjectionLinks(root, { ...projOpts, backupDir });
    if (proj.backedUpRels.length > 0) {
      for (const rel of proj.backedUpRels) journal.plan.push({ action: "remove", rel });
      writeUpgradeJournal(root, id, journal);
    }
    writeJournalLinks(root, deps.manifest.bundle_version, proj.links);
    const linked = Object.values(proj.links).filter((l) => l.mode !== "copy").length;
    const copied = Object.values(proj.links).filter((l) => l.mode === "copy").length;
    writeUpdatedMaterializedJournal(root, deps.manifest, new Set(plan.map((e) => e.rel)));
    const prunedRetired = pruneSkillProjections(root, {
      officialSkillNames: officialNames,
      dryRun: false,
      backupDir,
      bundleVersion: deps.manifest.bundle_version,
    });
    const prunedAllRemoved = [...prunedRetired.removedEntries, ...prunedRetired.removedDangling];
    if (prunedAllRemoved.length > 0) {
      let pushed = false;
      for (const rel of prunedAllRemoved) {
        if (safeLstat(join(backupDir, "before", rel))) {
          journal.plan.push({ action: "remove", rel });
          pushed = true;
        }
      }
      if (pushed) writeUpgradeJournal(root, id, journal);
    }
    setTemplateVersion(root, deps.manifest.bundle_version);
    writeUpgradeJournal(root, id, { ...journal, status: "applied" });
    const warnings = [
      ...proj.preserved.map((rel) => `preserved divergent user directory ${rel}`),
      ...prunedRetired.preserved.map((p) => `preserved ${p.rel} (${p.reason})`),
    ];
    return {
      lines: [
        `jspace: ok: upgraded workspace to ${deps.manifest.bundle_version} (${plan.length} item(s) changed)`,
        ...(linked + copied > 0 ? [`jspace: ok: skill projections: ${linked} dir link(s) active${copied > 0 ? `, ${copied} copy fallback(s)` : ""} (thin-link, issue #39)`] : []),
        ...proj.lines,
        ...prunedRetired.lines,
        `Upgrade journal: ${id} (restore with: jspace workspace upgrade --rollback ${id})`,
        `Validate: jspace doctor --dir ${root}`,
      ],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (e) {
    writeUpgradeJournal(root, id, { ...journal, status: "failed" });
    fail(`workspace upgrade failed (recover with: jspace workspace upgrade --rollback ${id}): ${(e as Error).message}`);
  }
}
