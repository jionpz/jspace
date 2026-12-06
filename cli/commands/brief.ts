// cli/commands/brief.ts — `jspace brief [<project>] [--handoff]` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import { projectBrief } from "../../application/context/brief.ts";
import { b, optS } from "./helpers.ts";

export const briefSpec: CommandSpec = {
  name: "brief",
  summary: "show a one-screen project continuity brief (auto-detects project from cwd)",
  features: { dir: true, json: true },
  positionals: [
    {
      name: "project",
      required: false,
      help: "project id (optional when inside a bound project directory)",
    },
  ],
  options: [
    { name: "--handoff", takesValue: false, help: "format as a pasteable cross-tool handoff Markdown block" },
  ],
  handler: (ctx, args) =>
    projectBrief(
      ctx.root,
      {
        ...(optS(args.project) !== undefined ? { project: optS(args.project) } : {}),
        handoff: b(args.handoff),
        json: b(args.json),
      },
      { cwd: ctx.cwd },
    ),
};
