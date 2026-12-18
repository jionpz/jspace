import type { CmdContext, CommandSpec } from "../../application/commands/command.ts";

const paths = {
  manage: {
    handoff: "1password_app",
    docs: "https://1password.com/",
    next: "Use the 1Password app to add, update or select the item.",
  },
  browser: {
    handoff: "1password_agentic_autofill",
    docs: "https://1password.com/personal-ai-agent-integrations",
    next: "Use an already approved 1Password integration for this browser agent, if supported. Otherwise sign in yourself.",
  },
  task: {
    handoff: "1password_developer_tools",
    docs: "https://www.1password.dev/security-for-ai",
    next: "Use the official integration in the intended host. Never give an agent a secret or launch it with secret-bearing environment variables.",
  },
} as const;

function isPurpose(value: unknown): value is keyof typeof paths {
  return typeof value === "string" && Object.hasOwn(paths, value);
}

export const secretSpec: CommandSpec = {
  name: "secret",
  summary: "route credential requests without reading values",
  children: [{
    name: "route",
    summary: "show the official credential handoff for one purpose",
    features: { json: true },
    positionals: [
      { name: "backend", required: true, help: "1password (choose explicitly)", validate: (v) => v === "1password" ? null : "unsupported credential backend" },
      { name: "purpose", required: true, help: "manage | browser | task", validate: (v) => isPurpose(v) ? null : "choose manage, browser or task; do not enter a credential" },
    ],
    handler: (ctx: CmdContext, args: Record<string, unknown>) => {
      if (args.backend !== "1password" || !isPurpose(args.purpose)) {
        return { lines: [], errors: ["unsupported credential route"], exitCode: 2 };
      }
      const path = paths[args.purpose];
      return {
        lines: ctx.json ? [] : [path.next, path.docs, "Handoff only: connection, approval and task execution have not been verified."],
        data: { backend: "1password", purpose: args.purpose, status: "handoff_only", ...path },
      };
    },
  }],
};
