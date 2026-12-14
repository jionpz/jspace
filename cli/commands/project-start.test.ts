import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parse, type CmdContext } from "../../application/commands/command.ts";
import { projectStartSpec, runProjectStart } from "./project-start.ts";

const ctx: CmdContext = { root: "/workbench", cwd: "/repo/sub", dir: "/workbench", json: false, dryRun: false };

test("project-start keeps real cwd separate from explicit workbench and emits one SessionStart envelope", async () => {
  const parsed = parse(["project-start", "--dir", "/workbench", "--projects", "alpha,beta", "--harness", "codex", "--interactive"], { name: "context", summary: "", children: [projectStartSpec] });
  if (parsed.kind !== "run") throw Error("expected runnable CLI");
  const out = await runProjectStart(ctx, parsed.args, async (input) => {
    expect(input).toEqual({ root: "/workbench", cwd: "/repo/sub", projects: ["alpha", "beta"], harness: "codex", interactive: true });
    return { kind: "context", projectId: "alpha", text: "SCOPED_CONTEXT", status: "ready" };
  });
  expect(out.lines).toHaveLength(1);
  expect(JSON.parse(out.lines[0]!)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "SCOPED_CONTEXT" } });
});

test("implicit roots and malformed allowlists never invoke the resolver; skipped hooks are silent", async () => {
  const neverResolve = async () => { throw Error("must not resolve"); };
  const args = { projects: "alpha", harness: "pi", interactive: true };
  const implicit = await runProjectStart({ ...ctx, dir: undefined }, args, neverResolve);
  expect(implicit).toEqual({ lines: [] });
  const invalid = await runProjectStart(ctx, { ...args, projects: "alpha,,beta", explain: true }, neverResolve);
  expect(invalid.lines.join()).toContain("invalid project allowlist");
  const silent = await runProjectStart(ctx, args, async () => ({ kind: "skip", reason: "not-allowed" }));
  expect(silent).toEqual({ lines: [] });
  const explained = await runProjectStart(ctx, { ...args, explain: true }, async () => ({ kind: "skip", reason: "not-allowed" }));
  expect(explained.lines).toEqual(["project-start: not-allowed"]);
});


test.skipIf(process.platform === "win32")("real external CLI reads a single approved project, never another repo or CI", () => {
  const base = mkdtempSync(join(tmpdir(), "jspace-external-cli-"));
  try {
    const wb = join(base, "bench"), meta = join(wb, ".jspace"), alpha = join(base, "real alpha"), unknown = join(base, "clone alpha"), trace = join(base, "gbrain.trace");
    mkdirSync(meta, { recursive: true });
    for (const p of [alpha, unknown]) expect(Bun.spawnSync(["git", "init", "--quiet", p]).exitCode).toBe(0);
    const nested = join(alpha, "src"); mkdirSync(nested);
    writeFileSync(join(meta, "marker.json"), JSON.stringify({ schema_version: 1, product: "JSpace", workbench_id: "external-test", template_version: "1.5.0", created_at: "2026-12-14" }));
    writeFileSync(join(meta, "hub.json"), JSON.stringify({ schema_version: 1, domains: [{ id: "dev", path: "workspace/dev" }], resources: [], projects: [
      { id: "alpha", domain: "dev", asset_rel_path: "projects/alpha", status: "active" },
      { id: "beta", domain: "dev", asset_rel_path: "projects/beta", status: "active" },
    ] }));
    writeFileSync(join(meta, "local.json"), JSON.stringify({ schema_version: 1, installation_id: "external-test", bindings: { "alpha-path": alpha } }));
    const fake = join(base, "fake-gbrain"), sh = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
    const card = { slug: "project/alpha/state", revision: "rev-123", content_hash: "fixture", content: "## 这个项目是什么·解决什么\nAlpha portable context only\n## 现在到哪了\nHistorical snapshot\n## 下一步\nNever resume by guess\n", tags: ["project", "source:session"] };
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${sh(trace)}\n[ "$1 $2" = 'call get_page' ] || exit 1\nprintf '%s\\n' ${sh(JSON.stringify(card))}\n`, { mode: 0o700 });
    const cli = join(import.meta.dir, "../main.ts");
    const args = [process.execPath, cli, "context", "project-start", "--dir", wb, "--harness", "claude", "--projects", "alpha,beta", "--interactive"];
    const env = { ...process.env, GBRAIN_BIN: fake, CI: "", JSPACE_HOOKS: "1", JSPACE_DISABLE_HOOKS: "", CLAUDE_NON_INTERACTIVE: "" };
    for (const [cwd, ci] of [[unknown, ""], [nested, "true"]]) {
      const r = Bun.spawnSync(args, { cwd, env: { ...env, CI: ci } });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toBe("");
      expect(existsSync(trace)).toBe(false);
    }
    const got = Bun.spawnSync(args, { cwd: nested, env });
    expect(got.exitCode).toBe(0);
    const text = JSON.parse(got.stdout.toString()).hookSpecificOutput.additionalContext;
    expect(text).toContain("Alpha portable context only");
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(['call get_page {"slug":"project/alpha/state","include_content":true}']);
    expect(existsSync(join(meta, "state", "briefing.json"))).toBe(false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("real CLI in an unrelated repository or CI emits no private context on every platform", () => {
  const base = mkdtempSync(join(tmpdir(), "jspace-external-skip-"));
  try {
    const bench = join(base, "workbench"), repo = join(base, "unrelated");
    mkdirSync(join(bench, ".jspace"), { recursive: true });
    expect(Bun.spawnSync(["git", "init", "--quiet", repo]).exitCode).toBe(0);
    const cli = join(import.meta.dir, "../main.ts");
    const args = [process.execPath, cli, "context", "project-start", "--dir", bench, "--projects", "alpha", "--harness", "codex", "--interactive"];
    const env = { ...process.env, GBRAIN_BIN: join(base, "must-not-run"), JSPACE_DISABLE_HOOKS: "", JSPACE_HOOKS: "1", CI: "" };
    for (const ci of ["", "true"]) {
      const out = Bun.spawnSync(args, { cwd: repo, env: { ...env, CI: ci } });
      expect(out.exitCode).toBe(0);
      expect(out.stdout.toString()).toBe("");
      expect(out.stderr.toString()).toBe("");
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});
