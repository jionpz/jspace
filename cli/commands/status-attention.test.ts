import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../main.ts");
function subprocess(root: string, home: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, cli, ...args, "--dir", root], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), GBRAIN_BIN: join(home, "must-not-be-called") },
  });
  return { exit: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}
const shared = { id: "vendor-api", status: "needs_user", title: "选接口兼容方案", owner: "release", impact: "不决定会卡住导入", recommendation: "继续兼容旧版", decideBy: "2030-01-01T09:00:00+08:00" };
const noteText = (items: unknown[]) => `# Authoritative existing tasks\nsecret context that must never appear\n\n\`\`\`jspace-attention\n${JSON.stringify({ schema_version: 1, items })}\n\`\`\`\n`;

function capture(dir: string) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path, "base64")];
    }));
}

test("real status --attention scopes existing notes, dedupes decisions and doesn't write", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "jspace-attention-cli-"));
  const wb = join(sandbox, "workbench"), home = join(sandbox, "home");
  try {
    mkdirSync(home);
    const cmd = (...args: string[]) => {
      const out = subprocess(wb, home, ...args);
      expect(out.exit).toBe(0);
      expect(out.stderr).toBe("");
      return out.stdout;
    };
    expect(cmd("status", "--help")).toContain("--attention");
    // Use the existing standard registry path, rather than adding an attention DB.
    cmd("init", "--no-wire");
    cmd("project", "domain", "add", "engineering");
    for (const id of ["alpha", "beta", "other"]) cmd("project", "add", id, "--domain", "engineering");
    const a = join(wb, "alpha-task.md"), b = join(wb, "beta-task.md");
    writeFileSync(a, noteText([shared, { id: "followup", status: "waiting", title: "等复查", owner: "ai", reviewAt: "2020-01-01T09:00:00Z" }]));
    writeFileSync(b, noteText([shared, { id: "quiet", status: "in_progress", title: "不应显示", owner: "ai", reviewAt: "2099-12-01T09:00:00Z" }]));
    for (const [id, path] of [["alpha", a], ["beta", b]]) cmd("project", "resource", "add", `attention-${id}`, "--domain", "engineering", "--type", "attention", "--path", path!);
    const before = capture(sandbox);
    const rendered = cmd("status", "--attention");
    expect(rendered).toContain("等你决定 (1)");
    expect(rendered).toContain("到点复查 (1");
    expect(rendered).toContain("最晚");
    expect(rendered).not.toContain("不应显示");
    expect(rendered).not.toContain("secret context");
    const body = cmd("status", "--attention", "--json");
    const data = JSON.parse(body);
    expect(data.coverage).toMatchObject({ status: "partial", inspected: 2, total: 3 });
    expect(data.coverage.projects).toContainEqual(expect.objectContaining({ projectId: "other", state: "unconfigured" }));
    expect(data.decisions).toHaveLength(1);
    expect(data.decisions[0]).toMatchObject({ id: "vendor-api", projectIds: ["alpha", "beta"] });
    expect(data.followups.map((i: { id: string }) => i.id)).toEqual(["followup"]);
    expect(data.conflicts).toEqual([]);
    expect(body).not.toContain("secret context");
    expect(capture(sandbox)).toEqual(before);

    // Parsing the last value for a repeated key can silently hide a real ask.
    const localPath = join(wb, ".jspace", "local.json");
    const localOriginal = readFileSync(localPath, "utf8");
    writeFileSync(localPath, localOriginal.replace('"attention-alpha-path":', `"attention-alpha-p\\u0061th": ${JSON.stringify(b)}, "attention-alpha-path":`));
    let uncertain = subprocess(wb, home, "status", "--attention", "--json");
    expect(uncertain.exit).toBe(1);
    expect(JSON.parse(uncertain.stdout).coverage.status).toBe("unknown");
    writeFileSync(localPath, localOriginal);
    const hubPath = join(wb, ".jspace", "hub.json");
    const hubOriginal = readFileSync(hubPath, "utf8");
    writeFileSync(hubPath, hubOriginal.trimEnd().slice(0, -1) + ', "projects": []}');
    uncertain = subprocess(wb, home, "status", "--attention", "--json");
    expect(uncertain.exit).toBe(1);
    expect(JSON.parse(uncertain.stdout).coverage.status).toBe("unknown");
    writeFileSync(hubPath, hubOriginal);

    // A newer-looking but contradictory note is not silently chosen.
    writeFileSync(b, noteText([{ ...shared, recommendation: "不保留旧版" }]));
    const conflicting = JSON.parse(cmd("status", "--attention", "--json"));
    expect(conflicting.decisions).toEqual([]);
    expect(conflicting.conflicts).toHaveLength(1);
    expect(conflicting.conflicts[0]).toMatchObject({ id: "vendor-api", projectIds: ["alpha", "beta"] });
    expect(cmd("status", "--attention")).toContain("来源冲突 (1");
    writeFileSync(b, "# Prose without an attention declaration\n");
    const malformed = JSON.parse(cmd("status", "--attention", "--json"));
    expect(malformed.coverage.projects).toContainEqual(expect.objectContaining({ projectId: "beta", state: "invalid" }));
    expect(malformed.decisions).toHaveLength(1);
    // Existing status remains the mechanical status view (not just the decision list).
    const old = JSON.parse(subprocess(wb, home, "status", "--json").stdout);
    expect(old).toHaveProperty("nextCommand");
    expect(old).not.toHaveProperty("decisions");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("broken registry never claims all clear; attention JSON still carries coverage", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "jspace-attention-invalid-"));
  try {
    mkdirSync(join(sandbox, ".jspace"));
    writeFileSync(join(sandbox, ".jspace", "hub.json"), "invalid registry placeholder");
    const out = subprocess(sandbox, sandbox, "status", "--attention", "--json");
    expect(out.exit).toBe(1);
    expect(JSON.parse(out.stdout)).toMatchObject({ coverage: { status: "unknown" }, decisions: [] });
    expect(out.stdout).not.toContain("invalid registry placeholder");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
