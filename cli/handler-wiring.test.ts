// cli/handler-wiring.test.ts — CommandSpec handler wiring end-to-end: parse →
// handler against a real temp workbench. Exercises the s()/b() arg-coercion
// helpers and use-case binding for command families that avoid the platform
// scheduler (which spawns real commands — never in tests). The review flagged
// this layer as almost entirely unexercised.
// Run: bun test cli/handler-wiring.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initWorkbench } from "../application/workspace/init.ts";
import { loadCrons } from "../application/automation/definitions.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "./embed.ts";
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

test("filehub refresh is parser-wired and rebuilds only derived navigation", () => {
  const fh = join(wb, "filehub");
  run(["filehub", "init", fh, "--register"]);
  mkdirSync(join(fh, "projects", "acme"), { recursive: true });
  writeFileSync(join(fh, "projects", "acme", "index.md"), "# Acme\n");

  const first = run(["filehub", "refresh"]);
  expect(first.exitCode).toBeUndefined();
  expect(existsSync(join(fh, "README.md"))).toBe(true);
  expect(existsSync(join(fh, "projects", "README.md"))).toBe(true);

  const second = run(["filehub", "refresh", "--json"]);
  expect(second.exitCode).toBeUndefined();
  expect((second.data as { changed: boolean }).changed).toBe(false);
  // the static contract block is untouched by refresh
  expect(readFileSync(join(fh, "README.md"), "utf-8")).toContain("filehub-contract-version:");
});

test("ingest list --json on a fresh workbench is a stable empty shape", () => {
  const { data } = run(["ingest", "list", "--json"]);
  const shape = data as { journals: unknown[] };
  expect(Array.isArray(shape.journals)).toBe(true);
  expect(shape.journals).toHaveLength(0);
});

test("retired ingest subcommands fail with asset add migration hint and add flags reach handler", () => {
  const retired = run(["ingest", "begin", "_inbox/doc.md"]);
  expect(retired.exitCode).toBe(1);
  expect(retired.errors.join("\n")).toContain("jspace add");

  const retiredAdvance = run(["ingest", "advance", "id-1"]);
  expect(retiredAdvance.exitCode).toBe(1);
  expect(retiredAdvance.errors.join("\n")).toContain("jspace add");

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
    ],
    ROOT,
  );
  if (parsedAdd.kind !== "run") throw new Error("expected run");
  const args = (parsedAdd as { args: Record<string, unknown> }).args;
  expect(args.to).toBe("acme");
  expect(args.entry).toBe("README.md");
  expect(args.slug).toBe("assets/acme/bundle");
});

test("memory period --json is the parser-wired reporting clock", () => {
  const { data, exitCode } = run([
    "memory",
    "period",
    "--json",
    "--week",
    "2026-10-05",
    "--timezone",
    "Asia/Shanghai",
    "--now",
    "2026-10-19T10:00:00Z",
  ]);
  expect(exitCode).toBeUndefined();
  expect(data).toMatchObject({
    week_start: "2026-10-05",
    week_end_exclusive: "2026-10-12",
    observed_through: "2026-10-12T00:00:00+08:00",
    status: "complete",
    is_current_week: false,
  });
  expect(run(["memory", "period", "--json", "--week", "2026-10-20", "--now", "2026-10-19T10:00:00Z"]).exitCode).toBe(2);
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
  const out = parse(["init", "--dir", target], ROOT);
  if (out.kind !== "run") throw new Error("expected run");
  const ctx: CmdContext = { root: target, json: false, dryRun: false, dir: target, cwd: "/" };
  const res = (out.spec.handler as (c: CmdContext, a: Record<string, unknown>) => CmdResult)(ctx, out.args);
  expect(res?.errors ?? []).toHaveLength(0);
  expect(existsSync(join(target, ".jspace", "marker.json"))).toBe(true);
  rmSync(target, { recursive: true, force: true });
});

test("domain add --tag lands tags in hub (issue #8 #2)", () => {
  run(["domain", "add", "work", "--tag", "alpha", "--tag", "beta"]);
  const hub = loadHub(wb);
  const d = hub.domains.find((x) => x.id === "work");
  expect(d?.tags).toEqual(["alpha", "beta"]);
});

test("domain add --tag dedupes through cleanTags (issue #8 #2)", () => {
  run(["domain", "add", "work", "--tag", "work", "--tag", "work"]);
  const hub = loadHub(wb);
  expect(hub.domains.find((x) => x.id === "work")?.tags).toEqual(["work"]);
});

test("resource add --tag lands tags in hub (issue #8 #2)", () => {
  run(["domain", "add", "work"]);
  run(["resource", "add", "proj", "--domain", "work", "--path", join(wb, "assets"), "--tag", "x"]);
  const hub = loadHub(wb);
  expect(hub.resources.find((r) => r.id === "proj")?.tags).toEqual(["x"]);
});

test("ingest run flags reach the parser with expected defaults and validation", () => {
  const parsed = parse(
    [
      "ingest",
      "run",
      "_inbox/doc.txt",
      "--target",
      "projects/acme/2026-10-18-doc.txt",
      "--slug",
      "assets/acme/doc",
      "--owner-kind",
      "project",
      "--owner-id",
      "acme",
      "--index-line",
      "| projects/acme/2026-10-18-doc.txt | document | 2026-10-18 | assets/acme/doc |",
      "--page-file",
      "/tmp/page.md",
      "--expected-revision",
      "rev-1",
      "--json",
    ],
    ROOT,
  );
  if (parsed.kind !== "run") throw new Error("expected run");
  expect(parsed.spec.name).toBe("run");
  expect(parsed.args.page_file).toBe("/tmp/page.md");
  expect(parsed.args.expectedRevision).toBe("rev-1");
  expect(parsed.args.json).toBe(true);
  expect(() =>
    parse(
      [
        "ingest",
        "run",
        "_inbox/doc.txt",
        "--target",
        "projects/acme/2026-10-18-doc.txt",
        "--slug",
        "assets/acme/doc",
        "--owner-kind",
        "project",
        "--owner-id",
        "acme",
        "--index-line",
        "| projects/acme/2026-10-18-doc.txt | document | 2026-10-18 | assets/acme/doc |",
        "--page-file",
        "/tmp/page.md",
        "--origin",
        "bogus",
      ],
      ROOT,
    ),
  ).toThrow(/--origin must be/);
});

test("brief and remember specs parse positionals, options, and validation errors", () => {
  const briefParsed = parse(["brief", "--handoff", "--json"], ROOT);
  if (briefParsed.kind !== "run") throw new Error("expected run");
  expect(briefParsed.args.handoff).toBe(true);
  expect(briefParsed.args.json).toBe(true);

  const remParsed = parse(["remember", "decision", "--project", "acme", "--body", "hello", "--cron"], ROOT);
  if (remParsed.kind !== "run") throw new Error("expected run");
  expect(remParsed.args.kind).toBe("decision");
  expect(remParsed.args.project).toBe("acme");
  expect(remParsed.args.cron).toBe(true);

  expect(() => parse(["remember", "bogus", "--body", "x"], ROOT)).toThrow(/kind must be one of/);
});
