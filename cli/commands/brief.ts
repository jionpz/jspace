// cli/commands/brief.ts — `jspace brief [<project>] [--handoff]` command spec.
import type { CommandSpec } from "../../application/commands/command.ts";
import { projectBrief } from "../../application/context/brief.ts";
import { b, optS } from "./helpers.ts";

export const briefSpec: CommandSpec = {
  name: "brief",
  summary: "show a one-screen project continuity brief (auto-detects project from cwd)",
  examples: [
    "jspace brief alpha --json",
    "jspace brief alpha --task release --handoff > handoff.md",
  ],
  features: { dir: true, json: true },
  positionals: [
    {
      name: "project",
      required: false,
      help: "project id (optional when inside a bound project directory)",
    },
  ],
  options: [
    { name: "--task", takesValue: true, metavar: "TASK", help: "include task-scoped checkpoint for this project" },
    { name: "--handoff", takesValue: false, help: "format as a verifiable cross-tool handoff Markdown packet" },
    { name: "--verify-handoff", dest: "verifyHandoff", takesValue: true, metavar: "FILE", help: "verify integrity of an exported jspace-handoff v1 packet" },
  ],
  handler: (ctx, args) =>
    projectBrief(
      ctx.root,
      {
        ...(optS(args.project) !== undefined ? { project: optS(args.project) } : {}),
        ...(optS(args.task) !== undefined ? { task: optS(args.task) } : {}),
        handoff: b(args.handoff),
        ...(optS(args.verifyHandoff) !== undefined ? { verifyHandoff: optS(args.verifyHandoff) } : {}),
        json: b(args.json),
      },
      { cwd: ctx.cwd },
    ),
};
