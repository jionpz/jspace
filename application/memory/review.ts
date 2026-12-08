import type { GbrainMorningNote } from "../../core/contracts/gbrain.ts";
import type { CmdResult } from "../commands/command.ts";

export const MORNING_NOTE_LIMIT = 5;

export async function previewMemoryReview(gbrain: GbrainMorningNote, sourceId: string, limit: number): Promise<CmdResult> {
  const result = await gbrain.previewLearned(sourceId, limit);
  if (!result.ok) {
    const unsupported = result.rawCode === "unknown_tool" || result.rawCode === "unknown_operation";
    const code = unsupported ? "unsupported" : result.code;
    const message = unsupported ? "This GBrain installation does not expose learned."
      : code === "timeout" ? "GBrain did not respond within the read budget."
      : code === "migrations_pending" ? "The GBrain learning ledger needs a migration. Check gbrain doctor on the brain host."
      : code === "schema_error" ? "GBrain returned an incompatible Morning Note response. Check the installed version with gbrain --version and consult its Morning Note guide."
      : "Could not read the GBrain Morning Note. Check GBRAIN_BIN or PATH, the registered source, and gbrain doctor.";
    return { exitCode: 1, lines: [], errors: [`${message} Coverage is unknown.`], data: { sourceId, coverage: "unknown", code, message } };
  }

  const { since, coverage, questions } = result;
  const lines = [`GBrain Morning Note preview for ${sourceId}`];
  for (const question of questions) {
    const kind = question.kind === "conflict_found" ? "Conflicting facts" : "Possible duplicate";
    lines.push(`  Item ${question.id} · ${kind} · ${JSON.stringify(question.createdAt)}`);
    lines.push(`    ${JSON.stringify(question.text)}`);
    for (const { slug, proposalId, factId } of question.evidence) {
      const refs = [slug && `page ${JSON.stringify(slug)}`, proposalId && `proposal ${JSON.stringify(proposalId)}`, factId && `fact ${JSON.stringify(factId)}`].filter(Boolean);
      if (refs.length) lines.push(`    Evidence ${refs.join(", ")}`);
    }
  }
  if (!questions.length) lines.push("  No pending questions in the returned items.");
  if (coverage === "partial") lines.push("  Partial coverage. The note reached its item limit, has a conflict backlog, or includes a question across sources.");
  return { lines, data: { sourceId, since, coverage, questions } };
}
