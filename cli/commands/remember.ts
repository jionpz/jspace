// cli/commands/remember.ts — `jspace remember <kind> ...` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import {
  EPISTEMIC_STATUSES,
  REMEMBER_KINDS,
  rememberMemory,
  writeSlugError,
  type EpistemicStatus,
  type RememberKind,
} from "../../application/memory/remember.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import { isId } from "../../core/contracts/ids.ts";
import { CONTENT_ORIGINS } from "../../core/contracts/pending.ts";
import { b, optS, s } from "./helpers.ts";

export const rememberSpec: CommandSpec = {
  name: "remember",
  summary: "write curated memory (state, decision, lesson, record, knowledge, profile) to gbrain with compliant metadata",
  examples: [
    'jspace remember decision --project alpha --origin user_said --body "Keep the CLI as the automation interface" --rationale "Scripts can consume JSON output"',
    "jspace remember record --project alpha --origin tool_output --body @./checkpoint.md --json",
  ],
  features: { dir: true, json: true },
  positionals: [
    {
      name: "kind",
      required: true,
      validate: (v) =>
        (REMEMBER_KINDS as readonly string[]).includes(v)
          ? null
          : `kind must be one of ${REMEMBER_KINDS.join(" | ")}`,
      help: `memory kind: ${REMEMBER_KINDS.join(" | ")}`,
    },
  ],
  options: [
    { name: "--project", takesValue: true, singleUse: true, metavar: "ID", validate: (v) => isId(v) ? null : "--project must be a canonical project ID", help: "project id (defaults to bound project at cwd)" },
    { name: "--slug", takesValue: true, singleUse: true, metavar: "SLUG", validate: (v) => writeSlugError("--slug", v), help: "explicit canonical gbrain slug (lowercase, Unicode NFC)" },
    { name: "--task", takesValue: true, metavar: "TASK", help: "task/workstream id for isolated checkpoint (avoids concurrent state overwrite)" },
    { name: "--body", required: true, takesValue: true, metavar: "TEXT|@FILE", help: "markdown body text or @path/to/file.md" },
    { name: "--supersedes", takesValue: true, singleUse: true, metavar: "SLUG", validate: (v) => writeSlugError("--supersedes", v), help: "exact previous slug superseded by this write (lowercase, Unicode NFC)" },
    {
      name: "--epistemic",
      takesValue: true,
      metavar: "STATUS",
      validate: (v) =>
        (EPISTEMIC_STATUSES as readonly string[]).includes(v)
          ? null
          : `--epistemic must be one of ${EPISTEMIC_STATUSES.join(" | ")}`,
      help: `epistemic status: ${EPISTEMIC_STATUSES.join(" | ")}`,
    },
    { name: "--rationale", takesValue: true, metavar: "TEXT", help: "decision rationale / why this choice was made" },
    { name: "--evidence", takesValue: true, metavar: "TEXT", help: "verifiable evidence or source references" },
    { name: "--constraints", takesValue: true, metavar: "TEXT", help: "constraints or boundaries applying to this record" },
    { name: "--alternatives", takesValue: true, metavar: "TEXT", help: "rejected alternatives and why" },
    { name: "--reevaluate", takesValue: true, metavar: "TEXT", help: "conditions under which this decision should be re-evaluated" },
    { name: "--source-harness", dest: "sourceHarness", takesValue: true, metavar: "NAME", help: "originating harness name for frontmatter source (default: jspace-cli)" },
    { name: "--embed-skip", dest: "embedSkip", takesValue: false, help: "add embed_skip: true to frontmatter (for sensitive data or unreachable embeddings)" },
    { name: "--allow-replace", dest: "allowReplace", takesValue: false, help: "explicitly allow CAS replacement when an append-only slug already exists" },
    { name: "--expected-revision", dest: "expectedRevision", takesValue: true, metavar: "REVISION", help: "require the previously reviewed revision; do not write if it changed or is missing" },
    { name: "--cron", takesValue: false, help: "tag write as source:cron instead of source:session" },
    {
      name: "--origin",
      required: true,
      singleUse: true,
      takesValue: true,
      metavar: "ORIGIN",
      validate: (v) =>
        (CONTENT_ORIGINS as readonly string[]).includes(v)
          ? null
          : `--origin must be one of ${CONTENT_ORIGINS.join(" | ")}`,
      help: `required content origin: ${CONTENT_ORIGINS.join(" | ")} (provenance, not write permission)`,
    },
  ],
  handler: (ctx, args) =>
    rememberMemory(
      ctx.root,
      {
        kind: s(args.kind) as RememberKind,
        ...(optS(args.project) !== undefined ? { project: optS(args.project) } : {}),
        ...(optS(args.slug) !== undefined ? { slug: optS(args.slug) } : {}),
        ...(optS(args.task) !== undefined ? { task: optS(args.task) } : {}),
        body: s(args.body),
        ...(optS(args.supersedes) !== undefined ? { supersedes: optS(args.supersedes) } : {}),
        ...(optS(args.epistemic) !== undefined ? { epistemic: optS(args.epistemic) as EpistemicStatus } : {}),
        ...(optS(args.rationale) !== undefined ? { rationale: optS(args.rationale) } : {}),
        ...(optS(args.evidence) !== undefined ? { evidence: optS(args.evidence) } : {}),
        ...(optS(args.constraints) !== undefined ? { constraints: optS(args.constraints) } : {}),
        ...(optS(args.alternatives) !== undefined ? { alternatives: optS(args.alternatives) } : {}),
        ...(optS(args.reevaluate) !== undefined ? { reevaluate: optS(args.reevaluate) } : {}),
        ...(optS(args.sourceHarness) !== undefined ? { sourceHarness: optS(args.sourceHarness) } : {}),
        embedSkip: b(args.embedSkip),
        allowReplace: b(args.allowReplace),
        ...(optS(args.expectedRevision) !== undefined ? { expectedRevision: optS(args.expectedRevision) } : {}),
        cron: b(args.cron),
        origin: s(args.origin) as GbrainContentOrigin,
        json: b(args.json),
      },
      { cwd: ctx.cwd },
    ),
};
