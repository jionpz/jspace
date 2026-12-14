import type { CmdContext, CmdResult, CommandSpec } from "../../application/commands/command.ts";
import { sessionStartEnvelope } from "../../application/context/envelope.ts";
import { externalProjectStart } from "../../application/context/external-start.ts";

/** Separate from workbench session-start: authorize the real repository before any retrieval. */
export async function runProjectStart(ctx: CmdContext, args: Record<string, unknown>, resolve = externalProjectStart): Promise<CmdResult> {
  const explain = args.explain === true;
  const skip = (reason: string): CmdResult => ({ lines: explain ? [`project-start: ${reason}`] : [] });
  if (!ctx.dir || typeof args.projects !== "string" || typeof args.harness !== "string") return skip("explicit workbench, allowed projects and harness required");
  const projects = args.projects.split(",").map((value) => value.trim());
  if (projects.length > 100 || projects.some((id) => !/^[a-z0-9][a-z0-9-]*$/.test(id))) return skip("invalid project allowlist");
  try {
    const result = await resolve({ root: ctx.root, cwd: ctx.cwd, projects, harness: args.harness, interactive: args.interactive === true });
    if (result.kind === "skip") return skip(result.reason);
    return { lines: [args.plain === true || explain ? result.text : sessionStartEnvelope(result.text)] };
  } catch {
    return skip("context unavailable");
  }
}

export const projectStartSpec: CommandSpec = {
  name: "project-start",
  summary: "read startup context for one explicitly allowed external repository",
  features: { dir: true },
  examples: ["jspace context project-start --dir /path/to/jspace-work --projects alpha --harness claude --interactive --plain"],
  options: [
    { name: "--projects", takesValue: true, metavar: "ID[,ID]", help: "existing projects explicitly approved for this harness" },
    { name: "--harness", takesValue: true, metavar: "claude|pi|omp|codex", help: "caller harness" },
    { name: "--interactive", takesValue: false, help: "explicit interactive intent; only pass from a trusted interactive entry" },
    { name: "--plain", takesValue: false, help: "print context text instead of the native SessionStart JSON envelope" },
    { name: "--explain", takesValue: false, help: "explain a skipped startup, for manual troubleshooting only" },
  ],
  handler: runProjectStart,
};
