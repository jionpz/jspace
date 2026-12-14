// cli/commands/status.ts — `jspace status [--json]` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import { attentionWorkbench } from "../../application/diagnostics/attention.ts";
import { statusWorkbench } from "../../application/diagnostics/status.ts";
import { b, cronDeps } from "./helpers.ts";

export const statusSpec: CommandSpec = {
  name: "status",
  summary: "show a concise daily dashboard (health, inbox, pending, cron, active projects, next action)",
  examples: [
    "jspace status",
    "jspace status --attention",
    "jspace status --attention --json",
    "jspace status --dir ~/my-workbench --json",
  ],
  features: { dir: true, json: true },
  options: [{ name: "--attention", takesValue: false, help: "read scoped decision notes and show only decisions, due follow-ups and gaps" }],
  handler: (ctx, args) => b(args.attention)
    ? attentionWorkbench(ctx.root, b(args.json))
    : statusWorkbench(ctx.root, cronDeps, ctx.cwd, b(args.json)),
};
