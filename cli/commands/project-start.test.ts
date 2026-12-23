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


test("real CLI reads only its approved repository across the four hosts, never a clone or CI", () => {
  const base = mkdtempSync(join(tmpdir(), "jspace-external-cli-"));
  try {
    const wb = join(base, "bench"), meta = join(wb, ".jspace"), alpha = join(base, "real alpha"), beta = join(base, "real beta"), unknown = join(base, "clone alpha"), trace = join(base, "gbrain.trace");
    mkdirSync(meta, { recursive: true });
    for (const p of [alpha, beta, unknown]) expect(Bun.spawnSync(["git", "init", "--quiet", p]).exitCode).toBe(0);
    const nested = join(alpha, "src"); mkdirSync(nested);
    writeFileSync(join(meta, "marker.json"), JSON.stringify({ schema_version: 1, product: "JSpace", workbench_id: "external-test", template_version: "1.5.0", created_at: "2026-12-14" }));
    writeFileSync(join(meta, "hub.json"), JSON.stringify({ schema_version: 1, domains: [{ id: "dev", path: "workspace/dev" }], resources: [], projects: [
      { id: "alpha", domain: "dev", asset_rel_path: "projects/alpha", status: "active" },
      { id: "beta", domain: "dev", asset_rel_path: "projects/beta", status: "active" },
    ] }));
    writeFileSync(join(meta, "local.json"), JSON.stringify({ schema_version: 1, installation_id: "external-test", bindings: { "alpha-path": alpha, "beta-path": beta } }));
    const fakeSource = join(base, "fake-gbrain.ts");
    const fakeBin = join(base, process.platform === "win32" ? "fake-gbrain.exe" : "fake-gbrain");
    writeFileSync(fakeSource, String.raw`
      import { appendFileSync } from "node:fs";
      const [, , action, operation, input] = process.argv;
      if (action !== "call" || operation !== "get_page") process.exit(1);
      const { slug, include_content } = JSON.parse(input);
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ slug, include_content }) + "\n");
      const id = slug === "project/alpha/state" ? "alpha" : slug === "project/beta/state" ? "beta" : null;
      if (!id || include_content !== true) process.exit(1);
      const content = "## 这个项目是什么·解决什么\nFixture-" + id + "-context\n## 现在到哪了\nHistorical snapshot\n";
      console.log(JSON.stringify({ slug, revision: "rev-" + id, content_hash: "fixture", content, tags: ["project", "source:session"] }));
    `);
    const compiled = Bun.spawnSync([process.execPath, "build", "--compile", fakeSource, "--outfile", fakeBin]);
    if (compiled.exitCode !== 0) throw Error(compiled.stderr.toString());
    const cli = join(import.meta.dir, "../main.ts");
    const args = [process.execPath, cli, "context", "project-start", "--dir", wb, "--projects", "alpha,beta", "--interactive"];
    const env = { ...process.env, GBRAIN_BIN: fakeBin, CI: "", JSPACE_HOOKS: "1", JSPACE_DISABLE_HOOKS: "", CLAUDE_NON_INTERACTIVE: "" };
    for (const [cwd, ci] of [[unknown, ""], [nested, "true"]]) {
      const r = Bun.spawnSync([...args, "--harness", "claude"], { cwd, env: { ...env, CI: ci } });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toBe("");
      expect(existsSync(trace)).toBe(false);
    }
    const expected: string[] = [];
    for (const host of ["claude", "codex", "pi", "omp"]) {
      for (const [cwd, id, other] of [[nested, "alpha", "beta"], [beta, "beta", "alpha"]]) {
        const got = Bun.spawnSync([...args, "--harness", host], { cwd, env });
        expect(got.exitCode).toBe(0);
        const output = JSON.parse(got.stdout.toString()).hookSpecificOutput.additionalContext;
        expect(output).toContain("Fixture-" + id + "-context");
        expect(output).not.toContain("Fixture-" + other + "-context");
        expected.push(JSON.stringify({ slug: "project/" + id + "/state", include_content: true }));
      }
    }
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(expected);
    expect(existsSync(join(meta, "state", "briefing.json"))).toBe(false);
  } finally { rmTreeWithRetry(base); }
}, 15_000);

function rmTreeWithRetry(dir: string): void {
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (attempt >= 15 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw e;
      Atomics.wait(waitBuf, 0, 0, 100);
    }
  }
}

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
  } finally { rmTreeWithRetry(base); }
});
