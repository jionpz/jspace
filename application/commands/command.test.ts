// application/commands/command.test.ts — CommandSpec engine tests.
// Proves AC-B1: a fixture command needs only a CommandSpec registration — help,
// choices, argument validation and dispatch all derive from it automatically.
// Run: bun test application/commands/command.test.ts
import { expect, test } from "bun:test";
import {
  ArgError,
  buildHelp,
  parse,
  render,
  type CmdContext,
  type CommandSpec,
} from "./command.ts";

const helloSpec: CommandSpec = {
  name: "hello",
  summary: "greet a name",
  features: { json: true },
  positionals: [{ name: "name", help: "name to greet (default: world)" }],
  options: [{ name: "--shout", takesValue: false, help: "shout the greeting" }],
  handler: (_ctx, args) => {
    const greeting = `hello, ${(args.name as string | undefined) ?? "world"}${args.shout ? "!" : ""}`;
    return { lines: [greeting], data: { greeting } };
  },
};

const resourceAddSpec: CommandSpec = {
  name: "add",
  summary: "add a resource",
  positionals: [{ name: "id", required: true, help: "resource id" }],
  options: [
    { name: "--domain", takesValue: true, required: true, help: "owning domain id" },
    { name: "--path", takesValue: true, group: "ep", help: "absolute path entrypoint" },
    { name: "--url", takesValue: true, group: "ep", help: "url entrypoint" },
  ],
  groups: [
    {
      id: "ep",
      members: ["--path", "--url"],
      required: true,
      message: "one of the arguments --path --url is required",
    },
  ],
  handler: () => ({ lines: ["ok"] }),
};

const resourceSpec: CommandSpec = {
  name: "resource",
  summary: "manage resources",
  commandArgName: "resource_command",
  children: [resourceAddSpec],
};

const cronRunSpec: CommandSpec = {
  name: "run",
  summary: "run a cron headlessly now",
  positionals: [{ name: "id", required: true, help: "cron id" }],
  options: [
    {
      name: "--timeout",
      takesValue: true,
      metavar: "SECONDS",
      validate: (v) => (Number(v) > 0 ? null : "argument --timeout: invalid number"),
      help: "per-run timeout (default: 1800)",
    },
  ],
  handler: () => ({ lines: [] }),
};

const cronSpec: CommandSpec = {
  name: "cron",
  summary: "manage scheduled tasks",
  commandArgName: "cron_command",
  children: [cronRunSpec],
};

const root: CommandSpec = { name: "", summary: "", children: [helloSpec, resourceSpec, cronSpec] };

function run(argv: string[]): ReturnType<typeof parse> {
  return parse(argv, root);
}

function errText(fn: () => void): ArgError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ArgError) return e;
    throw e;
  }
  throw new Error("expected ArgError");
}

test("bare `help` equals --help; `help <cmd...>` equals `<cmd...> --help`", () => {
  expect(run(["help"])).toEqual(run(["--help"]));
  expect(run(["help", "cron"])).toEqual(run(["cron", "--help"]));
  expect(run(["help", "cron", "run"])).toEqual(run(["cron", "run", "--help"]));
});

test("`help` inserts --help before a `--` separator so the target never runs", () => {
  expect(run(["help", "cron", "run", "--"])).toEqual(run(["cron", "run", "--help"]));
  expect(run(["help", "hello", "--", "x"]).kind).toBe("help");
});

test("both help entry points append examples registered on the command", () => {
  const exampleRoot: CommandSpec = {
    ...root,
    children: [{ ...helloSpec, examples: ["jspace hello Ada", "jspace hello Ada --json"] }, cronSpec],
  };
  const help = parse(["help", "hello"], exampleRoot);
  expect(help).toEqual(parse(["hello", "--help"], exampleRoot));
  if (help.kind !== "help") throw new Error("expected help");
  expect(help.text.endsWith("\n\nexamples:\n  jspace hello Ada\n  jspace hello Ada --json")).toBe(true);
  expect(buildHelp(cronSpec, "jspace cron", false)).not.toContain("examples:");
  expect(buildHelp({ ...cronSpec, examples: [] }, "jspace cron", false)).not.toContain("examples:");
});

test("`help help` is an invalid choice (intentional)", () => {
  const e = errText(() => run(["help", "help"]));
  expect(e.message.startsWith("argument command: invalid choice: 'help'")).toBe(true);
});

test("top-level typo gets a did-you-mean hint", () => {
  const e = errText(() => run(["helo"]));
  expect(e.message).toBe("argument command: invalid choice: 'helo' (choose from 'hello', 'resource', 'cron'); did you mean 'hello'?");
});

test("subcommand typo inside a group gets a did-you-mean hint with the group's usage/prog", () => {
  const e = errText(() => run(["cron", "rnu"]));
  expect(e.prog).toBe("jspace cron");
  expect(e.usage.startsWith("usage: jspace cron ")).toBe(true);
  expect(e.message).toBe("argument cron_command: invalid choice: 'rnu' (choose from 'run'); did you mean 'run'?");
});

test("very short tokens get no hint (limit is min(2, floor(len/2)))", () => {
  const e = errText(() => run(["resource", "a"]));
  expect(e.message).toBe("argument resource_command: invalid choice: 'a' (choose from 'add')");
});

test("3-letter token allows only 1 edit (floor, not ceil)", () => {
  const e = errText(() => run(["cron", "rxx"]));
  expect(e.message).toBe("argument cron_command: invalid choice: 'rxx' (choose from 'run')");
});

test("adjacent transposition counts as one edit", () => {
  const e = errText(() => run(["hlelo"]));
  expect(e.message).toContain("did you mean 'hello'?");
});

test("no hint when nothing is within 2 edits", () => {
  const e = errText(() => run(["zzzzzz"]));
  expect(e.message).not.toContain("did you mean");
});

test("hidden commands are omitted from usage, help, choices and hints but still run", () => {
  const legacy: CommandSpec = { name: "legacy", summary: "retired", hidden: true, handler: () => ({ lines: ["old"] }) };
  const r: CommandSpec = { name: "", summary: "", children: [helloSpec, legacy] };
  const help = buildHelp(r, "jspace", true);
  expect(help).not.toContain("legacy");
  const e = errText(() => parse(["legacx"], r));
  expect(e.message).toBe("argument command: invalid choice: 'legacx' (choose from 'hello')");
  const out = parse(["legacy"], r);
  expect(out.kind).toBe("run");
});

test("top help and choices derive from the registry", () => {
  const out = run(["-h"]);
  expect(out.kind).toBe("help");
  const text = (out as { text: string }).text;
  expect(text).toContain("usage: jspace [-h] [--version] {hello,resource,cron} ...");
  expect(text).toContain("hello");
  expect(text).toContain("resource");
  expect(text).toContain("cron");
});

test("unknown top command -> invalid choice with generated choices list", () => {
  const e = errText(() => run(["nope"]));
  expect(e.message).toBe("argument command: invalid choice: 'nope' (choose from 'hello', 'resource', 'cron')");
});

test("empty argv and leading option -> required command", () => {
  expect(errText(() => run([])).message).toBe("the following arguments are required: command");
  expect(errText(() => run(["--foo"])).message).toBe("the following arguments are required: command");
});

test("dispatch runs the registered handler with parsed args", async () => {
  const out = run(["hello", "jion"]);
  expect(out.kind).toBe("run");
  const r = out as { spec: CommandSpec; args: Record<string, unknown>; dir: string | undefined };
  expect(r.args.name).toBe("jion");
  expect(r.args.shout).toBe(false);
  expect(r.dir).toBeUndefined();
  const result = await r.spec.handler!({ json: false, dryRun: false, dir: undefined, root: "/tmp", cwd: "/tmp" }, r.args);
  expect(result.lines[0]).toBe("hello, jion");
});

test("feature flags flow into args and a --json context", async () => {
  const out = run(["hello", "--json", "--shout", "pi"]);
  expect(out.kind).toBe("run");
  const r = out as { spec: CommandSpec; args: Record<string, unknown> };
  expect(r.args.json).toBe(true);
  expect(r.args.shout).toBe(true);
  const result = await r.spec.handler!({ json: true, dryRun: false, dir: undefined, root: "/tmp", cwd: "/tmp" }, r.args);
  expect(result.data).toEqual({ greeting: "hello, pi!" });
});

test("render: human lines vs --json structured data", () => {
  const ctx: CmdContext = { json: false, dryRun: false, dir: undefined, root: "/tmp", cwd: "/tmp" };
  expect(render(ctx, { lines: ["a", "b"] })).toEqual(["a", "b"]);
  expect(render({ ...ctx, json: true }, { lines: ["ignored"], data: { x: 1 } })).toEqual(['{\n  "x": 1\n}']);
});

test("namespace with no subcommand -> required commandArgName", () => {
  expect(errText(() => run(["resource"])).message).toBe("the following arguments are required: resource_command");
});

test("required positional + required option ordering in the missing list", () => {
  const e = errText(() => run(["resource", "add"]));
  expect(e.message).toBe("the following arguments are required: id, --domain");
});

test("mutual-exclusion group: none -> required message; both -> not-allowed", () => {
  const none = errText(() => run(["resource", "add", "demo", "--domain", "files"]));
  expect(none.message).toBe("one of the arguments --path --url is required");
  const both = errText(() => run(["resource", "add", "demo", "--domain", "files", "--path", "/a", "--url", "https://x"]));
  expect(both.message).toBe("argument --url: not allowed with argument --path");
});

test("mutual-exclusion group is rendered once in usage (not duplicated as options)", () => {
  const help = buildHelp(resourceAddSpec, "jspace resource add", false);
  expect(help).toContain("(--path PATH | --url URL)");
  const usageLine = help.split("\n")[0];
  const pathCount = usageLine.split("--path").length - 1;
  expect(pathCount).toBe(1); // only inside the group, not as a standalone option
});

test("option validate rejects invalid value with the exact message", () => {
  const e = errText(() => run(["cron", "run", "--timeout", "abc", "nightly"]));
  expect(e.message).toBe("argument --timeout: invalid number");
});

test("extra positional is rejected as unrecognized", () => {
  const e = errText(() => run(["cron", "run", "a", "b"]));
  expect(e.message).toBe("unrecognized arguments: b");
});

test("unrecognized option inside a subcommand reports that subcommand usage/prog", () => {
  const e = errText(() => run(["hello", "--bogus"]));
  expect(e.prog).toBe("jspace hello");
  expect(e.usage.startsWith("usage: jspace hello ")).toBe(true);
  expect(e.message).toBe("unrecognized arguments: --bogus");
});

test("removed command names are rejected instead of resolved as aliases", () => {
  const root: CommandSpec = { name: "", summary: "", children: [helloSpec] };
  expect(() => parse(["hi", "x"], root)).toThrow(/invalid choice/);
});

test("--dry-run feature resolves to args.dryRun (dest mapping)", async () => {
  const applySpec: CommandSpec = {
    name: "apply",
    summary: "apply a change",
    features: { dryRun: true, dir: true },
    handler: (_ctx, args) => ({ lines: [args.dryRun ? "dry" : "live"], data: { dryRun: args.dryRun } }),
  };
  const root2: CommandSpec = { name: "", summary: "", children: [applySpec] };
  const out = parse(["apply", "--dry-run", "--dir", "/wb"], root2);
  expect(out.kind).toBe("run");
  const r = out as { args: Record<string, unknown>; dir: string | undefined };
  expect(r.args.dryRun).toBe(true);
  expect(r.dir).toBe("/wb");
});

test("sectioned children group help output while keeping usage and choices unchanged", () => {
  const groupedRoot: CommandSpec = {
    name: "",
    summary: "",
    children: [
      { ...helloSpec, section: "workbench commands" },
      { ...cronSpec, section: "protocol commands" },
      { ...resourceSpec, section: "workbench commands" },
    ],
  };
  const out = parse(["--help"], groupedRoot);
  expect(out.kind).toBe("help");
  const text = (out as { text: string }).text;
  expect(text).toContain("usage: jspace [-h] [--version] {hello,cron,resource} ...");
  expect(text).toContain("\nworkbench commands:\n    hello     greet a name\n    resource  manage resources");
  expect(text).toContain("\nprotocol commands:\n    cron      manage scheduled tasks");
  expect(text).not.toContain("positional arguments:");
  const bad = errText(() => parse(["nope"], groupedRoot));
  expect(bad.message).toBe("argument command: invalid choice: 'nope' (choose from 'hello', 'cron', 'resource')");
});
