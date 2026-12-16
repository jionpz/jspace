// application/filehub/index-parse.ts — unified parser for owner index.md current/history/reference semantics.
import { portabilityIssues } from "../../core/contracts/paths.ts";
import { parseMarkdown, serializeFrontmatter } from "../../core/markdown/frontmatter.ts";

export const ASSET_HISTORY_START = "<!-- JSPACE:ASSET-HISTORY:START -->";
export const ASSET_HISTORY_END = "<!-- JSPACE:ASSET-HISTORY:END -->";
export const ASSET_REFERENCES_START = "<!-- JSPACE:ASSET-REFERENCES:START -->";
export const ASSET_REFERENCES_END = "<!-- JSPACE:ASSET-REFERENCES:END -->";
export const ASSET_NAV_START = "<!-- JSPACE:ASSET-NAV:START -->";
export const ASSET_NAV_END = "<!-- JSPACE:ASSET-NAV:END -->";

export interface CurrentRow { path: string; type: string; date: string; slug: string; line: number; }
export interface HistoryRow { path: string; slug: string; label: string; line: number; }
export type ReferenceTargetKind = "relative" | "external" | "anchor";
export interface ReferenceRow {
  target: string; kind: ReferenceTargetKind; slug?: string;
  digest?: { algorithm: "sha256" | "bundle-sha256"; value: string }; line: number;
}
export type IndexIssueCode =
  | "history_unregistered" | "history_entry_invalid" | "reference_entry_invalid"
  | "reference_digest_without_slug" | "reference_digest_invalid"
  | "marker_duplicate" | "marker_nested" | "marker_mismatched" | "marker_reverse" | "marker_unclosed"
  | "support_path_invalid";
export interface IndexIssue { code: IndexIssueCode; line: number; message: string; }
export interface ParsedOwnerIndex {
  current: CurrentRow[]; history: HistoryRow[]; references: ReferenceRow[]; issues: IndexIssue[]; unmarkedLinks: number;
  supportPaths: string[];
}
export interface ExpectedOwnershipRow { ownerRoot: string; relPath: string; slug: string; }

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HISTORY_LINE_RE = /^\s*[-*+]\s+(.*)$/;
const LINK_RE = /\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\)/;
const SLUG_RE = /^assets\/[^/\s]+\/[^/\s]+$/;
const DIGEST_RE = /`((?:sha256|bundle-sha256):([^`]*))`/;
type Region = "history" | "references" | "nav" | null;

function fenceOpens(line: string): { char: string; len: number } | null {
  const m = FENCE_RE.exec(line);
  if (!m || (m[2][0] === "`" && m[3].includes("`"))) return null;
  return { char: m[2][0], len: m[2].length };
}

function cleanCell(value: string): string {
  let c = value.trim();
  const span = c.match(/^(`+)([\s\S]*)\1$/);
  if (span) c = span[2].trim();
  const wiki = c.match(/^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]$/);
  if (wiki) return wiki[1].trim();
  const md = c.match(/^\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\)$/);
  if (md) c = (md[1] ?? md[2] ?? "").trim();
  return c.replace(/^<|>$/g, "").trim();
}

function tableCells(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith("|") || !t.endsWith("|")) return null;
  const cells: string[] = [];
  let cur = "", sq = 0, pa = 0, esc = false;
  for (const ch of t.slice(1, -1)) {
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === "\\") { cur += ch; esc = true; continue; }
    if (ch === "[") sq++; else if (ch === "]") sq = Math.max(0, sq - 1);
    else if (ch === "(") pa++; else if (ch === ")") pa = Math.max(0, pa - 1);
    if (ch === "|" && sq === 0 && pa === 0) { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseCurrentRow(line: string, lineNo: number): CurrentRow | null {
  const cells = tableCells(line);
  if (!cells || cells.length !== 4) return null;
  const path = cleanCell(cells[0] ?? ""), type = cleanCell(cells[1] ?? ""), date = cleanCell(cells[2] ?? ""), slug = cleanCell(cells[3] ?? "");
  return path && SLUG_RE.test(slug) ? { path, type, date, slug, line: lineNo } : null;
}

function parseBullet(line: string) {
  const b = HISTORY_LINE_RE.exec(line);
  const body = b?.[1] ?? "";
  const link = b ? LINK_RE.exec(body) : null;
  if (!link) return null;
  const idx = body.indexOf(link[0]);
  return { label: (link[1] ?? "").trim(), target: (link[2] ?? link[3] ?? "").trim(), rest: idx < 0 ? body : body.slice(idx + link[0].length) };
}

function backtickedSlug(rest: string): string | null {
  for (const m of rest.matchAll(/`([^`]+)`/g)) if (SLUG_RE.test((m[1] ?? "").trim())) return m[1]!.trim();
  return null;
}

function markerFor(trimmed: string): { kind: "history" | "references" | "nav"; open: boolean } | null {
  if (trimmed === ASSET_HISTORY_START) return { kind: "history", open: true };
  if (trimmed === ASSET_HISTORY_END) return { kind: "history", open: false };
  if (trimmed === ASSET_REFERENCES_START) return { kind: "references", open: true };
  if (trimmed === ASSET_REFERENCES_END) return { kind: "references", open: false };
  if (trimmed === ASSET_NAV_START) return { kind: "nav", open: true };
  if (trimmed === ASSET_NAV_END) return { kind: "nav", open: false };
  return null;
}

export function parseOwnerIndex(raw: string): ParsedOwnerIndex {
  const current: CurrentRow[] = [], history: HistoryRow[] = [], references: ReferenceRow[] = [], issues: IndexIssue[] = [];
  let unmarkedLinks = 0, fence: { char: string; len: number } | null = null, inComment = false, region: Region = null;
  const seen = new Set<Region>(), issue = (code: IndexIssueCode, line: number, message: string) => issues.push({ code, line, message });

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "", lineNo = i + 1, trimmed = rawLine.trim();
    if (!fence && !inComment) {
      const m = markerFor(trimmed);
      if (m) {
        if (m.open) {
          if (region !== null) issue("marker_nested", lineNo, `marker for ${m.kind} opens inside a ${region} block`);
          else if (seen.has(m.kind)) { issue("marker_duplicate", lineNo, `${m.kind} marker block appears more than once`); region = m.kind; }
          else { seen.add(m.kind); region = m.kind; }
        } else if (region === null) issue("marker_reverse", lineNo, `${m.kind} end marker has no matching start marker`);
        else if (region !== m.kind) issue("marker_mismatched", lineNo, `${m.kind} end marker closes a ${region} block`);
        else region = null;
        continue;
      }
    }
    if (fence) {
      const m = FENCE_RE.exec(rawLine);
      if (m && m[2][0] === fence.char && m[2].length >= fence.len && m[3].trim() === "") fence = null;
      continue;
    }
    if (inComment) { if (rawLine.includes("-->")) inComment = false; continue; }
    const open = fenceOpens(rawLine);
    if (open) { fence = open; continue; }
    const cAt = rawLine.indexOf("<!--");
    if (cAt >= 0) { if (!rawLine.slice(cAt).includes("-->")) inComment = true; continue; }
    if (trimmed.startsWith(">")) continue;

    if (region === "history") {
      if (!trimmed) continue;
      const b = parseBullet(rawLine);
      if (!b || !b.target) { issue("history_entry_invalid", lineNo, "history entry must be a single Markdown bullet link"); continue; }
      const slug = backtickedSlug(b.rest);
      if (!slug) { issue("history_unregistered", lineNo, "history link has no asset slug"); continue; }
      history.push({ path: b.target, slug, label: b.label, line: lineNo });
      continue;
    }
    if (region === "references") {
      if (!trimmed) continue;
      const b = parseBullet(rawLine);
      if (!b || !b.target) { issue("reference_entry_invalid", lineNo, "reference entry must be a single Markdown bullet link"); continue; }
      const slug = backtickedSlug(b.rest), dm = DIGEST_RE.exec(b.rest);
      let digest: ReferenceRow["digest"];
      if (dm) {
        const algorithm = (dm[1] ?? "").startsWith("bundle-") ? "bundle-sha256" : "sha256", val = (dm[2] ?? "").trim();
        if (!/^[0-9a-f]{64}$/.test(val)) issue("reference_digest_invalid", lineNo, `${algorithm} digest invalid`);
        else if (!slug) issue("reference_digest_without_slug", lineNo, "digest needs an asset slug");
        else digest = { algorithm, value: val };
      }
      const kind: ReferenceTargetKind = b.target.startsWith("#") ? "anchor" : /^[a-z][a-z0-9+.-]*:/i.test(b.target) ? "external" : "relative";
      references.push({ target: b.target, kind, ...(slug ? { slug } : {}), ...(digest ? { digest } : {}), line: lineNo });
      continue;
    }
    if (region === "nav") continue;
    const row = parseCurrentRow(rawLine, lineNo);
    if (row) current.push(row);
    else if (trimmed && HISTORY_LINE_RE.test(rawLine) && LINK_RE.test(rawLine)) unmarkedLinks++;
  }
  if (region !== null) issue("marker_unclosed", lines.length, `${region} marker block is never closed`);

  const supportPaths: string[] = [];
  const md = parseMarkdown(raw);
  const rawSupport = md.lists.support_paths ?? (md.fields.support_paths ? [md.fields.support_paths] : []);
  for (const entry of rawSupport) {
    const norm = normalizeIndexRelPath(entry).replace(/\/+$/, "");
    if (
      !norm ||
      norm.startsWith("/") ||
      norm.split("/").includes("..") ||
      norm === "index.md" ||
      norm === ".jspace" ||
      norm.startsWith(".jspace/") ||
      portabilityIssues(norm).length > 0
    ) {
      issue("support_path_invalid", 1, `invalid support_paths entry: ${entry}`);
      continue;
    }
    if (!supportPaths.includes(norm)) supportPaths.push(norm);
  }

  return { current, history, references, issues, unmarkedLinks, supportPaths };
}

export const normalizeIndexRelPath = (value: string): string =>
  value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");

export function resolveOwnerIndexPath(ownerRoot: string, rawPath: string): string {
  const root = normalizeIndexRelPath(ownerRoot).replace(/\/+$/, ""), norm = normalizeIndexRelPath(rawPath);
  return norm.startsWith(`${root}/`) || norm.startsWith("projects/") || norm.startsWith("areas/") || norm.startsWith("archive/")
    ? norm : normalizeIndexRelPath(`${root}/${norm}`);
}

export function ownerRootFromIndexPath(indexPath: string): string {
  const norm = normalizeIndexRelPath(indexPath);
  if (norm.endsWith("/index.md")) return norm.slice(0, -"/index.md".length);
  const s = norm.lastIndexOf("/");
  return s >= 0 ? norm.slice(0, s) : "";
}

export const parseCurrentOwnershipLine = (lineText: string): CurrentRow | null =>
  /[\r\n]/.test(lineText) ? null : parseCurrentRow(lineText, 1);

export function ownershipRowMatchIssue(row: CurrentRow, expected: ExpectedOwnershipRow): string | null {
  if (row.slug !== expected.slug) return `row slug ${row.slug} does not match expected ${expected.slug}`;
  const rawNorm = normalizeIndexRelPath(row.path), pIssues = portabilityIssues(rawNorm);
  if (pIssues.length) return `row path ${row.path} is invalid: ${pIssues.join("; ")}`;
  const resolved = resolveOwnerIndexPath(expected.ownerRoot, row.path), expRel = normalizeIndexRelPath(expected.relPath);
  return resolved === expRel ? null : `row path resolves to ${resolved}, expected ${expRel}`;
}

export function isCurrentOwnershipLine(content: string, lineText: string, expected?: ExpectedOwnershipRow): boolean {
  const parsed = parseOwnerIndex(content);
  if (!parsed.current.length) return false;
  const byLine = new Map(parsed.current.map((r) => [r.line, r]));
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== lineText) continue;
    const row = byLine.get(i + 1);
    if (row && (!expected || ownershipRowMatchIssue(row, expected) === null)) return true;
  }
  return false;
}

function findIndexTableAnchors(lines: string[]): { separatorLine: number | null; firstMarkerLine: number | null } {
  let fence: { char: string; len: number } | null = null, inComment = false, region: Region = null;
  let separatorLine: number | null = null, firstMarkerLine: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "", lineNo = i + 1, t = raw.trim();
    if (!fence && !inComment) {
      const m = markerFor(t);
      if (m) { if (firstMarkerLine === null) firstMarkerLine = lineNo; region = m.open ? m.kind : null; continue; }
    }
    if (fence) { const m = FENCE_RE.exec(raw); if (m && m[2][0] === fence.char && m[2].length >= fence.len && m[3].trim() === "") fence = null; continue; }
    if (inComment) { if (raw.includes("-->")) inComment = false; continue; }
    const open = fenceOpens(raw);
    if (open) { fence = open; continue; }
    const cAt = raw.indexOf("<!--");
    if (cAt >= 0) { if (!raw.slice(cAt).includes("-->")) inComment = true; continue; }
    if (t.startsWith(">") || region !== null) continue;
    const cells = tableCells(raw);
    if (separatorLine === null && cells?.length === 4 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()))) separatorLine = lineNo;
  }
  return { separatorLine, firstMarkerLine };
}

export function ensureCurrentIndexRow(rawContent: string, indexLine: string, expected: ExpectedOwnershipRow): { content: string; changed: boolean } {
  if (/[\r\n]/.test(indexLine) || !indexLine.trim()) throw new Error("index line must be one non-empty physical line");
  const cand = parseCurrentOwnershipLine(indexLine);
  if (!cand) throw new Error("index line must be a valid 4-column current ownership table row");
  const mIssue = ownershipRowMatchIssue(cand, expected);
  if (mIssue) throw new Error(`index line ${mIssue}`);
  if (isCurrentOwnershipLine(rawContent, indexLine, expected)) return { content: rawContent, changed: false };

  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  const expNorm = normalizeIndexRelPath(expected.relPath);
  for (const r of parsed.current) {
    if (resolveOwnerIndexPath(expected.ownerRoot, r.path) === expNorm || r.slug === expected.slug) {
      throw new Error(`index already contains a conflicting current ownership row at line ${r.line} (${r.path}, ${r.slug})`);
    }
  }
  for (const h of parsed.history) {
    const hPath = resolveOwnerIndexPath(expected.ownerRoot, h.path);
    if (h.slug === expected.slug || hPath === expNorm) {
      throw new Error(`index history block already records ${h.slug} (${hPath}) at line ${h.line}; cannot also register in current table`);
    }
  }

  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  const stripped = rawContent.endsWith("\r\n") ? rawContent.slice(0, -2) : rawContent.endsWith("\n") ? rawContent.slice(0, -1) : rawContent;
  const lines = rawContent === "" ? [] : stripped.split(/\r?\n/);

  if (parsed.current.length) lines.splice(parsed.current[parsed.current.length - 1]!.line, 0, indexLine);
  else {
    const { separatorLine, firstMarkerLine } = findIndexTableAnchors(lines);
    if (separatorLine !== null) lines.splice(separatorLine, 0, indexLine);
    else {
      const tbl = ["| Path | Type | Date | Asset Slug |", "| --- | --- | --- | --- |", indexLine];
      if (firstMarkerLine !== null) {
        const idx = firstMarkerLine - 1, ins: string[] = [];
        if (idx > 0 && lines[idx - 1] !== "") ins.push("");
        lines.splice(idx, 0, ...ins, ...tbl, "");
      } else {
        if (lines.length && lines[lines.length - 1] !== "") lines.push("");
        lines.push(...tbl);
      }
    }
  }
  const next = lines.join(eol) + eol;
  if (!isCurrentOwnershipLine(next, indexLine, expected) || parseOwnerIndex(next).issues.length) {
    throw new Error("failed to splice a valid current ownership row into owner index");
  }
  return { content: next, changed: true };
}

export interface ExpectedReferenceRow {
  target: string;
  slug: string;
  digest: { algorithm: "sha256" | "bundle-sha256"; value: string };
}

function findMarkerBlockEndLine(lines: string[], targetKind: "history" | "references"): number | null {
  let fence: { char: string; len: number } | null = null, inComment = false, region: Region = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "", lineNo = i + 1, t = raw.trim();
    if (!fence && !inComment) {
      const m = markerFor(t);
      if (m) {
        if (m.open) region = m.kind;
        else if (region === m.kind) {
          if (m.kind === targetKind) return lineNo;
          region = null;
        }
        continue;
      }
    }
    if (fence) { const m = FENCE_RE.exec(raw); if (m && m[2][0] === fence.char && m[2].length >= fence.len && m[3].trim() === "") fence = null; continue; }
    if (inComment) { if (raw.includes("-->")) inComment = false; continue; }
    const open = fenceOpens(raw);
    if (open) { fence = open; continue; }
    const cAt = raw.indexOf("<!--");
    if (cAt >= 0 && !raw.slice(cAt).includes("-->")) inComment = true;
  }
  return null;
}

function splitContentLines(rawContent: string): { eol: string; lines: string[] } {
  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  const stripped = rawContent.endsWith("\r\n") ? rawContent.slice(0, -2) : rawContent.endsWith("\n") ? rawContent.slice(0, -1) : rawContent;
  return { eol, lines: rawContent === "" ? [] : stripped.split(/\r?\n/) };
}

export function ensureReferenceIndexRow(
  rawContent: string,
  refLine: string,
  expected: ExpectedReferenceRow,
): { content: string; changed: boolean } {
  if (/[\r\n]/.test(refLine) || !refLine.trim()) throw new Error("reference line must be one non-empty physical line");
  const probe = parseOwnerIndex(`${ASSET_REFERENCES_START}\n${refLine}\n${ASSET_REFERENCES_END}\n`);
  if (probe.issues.length || probe.references.length !== 1) {
    throw new Error(`reference line invalid: ${probe.issues.map((i) => i.message).join("; ") || "expected one reference"}`);
  }
  const ref = probe.references[0]!;
  if (
    normalizeIndexRelPath(ref.target) !== normalizeIndexRelPath(expected.target) ||
    ref.slug !== expected.slug ||
    ref.digest?.algorithm !== expected.digest.algorithm ||
    ref.digest?.value !== expected.digest.value
  ) {
    throw new Error("reference line does not match expected target, slug, and digest");
  }

  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) {
    throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  const hasMatch = (rows: readonly ReferenceRow[]): boolean =>
    rows.some(
      (r) =>
        normalizeIndexRelPath(r.target) === normalizeIndexRelPath(expected.target) &&
        r.slug === expected.slug &&
        r.digest?.algorithm === expected.digest.algorithm &&
        r.digest?.value === expected.digest.value,
    );
  if (hasMatch(parsed.references)) return { content: rawContent, changed: false };

  const { eol, lines } = splitContentLines(rawContent);
  const endLine = findMarkerBlockEndLine(lines, "references");
  if (endLine !== null) {
    lines.splice(endLine - 1, 0, refLine);
  } else {
    if (lines.length && lines[lines.length - 1] !== "") lines.push("");
    lines.push("## References", "", ASSET_REFERENCES_START, refLine, ASSET_REFERENCES_END);
  }
  const next = lines.join(eol) + eol;
  const reparsed = parseOwnerIndex(next);
  if (reparsed.issues.length || !hasMatch(reparsed.references)) {
    throw new Error("failed to splice a valid reference row into owner index");
  }
  return { content: next, changed: true };
}

export function replaceCurrentIndexRow(
  rawContent: string,
  oldSlug: string,
  newIndexLine: string,
  expected: ExpectedOwnershipRow,
): { content: string; changed: boolean } {
  if (/[\r\n]/.test(newIndexLine) || !newIndexLine.trim()) throw new Error("index line must be one non-empty physical line");
  const cand = parseCurrentOwnershipLine(newIndexLine);
  if (!cand) throw new Error("index line must be a valid 4-column current ownership table row");
  const mIssue = ownershipRowMatchIssue(cand, expected);
  if (mIssue) throw new Error(`index line ${mIssue}`);
  if (isCurrentOwnershipLine(rawContent, newIndexLine, expected)) return { content: rawContent, changed: false };

  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) {
    throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  const existing = parsed.current.find((r) => r.slug === oldSlug);
  if (!existing) throw new Error(`cannot replace missing current ownership row for ${oldSlug}`);

  const { eol, lines } = splitContentLines(rawContent);
  lines[existing.line - 1] = newIndexLine;
  const next = lines.join(eol) + eol;
  if (!isCurrentOwnershipLine(next, newIndexLine, expected) || parseOwnerIndex(next).issues.length) {
    throw new Error("failed to replace current ownership row in owner index");
  }
  return { content: next, changed: true };
}

export function moveCurrentRowToHistory(
  rawContent: string,
  oldSlug: string,
  historyLine: string,
): { content: string; changed: boolean } {
  if (/[\r\n]/.test(historyLine) || !historyLine.trim()) throw new Error("history line must be one non-empty physical line");
  const probe = parseOwnerIndex(`${ASSET_HISTORY_START}\n${historyLine}\n${ASSET_HISTORY_END}\n`);
  if (probe.issues.length || probe.history.length !== 1 || probe.history[0]?.slug !== oldSlug) {
    throw new Error(`history line invalid for ${oldSlug}: ${probe.issues.map((i) => i.message).join("; ") || "slug mismatch"}`);
  }

  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) {
    throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  const currentMatches = parsed.current.filter((r) => r.slug === oldSlug);
  const alreadyHistory = parsed.history.some((h) => h.slug === oldSlug);
  if (currentMatches.length === 0 && alreadyHistory) return { content: rawContent, changed: false };

  const { eol, lines } = splitContentLines(rawContent);
  for (const row of [...currentMatches].sort((a, b) => b.line - a.line)) {
    lines.splice(row.line - 1, 1);
  }
  if (!alreadyHistory) {
    const endLine = findMarkerBlockEndLine(lines, "history");
    if (endLine !== null) {
      lines.splice(endLine - 1, 0, historyLine);
    } else {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push("## History", "", ASSET_HISTORY_START, historyLine, ASSET_HISTORY_END);
    }
  }
  const next = lines.join(eol) + eol;
  const reparsed = parseOwnerIndex(next);
  if (reparsed.issues.length || reparsed.current.some((r) => r.slug === oldSlug) || !reparsed.history.some((h) => h.slug === oldSlug)) {
    throw new Error("failed to move current row to history block");
  }
  return { content: next, changed: true };
}

export function rewriteReferenceTarget(
  rawContent: string,
  match: { oldTarget: string; oldSlug?: string },
  next: { newTarget: string; newSlug?: string },
): { content: string; changed: boolean } {
  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) {
    throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  const oldNorm = normalizeIndexRelPath(match.oldTarget);
  const targets = parsed.references.filter(
    (r) =>
      r.kind === "relative" &&
      (normalizeIndexRelPath(r.target.split("#")[0] ?? "") === oldNorm || (match.oldSlug !== undefined && r.slug === match.oldSlug)),
  );
  if (targets.length === 0) return { content: rawContent, changed: false };

  const { eol, lines } = splitContentLines(rawContent);
  let changed = false;
  for (const ref of targets) {
    const lineIdx = ref.line - 1;
    const orig = lines[lineIdx] ?? "";
    const anchorIdx = ref.target.indexOf("#");
    const suffix = anchorIdx >= 0 ? ref.target.slice(anchorIdx) : "";
    let updatedLine = orig.replace(LINK_RE, (_full, label: string, angled?: string) => {
      const dest = `${next.newTarget}${suffix}`;
      return angled !== undefined ? `[${label}](<${dest}>)` : `[${label}](${dest})`;
    });
    if (match.oldSlug && next.newSlug && match.oldSlug !== next.newSlug) {
      updatedLine = updatedLine.replace(`\`${match.oldSlug}\``, `\`${next.newSlug}\``);
    }
    if (updatedLine !== orig) {
      lines[lineIdx] = updatedLine;
      changed = true;
    }
  }
  if (!changed) return { content: rawContent, changed: false };
  const out = lines.join(eol) + eol;
  const reparsed = parseOwnerIndex(out);
  if (reparsed.issues.length) throw new Error("rewriting reference target produced invalid index structure");
  return { content: out, changed: true };
}

/** Check whether a FileHub-relative path falls under an owner's declared `support_paths:`. */
export function isSupportPath(
  ownerRootRel: string,
  relPath: string,
  supportPaths: readonly string[],
): boolean {
  if (!supportPaths.length) return false;
  const ownerNorm = normalizeIndexRelPath(ownerRootRel).replace(/\/+$/, "");
  const relNorm = normalizeIndexRelPath(relPath).replace(/\/+$/, "");
  let relFromOwner = "";
  if (relNorm.startsWith(`${ownerNorm}/`)) {
    relFromOwner = relNorm.slice(ownerNorm.length + 1);
  } else if (
    relNorm &&
    !relNorm.startsWith("projects/") &&
    !relNorm.startsWith("areas/") &&
    !relNorm.startsWith("resources/") &&
    !relNorm.startsWith("archive/")
  ) {
    relFromOwner = relNorm;
  }
  if (!relFromOwner) return false;
  return supportPaths.some((sp) => {
    const spNorm = normalizeIndexRelPath(sp).replace(/\/+$/, "");
    return spNorm !== "" && (relFromOwner === spNorm || relFromOwner.startsWith(`${spNorm}/`));
  });
}

/** Idempotently add an owner-relative path to frontmatter `support_paths:` without altering body blocks. */
export function ensureSupportPathInIndex(
  rawContent: string,
  supportRelFromOwner: string,
): { content: string; changed: boolean } {
  if (/[\r\n]/.test(supportRelFromOwner) || !supportRelFromOwner.trim()) {
    throw new Error("support_path must be a non-empty single line");
  }
  const normSp = normalizeIndexRelPath(supportRelFromOwner).replace(/\/+$/, "");
  if (
    !normSp ||
    normSp.startsWith("/") ||
    normSp.split("/").includes("..") ||
    normSp === "index.md" ||
    normSp === ".jspace" ||
    normSp.startsWith(".jspace/") ||
    portabilityIssues(normSp).length > 0
  ) {
    throw new Error(`invalid support_path relative to owner: ${supportRelFromOwner}`);
  }

  const parsed = parseOwnerIndex(rawContent);
  if (parsed.issues.length) {
    throw new Error(`refusing to update index with structural issue(s): ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  if (parsed.supportPaths.includes(normSp)) {
    return { content: rawContent, changed: false };
  }

  const md = parseMarkdown(rawContent);
  const nextFields: Record<string, string> = { ...md.fields };
  delete nextFields.support_paths;

  const nextLists: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(md.lists)) {
    if (k !== "support_paths") nextLists[k] = [...v];
  }
  if (md.tags.length > 0 && !nextLists.tags) {
    nextLists.tags = [...md.tags];
  }
  nextLists.support_paths = [...new Set([...parsed.supportPaths, normSp])].sort();

  const next = serializeFrontmatter(nextFields, nextLists) + md.body;
  const reparsed = parseOwnerIndex(next);
  if (reparsed.issues.length || !reparsed.supportPaths.includes(normSp)) {
    throw new Error("failed to declare support_paths in owner index frontmatter");
  }
  return { content: next, changed: true };
}
