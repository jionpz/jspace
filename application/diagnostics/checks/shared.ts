// application/diagnostics/checks/shared.ts — shared read-only scan helpers.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";

export const DOMAIN_DORMANT_DAYS = 90;
export const PROJECT_STALE_DAYS = 120;
export const BLOCK_END = "<!-- JSPACE:END -->";
export const ACTIVITY_SCAN_BUDGET = 20_000;
export const FANOUT_LIMIT = 5;
export { RETIRED_SKILL_NAMES } from "../../skills/retired.ts";

export interface ActivityScanBudget { remaining: number; truncated: boolean; }
export interface LastActivityOpts { stopWhenNewerThan?: number; budget?: ActivityScanBudget; }
export interface HarnessRangeDeps { loadCrons: (root: string) => { crons: ReadonlyArray<{ harness?: string; enabled: boolean }> }; }

export const newActivityScanBudget = (entries = ACTIVITY_SCAN_BUDGET): ActivityScanBudget => ({ remaining: entries, truncated: false });

export function lastActivityMs(dir: string, opts: LastActivityOpts = {}): number {
  let newest = 0;
  const walk = (d: string): void => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const p = join(d, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (opts.budget) {
        if (opts.budget.remaining <= 0) { opts.budget.truncated = true; return; }
        opts.budget.remaining--;
      }
      if (st.isDirectory()) walk(p);
      else if (st.mtimeMs > newest) {
        newest = st.mtimeMs;
        if (opts.stopWhenNewerThan !== undefined && newest > opts.stopWhenNewerThan) return;
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return newest;
}

export function pushCapped<T>(
  diags: RegistryDiagnostic[], items: readonly T[],
  one: (item: T) => RegistryDiagnostic, rest: (shown: number, total: number) => RegistryDiagnostic, limit = FANOUT_LIMIT,
): void {
  for (const item of items.slice(0, limit)) diags.push(one(item));
  if (items.length > limit) diags.push(rest(limit, items.length));
}

export function diffDirs(a: string, b: string): string[] {
  const walkFiles = (base: string): Set<string> => {
    const out = new Set<string>();
    const walk = (dir: string, rel = ""): void => {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return; }
      for (const n of entries) {
        if (n.startsWith(".") || n === "__pycache__") continue;
        const r = rel ? `${rel}/${n}` : n, p = join(dir, n);
        try { if (statSync(p).isDirectory()) walk(p, r); else out.add(r); } catch { /* skip */ }
      }
    };
    if (existsSync(base)) walk(base);
    return out;
  };
  const out: string[] = [];
  for (const rel of new Set([...walkFiles(a), ...walkFiles(b)])) {
    try { if (!readFileSync(join(a, rel)).equals(readFileSync(join(b, rel)))) out.push(rel); }
    catch { out.push(rel); }
  }
  return out;
}

export function cronEnabledHarnesses(root: string, deps: HarnessRangeDeps): Set<string> {
  const active = new Set<string>();
  try { for (const c of deps.loadCrons(root).crons) if (c.harness && c.enabled) active.add(c.harness); } catch { /* skip */ }
  return active;
}

export function activeHarnesses(root: string, deps: HarnessRangeDeps): Set<string> {
  const active = cronEnabledHarnesses(root, deps);
  if (existsSync(join(root, ".pi"))) active.add("pi");
  return active;
}

export const harnessFindingSeverity = (name: string, active: ReadonlySet<string>): "warning" | "info" =>
  active.has(name) ? "warning" : "info";

export const editedSeedRepair = (missing: string): string =>
  `this seed was edited locally, so 'jspace workspace upgrade' keeps it as-is (skip) and ${missing} is not restored; merge it back manually, or delete the file and re-run 'jspace workspace upgrade' to restore the shipped seed (that discards your local edits)`;

export const SEED_HOOK_REPAIR = editedSeedRepair("the jspace hooks");
