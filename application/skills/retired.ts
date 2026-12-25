// application/skills/retired.ts — official skills that no longer ship.
// Replaced by `workspace upgrade` / `skills install --refresh` cleanup.
export const RETIRED_SKILL_NAMES: readonly string[] = [
  "jspace-bootstrap",
  "weekly-report",
  "memory-consolidate",
  "workbench-retro",
  "jspace-jstack",
];

export function retiredSet(officialNow: readonly string[]): Set<string> {
  const live = new Set(officialNow);
  return new Set(RETIRED_SKILL_NAMES.filter((n) => !live.has(n)));
}
