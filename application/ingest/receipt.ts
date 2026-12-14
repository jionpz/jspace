import { join } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { localStamp } from "../time.ts";

export interface ClassificationReceiptV1 {
  schema_version: 1;
  id: string;
  recordedAt: string;
  source: string;
  owner: string;
  policyRevision: number | null;
  decisionSource: string;
  conceptId: string | null;
  ruleIds: string[];
  candidates: string[];
  target: string;
  outcome: "committed" | "referenced" | "staged_pending" | "blocked" | "duplicate" | "failed";
  reason?: string;
  authoritativeSlug?: string;
  evidence: string[];
}

export const INGEST_RECEIPTS_DIR = join(CONFIG_DIR, "state", "ingest", "receipts");

export function recordClassificationReceipt(
  workbenchRoot: string,
  receipt: Omit<ClassificationReceiptV1, "schema_version" | "id" | "recordedAt">,
): ClassificationReceiptV1 {
  const full: ClassificationReceiptV1 = {
    schema_version: 1,
    id: crypto.randomUUID(),
    recordedAt: localStamp(),
    ...receipt,
  };
  writeBytesAtomic(join(workbenchRoot, INGEST_RECEIPTS_DIR, `${full.id}.json`), JSON.stringify(full, null, 2) + "\n");
  return full;
}
