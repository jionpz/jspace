// cli/commands/remember.ts — `jspace remember <kind> ...` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import { REMEMBER_KINDS, rememberMemory, type RememberKind } from "../../application/memory/remember.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import { b, optS, s } from "./helpers.ts";

export const rememberSpec: CommandSpec = {
  name: "remember",
  summary: "write curated memory (state, decision, lesson, knowledge, profile) to gbrain with compliant metadata",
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
    { name: "--project", takesValue: true, metavar: "ID", help: "project id (defaults to bound project at cwd)" },
    { name: "--slug", takesValue: true, metavar: "SLUG", help: "explicit canonical gbrain slug" },
    { name: "--body", required: true, takesValue: true, metavar: "TEXT|@FILE", help: "markdown body text or @path/to/file.md" },
    { name: "--supersedes", takesValue: true, metavar: "SLUG", help: "previous slug superseded by this write" },
    { name: "--cron", takesValue: false, help: "tag write as source:cron instead of source:session" },
    {
      name: "--origin",
      takesValue: true,
      metavar: "ORIGIN",
      validate: (v) =>
        v === "user_said" || v === "tool_output" || v === "inferred"
          ? null
          : "--origin must be user_said, tool_output, or inferred",
      help: "gbrain content origin (default: user_said)",
    },
  ],
  handler: (ctx, args) =>
    rememberMemory(
      ctx.root,
      {
        kind: s(args.kind) as RememberKind,
        ...(optS(args.project) !== undefined ? { project: optS(args.project) } : {}),
        ...(optS(args.slug) !== undefined ? { slug: optS(args.slug) } : {}),
        body: s(args.body),
        ...(optS(args.supersedes) !== undefined ? { supersedes: optS(args.supersedes) } : {}),
        cron: b(args.cron),
        origin: (optS(args.origin) ?? "user_said") as GbrainContentOrigin,
        json: b(args.json),
      },
      { cwd: ctx.cwd },
    ),
};
