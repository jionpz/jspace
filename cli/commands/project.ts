import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CmdContext, CmdResult, CommandSpec } from "../../application/commands/command.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { readWorkbenchState, type WorkbenchStateReads } from "../../adapters/fs/workbench-state.ts";
import { PROJECT_COLLECT_TIMEOUT_MS } from "../../application/context/project-states.ts";
import {
  authorizeFilehubPlan,
  buildFilehubBackfillPlan,
  renderFilehubBackfillPreview,
  type BackfillAnnotation,
} from "../../application/filehub/backfill.ts";
import { filehubCheck, renderFilehubCheck, type FilehubRegistryProject } from "../../application/filehub/check.ts";
import {
  answerFilehubGovernanceItem,
  FILEHUB_GOVERNANCE_CADENCES,
  runFilehubGovernanceCycle,
  type FilehubGovernanceCadence,
} from "../../application/filehub/governance.ts";
import { buildFilehubPlan, renderFilehubPlan, saveFilehubPlan } from "../../application/filehub/plan.ts";
import { runFilehubApplyCommand } from "../../application/filehub/migrate.ts";
import { listFilehubConcepts, upsertFilehubConcept } from "../../application/filehub/policy.ts";
import { filehubRefreshAll } from "../../application/filehub/refresh.ts";
import type { FilehubOwner, FilehubRuleMatch } from "../../core/contracts/filehub-policy.ts";
import { isId } from "../../core/contracts/ids.ts";
import { fail } from "../../core/shared/errors.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import { readJournals } from "../../application/ingest/journal.ts";
import { domainAdd, domainList, domainRemove } from "../../application/registry/domain.ts";
import { filehubInit, filehubUpgrade } from "../../application/registry/filehub.ts";
import { resolveFilehubRoot } from "../../application/registry/filehub-lookup.ts";
import { inboxBlock, inboxRetry, inboxStatus } from "../../application/registry/inbox.ts";
import { projectAdd, projectList, projectListStatus, projectSetStatus } from "../../application/registry/project.ts";
import { resourceAdd, resourceList, resourceRemove } from "../../application/registry/resource.ts";
import { devRoot, expandTilde, filehubReadme } from "../embed.ts";
import { resolvePath } from "../paths.ts";
import { b, optS, s } from "./helpers.ts";

const domainSpec: CommandSpec = {
  name: "domain", summary: "manage workbench domains", commandArgName: "domain_command",
  children: [
    { name: "list", summary: "list domains", features: { json: true, dir: true }, handler: (ctx, args) => domainList(ctx.root, b(args.json)) },
    {
      name: "add", summary: "add a domain", positionals: [{ name: "id", required: true, help: "domain id (lowercase letters, digits, and hyphens)" }],
      features: { dir: true, dryRun: true },
      options: [
        { name: "--path", takesValue: true, help: "relative path inside the workbench (default: workspace/<id>)" },
        { name: "--tag", dest: "tags", takesValue: true, repeatable: true, help: "domain tag (repeatable)" },
        { name: "--purpose", takesValue: true, help: "domain purpose" },
      ],
      handler: (ctx, args) => domainAdd(ctx.root, s(args.id), optS(args.path), args.tags as string[] | undefined, optS(args.purpose), b(args.dryRun)),
    },
    {
      name: "remove", summary: "remove a domain", positionals: [{ name: "id", required: true, help: "domain id" }],
      features: { dir: true, dryRun: true }, options: [{ name: "--purge", takesValue: false, help: "also delete the domain directory" }],
      handler: (ctx, args) => domainRemove(ctx.root, s(args.id), b(args.purge), b(args.dryRun)),
    },
  ],
};

const resourceSpec: CommandSpec = {
  name: "resource", summary: "manage workbench resources", commandArgName: "resource_command",
  children: [
    { name: "list", summary: "list resources", features: { json: true, dir: true }, handler: (ctx, args) => resourceList(ctx.root, b(args.json)) },
    {
      name: "add", summary: "add a resource", positionals: [{ name: "id", required: true, help: "resource id" }],
      features: { dir: true, dryRun: true },
      options: [
        { name: "--domain", takesValue: true, required: true, help: "owning domain id" },
        { name: "--type", takesValue: true, help: "resource type (default: project)" },
        { name: "--path", takesValue: true, group: "ep", help: "absolute path entrypoint" },
        { name: "--url", takesValue: true, group: "ep", help: "url entrypoint" },
        { name: "--tag", dest: "tags", takesValue: true, repeatable: true, help: "resource tag (repeatable)" },
        { name: "--notes", takesValue: true, help: "resource notes" },
      ],
      groups: [{ id: "ep", members: ["--path", "--url"], required: true, message: "one of the arguments --path --url is required" }],
      handler: (ctx, args) => resourceAdd(ctx.root, s(args.id), s(args.domain), optS(args.type), optS(args.path), optS(args.url), args.tags as string[] | undefined, optS(args.notes), b(args.dryRun)),
    },
    {
      name: "remove", summary: "remove a resource", positionals: [{ name: "id", required: true, help: "resource id" }],
      features: { dir: true, dryRun: true }, handler: (ctx, args) => resourceRemove(ctx.root, s(args.id), b(args.dryRun)),
    },
  ],
};

function registrySnapshot(state: WorkbenchStateReads): { projects: readonly FilehubRegistryProject[] | null; issue?: string } {
  if (state.hub.status === "ok") return { projects: state.hub.value.projects };
  if (state.hub.status === "missing") return { projects: null, issue: ".jspace/hub.json is missing; project ownership and asset roots are unverified" };
  return { projects: null, issue: state.hub.issues.map((e) => `${e.path}: ${e.message} (${e.code})`).join("; ") };
}

function csvList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw.split(",").map((x) => x.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

export function runProjectFilehubGovern(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: { gbrain?: GbrainDeps },
): Promise<CmdResult> {
  const maxRows = optS(args.maxRows);
  const maxPages = optS(args.maxPages);
  return runFilehubGovernanceCycle(ctx.root, deps?.gbrain ?? realGbrain(), {
    cadence: (optS(args.cadence) ?? "daily") as FilehubGovernanceCadence,
    scope: optS(args.scope),
    scheduled: b(args.scheduled),
    allowAutoRegister: b(args.allowAutoRegister),
    dryRun: b(args.dryRun) || ctx.dryRun,
    ...(maxRows !== undefined ? { maxListRows: Number(maxRows) } : {}),
    ...(maxPages !== undefined ? { maxListPages: Number(maxPages) } : {}),
    entrypoint: optS(args.entrypoint),
    json: b(args.json) || ctx.json,
  });
}

export function runProjectFilehubFeedback(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps?: { gbrain?: GbrainDeps },
): Promise<CmdResult> {
  const match: FilehubRuleMatch = {};
  const fc = csvList(optS(args.filename_contains));
  if (fc) match.filename_contains = fc;
  const fp = optS(args.filename_prefix);
  if (fp) match.filename_prefix = fp;
  const sd = optS(args.source_dir_contains);
  if (sd) match.source_dir_contains = sd;
  const topics = csvList(optS(args.topics));
  if (topics) match.topics = topics;
  const exts = csvList(optS(args.extensions));
  if (exts) match.extensions = exts;

  const prio = optS(args.priority);
  const expRev = optS(args.expected_policy_rev);
  const deferDays = optS(args.defer_days);
  return answerFilehubGovernanceItem(ctx.root, deps?.gbrain ?? realGbrain(), {
    candidateId: s(args.id),
    decision: s(args.decision),
    writer: optS(args.writer),
    ruleId: optS(args.rule_id),
    owner: optS(args.owner) as FilehubOwner | undefined,
    conceptId: optS(args.concept),
    ...(Object.keys(match).length ? { match } : {}),
    ...(prio !== undefined ? { priority: Number(prio) } : {}),
    note: optS(args.note),
    ...(expRev !== undefined ? { expectedPolicyRevision: Number(expRev) } : {}),
    ...(deferDays !== undefined ? { deferDays: Number(deferDays) } : {}),
    entrypoint: optS(args.entrypoint),
    actor: optS(args.actor),
    contentOrigin: optS(args.origin),
    trustTier: optS(args.trust_tier),
    json: b(args.json) || ctx.json,
  });
}

function validTypedOwner(value: string): string | null {
  if (value.startsWith("project:") && isId(value.slice("project:".length))) return null;
  if (value.startsWith("resource:") && isId(value.slice("resource:".length))) return null;
  if (value.startsWith("area:") && value.slice("area:".length).trim().length > 0) return null;
  return "expected project:<id>, area:<id>, or resource:<id>";
}

function runProjectFilehubConceptList(ctx: CmdContext, args: Record<string, unknown>): CmdResult {
  const fh = resolveFilehubRoot(ctx.root);
  if (!fh) fail(`no filehub registered for workbench ${ctx.root}; run "jspace project filehub init <path> --register" first`);
  const owner = optS(args.owner) as FilehubOwner | undefined;
  const res = listFilehubConcepts(fh, owner);
  const json = b(args.json) || ctx.json;
  if (res.status === "invalid") {
    return {
      exitCode: 1,
      errors: (res.issues ?? []).map((i) => `${i.path}: ${i.message}`),
      lines: [],
      ...(json ? { data: res } : {}),
    };
  }
  if (json) return { lines: [], data: res };
  if (res.status === "missing") {
    return { lines: ["filehub policy: missing (.jspace/policy.json not present; 0 concepts)"] };
  }
  return {
    lines: [
      `filehub concepts (revision=${res.revision}, count=${res.concepts.length}):`,
      ...res.concepts.map((c) => `  ${c.owner} ${c.id} "${c.label}" -> ${c.segment}/ [${c.status}]`),
    ],
    data: res,
  };
}

function runProjectFilehubConceptAdd(ctx: CmdContext, args: Record<string, unknown>): CmdResult {
  const fh = resolveFilehubRoot(ctx.root);
  if (!fh) fail(`no filehub registered for workbench ${ctx.root}; run "jspace project filehub init <path> --register" first`);
  const expRevRaw = optS(args.expectedPolicyRev);
  const res = upsertFilehubConcept(fh, {
    owner: s(args.owner) as FilehubOwner,
    id: s(args.id),
    label: s(args.label),
    purpose: s(args.purpose),
    segment: optS(args.segment),
    aliases: Array.isArray(args.aliases) ? (args.aliases as string[]) : undefined,
    parentId: optS(args.parent),
    childAxis: optS(args.childAxis),
    writer: s(args.writer),
    ...(expRevRaw !== undefined ? { expectedRevision: Number(expRevRaw) } : {}),
    initIfMissing: b(args.initPolicy),
    dryRun: b(args.dryRun) || ctx.dryRun,
  });
  const json = b(args.json) || ctx.json;
  if (!res.ok) {
    return {
      exitCode: 1,
      errors: [res.message],
      lines: json ? [] : [`jspace: concept add failed (${res.code}): ${res.message}`],
      ...(json ? { data: res } : {}),
    };
  }
  return {
    lines: json
      ? []
      : [
          `jspace: ok: concept ${res.action}: ${res.concept.owner} ${res.concept.id} ("${res.concept.label}" -> ${res.concept.segment}/, policy revision=${res.policy.revision})`,
        ],
    ...(json ? { data: res } : {}),
  };
}

const conceptSpec: CommandSpec = {
  name: "concept",
  summary: "list or reuse-first bootstrap/add V9 FileHub policy concepts",
  commandArgName: "concept_command",
  children: [
    {
      name: "list",
      summary: "list FileHub policy concepts (read-only)",
      features: { dir: true, json: true },
      options: [{ name: "--owner", takesValue: true, validate: validTypedOwner, metavar: "OWNER", help: "filter by project:<id> | area:<id> | resource:<id>" }],
      handler: (ctx, args) => runProjectFilehubConceptList(ctx, args),
    },
    {
      name: "add",
      summary: "reuse an existing matching concept or append one via CAS to .jspace/policy.json",
      features: { dir: true, dryRun: true, json: true },
      options: [
        { name: "--owner", required: true, takesValue: true, validate: validTypedOwner, metavar: "OWNER", help: "project:<id> | area:<id> | resource:<id>" },
        { name: "--id", required: true, takesValue: true, metavar: "ID", help: "portable concept identifier" },
        { name: "--label", required: true, takesValue: true, metavar: "LABEL", help: "human-readable business matter label" },
        { name: "--purpose", required: true, takesValue: true, metavar: "TEXT", help: "matter scope/purpose description" },
        { name: "--segment", takesValue: true, metavar: "DIR", help: "physical subdirectory name (defaults to portable label or id)" },
        { name: "--alias", dest: "aliases", takesValue: true, repeatable: true, metavar: "ALIAS", help: "synonym alias (repeatable)" },
        { name: "--parent", takesValue: true, metavar: "CONCEPT_ID", help: "optional parent concept id" },
        { name: "--child-axis", dest: "childAxis", takesValue: true, metavar: "AXIS", help: "child organization axis (e.g. topic, workstream)" },
        { name: "--writer", required: true, takesValue: true, metavar: "WRITER", help: "governance_writer identity for CAS check" },
        {
          name: "--expected-policy-rev",
          dest: "expectedPolicyRev",
          takesValue: true,
          metavar: "REV",
          validate: (v) => (/^[1-9]\d*$/.test(v) ? null : "expected positive integer"),
          help: "expected .jspace/policy.json revision for CAS",
        },
        { name: "--init-policy", dest: "initPolicy", takesValue: false, help: "bootstrap .jspace/policy.json if missing" },
      ],
      examples: [
        "jspace project filehub concept add --owner project:alpha --id quotes --label 报价与商务 --purpose \"报价与方案\" --writer jionpz --init-policy --dry-run",
      ],
      handler: (ctx, args) => runProjectFilehubConceptAdd(ctx, args),
    },
  ],
};
const filehubSpec: CommandSpec = {
  name: "filehub", summary: "manage the filehub (asset layer); nav repair lives in `jspace doctor --fix`", commandArgName: "filehub_command",
  children: [
    {
      name: "init", summary: "create a file management center skeleton", positionals: [{ name: "root", required: true, help: "filehub root directory" }],
      features: { dir: true, dryRun: true },
      options: [{ name: "--register", takesValue: false, help: "also register as type=filehub in hub.json" }, { name: "--domain", takesValue: true, help: "owning domain id (default: files)" }],
      handler: (ctx, args) => filehubInit(s(args.root), b(args.register), optS(args.domain), { resolvePath, expandTilde, filehubReadme, devRoot, wbRoot: ctx.root }, b(args.dryRun)),
    },
    {
      name: "upgrade", summary: "ensure V9 resources root and upgrade the README contract block", positionals: [{ name: "path", help: "filehub root (default: registered primary path)" }],
      features: { dir: true, dryRun: true },
      handler: (ctx, args) => filehubUpgrade(optS(args.path), { resolvePath, expandTilde, filehubReadme, wbRoot: ctx.root }, b(args.dryRun)),
    },
    {
      name: "refresh",
      summary: "rebuild derived root and per-owner human-readable Markdown navigation blocks",
      features: { dir: true, dryRun: true, json: true },
      options: [{ name: "--scope", takesValue: true, metavar: "OWNER", help: "optional single owner scope (e.g. project:alpha)" }],
      handler: (ctx, args) =>
        filehubRefreshAll(
          { wbRoot: ctx.root, gbrain: realGbrain(), ...(optS(args.scope) !== undefined ? { scope: optS(args.scope) } : {}) },
          b(args.dryRun) || ctx.dryRun,
          b(args.json) || ctx.json,
        ),
    },
    conceptSpec,
    {
      name: "check",
      summary: "audit filehub asset pointers and owner indexes (also available via `jspace doctor --deep`)",
      features: { dir: true, json: true },
      options: [
        { name: "--exclude-path", dest: "excludedPaths", takesValue: true, repeatable: true, metavar: "PATH", help: "explicitly exclude a FileHub top-level or relative path from traversal (repeatable)" },
      ],
      handler: async (ctx, args) => {
        const reg = registrySnapshot(readWorkbenchState(ctx.root));
        const excludedPaths = args.excludedPaths as string[] | undefined;
        const report = await filehubCheck(
          realGbrain(),
          { root: resolveFilehubRoot(ctx.root), projects: reg.projects, ...(reg.issue !== undefined ? { registryIssue: reg.issue } : {}) },
          excludedPaths?.length ? { excludedPaths } : {},
        );
        if (ctx.json) return { lines: [], data: report, ...(report.status === "ok" ? {} : { exitCode: 1 }) };
        const rendered = renderFilehubCheck(report);
        return { lines: rendered.lines, data: report, ...(rendered.exitCode !== undefined ? { exitCode: rendered.exitCode } : {}) };
      },
    },
    {
      name: "plan",
      summary: "generate a read-only FileHub governance candidate plan with preconditions and coverage",
      features: { dir: true, json: true },
      options: [
        { name: "--scope", takesValue: true, metavar: "OWNER", help: "optional owner scope (e.g. project:alpha, area:research, resource:handbooks)" },
        { name: "--save", takesValue: false, help: "explicitly persist the plan snapshot under workbench .jspace/state/filehub-plans/" },
        { name: "--backfill", takesValue: false, help: "run read-only historical context recovery and first-class routing (logs/scaffolding/bundles)" },
        { name: "--annotations", takesValue: true, metavar: "FILE", help: "JSON file containing BackfillAnnotation[] evidence entries (read-only)" },
        { name: "--approve-low-risk", dest: "approveLowRisk", takesValue: false, help: "with --backfill --save --approved-by, freeze an immutable scoped authorization over low-risk items only" },
        { name: "--approved-by", dest: "approvedBy", takesValue: true, metavar: "WHO", help: "operator identifier approving a scoped batch plan" },
        { name: "--exclude-path", dest: "excludedPaths", takesValue: true, repeatable: true, metavar: "PATH", help: "explicitly exclude a FileHub top-level or relative path from traversal (repeatable)" },
        { name: "--max-rows", dest: "maxRows", takesValue: true, metavar: "N", validate: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? null : "argument --max-rows: invalid integer"), help: "bounded GBrain page row limit" },
        { name: "--max-pages", dest: "maxPages", takesValue: true, metavar: "N", validate: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? null : "argument --max-pages: invalid integer"), help: "bounded GBrain page pagination limit" },
      ],
      handler: async (ctx, args) => {
        const reg = registrySnapshot(readWorkbenchState(ctx.root));
        const excludedPaths = args.excludedPaths as string[] | undefined;
        const useBackfill = b(args.backfill);
        const approveLowRisk = b(args.approveLowRisk);
        const approvedBy = optS(args.approvedBy);
        const annotationsFile = optS(args.annotations);
        const save = b(args.save);

        if (approveLowRisk) {
          if (!useBackfill) fail("--approve-low-risk requires --backfill");
          if (!save) fail("--approve-low-risk requires --save");
          if (!approvedBy?.trim()) fail("--approve-low-risk requires --approved-by <WHO>");
        }

        let annotations: BackfillAnnotation[] | undefined;
        if (annotationsFile) {
          const absAnn = resolve(ctx.cwd, expandTilde(annotationsFile));
          if (!existsSync(absAnn)) fail(`annotations file not found: ${absAnn}`);
          const rawAnn = JSON.parse(readFileSync(absAnn, "utf-8"));
          if (!Array.isArray(rawAnn)) fail(`annotations file must contain a JSON array: ${absAnn}`);
          annotations = rawAnn as BackfillAnnotation[];
        }

        if (useBackfill) {
          const report = await buildFilehubBackfillPlan(
            realGbrain(),
            { root: resolveFilehubRoot(ctx.root), projects: reg.projects, ...(reg.issue !== undefined ? { registryIssue: reg.issue } : {}) },
            {
              wbRoot: ctx.root,
              ...(optS(args.scope) !== undefined ? { scope: optS(args.scope) } : {}),
              ...(excludedPaths?.length ? { excludedPaths } : {}),
              ...(annotations ? { annotations } : {}),
              ...(optS(args.maxRows) !== undefined ? { maxListRows: Number(s(args.maxRows)) } : {}),
              ...(optS(args.maxPages) !== undefined ? { maxListPages: Number(s(args.maxPages)) } : {}),
            },
          );
          const planToSave = approveLowRisk
            ? authorizeFilehubPlan(report.plan, {
                itemIds: report.lowRiskItemIds,
                approvedBy: approvedBy!,
              })
            : report.plan;
          const savedPath = save ? saveFilehubPlan(ctx.root, planToSave) : undefined;
          const payload = {
            planId: planToSave.planId,
            ...report,
            ...(approveLowRisk ? { authorizedPlan: planToSave } : {}),
            ...(savedPath ? { savedPath } : {}),
          };
          if (ctx.json) return { lines: [], data: payload };
          return { ...renderFilehubBackfillPreview(report, savedPath), data: payload };
        }

        const plan = await buildFilehubPlan(
          realGbrain(),
          { root: resolveFilehubRoot(ctx.root), projects: reg.projects, ...(reg.issue !== undefined ? { registryIssue: reg.issue } : {}) },
          {
            ...(optS(args.scope) !== undefined ? { scope: optS(args.scope) } : {}),
            ...(excludedPaths?.length ? { excludedPaths } : {}),
            ...(optS(args.maxRows) !== undefined ? { maxListRows: Number(s(args.maxRows)) } : {}),
            ...(optS(args.maxPages) !== undefined ? { maxListPages: Number(s(args.maxPages)) } : {}),
          },
        );
        const savedPath = save ? saveFilehubPlan(ctx.root, plan) : undefined;
        const payload = savedPath ? { ...plan, savedPath } : plan;
        if (ctx.json) return { lines: [], data: payload };
        return { ...renderFilehubPlan(plan, savedPath), data: payload };
      },
    },
    {
      name: "apply",
      summary: "apply a saved FileHub governance plan or resume a staged migration journal",
      features: { dir: true, dryRun: true, json: true },
      positionals: [{ name: "plan_id", required: false, help: "saved plan id (or omit when passing --resume)" }],
      options: [
        { name: "--item", takesValue: true, metavar: "ITEM_ID", help: "apply only a single plan item id" },
        { name: "--resume", takesValue: true, metavar: "OP_ID", help: "resume a staged/partial/cleanup-pending migration operation id" },
        { name: "--cleanup-source", dest: "cleanupSource", takesValue: false, help: "remove verified old source copy after reference verification" },
        { name: "--allow-cross-visibility", dest: "allowCrossVisibility", takesValue: false, help: "explicitly authorize cross-visibility relocation" },
        { name: "--backup-dir", dest: "backupDir", takesValue: true, metavar: "DIR", help: "verify an exported workspace/filehub backup directory before applying" },
        { name: "--require-backup", dest: "requireVerifiedBackup", takesValue: false, help: "refuse live apply unless --backup-dir passes verification" },
      ],
      handler: (ctx, args) =>
        runFilehubApplyCommand(ctx.root, realGbrain(), {
          ...(optS(args.plan_id) !== undefined ? { planId: optS(args.plan_id) } : {}),
          ...(optS(args.item) !== undefined ? { itemId: optS(args.item) } : {}),
          ...(optS(args.resume) !== undefined ? { resumeOpId: optS(args.resume) } : {}),
          ...(optS(args.backupDir) !== undefined ? { backupDir: expandTilde(s(args.backupDir)) } : {}),
          requireVerifiedBackup: b(args.requireVerifiedBackup),
          cleanupSource: b(args.cleanupSource),
          allowCrossVisibility: b(args.allowCrossVisibility),
          dryRun: b(args.dryRun),
          json: b(args.json),
        }),
    },
    {
      name: "govern",
      summary: "run opt-in daily/weekly/monthly FileHub governance cycle sharing #83 attention budget (<=3/day)",
      features: { dir: true, dryRun: true, json: true },
      options: [
        {
          name: "--cadence",
          takesValue: true,
          metavar: "CADENCE",
          validate: (v) =>
            (FILEHUB_GOVERNANCE_CADENCES as readonly string[]).includes(v)
              ? null
              : `expected one of ${FILEHUB_GOVERNANCE_CADENCES.join(", ")}`,
          help: "governance cadence: daily (default), weekly, or monthly",
        },
        { name: "--scope", takesValue: true, metavar: "OWNER", help: "optional owner scope (e.g. project:alpha, area:research)" },
        { name: "--scheduled", takesValue: false, help: "honor opt-in enabled/paused config (skip cleanly when disabled)" },
        { name: "--allow-auto-register", dest: "allowAutoRegister", takesValue: false, help: "opt-in low-risk deterministic unindexed asset registration" },
        { name: "--max-rows", dest: "maxRows", takesValue: true, metavar: "N", validate: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? null : "argument --max-rows: invalid integer"), help: "bounded GBrain page row limit" },
        { name: "--max-pages", dest: "maxPages", takesValue: true, metavar: "N", validate: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? null : "argument --max-pages: invalid integer"), help: "bounded GBrain page pagination limit" },
        { name: "--entrypoint", takesValue: true, metavar: "NAME", help: "calling entrypoint label (cli, cron, claude, codex)" },
      ],
      examples: [
        "jspace project filehub govern --cadence daily --dry-run",
        "jspace project filehub govern --cadence weekly --json",
      ],
      handler: (ctx, args) => runProjectFilehubGovern(ctx, args),
    },
    {
      name: "feedback",
      summary: "record one-off FileHub decision or persist confirmed rule to .jspace/policy.json with CAS + GBrain rationale",
      features: { dir: true, json: true },
      options: [
        { name: "--id", takesValue: true, required: true, singleUse: true, metavar: "CANDIDATE_ID", help: "FileHub review candidate ID" },
        { name: "--decision", takesValue: true, required: true, singleUse: true, metavar: "DECISION", help: "approve_once | persist_rule | defer | dismiss | keep_disputed" },
        { name: "--writer", takesValue: true, singleUse: true, metavar: "WRITER", help: "authorized governance_writer name for policy.json CAS" },
        { name: "--rule-id", takesValue: true, singleUse: true, metavar: "ID", help: "new confirmed rule id for persist_rule" },
        { name: "--owner", takesValue: true, singleUse: true, metavar: "OWNER", help: "target owner (project:<id> | area:<id> | resource:<id>)" },
        { name: "--concept", takesValue: true, singleUse: true, metavar: "CONCEPT_ID", help: "target active concept id for persist_rule" },
        { name: "--filename-contains", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated filename substrings for rule match" },
        { name: "--filename-prefix", takesValue: true, singleUse: true, metavar: "STR", help: "filename prefix for rule match" },
        { name: "--source-dir-contains", takesValue: true, singleUse: true, metavar: "STR", help: "source dir substring for rule match" },
        { name: "--topics", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated topic keywords for rule match" },
        { name: "--extensions", takesValue: true, singleUse: true, metavar: "CSV", help: "comma-separated extensions (e.g. .pdf,.md) for rule match" },
        { name: "--priority", takesValue: true, singleUse: true, metavar: "N", validate: (v) => (/^[1-9]\d*$/.test(v) ? null : "expected positive integer"), help: "rule priority (default 100)" },
        { name: "--expected-policy-rev", takesValue: true, singleUse: true, metavar: "REV", validate: (v) => (/^[1-9]\d*$/.test(v) ? null : "expected positive integer"), help: "expected .jspace/policy.json revision for CAS" },
        { name: "--defer-days", takesValue: true, singleUse: true, metavar: "N", validate: (v) => (/^[1-9]\d*$/.test(v) && Number(v) <= 90 ? null : "expected integer 1..90"), help: "defer duration in days" },
        { name: "--note", takesValue: true, singleUse: true, metavar: "TEXT", help: "human rationale recorded in GBrain (user_said)" },
        { name: "--entrypoint", takesValue: true, singleUse: true, metavar: "NAME", help: "entrypoint label" },
        { name: "--actor", takesValue: true, singleUse: true, metavar: "WHO", help: "operator label" },
        { name: "--origin", takesValue: true, singleUse: true, metavar: "ORIGIN", help: "trust guard check" },
        { name: "--trust-tier", takesValue: true, singleUse: true, metavar: "TIER", help: "trust guard check" },
      ],
      examples: [
        "jspace project filehub feedback --id fh-1234 --decision approve_once --note \"Keep in archive\"",
        "jspace project filehub feedback --id fh-1234 --decision persist_rule --writer jionpz --rule-id r-spec --owner project:acme --concept specs --filename-contains spec --extensions .md",
      ],
      handler: (ctx, args) => runProjectFilehubFeedback(ctx, args),
    },
  ],
};

const inboxSpec: CommandSpec = {
  name: "inbox", summary: "inspect and annotate files waiting in _inbox", commandArgName: "inbox_command",
  children: [
    { name: "status", summary: "list inbox files with blocker status (read-only)", features: { json: true, dir: true }, handler: (ctx, args) => inboxStatus(ctx.root, b(args.json), readJournals(ctx.root).records) },
    {
      name: "block", summary: "record why an inbox entry cannot be archived yet", positionals: [{ name: "entry", required: true, help: "top-level inbox entry name" }],
      features: { dir: true, dryRun: true, json: true },
      options: [
        { name: "--reason", takesValue: true, required: true, metavar: "CODE", help: "owner_ambiguous or source_unverified" },
        { name: "--missing", takesValue: true, required: true, help: "short description of the evidence gap" },
        { name: "--candidates", takesValue: true, help: "comma-separated project:<id>/area:<id> candidates" },
      ],
      handler: (ctx, args) => inboxBlock(ctx.root, s(args.entry), s(args.reason), s(args.missing), args.candidates === undefined ? undefined : s(args.candidates).split(",").map((c) => c.trim()).filter(Boolean), b(args.dryRun), b(args.json), readJournals(ctx.root).records),
    },
    {
      name: "retry", summary: "clear cached blocker state for an inbox entry", positionals: [{ name: "entry", required: true, help: "top-level inbox entry name" }],
      features: { dir: true, dryRun: true, json: true },
      handler: (ctx, args) => inboxRetry(ctx.root, s(args.entry), b(args.dryRun), b(args.json), readJournals(ctx.root).records),
    },
  ],
};

export const projectSpec: CommandSpec = {
  name: "project", summary: "manage projects, domains, resources, filehub, and _inbox", commandArgName: "project_command",
  children: [
    {
      name: "list", summary: "list projects (--status: include gbrain state cards)", features: { json: true, dir: true },
      options: [{ name: "--status", takesValue: false, help: "overview from gbrain state cards + hub" }],
      handler: async (ctx, args) => b(args.status) ? projectListStatus(ctx.root, b(args.json), realGbrain(undefined, PROJECT_COLLECT_TIMEOUT_MS)) : projectList(ctx.root, b(args.json)),
    },
    {
      name: "add", summary: "register a project id", positionals: [{ name: "id", required: true, help: "project id (lowercase letters, digits, and hyphens)" }],
      features: { dir: true, dryRun: true },
      options: [{ name: "--domain", takesValue: true, help: "owning domain id (default: files)" }, { name: "--asset-rel-path", dest: "assetRelPath", takesValue: true, help: "asset root rel path under filehub (default: projects/<id>)" }],
      handler: (ctx, args) => projectAdd(ctx.root, s(args.id), optS(args.domain), optS(args.assetRelPath), b(args.dryRun)),
    },
    {
      name: "set-status", summary: "set project status (active | archived)", features: { json: true, dir: true, dryRun: true },
      positionals: [{ name: "id", required: true, help: "project id" }], options: [{ name: "--status", takesValue: true, required: true, metavar: "STATUS", help: "active or archived" }],
      handler: (ctx, args) => projectSetStatus(ctx.root, s(args.id), s(args.status), b(args.dryRun), b(args.json)),
    },
    domainSpec, resourceSpec, filehubSpec, inboxSpec,
  ],
};
