// cli/commands/status.ts — `jspace status [--json]` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import { statusWorkbench } from "../../application/diagnostics/status.ts";
import { b, cronDeps } from "./helpers.ts";

export const statusSpec: CommandSpec = {
  name: "status",
  summary: "show a concise daily dashboard (health, inbox, pending, cron, active projects, next action)",
  examples: [
    "jspace status",
    "jspace status --dir ~/my-workbench --json",
  ],
  features: { dir: true, json: true },
  handler: (ctx, args) => statusWorkbench(ctx.root, cronDeps, ctx.cwd, b(args.json)),
};
