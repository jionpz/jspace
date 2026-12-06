// application/filehub/weekly-path.ts — resolve the one weekly-report location.
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join, posix } from "node:path";
import { isMondayDate } from "../../core/contracts/weekly-period.ts";
import { parseOwnerIndex } from "./index-parse.ts";
import { decodeUtf8Strict } from "../registry/managed-readme.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";

export const WEEKLY_AREA_ID = "周报";
export const WEEKLY_FILE_SUFFIX = "-周报.md";
export const WEEKLY_SLUG_PREFIX = "assets/周报/";

const INDEX_LIMIT_BYTES = 4 * 1024 * 1024;

export type WeeklyIndexState = "ok" | "missing" | "damaged" | "unreadable" | "symlink" | "not_regular" | "too_large";
export type WeeklyPathState = "default" | "reuse" | "conflict";
export type WeeklyPathCode =
  | "index_damaged" | "index_unreadable" | "area_invalid"
  | "index_path_invalid" | "index_path_missing" | "index_file_mismatch"
  | "index_slug_mismatch" | "duplicate_index_rows" | "file_not_registered"
  | "file_not_regular" | "duplicate_files";

export interface WeeklyPathCandidate { relPath: string; source: "index" | "file"; exists: boolean; line?: number; slug?: string }
export interface WeeklyPathIndex { relPath: string; state: WeeklyIndexState; ready: boolean; issue?: string }
export interface WeeklyPathResolution {
  monday: string; slug: string; defaultRelPath: string; state: WeeklyPathState; code?: WeeklyPathCode;
  relPath?: string; path?: string; index: WeeklyPathIndex; candidates: WeeklyPathCandidate[]; warnings: string[];
}
export type WeeklyPathResult = { ok: true; value: WeeklyPathResolution } | { ok: false; error: string };
export interface WeeklyPathDeps { filehubRoot?: (root: string) => string | null }

export const weeklyFileName = (monday: string): string => `${monday}${WEEKLY_FILE_SUFFIX}`;
export const weeklySlug = (monday: string): string => `${WEEKLY_SLUG_PREFIX}${monday}`;

function lstatOrNull(path: string): Stats | null {
  try { return lstatSync(path); } catch { return null; }
}

function isRegularFileInside(areaPath: string, relPath: string): boolean {
  const parts = relPath.split("/");
  let cur = areaPath;
  for (const dir of parts.slice(0, -1)) {
    cur = join(cur, dir);
    const st = lstatOrNull(cur);
    if (!st?.isDirectory() || st.isSymbolicLink()) return false;
  }
  const st = lstatOrNull(join(cur, parts[parts.length - 1]!));
  return st !== null && st.isFile() && !st.isSymbolicLink();
}

function readIndexBounded(path: string): { state: "ok"; text: string } | { state: Exclude<WeeklyIndexState, "ok">; issue: string } {
  let st: Stats;
  try { st = lstatSync(path); } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing", issue: "owner index does not exist" }
      : { state: "unreadable", issue: `cannot inspect owner index: ${(e as Error).message}` };
  }
  if (st.isSymbolicLink()) return { state: "symlink", issue: "owner index is a symlink" };
  if (!st.isFile()) return { state: "not_regular", issue: "owner index is not a regular file" };
  if (st.size > INDEX_LIMIT_BYTES) return { state: "too_large", issue: `owner index exceeds ${INDEX_LIMIT_BYTES} bytes` };
  try {
    const text = decodeUtf8Strict(readFileSync(path));
    return text === null ? { state: "unreadable", issue: "owner index is not valid UTF-8" } : { state: "ok", text };
  } catch (e) {
    return { state: "unreadable", issue: `cannot read owner index: ${(e as Error).message}` };
  }
}

function normalizeAreaRelative(value: string): string | null {
  let raw = value.trim();
  if (raw.startsWith("./")) raw = raw.slice(2);
  if (!raw || raw.startsWith("/") || raw.includes("\\")) return null;
  const parts = raw.split("/");
  if (parts.length > 2 || parts.some((p) => !p || p === "." || p === "..")) return null;
  if (!parts[parts.length - 1]!.endsWith(WEEKLY_FILE_SUFFIX)) return null;
  if (parts.length === 2 && !/^\d{4}$/.test(parts[0]!)) return null;
  return parts.join("/");
}

function scanWeeklyFiles(areaPath: string, fileName: string): string[] {
  let entries;
  try { entries = readdirSync(areaPath, { withFileTypes: true }); } catch { return []; }
  const found: string[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
    if (e.isFile() && e.name === fileName && isRegularFileInside(areaPath, e.name)) found.push(e.name);
    else if (e.isDirectory() && /^\d{4}$/.test(e.name) && isRegularFileInside(areaPath, `${e.name}/${fileName}`)) {
      found.push(`${e.name}/${fileName}`);
    }
  }
  return found;
}

/** Resolve the one weekly-report location for `monday`. */
export function resolveWeeklyPath(wbRoot: string, monday: string, deps: WeeklyPathDeps = {}): WeeklyPathResult {
  if (!isMondayDate(monday)) return { ok: false, error: "week must be a real Monday date (YYYY-MM-DD)" };
  const filehubRoot = (deps.filehubRoot ?? resolveFilehubRoot)(wbRoot);
  if (filehubRoot === null) {
    return { ok: false, error: "no registered filehub found; register one with: jspace filehub init <path> --register" };
  }

  const slug = weeklySlug(monday);
  const fileName = weeklyFileName(monday);
  const areaRel = `areas/${WEEKLY_AREA_ID}`;
  const defaultRelPath = `${areaRel}/${fileName}`;
  const areaPath = join(filehubRoot, "areas", WEEKLY_AREA_ID);
  const indexRel = `${areaRel}/index.md`;
  const read = readIndexBounded(join(filehubRoot, indexRel));
  const index: WeeklyPathIndex = {
    relPath: indexRel,
    state: read.state,
    ready: read.state === "ok",
    ...(read.state === "ok" ? {} : { issue: read.issue }),
  };
  const candidates: WeeklyPathCandidate[] = [];
  const conflict = (code: WeeklyPathCode, reason: string): WeeklyPathResult => ({
    ok: true,
    value: { monday, slug, defaultRelPath, state: "conflict", code, index, candidates, warnings: [reason] },
  });
  const okPath = (state: "default" | "reuse", relPath: string, path: string): WeeklyPathResult => ({
    ok: true,
    value: { monday, slug, defaultRelPath, state, relPath, path, index, candidates, warnings: [] },
  });

  if (read.state !== "ok" && read.state !== "missing") {
    return conflict(read.state === "unreadable" ? "index_unreadable" : "index_damaged", `owner index cannot be verified (${read.state}): ${read.issue}`);
  }
  const areaStat = lstatOrNull(areaPath);
  if (areaStat === null) return okPath("default", defaultRelPath, join(filehubRoot, defaultRelPath));
  if (areaStat.isSymbolicLink() || !areaStat.isDirectory()) return conflict("area_invalid", `${areaRel} is not a regular directory`);

  const registered: Array<{ relPath: string; line: number; slug: string }> = [];
  const sameFileName: Array<{ line: number; slug: string }> = [];
  if (read.state === "ok") {
    const parsed = parseOwnerIndex(read.text);
    if (parsed.issues.length > 0) {
      return conflict("index_damaged", `owner index has structural issues: ${parsed.issues.map((i) => `${i.code} at line ${i.line}`).join(", ")}`);
    }
    for (const row of parsed.current) {
      const norm = normalizeAreaRelative(row.path);
      if (norm === null) {
        if (row.slug === slug) return conflict("index_path_invalid", `index row at line ${row.line} must point at ${areaRel}/<year?>/${fileName}`);
        continue;
      }
      if (posix.basename(norm) === fileName) sameFileName.push({ line: row.line, slug: row.slug });
      if (row.slug === slug) registered.push({ relPath: norm, line: row.line, slug: row.slug });
    }
  }

  const distinctFiles = [...new Set(scanWeeklyFiles(areaPath, fileName))];
  for (const f of distinctFiles) candidates.push({ relPath: `${areaRel}/${f}`, source: "file", exists: true });
  for (const r of registered) {
    candidates.push({ relPath: `${areaRel}/${r.relPath}`, source: "index", exists: isRegularFileInside(areaPath, r.relPath), line: r.line, slug: r.slug });
  }

  if (registered.length > 1) return conflict("duplicate_index_rows", `the owner index registers ${slug} more than once (lines ${registered.map((r) => r.line).join(", ")})`);
  const slugMismatch = sameFileName.find((r) => r.slug !== slug);
  if (slugMismatch) return conflict("index_slug_mismatch", `index row at line ${slugMismatch.line} points at ${fileName} but uses slug ${slugMismatch.slug}`);
  if (distinctFiles.length > 1) return conflict("duplicate_files", `${fileName} exists in more than one weekly location: ${distinctFiles.join(", ")}`);
  const rootDisk = lstatOrNull(join(areaPath, fileName));
  if (rootDisk !== null && !rootDisk.isFile()) return conflict("file_not_regular", `${defaultRelPath} exists but is not a regular file (symlink or special node)`);

  if (registered.length === 1) {
    const row = registered[0]!;
    if (!isRegularFileInside(areaPath, row.relPath)) {
      return conflict("index_path_missing", `the index registers ${areaRel}/${row.relPath} (line ${row.line}) but that file is missing or not regular`);
    }
    if (distinctFiles.length === 1 && distinctFiles[0] !== row.relPath) {
      return conflict("index_file_mismatch", `the index points at ${areaRel}/${row.relPath} while the file exists at ${areaRel}/${distinctFiles[0]}`);
    }
    return okPath("reuse", `${areaRel}/${row.relPath}`, join(areaPath, ...row.relPath.split("/")));
  }
  if (distinctFiles.length === 1) {
    return conflict("file_not_registered", `an unregistered ${fileName} exists at ${areaRel}/${distinctFiles[0]}; register it in ${indexRel} before writing`);
  }
  return okPath("default", defaultRelPath, join(filehubRoot, defaultRelPath));
}

/** Text rendering for the CLI (no JSON). */
export function renderWeeklyPath(value: WeeklyPathResolution): string[] {
  const lines = [
    `week: ${value.monday}`,
    `slug: ${value.slug}`,
    `state: ${value.state}${value.code === undefined ? "" : ` (${value.code})`}`,
    `index: ${value.index.relPath} — ${value.index.state}${value.index.ready ? "" : " (not ready)"}`,
  ];
  if (value.relPath !== undefined) lines.push(`path: ${value.relPath}`);
  for (const c of value.candidates) lines.push(`  candidate: ${c.relPath} — ${c.source}${c.exists ? "" : " (missing)"}`);
  for (const w of value.warnings) lines.push(`warning: ${w}`);
  if (value.state === "default" && !value.index.ready && value.index.state === "missing") {
    lines.push(`next: create ${value.index.relPath} before writing the report`);
  }
  return lines;
}
