// application/workspace/agents-block.ts — JSpace block embed/extract utilities.
// JSpace does NOT own the whole workbench AGENTS.md. Like Trellis's
// `<!-- TRELLIS:START -->` pattern, jspace manages only the text between
// `<!-- JSPACE:START -->` and `<!-- JSPACE:END -->`; everything outside that
// block belongs to the user and is never overwritten or deleted.
import { join } from "node:path";
import { inspectManagedBlock, replaceManagedBlock } from "../../core/markdown/managed-block.ts";

export const JSPACE_BLOCK_START = "<!-- JSPACE:START -->";
export const JSPACE_BLOCK_END = "<!-- JSPACE:END -->";

/** Extract the JSpace block (marker lines inclusive) from an AGENTS.md body,
 *  or null when the markers are absent or malformed (keep as user-owned). */
export function extractAgentsBlock(content: string): string | null {
  const state = inspectManagedBlock(content, JSPACE_BLOCK_START, JSPACE_BLOCK_END);
  return state.kind === "ok" ? state.block : null;
}

/** Replace the JSpace block in `content` with `block` (marker lines included).
 *  When no block exists, insert it at the top of the document. Throws when
 *  markers are malformed (never mutate a damaged file). */
export function replaceAgentsBlock(content: string, block: string): string {
  const state = inspectManagedBlock(content, JSPACE_BLOCK_START, JSPACE_BLOCK_END);
  if (state.kind === "malformed") {
    throw new Error(
      `AGENTS.md has a malformed JSPACE block (${state.reason}); refusing to touch user content`,
    );
  }
  return replaceManagedBlock(content, JSPACE_BLOCK_START, JSPACE_BLOCK_END, block, {
    insertAt: "top",
    blankLineAfterInsert: false,
  });
}

/** The workbench-relative AGENTS.md path. */
function agentsRel(): string {
  return "AGENTS.md";
}

/** Absolute AGENTS.md path under a workbench root. */
export function agentsPath(root: string): string {
  return join(root, agentsRel());
}
