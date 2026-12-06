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
  return renderAuditReport("filehub check", report.status, report.findings);
}
