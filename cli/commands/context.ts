import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandSpec, CmdContext } from "../../application/commands/command.ts";
import { belongsToProject, collectWorkbenchState } from "../../application/context/collect.ts";
import {
  collectActiveProfiles, collectActiveProjects, collectRecentKnowledge, contextPageClass, createContextReadBudget,
  failedCollection, parseStateCard, PROJECT_COLLECT_TIMEOUT_MS, toContextReadSummary, type ContextCollection,
} from "../../application/context/project-states.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { parseOwnerIndex } from "../../application/filehub/index-parse.ts";
import { PROJECT_STATE_SLUG } from "../../application/gbrain/project-state-cards.ts";
import { resolveFilehubRoot } from "../../application/registry/filehub-lookup.ts";
import { matchProjectFromCwd } from "../../application/registry/project-cwd.ts";
import { loadHub } from "../../application/workspace/state.ts";
import { gate, gatePre, promptHasSkipKeyword } from "../../application/context/gate.ts";
import { renderSessionStart, renderTurn, renderPreCompact, renderSessionEnd } from "../../application/context/payload.ts";
import { sessionStartEnvelope, turnEnvelope, preCompactEnvelope, sessionEndEnvelope, cursorSessionStartEnvelope } from "../../application/context/envelope.ts";
import { readHookPrompt } from "../../application/context/hook-input.ts";
import { claimWritebackNudge, touchBriefing } from "../../application/context/briefing.ts";
import { projectStartSpec } from "./project-start.ts";

const failLines = (e: unknown): { lines: string[]; warnings: string[] } =>
  ({ lines: [], warnings: [`context: ${e instanceof Error ? e.message : String(e)}`] });

const plain = (args: Record<string, unknown>): boolean => args.plain === true;

const sessionStartSpec: CommandSpec = {
  name: "session-start",
  summary: "emit the session-start workbench context (hook JSON, or --plain text)",
  features: { dir: true },
  options: [
    { name: "--plain", takesValue: false, help: "output plain text instead of the hook JSON envelope" },
    { name: "--envelope", takesValue: true, metavar: "claude|cursor", help: "hook envelope shape (default claude; cursor = top-level additional_context)" },
    { name: "--harness", takesValue: true, metavar: "NAME", help: "originating harness name for per-harness runtime trust tracking" },
  ],
  handler: async (ctx: CmdContext, args: Record<string, unknown>) => {
    try {
      const g = gate("session-start", undefined, ctx.root);
      if (!g.emit) return { lines: [] };
      const state = collectWorkbenchState(g.root);
      const excludeProjectIds = new Set<string>();
      const excludeSlugs = new Set(state.pendingSlugs);
      for (const slug of excludeSlugs) {
        const match = PROJECT_STATE_SLUG.exec(slug);
        if (match) excludeProjectIds.add(match[1]!);
      }
      try {
        for (const p of loadHub(g.root).projects) if (p.status === "archived") excludeProjectIds.add(p.id);
      } catch { /* hub unreadable */ }
      const gbrain = realGbrain(undefined, PROJECT_COLLECT_TIMEOUT_MS);
      const budget = createContextReadBudget();
      const settle = <T>(p: Promise<ContextCollection<T>>): Promise<ContextCollection<T>> =>
        p.catch((e: unknown) => failedCollection<T>(e instanceof Error ? e.message : String(e)));
      const [projects, profiles, recentKnowledge] = await Promise.all([
        settle(collectActiveProjects(gbrain, { excludeProjectIds, budget })),
        settle(collectActiveProfiles(gbrain, { budget, excludeSlugs })),
        settle(collectRecentKnowledge(gbrain, { budget, excludeSlugs })),
      ]);
      state.projects = projects.items;
      state.profiles = profiles.items;
      state.recentKnowledge = recentKnowledge.items;
      state.memoryRead = { projects: toContextReadSummary(projects), profiles: toContextReadSummary(profiles), recentKnowledge: toContextReadSummary(recentKnowledge) };

      const matchedProj = matchProjectFromCwd(g.root, ctx.cwd);
      if (matchedProj) {
        const pid = matchedProj.projectId;
        let what: string | undefined, now = projects.items.find((p) => p.id === pid)?.summary, next: string | undefined;
        try {
          if (!excludeProjectIds.has(pid) && budget.hasTime()) {
            const got = await gbrain.getPage(`project/${pid}/state`, { timeoutMs: budget.callTimeoutMs() });
            if (got.ok && contextPageClass(got.page) === "canonical") {
              const card = parseStateCard(got.page.content);
              what = card.what; now = card.now || now; next = card.next;
            } else if (got.ok || got.code === "not_found") {
              // A newer direct read supersedes any prior list summary.
              now = undefined;
              state.projects = state.projects.filter((p) => p.id !== pid);
            }
          }
        } catch { /* focus enrichment degrades gracefully */ }
        let assetCount = 0;
        try {
          const fh = resolveFilehubRoot(g.root), hubProj = loadHub(g.root).projects.find((p) => p.id === pid);
          if (fh) { const idx = join(fh, hubProj?.asset_rel_path ?? `projects/${pid}`, "index.md"); if (existsSync(idx)) assetCount = parseOwnerIndex(readFileSync(idx, "utf-8")).current.length; }
        } catch { /* ignore */ }
        const projPending = state.pendingSlugs?.filter((slug) => belongsToProject(slug, pid)).length ?? 0;
        state.focusedProject = { id: pid, matchedPath: matchedProj.matchedPath, ...(what ? { what } : {}), ...(now ? { now } : {}), ...(next ? { next } : {}), assetCount, pendingCount: projPending };
      }

      const text = renderSessionStart(state, g.root);
      const harnessName =
        typeof args.harness === "string" && args.harness.trim()
          ? args.harness.trim()
          : args.envelope === "cursor"
            ? "cursor"
            : undefined;
      try {
        touchBriefing(g.root, new Date(), {
          ...(harnessName ? { harness: harnessName } : {}),
          event: "session-start",
          channel: plain(args) ? "plain" : args.envelope === "cursor" ? "cursor" : "hook",
        });
      } catch {
        /* silent */
      }
      if (plain(args)) return { lines: [text] };
      return { lines: [args.envelope === "cursor" ? cursorSessionStartEnvelope(text) : sessionStartEnvelope(text)] };
    } catch (e) { return failLines(e); }
  },
};

const turnSpec: CommandSpec = {
  name: "turn",
  summary: "emit the per-turn workbench state (hook JSON, or --plain text); nothing when idle",
  features: { dir: true },
  options: [{ name: "--plain", takesValue: false, help: "output plain text instead of the hook JSON envelope" }],
  handler: async (ctx: CmdContext, args: Record<string, unknown>) => {
    try {
      const pre = gatePre("turn", ctx.root);
      if (!pre.emit) return { lines: [] };
      const { prompt, timedOut } = await readHookPrompt();
      if (timedOut) return { exitCode: 0, lines: [] };
      if (promptHasSkipKeyword(prompt)) return { lines: [] };
      const state = collectWorkbenchState(pre.root);
      let text = renderTurn(state);
      if (text === "") {
        let nudge = false;
        try { nudge = claimWritebackNudge(pre.root); } catch { /* silent */ }
        if (nudge) text = renderTurn(state, { writebackNudge: true });
      }
      if (text === "") return { lines: [] };
      return { lines: [plain(args) ? text : turnEnvelope(text)] };
    } catch (e) { return failLines(e); }
  },
};

function sessionReminderSpec(
  name: string, summary: string,
  render: (state: ReturnType<typeof collectWorkbenchState>, root: string) => string,
  envelope: (context: string) => string,
): CommandSpec {
  return {
    name, summary, features: { dir: true },
    options: [{ name: "--plain", takesValue: false, help: "output plain text instead of the hook JSON envelope" }],
    handler: (ctx: CmdContext, args: Record<string, unknown>) => {
      try {
        const g = gate("session-start", undefined, ctx.root);
        if (!g.emit) return { lines: [] };
        const text = render(collectWorkbenchState(g.root), g.root);
        return { lines: [plain(args) ? text : envelope(text)] };
      } catch (e) { return failLines(e); }
    },
  };
}

export const contextSpec: CommandSpec = {
  name: "context",
  summary: "emit workbench context for harness session-start / per-turn hooks",
  description: "Context injection commands consumed by .claude/settings.json hooks. Always exit 0 (a hook must never block the session); a non-workbench directory or a disabled hook emits nothing.",
  features: { dir: true },
  children: [
    sessionStartSpec,
    projectStartSpec,
    turnSpec,
    sessionReminderSpec("pre-compact", "emit the pre-compaction passive reminder (state + explicit write-back nudge; never auto-writes gbrain)", renderPreCompact, preCompactEnvelope),
    sessionReminderSpec("session-end", "emit the session-end settlement reminder (state + explicit write-back nudge; never auto-writes gbrain)", renderSessionEnd, sessionEndEnvelope),
  ],
};
