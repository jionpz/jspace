// cli/commands/workspace.ts — `jspace workspace` + `update` command families.
import { existsSync, readFileSync } from "node:fs";
import type { CommandSpec, CmdResult } from "../../application/commands/command.ts";
import { workspaceDiff, workspaceUpgrade } from "../../application/workspace/workspace.ts";
import { doctorWorkbench, type CronHealthDeps } from "../../application/diagnostics/doctor.ts";
import { installSkills, type InstallDeps } from "../../application/skills/install.ts";
import { removeRetiredUserSkills } from "../../application/workspace/projections.ts";
import { pruneWorkbenchSkillsFromUserLevel, summarizePrune } from "./skill-scope.ts";
import { resolveFilehubRoot } from "../../application/registry/filehub-lookup.ts";
import { applyPending } from "../../application/pending/apply.ts";
import { ackEnvelope, readEnvelope, readEnvelopes } from "../../application/pending/envelope.ts";
import { reconcileIngestBySlug } from "../../application/ingest/use-cases.ts";
import { bindList, bindPrune, bindSet } from "../../application/registry/bind.ts";
import { exportWorkspace, restoreWorkspace, verifyBackup } from "../../application/workspace/backup.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { cmdUpdate } from "../update.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { BUNDLE_MANIFEST } from "../manifest.generated.ts";
import { ASSETS } from "../assets.generated.ts";
import { SKILLS_MANIFEST } from "../skills.generated.ts";
import { expandTilde } from "../embed.ts";
import { b, cronDeps, optS, readFileOrNull, s } from "./helpers.ts";
import { userSkillsRoot, embeddedSkillAssets, skillsSpec } from "./skills.ts";
import { harnessSpec } from "./harness.ts";

/** After a successful workbench upgrade, sync the user-level ~/.agents/skills/
 *  entries: inside the workbench, its official skills are dir links to the SSOT
 *  (.jspace/skills, issue #39 — re-pointed, never stale); skills without a
 *  workbench SSOT (machine-global) refresh per-file (hash-compare: changed
 *  files re-written, identical skipped). The workbench owns .jspace/skills/;
 *  the user-level mirror is where the multi-harness docs live. */
function refreshExternalSkills(wbRoot: string): string[] {
  const deps: InstallDeps = {
    ...embeddedSkillAssets(),
    userSkillsRoot,
    writeFile: (p, c) => writeBytesAtomic(p, c),
    exists: existsSync,
    readFile: (p) => {
      try {
        return readFileSync(p, "utf-8");
      } catch {
        return null;
      }
    },
  };
  // Scope convergence: the user level carries MACHINE-GLOBAL skills only. The
  // workbench's own skills are refreshed by workspaceUpgrade in .jspace/skills/
  // and stay there (their projections follow via the thin-link plan).
  const names = SKILLS_MANIFEST.global.map((skill) => skill.name);
  const r = installSkills(deps, names, { refresh: true });
  const lines: string[] = [];
  const pruned = pruneWorkbenchSkillsFromUserLevel({
    userRoot: userSkillsRoot(),
    workbenchRoot: wbRoot,
    names: SKILLS_MANIFEST.workbench.map((skill) => skill.name),
  });
  lines.push(...summarizePrune(pruned, userSkillsRoot(), false));
  const updated = r.skills.flatMap((skill) => skill.updated.map((rel) => `${skill.name}/${rel}`));
  if (updated.length === 0) {
    lines.push("jspace: ok: machine-global skills up to date (~/.agents/skills)");
  } else {
    const shown = updated.slice(0, 5).join(", ");
    lines.push(`jspace: ok: refreshed ${updated.length} machine-global user-level skill file(s) in ~/.agents/skills: ${shown}${updated.length > 5 ? " …" : ""}`);
  }
  // A renamed/deleted official skill must not linger in ~/.agents/skills where
  // harnesses still discover it (that is how a stale contract survives an upgrade).
  const retired = removeRetiredUserSkills(userSkillsRoot(), [...names, ...SKILLS_MANIFEST.workbench.map((skill) => skill.name)]);
  for (const name of retired.removed) {
    lines.push(`jspace: info: removed retired official skill ~/.agents/skills/${name} (no longer shipped by jspace)`);
  }
  for (const item of retired.preserved) {
    lines.push(
      `jspace: warning: preserved ~/.agents/skills/${item.name} because it is not a proven historical official copy: ${item.reason}`,
    );
  }
  return lines;
}

export const updateSpec: CommandSpec = {
  name: "update",
  summary: "self-update the jspace CLI from GitHub Releases",
  description:
    "Self-update the jspace CLI from GitHub Releases (explicit command only; no background checks). Downloads the matching platform binary, verifies its SHA-256 against the release checksums, and replaces the current binary.",
  options: [
    { name: "--check", takesValue: false, help: "report current vs latest, do not update" },
    { name: "--version", takesValue: true, metavar: "VERSION", help: "install a specific version (e.g. v1.0.1; rollback) (env: JSPACE_VERSION) (env: JSPACE_BASE_URL overrides the download base)" },
  ],
  handler: async (_ctx, args) => {
    await cmdUpdate(b(args.check), args.version === undefined ? undefined : s(args.version));
    return { lines: [] };
  },
};

const workspaceDiffSpec: CommandSpec = {
  name: "diff",
  summary: "show differences between the workbench and the running bundle",
  features: { dir: true, json: true },
  handler: (ctx, args) => workspaceDiff(ctx.root, BUNDLE_MANIFEST, b(args.json), ASSETS),
};

export interface WorkspaceUpgradeHandlerDeps {
  workspaceUpgrade: typeof workspaceUpgrade;
  refreshExternalSkills: (wbRoot: string) => string[];
  doctorWorkbench: typeof doctorWorkbench;
  cronDeps: CronHealthDeps;
  manifest: typeof BUNDLE_MANIFEST;
  assets: typeof ASSETS;
  readFile: typeof readFileOrNull;
  writeFile: (p: string, c: string) => void;
  filehubRoot: (root: string) => string | null;
}

const defaultUpgradeDeps = (): WorkspaceUpgradeHandlerDeps => ({
  workspaceUpgrade,
  refreshExternalSkills,
  doctorWorkbench,
  cronDeps,
  manifest: BUNDLE_MANIFEST,
  assets: ASSETS,
  readFile: readFileOrNull,
  writeFile: (p, c) => writeBytesAtomic(p, c),
  filehubRoot: resolveFilehubRoot,
});

/** `workspace upgrade` handler — exported for CLI combo tests with injected deps. */
export function workspaceUpgradeHandler(
  ctx: { root: string },
  args: Record<string, unknown>,
  deps: WorkspaceUpgradeHandlerDeps = defaultUpgradeDeps(),
): ReturnType<typeof workspaceUpgrade> {
  const result = deps.workspaceUpgrade(
    ctx.root,
    {
      dryRun: b(args.dryRun),
      acceptConflicts: b(args.acceptConflicts),
      rollbackId: optS(args.rollback),
    },
    {
      manifest: deps.manifest,
      assets: deps.assets,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      filehubRoot: deps.filehubRoot(ctx.root),
    },
  );
  if (result.exitCode || s(args.rollback) || b(args.dryRun)) return result;
  const refreshLines = deps.refreshExternalSkills(ctx.root);
  const doctor = deps.doctorWorkbench(ctx.root, deps.cronDeps);
  return {
    ...result,
    lines: [...result.lines, ...refreshLines, ...doctor.lines],
    warnings: doctor.warnings ?? [],
    errors: doctor.errors ?? [],
    exitCode: doctor.exitCode,
  };
}

const workspaceUpgradeSpec: CommandSpec = {
  name: "upgrade",
  summary: "upgrade the workbench to the running bundle (plan + journal + rollback)",
  features: { dir: true, dryRun: true },
  options: [
    { name: "--accept-conflicts", dest: "acceptConflicts", takesValue: false, help: "overwrite locally modified managed files" },
    { name: "--rollback", takesValue: true, metavar: "ID", help: "restore a previous upgrade from its journal" },
  ],
  handler: (ctx, args) => workspaceUpgradeHandler(ctx, args),
};

const pendingSpec: CommandSpec = {
  name: "pending",
  summary: "inspect, replay, or acknowledge deferred gbrain write envelopes",
  commandArgName: "pending_command",
  children: [
    {
      name: "list",
      summary: "list pending gbrain write envelopes (staged, terminal_failed, applied, acked)",
      features: { dir: true, json: true },
      options: [{ name: "--all", takesValue: false, help: "include applied and acked history envelopes" }],
      handler: (ctx, args): CmdResult => {
        const { records, issues } = readEnvelopes(ctx.root);
        const rows = b(args.all)
          ? records
          : records.filter((e) => e.status === "staged" || e.status === "terminal_failed");
        if (b(args.json)) {
          return {
            lines: [],
            data: { records: rows, issues },
            ...(issues.length > 0 ? { exitCode: 1 } : {}),
          };
        }
        const lines = rows.length
          ? rows.map((e) => `${e.id}  [${e.status}]  ${e.producer}  ${e.slug}${e.error ? ` — ${e.error}` : ""}`)
          : ["jspace: ok: no actionable pending writes"];
        for (const iss of issues) lines.push(`warning: ${iss.path}: ${iss.message}`);
        return { lines, ...(issues.length > 0 ? { exitCode: 1 } : {}) };
      },
    },
    {
      name: "apply",
      summary: "replay staged retryable pending gbrain write envelopes",
      features: { dir: true, json: true },
      positionals: [{ name: "id", required: false, help: "optional envelope UUID to apply" }],
      handler: async (ctx, args): Promise<CmdResult> => {
        const gbrain = realGbrain();
        const res = await applyPending(ctx.root, gbrain, optS(args.id));
        let reconciledIngests = 0;
        const warnings: string[] = [];
        for (const id of [...res.applied, ...res.recovered]) {
          try {
            const env = readEnvelope(ctx.root, id);
            if (env.producer === "asset-ingest") {
              const rec = await reconcileIngestBySlug(ctx.root, env.slug, gbrain);
              reconciledIngests += rec.reconciled;
              warnings.push(...rec.warnings);
            }
          } catch {
            /* ignore if envelope vanished */
          }
        }
        const hasFailures = res.failed.length > 0 || res.terminal.length > 0;
        if (b(args.json)) {
          return {
            lines: [],
            data: { ...res, reconciled_ingests: reconciledIngests },
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(hasFailures ? { exitCode: 1 } : {}),
          };
        }
        return {
          lines: [
            `jspace: pending apply: applied=${res.applied.length} recovered=${res.recovered.length} retry=${res.failed.length} terminal=${res.terminal.length} skipped=${res.skipped.length}${reconciledIngests > 0 ? ` reconciled_ingest=${reconciledIngests}` : ""}`,
          ],
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(hasFailures ? { exitCode: 1 } : {}),
        };
      },
    },
    {
      name: "ack",
      summary: "acknowledge a terminal_failed pending envelope after manual repair",
      features: { dir: true, json: true },
      positionals: [{ name: "id", required: true, help: "pending envelope UUID" }],
      options: [{ name: "--note", takesValue: true, metavar: "TEXT", help: "optional resolution note" }],
      handler: (ctx, args): CmdResult => {
        const env = ackEnvelope(ctx.root, s(args.id), optS(args.note));
        if (b(args.json)) return { lines: [], data: env };
        return { lines: [`jspace: ok: acknowledged pending envelope ${env.id} (${env.slug})`] };
      },
    },
  ],
};

const bindSpec: CommandSpec = {
  name: "bind",
  summary: "list, set, or prune machine-local path bindings (.jspace/local.json)",
  commandArgName: "bind_command",
  children: [
    {
      name: "list",
      summary: "show declared bindings and their resolved local paths",
      features: { dir: true, json: true },
      handler: (ctx, args): CmdResult => bindList(ctx.root, b(args.json)),
    },
    {
      name: "set",
      summary: "set a declared binding key in .jspace/local.json to a local path",
      features: { dir: true, dryRun: true, json: true },
      positionals: [
        { name: "key", required: true, help: "binding key declared in .jspace/hub.json" },
        { name: "path", required: true, help: "local directory/file path (supports ~)" },
      ],
      handler: (ctx, args): CmdResult => bindSet(ctx.root, s(args.key), s(args.path), b(args.dryRun), b(args.json)),
    },
    {
      name: "prune",
      summary: "remove unused bindings from .jspace/local.json not declared in hub.json",
      features: { dir: true, dryRun: true, json: true },
      handler: (ctx, args): CmdResult => bindPrune(ctx.root, b(args.dryRun), b(args.json)),
    },
  ],
};

const exportSpec: CommandSpec = {
  name: "export",
  summary: "export portable workbench (+ filehub, optional gbrain) snapshot with SHA-256 manifest",
  features: { dir: true, json: true },
  options: [
    { name: "--out", takesValue: true, required: true, metavar: "DIR", help: "destination backup directory (must be absent or empty)" },
    { name: "--include-gbrain", dest: "includeGbrain", takesValue: false, help: "also copy gbrain data dir into backup" },
    { name: "--gbrain-dir", dest: "gbrainDir", takesValue: true, metavar: "DIR", help: "source gbrain data directory (or set $GBRAIN_DATA_DIR)" },
  ],
  handler: (ctx, args): CmdResult =>
    exportWorkspace(ctx.root, {
      outDir: expandTilde(s(args.out)),
      includeGbrain: b(args.includeGbrain),
      gbrainDataDir: optS(args.gbrainDir) ? expandTilde(s(args.gbrainDir)) : undefined,
      bundleVersion: BUNDLE_MANIFEST.bundle_version,
      json: b(args.json),
    }),
};

const verifyBackupSpec: CommandSpec = {
  name: "verify-backup",
  summary: "verify export-manifest.json checksums, sizes, and path portability",
  features: { json: true },
  positionals: [{ name: "backup_dir", required: true, help: "exported backup directory" }],
  handler: (_ctx, args): CmdResult => verifyBackup(expandTilde(s(args.backup_dir)), b(args.json)),
};

const restoreSpec: CommandSpec = {
  name: "restore",
  summary: "restore a verified portable backup into a clean target directory",
  features: { dir: true, dryRun: true, json: true },
  positionals: [{ name: "backup_dir", required: true, help: "exported backup directory" }],
  options: [
    { name: "--filehub", takesValue: true, metavar: "DIR", help: "target filehub directory (required when backup includes filehub)" },
    { name: "--restore-gbrain", dest: "restoreGbrain", takesValue: false, help: "also restore exported gbrain snapshot" },
    { name: "--gbrain-dir", dest: "gbrainDir", takesValue: true, metavar: "DIR", help: "target gbrain data directory" },
  ],
  handler: (ctx, args): CmdResult =>
    restoreWorkspace(
      expandTilde(s(args.backup_dir)),
      {
        targetDir: ctx.root,
        filehubDir: optS(args.filehub) ? expandTilde(s(args.filehub)) : undefined,
        restoreGbrain: b(args.restoreGbrain),
        gbrainTargetDir: optS(args.gbrainDir) ? expandTilde(s(args.gbrainDir)) : undefined,
        dryRun: b(args.dryRun),
        json: b(args.json),
      },
      { manifest: BUNDLE_MANIFEST },
    ),
};

export const workspaceSpec: CommandSpec = {
  name: "workspace",
  summary: "inspect, upgrade, wire harnesses, sync skills, manage bindings/pending/backups, or self-update jspace",
  commandArgName: "workspace_command",
  children: [
    workspaceDiffSpec,
    workspaceUpgradeSpec,
    bindSpec,
    exportSpec,
    verifyBackupSpec,
    restoreSpec,
    pendingSpec,
    updateSpec,
    harnessSpec,
    skillsSpec,
  ],
};
