// core/markdown/managed-block.ts — pure, fence-aware, byte-conservative
// managed-block utilities (`<!-- ... -->`) shared across workbench AGENTS.md,
// filehub READMEs, and build-time template rendering.

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const BOM = "\uFEFF";
const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/;

export function fenceOpens(line: string): { char: string; len: number } | null {
  const m = FENCE_RE.exec(line);
  if (!m) return null;
  const [, , run, info] = m;
  if (run[0] === "`" && info.includes("`")) return null;
  return { char: run[0], len: run.length };
}

export function fenceCloses(line: string, open: { char: string; len: number }): boolean {
  const m = FENCE_RE.exec(line);
  if (!m) return false;
  const [, , run, rest] = m;
  return run[0] === open.char && run.length >= open.len && rest.trim() === "";
}

/** Start offsets of standalone marker lines, skipping fenced code examples. */
export function markerLineStarts(content: string, needle: string): number[] {
  const out: number[] = [];
  let at = 0;
  let fence: { char: string; len: number } | null = null;
  for (const raw of content.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence === null) {
      const open = fenceOpens(line);
      if (open) fence = open;
      else if (line.trim() === needle) out.push(at + line.indexOf(needle));
    } else if (fenceCloses(line, fence)) {
      fence = null;
    }
    at += raw.length + 1;
  }
  return out;
}

export type BlockState =
  | { kind: "none" }
  | { kind: "ok"; block: string }
  | { kind: "malformed"; reason: string };

/** Read-only probe. Distinguishes "no markers" from damaged markers so callers
 *  can insert safely or refuse without guessing. */
export function inspectManagedBlock(content: string, start: string, end: string): BlockState {
  const starts = markerLineStarts(content, start);
  const ends = markerLineStarts(content, end);
  if (starts.length === 0 && ends.length === 0) return { kind: "none" };
  if (starts.length === 0 || ends.length === 0) {
    return { kind: "malformed", reason: "only one marker present" };
  }
  if (starts.length > 1 || ends.length > 1) return { kind: "malformed", reason: "duplicate markers" };
  const startIdx = starts[0];
  const endIdx = ends[0];
  if (endIdx < startIdx) return { kind: "malformed", reason: "end marker appears before start marker" };
  return { kind: "ok", block: content.slice(startIdx, endIdx + end.length) };
}

export function afterFrontmatterOffset(content: string): number {
  const bom = content.startsWith(BOM) ? BOM.length : 0;
  const fm = FRONTMATTER_RE.exec(content.slice(bom));
  return bom + (fm ? fm[0].length : 0);
}

export interface ReplaceBlockOptions {
  insertAt?: "after-frontmatter" | "top";
  blankLineAfterInsert?: boolean;
}

/** Replace the managed block, or insert it when absent while preserving every
 *  other byte. Throws on a malformed marker pair. */
export function replaceManagedBlock(
  content: string,
  start: string,
  end: string,
  block: string,
  opts: ReplaceBlockOptions = {},
): string {
  const state = inspectManagedBlock(content, start, end);
  if (state.kind === "malformed") throw new Error(`malformed managed block: ${state.reason}`);
  if (state.kind === "none") {
    const at = opts.insertAt === "top" ? 0 : afterFrontmatterOffset(content);
    const nl = content.includes("\r\n") ? "\r\n" : "\n";
    const sep = opts.blankLineAfterInsert === false ? nl : `${nl}${nl}`;
    return `${content.slice(0, at)}${block}${sep}${content.slice(at)}`;
  }
  const startIdx = markerLineStarts(content, start)[0];
  const endIdx = markerLineStarts(content, end)[0];
  return `${content.slice(0, startIdx)}${block}${content.slice(endIdx + end.length)}`;
}
