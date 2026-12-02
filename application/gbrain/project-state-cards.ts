// application/gbrain/project-state-cards.ts — full project state-card
// inventory and parser shared by `registry` (`jspace project list --status`)
// and `context` without creating a dependency from business submodules into
// the `context/` aggregator.
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { listPageInventory } from "./page-inventory.ts";

export const PROJECT_STATE_SLUG = /^project\/([^/]+)\/state$/;
const PROJECT_INVENTORY_PAGE_SIZE = 100;

export type ProjectStateCoverageStatus = "complete" | "partial" | "failed";

/** Full project overview for the overview view (R4): three-sentence skeleton
 *  (是什么·到哪了·下一步) plus related-project wikilinks. */
export interface ProjectOverview {
  id: string;
  what: string;
  now: string;
  next: string;
  /** Related project ids from `## 相关项目` wikilinks (`[[project/<id>/state]]`). */
  related: string[];
  updatedAt: string;
}

export interface ProjectStateInventory {
  states: ProjectOverview[];
  coverage: {
    status: ProjectStateCoverageStatus;
    detail?: string;
    pages: number;
    scanned: number;
  };
}

export function stripFrontmatter(body: string): string {
  if (!body.startsWith("---")) return body;
  const end = body.indexOf("\n---", 3);
  return end >= 0 ? body.slice(end + 4) : body;
}

/** Extract the three skeleton sentences + related-project ids from a state card. */
export function parseStateCard(body: string): { what: string; now: string; next: string; related: string[] } {
  const content = stripFrontmatter(body);
  const lines = content.split("\n").map((l) => l.trim());
  const section = (heading: string): string => {
    const idx = lines.findIndex((l) => l === heading);
    if (idx < 0) return "";
    for (let i = idx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("##") || l.startsWith("###")) break;
      if (l.length > 0) return l.length > 100 ? `${l.slice(0, 100)}…` : l;
    }
    return "";
  };
  const related = lines
    .filter((l) => l.startsWith("- [[") && l.includes("/state]]"))
    .map((l) => l.slice(4, -"]]".length)) // `- [[` is 4 chars; strip to `project/<id>/state`
    .map((p) => p.slice("project/".length, -"/state".length));
  return { what: section("## 这个项目是什么·解决什么"), now: section("## 现在到哪了"), next: section("## 下一步"), related };
}

/** List every project state card (R4 overview) with explicit coverage. Unlike
 *  collectActiveProjects (top-N active, one-line summary), this returns the full
 *  skeleton for all cards. Uses the ascending keyset inventory, so a budget
 *  exhaustion is reported as partial instead of a complete-looking subset.
 *  Never throws. */
export async function listProjectStates(gbrain: GbrainDeps): Promise<ProjectStateInventory> {
  const inventory = await listPageInventory(gbrain, {
    tag: "project",
    limit: PROJECT_INVENTORY_PAGE_SIZE,
    maxPages: 50,
    maxRows: 5000,
  });
  const stateRows = inventory.rows.filter((row) => PROJECT_STATE_SLUG.test(row.slug));

  const states: ProjectOverview[] = [];
  let readFailures = 0;
  for (const row of stateRows) {
    const id = row.slug.slice("project/".length, -"/state".length);
    let parsed: { what: string; now: string; next: string; related: string[] } = {
      what: "",
      now: "",
      next: "",
      related: [],
    };
    try {
      const got = await gbrain.getPage(row.slug);
      if (got.ok) parsed = parseStateCard(got.page.content);
      else readFailures++;
    } catch {
      readFailures++;
    }
    states.push({ id, ...parsed, updatedAt: row.updatedAt });
  }

  const nothingRead = inventory.error !== undefined && inventory.rows.length === 0;
  const status: ProjectStateCoverageStatus = nothingRead
    ? "failed"
    : inventory.complete && readFailures === 0
      ? "complete"
      : "partial";
  const detail = inventory.error ?? (readFailures > 0 ? `${readFailures} 张状态卡正文不可读` : undefined);
  return {
    states,
    coverage: {
      status,
      ...(detail !== undefined ? { detail } : {}),
      pages: inventory.pages,
      scanned: inventory.scanned,
    },
  };
}
