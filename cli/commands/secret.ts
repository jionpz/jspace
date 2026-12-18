import type { CmdContext, CommandSpec, PositionalSpec } from "../../application/commands/command.ts";
import { changeLocalSecret, isLocalSecretId, listLocalSecrets } from "../../application/secret/local.ts";
import { macosKeychain, type LocalKeychainAction } from "../../adapters/secret/macos-keychain.ts";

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

const logicalId = (name: "project" | "alias"): PositionalSpec => ({
  name, required: true, help: `registered ${name} ID (never a credential value)`,
  validate: (v) => isLocalSecretId(v) ? null : `invalid ${name} ID`,
});

function localMutation(action: LocalKeychainAction): CommandSpec {
  return {
    name: action,
    summary: `${action} a project alias in the local macOS Keychain (interactive)`,
    features: { dir: true },
    positionals: [logicalId("project"), logicalId("alias")],
    options: [{ name: "--apply", required: true, takesValue: false, help: "confirm this local Keychain change" }],
    handler: (ctx, args) => {
      if (args.apply !== true || !isLocalSecretId(args.project) || !isLocalSecretId(args.alias)) {
        return { lines: [], errors: ["confirm one project and alias with --apply"], exitCode: 2 };
      }
      return changeLocalSecret(ctx.root, args.project, args.alias, action, macosKeychain());
    },
  };
}

const localSpec: CommandSpec = {
  name: "local",
  summary: "manage project aliases backed only by the local macOS Keychain",
  children: [{
    name: "list",
    summary: "list project alias metadata, not native values",
    features: { dir: true, json: true },
    positionals: [logicalId("project")],
    handler: (ctx: CmdContext, args: Record<string, unknown>) => {
      if (!isLocalSecretId(args.project)) return { lines: [], errors: ["invalid project ID"], exitCode: 2 };
      return listLocalSecrets(ctx.root, args.project, macosKeychain(), ctx.json);
    },
  }, localMutation("add"), localMutation("rotate"), localMutation("remove")],
};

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
  }, localSpec],
};
