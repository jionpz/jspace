// application/memory/check.ts — thin wrapper over shared cross-store audit core.
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import {
  auditMemoryStore,
  renderAuditReport,
  type MemoryCheckOptions,
  type MemoryCheckReport,
} from "../diagnostics/deep-audit.ts";

export type { MemoryCheckOptions, MemoryCheckReport };

export async function memoryCheck(
  gbrain: GbrainDeps,
  filehubRoot: string | null,
  opts: MemoryCheckOptions = {},
): Promise<MemoryCheckReport> {
  return auditMemoryStore(gbrain, filehubRoot, opts);
}

export function renderMemoryCheck(report: MemoryCheckReport): { lines: string[]; exitCode?: number } {
  return renderAuditReport("memory check", report.status, report.findings, [
    `filehub: ${report.coverage.filehub.state}`,
    `owners: ${report.coverage.owners.state}`,
  ]);
}
