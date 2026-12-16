// core/contracts/asset-context.ts — pure business context contract & helpers for FileHub assets.
// Zero filesystem or process I/O: only depends on core/markdown and core/contracts/paths.
import { parseMarkdown } from "../markdown/frontmatter.ts";
import { portabilityIssues } from "./paths.ts";

export const ASSET_EVIDENCE_STATUSES = [
  "user_stated",
  "recorded_evidence",
  "ai_inferred",
  "unknown",
] as const;
export type AssetEvidenceStatus = (typeof ASSET_EVIDENCE_STATUSES)[number];

export const ASSET_VERSION_STATUSES = [
  "current",
  "superseded",
  "deprecated",
  "archived",
] as const;
export type AssetVersionStatus = (typeof ASSET_VERSION_STATUSES)[number];

export type AssetContextState = "complete" | "partial" | "placeholder" | "missing";

export interface AssetBusinessContext {
  title?: string;
  purpose?: string;
  workstream?: string;
  conceptId?: string;
  producedAt?: string;
  ingestedAt?: string;
  evidenceSource?: string;
  evidenceStatus?: AssetEvidenceStatus;
  docRef?: string;
  supersedes?: string;
  versionStatus?: AssetVersionStatus;
}

export interface ExtractedAssetContext {
  title?: string;
  purpose?: string;
  workstream?: string;
  conceptId?: string;
  producedAt: string;
  ingestedAt?: string;
  evidenceSource?: string;
  evidenceStatus: AssetEvidenceStatus;
  docRef?: string;
  supersedes?: string;
  versionStatus: AssetVersionStatus;
  contextState: AssetContextState;
  degradedReasons: string[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ASSET_SLUG_RE = /^assets\/[^/\s]+\/[^/\s]+$/;
const PLACEHOLDER_ARCHIVED_RE = /^Archived asset from .+$/i;
const PLACEHOLDER_REGISTERED_RE = /^Registered existing asset .+ in place\.?$/i;
const WINDOWS_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const SUPERSEDES_RE = /Supersedes:\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/i;
const PURPOSE_PREFIX_RE = /^(?:[-*+]\s*)?(?:\*\*)?(?:核心要点|用途|摘要)(?:\*\*)?[：:]\s*/;

/** Strict calendar YYYY-MM-DD validation (rejects impossible dates like 2026-02-31). */
export function isIsoDate(value: string): boolean {
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    !Number.isNaN(dt.valueOf()) &&
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** Validate `--produced-at`: must be `"unknown"` or a strict calendar YYYY-MM-DD date. */
export function validateProducedAt(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "unknown" || isIsoDate(trimmed)) return null;
  return 'expected YYYY-MM-DD calendar date or "unknown"';
}

/** Validate `--evidence-status`. */
export function validateAssetEvidenceStatus(value: string): string | null {
  const trimmed = value.trim();
  if ((ASSET_EVIDENCE_STATUSES as readonly string[]).includes(trimmed)) return null;
  return `expected one of ${ASSET_EVIDENCE_STATUSES.join(", ")}`;
}

/** Validate `--supersedes`: must be `assets/<owner>/<leaf>` and never equal `selfSlug`. */
export function validateSupersedesSlug(value: string, selfSlug?: string): string | null {
  const trimmed = value.trim();
  if (!ASSET_SLUG_RE.test(trimmed)) {
    return "expected asset slug format assets/<owner>/<leaf>";
  }
  if (selfSlug && trimmed === selfSlug.trim()) {
    return `asset cannot supersede itself (${trimmed})`;
  }
  return null;
}

/** Collapse newlines, strip HTML comment tokens (`<!--` / `-->`), trim, and cap length. */
export function sanitizeSingleLineField(value: string, maxLen = 240): string {
  const cleaned = value
    .replace(/<!--/g, "")
    .replace(/-->/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trimEnd();
}

/** Return true when a summary is empty or one of the CLI's default placeholder sentences. */
export function isPlaceholderAssetSummary(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_ARCHIVED_RE.test(trimmed) || PLACEHOLDER_REGISTERED_RE.test(trimmed);
}

function versionStatusFromTags(tags: readonly string[]): AssetVersionStatus {
  if (tags.includes("status:superseded")) return "superseded";
  if (tags.includes("status:deprecated")) return "deprecated";
  if (tags.includes("status:archived")) return "archived";
  return "current";
}

function extractBodyTitle(body: string): string | undefined {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) {
      const title = sanitizeSingleLineField(trimmed.slice(2));
      if (title) return title;
    }
  }
  return undefined;
}

function extractBodyPurpose(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    if (/^(?:[-*+]\s*)?(?:\*\*)?Pointer(?:\*\*)?[：:]/i.test(trimmed)) continue;
    if (/^(?:[-*+]\s*)?(?:\*\*)?Supersedes(?:\*\*)?[：:]/i.test(trimmed)) continue;
    if (/^(?:[-*+]\s*)?(?:\*\*)?(?:关联文档|深度抽取产物)(?:\*\*)?[：:]/.test(trimmed)) continue;
    const stripped = sanitizeSingleLineField(trimmed.replace(PURPOSE_PREFIX_RE, ""));
    if (stripped) return stripped;
  }
  return undefined;
}

/** Extract normalized business context and degradation state from a GBrain asset Markdown page. */
export function extractAssetContextFromPage(
  rawMarkdown: string,
  pageTags: readonly string[] = [],
): ExtractedAssetContext {
  const parsed = parseMarkdown(rawMarkdown);
  const allTags = [...new Set([...pageTags, ...parsed.tags])];
  const { fields, body } = parsed;

  const titleRaw = fields.asset_title || fields.title || extractBodyTitle(body) || "";
  const title = sanitizeSingleLineField(titleRaw) || undefined;

  const purposeRaw = fields.purpose || extractBodyPurpose(body) || "";
  const purpose = sanitizeSingleLineField(purposeRaw) || undefined;

  const conceptId = sanitizeSingleLineField(fields.concept_id ?? "") || undefined;
  const workstream = sanitizeSingleLineField(fields.workstream ?? "") || conceptId;

  const rawProduced = (fields.produced_at ?? fields.created_at ?? "").trim();
  const hasExplicitProducedAt = rawProduced !== "" && validateProducedAt(rawProduced) === null;
  const producedAt = hasExplicitProducedAt ? rawProduced : "unknown";

  const rawIngested = (fields.ingested_at ?? "").trim();
  const ingestedAt = rawIngested && isIsoDate(rawIngested) ? rawIngested : undefined;

  const evidenceSource = sanitizeSingleLineField(fields.evidence_source ?? "") || undefined;

  const rawEvidenceStatus = (fields.evidence_status ?? "").trim();
  const hasExplicitEvidenceStatus =
    rawEvidenceStatus !== "" && validateAssetEvidenceStatus(rawEvidenceStatus) === null;
  const evidenceStatus: AssetEvidenceStatus = hasExplicitEvidenceStatus
    ? (rawEvidenceStatus as AssetEvidenceStatus)
    : "unknown";

  const docRef = sanitizeSingleLineField(fields.doc_ref ?? "") || undefined;

  const bodySupersedes = body.match(SUPERSEDES_RE)?.[1]?.trim();
  const rawSupersedes = (fields.supersedes ?? bodySupersedes ?? "").trim();
  const supersedes = rawSupersedes && ASSET_SLUG_RE.test(rawSupersedes) ? rawSupersedes : undefined;

  const versionStatus = versionStatusFromTags(allTags);

  const degradedReasons: string[] = [];
  let contextState: AssetContextState;

  if (!purpose) {
    contextState = "missing";
    degradedReasons.push("missing_summary");
  } else if (isPlaceholderAssetSummary(purpose)) {
    contextState = "placeholder";
    degradedReasons.push("placeholder_summary");
  } else if (hasExplicitProducedAt && hasExplicitEvidenceStatus) {
    contextState = "complete";
  } else {
    contextState = "partial";
    if (!hasExplicitProducedAt) degradedReasons.push("missing_produced_at");
    if (!hasExplicitEvidenceStatus) degradedReasons.push("missing_evidence_status");
  }

  return {
    ...(title ? { title } : {}),
    ...(purpose ? { purpose } : {}),
    ...(workstream ? { workstream } : {}),
    ...(conceptId ? { conceptId } : {}),
    producedAt,
    ...(ingestedAt ? { ingestedAt } : {}),
    ...(evidenceSource ? { evidenceSource } : {}),
    evidenceStatus,
    ...(docRef ? { docRef } : {}),
    ...(supersedes ? { supersedes } : {}),
    versionStatus,
    contextState,
    degradedReasons,
  };
}

function splitBaseExtension(base: string): { ext: string } {
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return { ext: "" };
  return { ext: base.slice(dot) };
}

function sanitizeSemanticStem(rawTitle: string): string {
  const withoutDate = rawTitle.trim().replace(/^\d{4}-\d{2}-\d{2}-/, "");
  const cleaned = withoutDate
    .replace(/[<>:"/\\|?*\u0000-\u001f[\]`]/g, "-")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.\s]+$/g, "");
  const truncated = cleaned.slice(0, 80).replace(/[-.\s]+$/g, "");
  if (!truncated || WINDOWS_RESERVED_STEM_RE.test(truncated)) return "";
  return truncated;
}

/** Build a portable semantic filename (`YYYY-MM-DD-<title>.ext`), preserving bundles,
 *  explicit `--preserve-name`, and exact legacy naming when no title/producedAt is given. */
export function buildSemanticAssetFilename(
  base: string,
  opts: {
    title?: string;
    producedAt?: string;
    nowDate: string;
    bundle: boolean;
    preserveOriginalName?: boolean;
  },
): string {
  if (opts.bundle || opts.preserveOriginalName) return base;

  const hasProducedDate = Boolean(opts.producedAt && isIsoDate(opts.producedAt.trim()));
  const datePrefix = hasProducedDate ? opts.producedAt!.trim() : opts.nowDate;
  const rawTitle = opts.title?.trim() ?? "";

  if (!rawTitle) {
    return /^\d{4}-\d{2}-\d{2}-/.test(base) ? base : `${datePrefix}-${base}`;
  }

  const stem = sanitizeSemanticStem(rawTitle);
  if (!stem) {
    return /^\d{4}-\d{2}-\d{2}-/.test(base) ? base : `${datePrefix}-${base}`;
  }

  const { ext } = splitBaseExtension(base);
  const candidate = `${datePrefix}-${stem}${ext}`;
  if (portabilityIssues(candidate).length > 0) {
    return /^\d{4}-\d{2}-\d{2}-/.test(base) ? base : `${datePrefix}-${base}`;
  }
  return candidate;
}
