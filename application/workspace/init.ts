// application/workspace/init.ts — `jspace init` use case.
// Business logic moved out of cli/init.ts; environment-dependent bits
// (binary root, asset materialization, path resolution) are injected so this
// layer stays free of cli/env coupling.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../../core/shared/errors.ts";
import { localDate } from "../time.ts";
import type { CmdResult } from "../commands/command.ts";
import { MARKER_FILE } from "../../core/contracts/files.ts";
import {
  writeBytesAtomic,
  writeLocalAtomic,
  writeMarkerAtomic,
} from "../../adapters/fs/workbench-state.ts";
import type { LocalStateV1 } from "../../core/contracts/local.ts";
import type { WorkbenchMarkerV1 } from "../../core/contracts/workbench.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import type { DistributionManifestV1 } from "../../core/contracts/distribution.ts";
import { writeActualMaterializedJournal } from "./journal.ts";
import { materializedRels } from "./manifest.ts";
import {
  applyProjectionLinks,
  manifestSkillNames,
  type ProjectionApplyResult,
} from "./projections.ts";
import { skillProjections } from "./manifest.ts";

export interface InitDeps {
  resolvePath: (p: string) => string;
  expandTilde: (p: string) => string;
  isCompiled: () => boolean;
  devRoot: () => string;
  /** Materialize the embedded workbench template + skills into target. */
  materialize: (target: string) => void;
  /** Bundle manifest, used to seed the materialization journal. */
  manifest: DistributionManifestV1;
  /** Thin-link projection engine (issue #39). Defaults to the real engine;
   *  injectable so tests can stub symlink behavior. */
  materializeProjections?: (target: string) => ProjectionApplyResult;
}

export function initWorkbench(
  targetArg: string | undefined,
  force: boolean,
  deps: InitDeps,
): CmdResult {
  const target = deps.resolvePath(deps.expandTilde(targetArg ?? "."));
  if (existsSync(target) && !statSync(target).isDirectory()) {
    fail(`target is not a directory: ${target}`);
  }
  if (existsSync(target) && readdirSync(target).length > 0 && !force) {
    fail(`target directory is not empty: ${target} (use --force to initialize anyway)`);
  }
  // init only creates new workbenches. An initialized workbench is never
  // re-materialized here — even with --force — because upgrade owns that path
  // (ownership + journal + rollback). --force still allows initializing into a
  // non-empty directory that is not a JSpace workbench.
  if (existsSync(join(target, MARKER_FILE))) {
    fail(`target is already a JSpace workbench: ${target} (use jspace workspace upgrade to update it)`);
  }
  // Legacy-layout residue guard: refuse to silently produce a double registry
  // (root hub.json/.jspace.json leftover next to the new .jspace/ layout).
  const legacyRoot = [join(target, "hub.json"), join(target, ".jspace.json")].some((p) =>
    existsSync(p),
  );
  if (legacyRoot && !existsSync(join(target, CONFIG_DIR, "marker.json"))) {
    fail(
      `legacy layout files present at ${target} (root hub.json/.jspace.json); remove them and re-run init`,
    );
  }

  // --force into a non-empty directory: never clobber existing files silently.
  // Back up each colliding template path to <rel>.jspace-bak (mirrors install.sh's
  // rc backup) and disclose it in the result — a destructive overwrite is always
  // recoverable and always announced.
  const backedUp: string[] = [];
  if (force) {
    for (const f of deps.manifest.files) {
      for (const rel of materializedRels(f.path)) {
        const p = join(target, rel);
        if (existsSync(p) && statSync(p).isFile()) {
          writeBytesAtomic(`${p}.jspace-bak`, readFileSync(p, "utf-8"));
          backedUp.push(rel);
        }
      }
    }
  }

  mkdirSync(target, { recursive: true });
  deps.materialize(target);
  // Thin-link projections (issue #39): the SSOT files exist after materialize;
  // every harness projection dir becomes a directory link to them. Fallback
  // modes (junction / visible copy) are reported in the returned lines.
  const projections =
    deps.materializeProjections?.(target) ??
    applyProjectionLinks(target, {
      skillNames: manifestSkillNames(deps.manifest),
      projectionDirs: skillProjections(),
    });
  // .jspace/logs/ is a preallocated slot for execution logs (cron / asset-ingest
  // headless); materialize only writes files, so an empty dir must be created here.
  mkdirSync(join(target, CONFIG_DIR, "logs"), { recursive: true });

  // Portable marker v1: logical workbench identity + template provenance.
  const marker: WorkbenchMarkerV1 = {
    schema_version: 1,
    product: "JSpace",
    workbench_id: crypto.randomUUID(),
    template_version: deps.manifest.bundle_version,
    created_at: localDate(),
  };
  writeMarkerAtomic(target, marker);

  // Machine-local state v1 (gitignored): installation identity + bindings.
  const local: LocalStateV1 = {
    schema_version: 1,
    installation_id: crypto.randomUUID(),
    bindings: {},
  };
  writeLocalAtomic(target, local);

  // Materialization journal: records the actual hashes of every materialized
  // file (plus the projection links section) so workspace diff knows the
  // applied base (gitignored, machine truth).
  writeActualMaterializedJournal(target, deps.manifest, projections.links);

  const validateCmd = deps.isCompiled() ? "jspace" : join(deps.devRoot(), "bin", "jspace");
  return {
    lines: [
      `Initialized JSpace workbench at ${target}`,
      ...(backedUp.length > 0
        ? [`  note: backed up ${backedUp.length} pre-existing file(s) to <name>.jspace-bak: ${backedUp.join(", ")}`]
        : []),
      ...projections.lines,
      `Validate: ${validateCmd} doctor --dir ${target}`,
      `Next: read AGENTS.md, then follow .jspace/skills/jspace-use/SKILL.md`,
      `Install machine-global skills (harness-config, jspace-adopt → ~/.agents/skills/; workbench skills stay in this workbench): ${validateCmd} workspace skills install`,
    ],
  };
}
