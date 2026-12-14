// core/markdown/frontmatter.ts — canonical YAML-subset frontmatter parser,
// offset locator, stripper, and serializer shared across memory, filehub,
// ingest, context, and build scripts. Side-effect-free (no fs/path imports).

export interface FrontmatterRange {
  /** Byte/char offset right after the opening `---\r?\n` line. */
  openLen: number;
  /** Char offset where the closing `---` fence line starts. */
  closeLineStart: number;
}

export interface ParsedMarkdown {
  hasFrontmatter: boolean;
  fields: Record<string, string>;
  tags: string[];
  /** Top-level inline/block YAML lists other than `tags`. */
  lists: Record<string, string[]>;
  body: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Locate the opening and closing `---` fence offsets in raw text (preserving
 *  original CRLF/LF offsets for callers that splice into frontmatter). */
export function findFrontmatterRange(content: string): FrontmatterRange | null {
  const open = content.match(/^---\r?\n/);
  if (!open) return null;
  const openLen = open[0].length;
  const rest = content.slice(openLen);
  const close = rest.match(/^(---\r?(?:\n|$))/m) ?? rest.match(/\r?\n---(?=\r?\n|$)/);
  if (!close || close.index === undefined) return null;
  if (rest.slice(close.index, close.index + 3) === "---") {
    return { openLen, closeLineStart: openLen + close.index };
  }
  const newlineLen = rest[close.index] === "\r" ? 2 : 1;
  return { openLen, closeLineStart: openLen + close.index + newlineLen };
}

/** Parse YAML-subset frontmatter and body. Missing or unclosed frontmatter
 *  returns `hasFrontmatter: false` with empty maps and normalized LF body. */
export function parseMarkdown(raw: string): ParsedMarkdown {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (lines[0] !== "---") {
    return { hasFrontmatter: false, fields: {}, tags: [], lists: {}, body: text };
  }
  const end = lines.indexOf("---", 1);
  if (end < 0) {
    return { hasFrontmatter: false, fields: {}, tags: [], lists: {}, body: text };
  }

  const fields: Record<string, string> = {};
  const tags: string[] = [];
  const lists: Record<string, string[]> = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^[ \t]/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const value = match[2];
    if (value.trim() === ">-") {
      const blockLines: string[] = [];
      let next = i + 1;
      while (next < end) {
        const blockLine = lines[next];
        if (blockLine.trim() === "") { blockLines.push(""); next++; continue; }
        if (!/^[ \t]/.test(blockLine)) break;
        blockLines.push(blockLine);
        next++;
      }
      while (blockLines.at(-1) === "") blockLines.pop();
      const nonEmpty = blockLines.filter((line) => line !== "");
      const indent = nonEmpty.length ? Math.min(...nonEmpty.map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0)) : 0;
      const contentLines = blockLines.map((line) => line === "" ? "" : line.slice(indent));
      let folded = "";
      for (let lineIndex = 0; lineIndex < contentLines.length; lineIndex++) {
        const current = contentLines[lineIndex]!;
        if (lineIndex === 0) folded = current;
        else if (current === "") folded += "\n";
        else if (contentLines[lineIndex - 1] === "") folded += current;
        else if (/^[ \t]/.test(current) || /^[ \t]/.test(contentLines[lineIndex - 1]!)) folded += `\n${current}`;
        else folded += ` ${current}`;
      }
      fields[key] = folded;
      i = next - 1;
      continue;
    }
    const inline = value.match(/^\[(.*)\]$/);
    if (inline) {
      const items = inline[1].split(",").map((item) => unquote(item)).filter(Boolean);
      lists[key] = items;
      if (key === "tags") tags.push(...items);
      continue;
    }
    if (value.trim() === "") {
      const items: string[] = [];
      let next = i + 1;
      while (next < end) {
        const l = lines[next];
        if (l.trim() === "" || l.trimStart().startsWith("#")) {
          next++;
          continue;
        }
        // Accept both indented (`  - x`) and flush (`- x`, e.g. SKILL.md triggers)
        // list items, while stopping before `---` or another `key:`.
        if (/^---[ \t]*$/.test(l) || !/^[ \t]*-(?:[ \t]+|$)/.test(l)) break;
        const item = unquote(l.replace(/^[ \t]*-[ \t]*/, ""));
        if (item !== "") items.push(item);
        next++;
      }
      if (items.length > 0) {
        lists[key] = items;
        if (key === "tags") tags.push(...items);
        i = next - 1;
        continue;
      }
    }
    if (key === "tags") continue;
    fields[key] = unquote(value);
  }
  return {
    hasFrontmatter: true,
    fields,
    tags: [...new Set(tags)],
    lists,
    body: lines.slice(end + 1).join("\n"),
  };
}

/** Return the body after leading YAML frontmatter, or `raw` unchanged when
 *  frontmatter is absent or unclosed. */
export function stripFrontmatter(raw: string): string {
  const range = findFrontmatterRange(raw);
  if (range === null) return raw;
  const afterFence = range.closeLineStart + 3;
  if (raw.slice(afterFence, afterFence + 2) === "\r\n") return raw.slice(afterFence + 2);
  if (raw[afterFence] === "\n") return raw.slice(afterFence + 1);
  return raw.slice(afterFence);
}

function formatYamlScalar(value: string): string {
  if (
    value === "" ||
    /[:#\[\]{}&*!|>'"%@`,?]/.test(value) ||
    /^\s|\s$/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

/** Serialize scalar fields and optional string lists into a canonical
 *  `---\n...\n---\n` YAML frontmatter block. */
export function serializeFrontmatter(
  fields: Readonly<Record<string, string>>,
  lists: Readonly<Record<string, readonly string[]>> = {},
): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    lines.push(`${key}: ${formatYamlScalar(value)}`);
  }
  for (const [key, items] of Object.entries(lists)) {
    lines.push(`${key}: [${items.map((item) => formatYamlScalar(item)).join(", ")}]`);
  }
  lines.push("---", "");
  return lines.join("\n");
}
