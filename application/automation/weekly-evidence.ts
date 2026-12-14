// Read-only postconditions for the official weekly skill targets. Harness output
// is never a receipt, and free-form cron definitions do not use this contract.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { type WeeklyPeriod } from "../../core/contracts/weekly-period.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { sha256OfBytes } from "../../core/shared/hash.ts";
import { parseOwnerIndex } from "../filehub/index-parse.ts";
import { confinedWithin } from "../registry/helpers.ts";

export type WeeklyMode = "report" | "consolidate" | "retro";

type WeeklyBrain = Pick<GbrainDeps, "getPage" | "listPages">;
type Evidence = { verified: true; detail: string } | { verified: false; detail: string };
const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 5000;

function matchesPeriod(content: ReturnType<typeof parseMarkdown>, period: WeeklyPeriod): boolean {
  const observed = content.fields.observed_through ?? "";
  return content.body.trim().length > 0 && content.fields.week_start === period.week_start &&
    content.fields.coverage === "complete" && /(?:Z|[+-]\d{2}:\d{2})$/.test(observed) &&
    Date.parse(observed) === Date.parse(period.observed_through);
}

async function provesEmptyWindow(gbrain: WeeklyBrain, period: WeeklyPeriod): Promise<boolean> {
  const start = Date.parse(period.window_start), end = Date.parse(period.window_end_exclusive);
  const result = await gbrain.listPages({
    sort: "updated_asc", limit: 1, timeoutMs: READ_TIMEOUT_MS,
    cursor: { updatedAfter: new Date(start - 1).toISOString(), updatedAfterSlug: "a" },
  });
  if (!result.ok) return false;
  // An empty listing or a verified first row beyond the window proves there
  // are no currently indexed pages with updates in the window. If there were any updates (even derived pages), avoid
  // claiming there were no new facts; the run remains unverified.
  if (!result.rows.length) return result.nextCursor === undefined;
  return result.rows.length === 1 && Date.parse(result.rows[0]!.updatedAt) >= end;
}

export async function verifyWeeklyEvidence(
  mode: WeeklyMode, period: WeeklyPeriod, filehubRoot: string | null, gbrain: WeeklyBrain | undefined,
): Promise<Evidence> {
  if (!gbrain) return { verified: false, detail: "GBrain evidence reader unavailable" };
  const week = period.week_start;
  const slug = mode === "report" ? `assets/周报/${week}` : `records/${mode}/${week}`;
  try {
    const got = await gbrain.getPage(slug, { timeoutMs: READ_TIMEOUT_MS });
    if (!got.ok) {
      if (mode === "consolidate" && got.code === "not_found" && await provesEmptyWindow(gbrain, period)) {
        return { verified: true, detail: `no consolidation record required; no indexed page updates in ${week}` };
      }
      return { verified: false, detail: `cannot verify ${slug} (${got.code})` };
    }

    const { page } = got, parsed = parseMarkdown(page.content), tags = new Set([...page.tags, ...parsed.tags]);
    if (page.slug !== slug || !page.revision.trim() || !parsed.body.trim() ||
        !tags.has("weekly") || !tags.has("source:cron") || tags.has("source:session") ||
        [...tags].some((tag) => ["status:archived", "status:superseded", "status:deprecated"].includes(tag))) {
      return { verified: false, detail: `invalid or inactive weekly receipt at ${slug}` };
    }
    if (mode !== "report" && !matchesPeriod(parsed, period)) {
      return { verified: false, detail: `incomplete coverage or wrong weekly window at ${slug}` };
    }
    if (mode === "report") {
      if (!filehubRoot) return { verified: false, detail: "weekly report requires a bound FileHub" };
      const basename = `${week}-周报.md`, rel = `areas/周报/${basename}`;
      const path = confinedWithin(join(filehubRoot, rel), filehubRoot);
      const info = path ? statSync(path) : null;
      if (!path || !info?.isFile() || info.size > MAX_REPORT_BYTES || parsed.fields.rel_path !== rel) {
        return { verified: false, detail: `missing or invalid FileHub report for ${week}` };
      }
      const bytes = readFileSync(path);
      if (!matchesPeriod(parseMarkdown(bytes.toString("utf-8")), period) ||
          bytes.length > MAX_REPORT_BYTES || parsed.fields.source_sha256 !== sha256OfBytes(bytes)) {
        return { verified: false, detail: `FileHub report does not match weekly window or GBrain digest for ${week}` };
      }
      const indexPath = confinedWithin(join(filehubRoot, "areas", "周报", "index.md"), filehubRoot);
      const indexInfo = indexPath ? statSync(indexPath) : null;
      if (!indexPath || !indexInfo?.isFile() || indexInfo.size > MAX_REPORT_BYTES) {
        return { verified: false, detail: `weekly report index missing or unreadable for ${week}` };
      }
      const index = parseOwnerIndex(readFileSync(indexPath, "utf-8"));
      const entries = index.current.filter((entry) => entry.slug === slug || entry.path === basename);
      if (index.issues.length || entries.length !== 1 || entries[0]?.slug !== slug || entries[0]?.path !== basename) {
        return { verified: false, detail: `weekly report is not uniquely indexed for ${week}` };
      }
    }
    return { verified: true, detail: `${slug} revision ${page.revision}` };
  } catch {
    return { verified: false, detail: `unable to read weekly evidence for ${slug}` };
  }
}
