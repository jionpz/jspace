import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import type { CmdContext, CmdResult, CommandSpec } from "../../application/commands/command.ts";
import {
  answerMemoryReviewItem,
  buildMemoryReviewReport,
  discoverMemoryReviewCandidates,
  MORNING_NOTE_LIMIT,
  previewMemoryReview,
  reopenMemoryReviewItem,
  updateMemoryReviewConfig,
  type ReviewConfigPatch,
  type ReviewRuntimeDeps,
} from "../../application/memory/review.ts";
import { MAX_DAILY_BUDGET, MAX_DAILY_FILEHUB_BUDGET } from "../../core/contracts/memory-review.ts";
import { b, optS, s } from "./helpers.ts";

const intValidator = (min: number, max: number) => (v: string): string | null =>
  /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max ? null : `expected an integer from ${min} to ${max}`;

const csvList = (raw: string | undefined): string[] | undefined =>
  raw === undefined ? undefined : raw.split(",").map((x) => x.trim()).filter(Boolean);

export function runMemoryReviewQueue(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: ReviewRuntimeDeps,
): Promise<CmdResult> {
  const limitRaw = optS(args.limit);
  const maxPagesRaw = optS(args.max_pages);
  const maxRowsRaw = optS(args.max_rows);
  return discoverMemoryReviewCandidates(
    ctx.root,
    {
      sourceId: optS(args.source),
      limit: limitRaw ? Number(limitRaw) : undefined,
      scheduled: b(args.scheduled),
      entrypoint: optS(args.entrypoint),
      embeddingDegraded: b(args.embedding_degraded),
      maxPages: maxPagesRaw ? Number(maxPagesRaw) : undefined,
      maxRows: maxRowsRaw ? Number(maxRowsRaw) : undefined,
      json: ctx.json,
    },
    deps,
  );
}

export function runMemoryReviewAnswer(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: ReviewRuntimeDeps,
): Promise<CmdResult> {
  const deferRaw = optS(args.defer_days);
  return answerMemoryReviewItem(
    ctx.root,
    {
      candidateId: s(args.id),
      action: s(args.action),
      body: optS(args.body),
      targetSlug: optS(args.target),
      newSlug: optS(args.new_slug),
      entrypoint: optS(args.entrypoint),
      actor: optS(args.actor),
      deferDays: deferRaw ? Number(deferRaw) : undefined,
      reevaluateAt: optS(args.reevaluate_at),
      contentOrigin: optS(args.origin),
      trustTier: optS(args.trust_tier),
      json: ctx.json,
    },
    deps,
  );
}

export function runMemoryReviewReopen(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: ReviewRuntimeDeps,
): Promise<CmdResult> {
  return reopenMemoryReviewItem(ctx.root, s(args.id), deps);
}

export function runMemoryReviewConfig(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: ReviewRuntimeDeps,
): Promise<CmdResult> {
  const patch: ReviewConfigPatch = {};
  if (b(args.enable)) patch.enabled = true;
  if (b(args.disable)) patch.enabled = false;
  if (b(args.pause)) patch.paused = true;
  if (b(args.resume)) patch.paused = false;
  const maxDaily = optS(args.max_daily);
  if (maxDaily !== undefined) patch.maxDaily = Number(maxDaily);
  const maxDailyFh = optS(args.max_daily_filehub);
  if (maxDailyFh !== undefined) patch.maxDailyFilehub = Number(maxDailyFh);
  const scheduleTime = optS(args.schedule_time);
  if (scheduleTime !== undefined) patch.scheduleTime = scheduleTime;
  const cooldownDays = optS(args.cooldown_days);
  if (cooldownDays !== undefined) patch.cooldownDays = Number(cooldownDays);
  const deferDays = optS(args.defer_days);
  if (deferDays !== undefined) patch.deferDays = Number(deferDays);
  const allowSources = csvList(optS(args.allow_sources));
  if (allowSources !== undefined) patch.allowedSources = allowSources;
  const allowProjects = csvList(optS(args.allow_projects));
  if (allowProjects !== undefined) patch.allowedProjects = allowProjects;
  const excludeTopics = csvList(optS(args.exclude_topics));
  if (excludeTopics !== undefined) patch.excludedTopics = excludeTopics;
  return updateMemoryReviewConfig(ctx.root, patch, deps);
}

export function runMemoryReviewReport(ctx: CmdContext): CmdResult {
  return buildMemoryReviewReport(ctx.root);
}

const queueSpec: CommandSpec = {
  name: "queue",
  summary: "discover and budget daily Active Memory Review questions (0-5/day)",
  features: { dir: true, json: true },
  options: [
    {
      name: "--source",
      takesValue: true,
      singleUse: true,
      metavar: "ID",
      validate: (v) => (/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(v) ? null : "expected one registered GBrain source id"),
      help: "optional GBrain Morning Note source id to combine with bounded historical scan",
    },
    {
      name: "--limit",
      takesValue: true,
      singleUse: true,
      metavar: "N",
      validate: intValidator(1, MAX_DAILY_BUDGET),
      help: `maximum questions to surface in this run (1..${MAX_DAILY_BUDGET})`,
    },
    { name: "--scheduled", takesValue: false, help: "honor opt-in enabled/paused flags (skip cleanly if disabled/paused)" },
    { name: "--entrypoint", takesValue: true, singleUse: true, metavar: "NAME", help: "calling entrypoint label (e.g. cli, cron, claude, codex)" },
    { name: "--embedding-degraded", takesValue: false, help: "mark this run as degraded due to missing embedding/chat key" },
    { name: "--max-pages", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(1, 100), help: "bounded keyset pages per scan" },
    { name: "--max-rows", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(1, 10000), help: "bounded rows per scan" },
  ],
  examples: [
    "jspace memory-review queue --dir ~/jworkspace",
    "jspace memory-review queue --source default --limit 3 --json",
  ],
  handler: (ctx, args) => runMemoryReviewQueue(ctx, args),
};

const answerSpec: CommandSpec = {
  name: "answer",
  summary: "submit a human decision/clarification with CAS writeback & readback verification",
  features: { dir: true, json: true },
  options: [
    { name: "--id", takesValue: true, required: true, singleUse: true, metavar: "CANDIDATE_ID", help: "review candidate ID" },
    {
      name: "--action",
      takesValue: true,
      required: true,
      singleUse: true,
      metavar: "ACTION",
      help: "correct | supplement | archive | defer | keep_disputed | dismiss",
    },
    { name: "--body", takesValue: true, singleUse: true, metavar: "TEXT", help: "human clarification or replacement statement" },
    { name: "--target", takesValue: true, singleUse: true, metavar: "SLUG", help: "override target GBrain page slug (must stay in project scope)" },
    { name: "--new-slug", takesValue: true, singleUse: true, metavar: "SLUG", help: "explicit superseding slug for append-only correct" },
    { name: "--entrypoint", takesValue: true, singleUse: true, metavar: "NAME", help: "entrypoint recording the answer" },
    { name: "--actor", takesValue: true, singleUse: true, metavar: "WHO", help: "operator label (default: human)" },
    { name: "--defer-days", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(1, 90), help: "defer duration in days" },
    { name: "--reevaluate-at", takesValue: true, singleUse: true, metavar: "ISO", help: "explicit ISO date/timestamp to re-open later" },
    { name: "--origin", takesValue: true, singleUse: true, metavar: "ORIGIN", help: "provenance check guard (user_confirmed is rejected)" },
    { name: "--trust-tier", takesValue: true, singleUse: true, metavar: "TIER", help: "trust check guard (user_confirmed is rejected)" },
  ],
  examples: [
    "jspace memory-review answer --id mr-1234 --action correct --body \"Keel default parallel is 6, max limit is 10\"",
    "jspace memory-review answer --id mr-1234 --action archive",
  ],
  handler: (ctx, args) => runMemoryReviewAnswer(ctx, args),
};

const reopenSpec: CommandSpec = {
  name: "reopen",
  summary: "reopen a deferred, dismissed, disputed, or conflicted review item",
  features: { dir: true, json: true },
  options: [{ name: "--id", takesValue: true, required: true, singleUse: true, metavar: "CANDIDATE_ID", help: "review candidate ID" }],
  examples: ["jspace memory-review reopen --id mr-1234"],
  handler: (ctx, args) => runMemoryReviewReopen(ctx, args),
};

const configSpec: CommandSpec = {
  name: "config",
  summary: "configure opt-in schedule, pause state, daily attention budget (0-5), and scope filters",
  features: { dir: true, json: true },
  options: [
    { name: "--enable", takesValue: false, group: "enablement", help: "opt-in scheduled review discovery" },
    { name: "--disable", takesValue: false, group: "enablement", help: "disable scheduled review discovery" },
    { name: "--pause", takesValue: false, group: "pauseState", help: "pause review surfacing" },
    { name: "--resume", takesValue: false, group: "pauseState", help: "resume review surfacing" },
    { name: "--max-daily", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(0, MAX_DAILY_BUDGET), help: `daily question cap (0..${MAX_DAILY_BUDGET})` },
    { name: "--max-daily-filehub", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(0, MAX_DAILY_FILEHUB_BUDGET), help: `daily FileHub question sub-cap (0..${MAX_DAILY_FILEHUB_BUDGET})` },
    { name: "--schedule-time", takesValue: true, singleUse: true, metavar: "HH:MM", validate: (v) => (/^\d{2}:\d{2}$/.test(v) ? null : "expected HH:MM"), help: "preferred morning review local time" },
    { name: "--cooldown-days", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(1, 365), help: "cooldown days before repeating dismissed items" },
    { name: "--defer-days", takesValue: true, singleUse: true, metavar: "N", validate: intValidator(1, 90), help: "default defer duration in days" },
    { name: "--allow-sources", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated allowed GBrain source IDs" },
    { name: "--allow-projects", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated allowed project IDs" },
    { name: "--exclude-topics", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated excluded topics" },
  ],
  groups: [
    { id: "enablement", members: ["--enable", "--disable"], required: false, message: "specify at most one of --enable or --disable" },
    { id: "pauseState", members: ["--pause", "--resume"], required: false, message: "specify at most one of --pause or --resume" },
  ],
  examples: [
    "jspace memory-review config --enable --max-daily 3 --schedule-time 07:30",
    "jspace memory-review config --pause",
  ],
  handler: (ctx, args) => runMemoryReviewConfig(ctx, args),
};

const reportSpec: CommandSpec = {
  name: "report",
  summary: "summarize local review activity and immediate write readback, not live trial acceptance",
  features: { dir: true, json: true },
  examples: ["jspace memory-review report --json"],
  handler: (ctx) => runMemoryReviewReport(ctx),
};

export const memoryReviewSpec: CommandSpec = {
  name: "memory-review",
  summary: "preview Morning Note or run low-attention Active Memory Review",
  description:
    "Without a subcommand (--source <id>), performs an explicit non-mutating preview of GBrain's Morning Note. " +
    "With subcommands (queue/answer/reopen/config/report), manages the shared 0-5/day Active Memory Review loop.",
  features: { dir: true, json: true },
  options: [
    {
      name: "--source",
      takesValue: true,
      required: true,
      singleUse: true,
      metavar: "ID",
      validate: (v) => (/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(v) ? null : "expected one registered GBrain source id"),
      help: "one registered GBrain source (see gbrain sources list)",
    },
    {
      name: "--limit",
      takesValue: true,
      singleUse: true,
      metavar: "N",
      validate: (v) => (/^[1-9][0-9]*$/.test(v) && Number(v) <= MORNING_NOTE_LIMIT ? null : `expected an integer from 1 to ${MORNING_NOTE_LIMIT}`),
      help: `maximum native items to read (default ${MORNING_NOTE_LIMIT})`,
    },
  ],
  children: [queueSpec, answerSpec, reopenSpec, configSpec, reportSpec],
  examples: [
    "jspace memory-review --source default --limit 5",
    "jspace memory-review queue --source default --json",
    "jspace memory-review answer --id mr-1234 --action correct --body \"Keel default parallel is 6\"",
  ],
  handler: (_ctx, args) => previewMemoryReview(realGbrain(), s(args.source), Number(optS(args.limit) ?? MORNING_NOTE_LIMIT)),
};
