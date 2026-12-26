// cli/handler-wiring.test.ts — CommandSpec handler wiring end-to-end: parse →
// handler against a real temp workbench. Exercises the s()/b() arg-coercion
// helpers and use-case binding for command families that avoid the platform
// scheduler (which spawns real commands — never in tests). The review flagged
// this layer as almost entirely unexercised.
// Run: bun test cli/handler-wiring.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initWorkbench } from "../application/workspace/init.ts";
import { filehubInit } from "../application/registry/filehub.ts";
import { loadCrons } from "../application/automation/definitions.ts";
import { devRoot, expandTilde, filehubReadme, isCompiled, materializeTree } from "./embed.ts";
import { resolvePath } from "./paths.ts";
import { BUNDLE_MANIFEST } from "./manifest.generated.ts";
import { parse, type CmdContext, type CmdResult, type CommandSpec } from "../application/commands/command.ts";
import { COMMANDS } from "./commands/registry.ts";
import { invocationArgv } from "../application/automation/invocation.ts";
import { loadHub } from "../application/workspace/state.ts";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };
const ROOT: CommandSpec = { name: "", summary: "", children: COMMANDS };

let wb: string;
beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-handler-"));
  initWorkbench(wb, false, initDeps);
});
afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

function seedCrons(enabled: boolean): void {
  writeFileSync(
    join(wb, ".jspace", "cron.json"),
    JSON.stringify({ schema_version: 1, crons: [{ id: "a", schedule: "0 21 * * *", harness: "claude", prompt: "p", enabled }] }),
  );
}

function run(argv: string[]): { lines: string[]; errors: string[]; data?: unknown; exitCode?: number } {
  const out = parse(argv, ROOT);
  if (out.kind !== "run") throw new Error(`expected run, got ${JSON.stringify(out)}`);
  const r = out as { args: Record<string, unknown>; spec: CommandSpec };
  const ctx: CmdContext = { root: wb, json: r.args.json === true, dryRun: false, dir: undefined, cwd: wb };
  const res = r.spec.handler?.(ctx, r.args) as CmdResult | undefined;
  return { lines: res?.lines ?? [], errors: res?.errors ?? [], data: res?.data, exitCode: res?.exitCode };
}

test("cron enable/disable wire through the parser to cronSetEnabled", () => {
  seedCrons(false);
  run(["cron", "enable", "a"]);
  expect(loadCrons(wb).crons[0].enabled).toBe(true);
  run(["cron", "disable", "a"]);
  expect(loadCrons(wb).crons[0].enabled).toBe(false);
});

test("cron list --json returns the crons via the parser (b() coercion)", () => {
  seedCrons(true);
  const { data } = run(["cron", "list", "--json"]);
  expect((data as { crons: unknown[] }).crons).toHaveLength(1);
});

test("unknown cron subcommand fails at the parser (ArgError, not a handler crash)", () => {
  expect(() => parse(["cron", "nope"], ROOT)).toThrow();
});

test("retired top-level commands fail with migration hints", () => {
  for (const [cmd, expected] of [
    ["ingest", "jspace add"],
    ["pending", "jspace doctor --fix"],
    ["memory", "jspace remember"],
    ["domain", "jspace project domain"],
    ["resource", "jspace project resource"],
    ["filehub", "jspace project filehub"],
    ["inbox", "jspace project inbox"],
    ["skills", "jspace doctor --fix"],
    ["harness", "jspace init"],
  ] as const) {
    const r = run([cmd]);
    expect(r.exitCode).toBe(1);
    expect(r.errors.join("\n")).toContain(expected);
  }

  const parsedAdd = parse(
    [
      "add",
      "_inbox/bundle",
      "--to",
      "acme",
      "--entry",
      "README.md",
      "--target",
      "projects/acme/bundle",
      "--slug",
      "assets/acme/bundle",
      "--category",
      "specs",
      "--topic",
      "architecture",
      "--topic",
      "v9",
      "--candidate",
      "设计",
      "--no-reuse",
    ],
    ROOT,
  );
  if (parsedAdd.kind !== "run") throw new Error("expected run");
  const args = (parsedAdd as { args: Record<string, unknown> }).args;
  expect(args.to).toBe("acme");
  expect(args.entry).toBe("README.md");
  expect(args.slug).toBe("assets/acme/bundle");
  expect(args.category).toBe("specs");
  expect(args.topics).toEqual(["architecture", "v9"]);
  expect(args.candidates).toEqual(["设计"]);
  expect(args.noReuse).toBe(true);

  const parsedPlan = parse(["project", "filehub", "plan", "--scope", "project:acme", "--save", "--max-rows", "100", "--json"], ROOT);
  if (parsedPlan.kind !== "run") throw new Error("expected run");
  const planArgs = (parsedPlan as { args: Record<string, unknown> }).args;
  expect(planArgs.scope).toBe("project:acme");
  expect(planArgs.save).toBe(true);
  expect(planArgs.maxRows).toBe("100");
  expect(planArgs.json).toBe(true);

  const parsedApply = parse(
    ["project", "filehub", "apply", "plan-abc", "--item", "item-1", "--cleanup-source", "--allow-cross-visibility", "--dry-run", "--json"],
    ROOT,
  );
  if (parsedApply.kind !== "run") throw new Error("expected run");
  const applyArgs = (parsedApply as { args: Record<string, unknown> }).args;
  expect(applyArgs.plan_id).toBe("plan-abc");
  expect(applyArgs.item).toBe("item-1");
  expect(applyArgs.cleanupSource).toBe(true);
  expect(applyArgs.allowCrossVisibility).toBe(true);
  expect(applyArgs.dryRun).toBe(true);
});

test("cron failures via the parser: needs attention -> exitCode 1 + data", () => {
  seedCrons(true);
  mkdirSync(join(wb, ".jspace", "state", "incidents"), { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "state", "incidents", "a-failed.json"),
    JSON.stringify({ id: "a-failed", cronId: "a", failureClass: "failed", status: "open", openedAt: "2026-08-03T12:00:00", evidence: [] }),
  );
  const { exitCode, data } = run(["cron", "failures"]);
  expect(exitCode).toBe(1); // SessionStart hook contract
  const summary = (data as { summary: { needs_attention: number } }).summary;
  expect(summary.needs_attention).toBe(1);
});

test("removed cron check alias is rejected; failures remains canonical", () => {
  seedCrons(true);
  expect(() => parse(["cron", "check"], ROOT)).toThrow();
  const { exitCode } = run(["cron", "failures"]);
  expect(exitCode).toBeUndefined();
});

test("cron status via the parser returns per-cron lines", () => {
  seedCrons(true);
  const { lines } = run(["cron", "status"]);
  expect(lines.join("\n")).toContain("a: never run");
});

test("cron status accepts --json for a selected cron", () => {
  seedCrons(true);
  expect(run(["cron", "status", "a", "--json"]).data).toEqual({
    crons: [{ id: "a", lastRun: null }],
  });
  const proc = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "main.ts"), "cron", "status", "a", "--json", "--dir", wb]);
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString())).toEqual({ crons: [{ id: "a", lastRun: null }] });
});

test("invocationArgv round-trips through the real cron run parser (batch-identity audit)", () => {
  const cases = [
    { workbench: "/some/wb", cronId: "nightly" },
    { workbench: "/some wb with spaces", cronId: "a", force: true, timeoutSec: 900 },
  ];
  for (const inv of cases) {
    const out = parse(invocationArgv(inv), ROOT);
    if (out.kind !== "run") throw new Error(`expected run, got ${JSON.stringify(out)}`);
    const r = out as { spec: CommandSpec; args: Record<string, unknown> };
    expect(r.spec.name).toBe("run");
    expect(r.args.id).toBe(inv.cronId);
    expect(r.args.dir).toBe(inv.workbench);
    expect(r.args.force).toBe(inv.force ?? false);
    expect(r.args.timeout).toBe(inv.timeoutSec === undefined ? undefined : String(inv.timeoutSec));
  }
});

test("init uses --dir only", () => {
  const viaDir = parse(["init", "--dir", "/some/dir"], ROOT);
  if (viaDir.kind !== "run") throw new Error("expected run");
  expect(viaDir.dir).toBe("/some/dir");
  expect((viaDir.args as { target?: unknown }).target).toBeUndefined();

  expect(() => parse(["init", "/legacy"], ROOT)).toThrow(/unrecognized arguments/);
});

test("cron run uses --id only", () => {
  expect(() => parse(["cron", "run", "nightly"], ROOT)).toThrow();
  expect(parse(["cron", "run", "--id", "nightly"], ROOT).kind).toBe("run");
});

test("init --dir creates a real workbench (marker present)", () => {
  const target = mkdtempSync(join(tmpdir(), "jspace-init-dir-"));
  try {
    // --no-wire is mandatory in-process: without it initHandler writes to real
    // homedir() harness configs and probes host PATH (causing slow Windows timeouts).
    const out = parse(["init", "--dir", target, "--no-wire"], ROOT);
    if (out.kind !== "run") throw new Error("expected run");
    const ctx: CmdContext = { root: target, json: false, dryRun: false, dir: target, cwd: "/" };
    const res = (out.spec.handler as (c: CmdContext, a: Record<string, unknown>) => CmdResult)(ctx, out.args);
    expect(res?.errors ?? []).toHaveLength(0);
    expect(existsSync(join(target, ".jspace", "marker.json"))).toBe(true);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

test("init --dir --no-wire via CLI subprocess leaves HOME harness configs and global skills untouched", () => {
  const box = mkdtempSync(join(tmpdir(), "jspace-init-no-wire-"));
  try {
    const fakeHome = join(box, "home");
    const target = join(box, "wb");
    const sentinels: Array<[string, string]> = [
      [join(fakeHome, ".claude.json"), '{"sentinel":"claude"}\n'],
      [join(fakeHome, ".cursor", "mcp.json"), '{"sentinel":"cursor"}\n'],
      [join(fakeHome, ".config", "opencode", "opencode.json"), '{"sentinel":"opencode"}\n'],
      [join(fakeHome, ".pi", "agent", "mcp.json"), '{"sentinel":"pi"}\n'],
    ];
    for (const [cfgPath, content] of sentinels) {
      mkdirSync(join(cfgPath, ".."), { recursive: true });
      writeFileSync(cfgPath, content);
    }

    const proc = Bun.spawnSync(
      [process.execPath, "run", join(import.meta.dir, "main.ts"), "init", "--dir", target, "--no-wire"],
      {
        cwd: box,
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
        },
      },
    );
    expect(proc.exitCode).toBe(0);
    expect(existsSync(join(target, ".jspace", "marker.json"))).toBe(true);

    for (const [cfgPath, expected] of sentinels) {
      expect(readFileSync(cfgPath, "utf-8")).toBe(expected);
      const dirEntries = readdirSync(join(cfgPath, ".."));
      expect(dirEntries.filter((n) => n.includes(".jspace-bak-"))).toEqual([]);
    }
    expect(existsSync(join(fakeHome, ".agents", "skills"))).toBe(false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test("project domain add --tag lands tags in hub (issue #8 #2)", () => {
  run(["project", "domain", "add", "work", "--tag", "alpha", "--tag", "beta"]);
  const hub = loadHub(wb);
  const d = hub.domains.find((x) => x.id === "work");
  expect(d?.tags).toEqual(["alpha", "beta"]);
});

test("project domain add --tag dedupes through cleanTags (issue #8 #2)", () => {
  run(["project", "domain", "add", "work", "--tag", "work", "--tag", "work"]);
  const hub = loadHub(wb);
  expect(hub.domains.find((x) => x.id === "work")?.tags).toEqual(["work"]);
});

test("project resource add --tag lands tags in hub (issue #8 #2)", () => {
  run(["project", "domain", "add", "work"]);
  run(["project", "resource", "add", "proj", "--domain", "work", "--path", join(wb, "assets"), "--tag", "x"]);
  const hub = loadHub(wb);
  expect(hub.resources.find((r) => r.id === "proj")?.tags).toEqual(["x"]);
});

test("brief and remember specs parse positionals, options, and validation errors", () => {
  const briefParsed = parse(["brief", "--handoff", "--json"], ROOT);
  if (briefParsed.kind !== "run") throw new Error("expected run");
  expect(briefParsed.args.handoff).toBe(true);
  expect(briefParsed.args.json).toBe(true);

  const args = ["remember", "decision", "--project", "acme", "--body", "hello", "--cron"];
  expect(() => parse(args, ROOT)).toThrow(/required: --origin/);
  expect(() => parse([...args, "--origin", "user_confirmed"], ROOT)).toThrow(/--origin/);
  expect(() => parse([...args, "--origin", "tool_output", "--origin", "user_said"], ROOT)).toThrow(/--origin: provide only once/);
  for (const flag of ["--slug", "--supersedes"]) {
    const command = [...args, "--origin", "tool_output", flag];
    expect(() => parse([...command, ""], ROOT)).toThrow(flag + " requires a non-empty slug");
    expect(() => parse([...command, "project/acme/decisions/Old"], ROOT)).toThrow(flag + " must use lowercase");
    expect(() => parse([...command, "project/acme/decisions/one", flag, "project/acme/decisions/two"], ROOT))
      .toThrow(flag + ": provide only once");
  }

  const remParsed = parse([...args, "--origin", "tool_output"], ROOT);
  if (remParsed.kind !== "run") throw new Error("expected run");
  expect(remParsed.args.kind).toBe("decision");
  expect(remParsed.args.project).toBe("acme");
  expect(remParsed.args.cron).toBe(true);
  expect(remParsed.args.origin).toBe("tool_output");

  expect(() => parse(["remember", "bogus", "--body", "x", "--origin", "inferred"], ROOT)).toThrow(/kind must be one of/);
});

test("remember CLI reports a missing origin before opening a body file", () => {
  const result = Bun.spawnSync([
    process.execPath, "run", join(import.meta.dir, "main.ts"), "remember", "knowledge",
    "--body", "@missing.md", "--source-harness", "codex", "--cron", "--json",
  ], { cwd: wb, env: { ...process.env, GBRAIN_BIN: join(wb, "must-not-run") } });
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("required: --origin");
  expect(result.stdout.toString()).toBe("");
});

function tokenizeExample(line: string): string[] {
  const withoutRedirect = line.replace(/\s*>\s*\S+\s*$/, "").trim();
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of withoutRedirect.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3]!);
  }
  return tokens;
}

test("help outputs for root and core commands render examples that parse cleanly", () => {
  const mainPath = join(import.meta.dir, "main.ts");
  const rootFlag = Bun.spawnSync([process.execPath, "run", mainPath, "--help"]);
  const rootSub = Bun.spawnSync([process.execPath, "run", mainPath, "help"]);
  expect(rootFlag.exitCode).toBe(0);
  expect(rootSub.exitCode).toBe(0);
  const rootText = rootFlag.stdout.toString();
  expect(rootSub.stdout.toString()).toBe(rootText);
  const marker = "\n\nexamples:\n";
  const rootIdx = rootText.indexOf(marker);
  expect(rootIdx).toBeGreaterThan(-1);
  for (const example of rootText.slice(rootIdx + marker.length).split("\n").map((l) => l.trim()).filter(Boolean)) {
    const tokens = tokenizeExample(example);
    expect(tokens[0]).toBe("jspace");
    expect(parse(tokens.slice(1), ROOT).kind).toBe("help");
  }

  for (const cmd of [["add"], ["remember"], ["brief"], ["status"], ["cron"], ["cron", "status"]]) {
    const viaFlag = parse([...cmd, "--help"], ROOT);
    const viaSub = parse(["help", ...cmd], ROOT);
    expect(viaFlag).toEqual(viaSub);
    if (viaFlag.kind !== "help") throw new Error(`expected help for ${cmd.join(" ")}`);
    const idx = viaFlag.text.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const examples = viaFlag.text
      .slice(idx + marker.length)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const tokens = tokenizeExample(example);
      expect(tokens[0]).toBe("jspace");
      expect(parse(tokens.slice(1), ROOT).kind).toBe("run");
    }
  }
});

test("project filehub concept add/list, refresh, and add context flags wire through the parser", () => {
  const fh = join(wb, "fh");
  filehubInit(fh, true, undefined, { resolvePath, expandTilde, filehubReadme, devRoot, wbRoot: wb }, false);

  const initRes = run([
    "project", "filehub", "concept", "add",
    "--owner", "project:alpha",
    "--id", "quotes",
    "--label", "报价与商务",
    "--purpose", "客户报价",
    "--writer", "jionpz",
    "--init-policy",
    "--json",
  ]);
  expect(initRes.exitCode).toBeUndefined();
  expect((initRes.data as { action: string }).action).toBe("init_and_created");

  const listRes = run(["project", "filehub", "concept", "list", "--owner", "project:alpha", "--json"]);
  expect(listRes.exitCode).toBeUndefined();
  expect((listRes.data as { concepts: Array<{ id: string }> }).concepts.map((c) => c.id)).toEqual(["quotes"]);

  const parsedRefresh = parse(["project", "filehub", "refresh", "--scope", "project:alpha", "--dry-run", "--json"], ROOT);
  expect(parsedRefresh.kind).toBe("run");

  const parsedAdd = parse([
    "add", "./raw.pdf", "--to", "project:alpha",
    "--title", "正式报价",
    "--purpose", "硬件清单报价",
    "--workstream", "报价与商务",
    "--produced-at", "2026-10-05",
    "--evidence-source", "邮件",
    "--evidence-status", "user_stated",
    "--doc-ref", "docs/quote.md",
    "--supersedes", "assets/alpha/old-quote",
    "--preserve-name",
  ], ROOT);
  if (parsedAdd.kind !== "run") throw new Error("expected run");
  expect(parsedAdd.args.title).toBe("正式报价");
  expect(parsedAdd.args.producedAt).toBe("2026-10-05");
  expect(parsedAdd.args.evidenceStatus).toBe("user_stated");
  expect(parsedAdd.args.preserveName).toBe(true);

  expect(() => parse(["add", "./raw.pdf", "--to", "project:alpha", "--produced-at", "2026-02-31"], ROOT)).toThrow(/calendar date/);
  expect(() => parse(["add", "./raw.pdf", "--to", "project:alpha", "--evidence-status", "bogus"], ROOT)).toThrow(/expected one of/);

  const parsedCheck = parse(
    ["project", "filehub", "check", "--exclude-path", "PrivateVault", "--exclude-path", "TmpCache", "--json"],
    ROOT,
  );
  if (parsedCheck.kind !== "run") throw new Error("expected check run");
  expect(parsedCheck.args.excludedPaths).toEqual(["PrivateVault", "TmpCache"]);

  const parsedPlan = parse(
    ["project", "filehub", "plan", "--exclude-path", "PrivateVault", "--save", "--json"],
    ROOT,
  );
  if (parsedPlan.kind !== "run") throw new Error("expected plan run");
  expect(parsedPlan.args.excludedPaths).toEqual(["PrivateVault"]);
  expect(parsedPlan.args.save).toBe(true);

  const parsedBackfillPlan = parse(
    [
      "project",
      "filehub",
      "plan",
      "--backfill",
      "--annotations",
      "./ann.json",
      "--save",
      "--approve-low-risk",
      "--approved-by",
      "jionpz",
      "--exclude-path",
      "PrivateVault",
      "--json",
    ],
    ROOT,
  );
  if (parsedBackfillPlan.kind !== "run") throw new Error("expected backfill plan run");
  expect(parsedBackfillPlan.args.backfill).toBe(true);
  expect(parsedBackfillPlan.args.annotations).toBe("./ann.json");
  expect(parsedBackfillPlan.args.approveLowRisk).toBe(true);
  expect(parsedBackfillPlan.args.approvedBy).toBe("jionpz");
  expect(parsedBackfillPlan.args.excludedPaths).toEqual(["PrivateVault"]);
  expect(parsedBackfillPlan.args.save).toBe(true);

  const parsedApply = parse(
    ["project", "filehub", "apply", "plan-abc", "--backup-dir", "~/bak", "--require-backup", "--dry-run", "--json"],
    ROOT,
  );
  if (parsedApply.kind !== "run") throw new Error("expected apply run");
  expect(parsedApply.args.plan_id).toBe("plan-abc");
  expect(parsedApply.args.backupDir).toBe("~/bak");
  expect(parsedApply.args.requireVerifiedBackup).toBe(true);
});

test("workspace skills install accepts --dir and works without --dir in isolated HOME dry-run", () => {
  const box = mkdtempSync(join(tmpdir(), "jspace-skills-install-dir-"));
  try {
    const fakeHome = join(box, "home");
    const nonWb = join(box, "plain");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(nonWb, { recursive: true });
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const mainPath = join(import.meta.dir, "main.ts");

    const withDir = Bun.spawnSync([process.execPath, "run", mainPath, "workspace", "skills", "install", "--dir", wb, "--dry-run"], {
      cwd: nonWb,
      env,
    });
    expect(withDir.exitCode).toBe(0);
    expect(withDir.stderr.toString()).not.toContain("unrecognized arguments");

    const withoutDir = Bun.spawnSync([process.execPath, "run", mainPath, "workspace", "skills", "install", "--dry-run"], {
      cwd: nonWb,
      env,
    });
    expect(withoutDir.exitCode).toBe(0);
    expect(existsSync(join(fakeHome, ".agents", "skills"))).toBe(false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
