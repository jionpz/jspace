import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, type CmdContext, type CommandSpec } from "../../application/commands/command.ts";
import {
  runMemoryReviewConfig,
  runMemoryReviewReport,
} from "./memory-review.ts";
import { COMMANDS } from "./registry.ts";

const ROOT: CommandSpec = { name: "", summary: "", children: COMMANDS };

let wb: string;
beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-mr-cli-"));
});
afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

test("memory-review preserves top-level preview parsing (including --dir) and help examples", () => {
  const out = parse(["memory-review", "--source", "default", "--dir", "/tmp/wb", "--limit", "3", "--json"], ROOT);
  expect(out.kind).toBe("run");
  if (out.kind === "run") {
    expect(out.dir).toBe("/tmp/wb");
  }

  const help = parse(["memory-review", "--help"], ROOT);
  expect(help.kind).toBe("help");
  if (help.kind === "help") {
    expect(help.text).toContain("examples:");
    expect(help.text).toContain("queue");
    expect(help.text).toContain("answer");
    expect(help.text).toContain("config");
    expect(help.text).toContain("report");
  }
});

test("memory-review config & report subcommands wire cleanly through parser", async () => {
  const parsed = parse(
    ["memory-review", "config", "--enable", "--max-daily", "4", "--max-daily-filehub", "2", "--schedule-time", "07:30", "--json"],
    ROOT,
  );
  expect(parsed.kind).toBe("run");
  if (parsed.kind !== "run") return;

  const ctx: CmdContext = { root: wb, json: true, dryRun: false, dir: wb, cwd: wb };
  const cfgRes = await runMemoryReviewConfig(ctx, parsed.args);
  expect(cfgRes.exitCode).toBeUndefined();
  expect((cfgRes.data as { enabled: boolean; maxDaily: number; maxDailyFilehub: number }).enabled).toBe(true);
  expect((cfgRes.data as { maxDaily: number }).maxDaily).toBe(4);
  expect((cfgRes.data as { maxDailyFilehub: number }).maxDailyFilehub).toBe(2);

  const rep = runMemoryReviewReport(ctx);
  expect((rep.data as { verdict: string }).verdict).toBe("inconclusive");

  const lowered = await runMemoryReviewConfig(ctx, { max_daily: "2" });
  expect(lowered.exitCode).toBeUndefined();
  expect((lowered.data as { maxDaily: number; maxDailyFilehub: number }).maxDailyFilehub).toBe(2);
});
