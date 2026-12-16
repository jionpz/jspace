// application/filehub/check.ts — thin wrapper over shared cross-store audit core.
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import {
  auditFilehubStore,
  renderAuditReport,
  type FilehubCheckInput,
  type FilehubCheckOptions,
  type FilehubCheckReport,
  type FilehubRegistryProject,
} from "../diagnostics/deep-audit.ts";

export type { FilehubRegistryProject, FilehubCheckInput, FilehubCheckOptions, FilehubCheckReport };

export async function filehubCheck(
  gbrain: GbrainDeps,
  input: FilehubCheckInput,
  opts: FilehubCheckOptions = {},
): Promise<FilehubCheckReport> {
  return auditFilehubStore(gbrain, input, opts);
}

export function renderFilehubCheck(report: FilehubCheckReport): { lines: string[]; exitCode?: number } {
  const inv = report.coverage.files.inventory;
  const extras = inv
    ? [
        `  inventory: registered=${inv.registered_current_assets}, owner_unindexed=${inv.owner_unindexed_files} (root=${inv.owner_root_unindexed_files}), top_loose=${inv.top_level_loose_files.length}, top_dirs=${inv.top_level_nonstandard_dirs.length}, archive=${inv.archive_files}, bundles=${inv.verified_bundles}, support_files=${inv.support_path_files}, excluded=${inv.excluded_paths.length}, unreadable=${inv.unreadable_paths.length}, truncated=${inv.truncated}`,
      ]
    : [];
  return renderAuditReport("filehub check", report.status, report.findings, extras);
}
