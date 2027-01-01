// application/diagnostics/checks/jstack.test.ts — unit tests for optional JStack doctor checks.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkJstack } from "./jstack.ts";

let wbRoot: string;
let homeDir: string;

beforeEach(() => {
  wbRoot = mkdtempSync(join(tmpdir(), "jspace-jstack-wb-"));
  homeDir = mkdtempSync(join(tmpdir(), "jspace-jstack-home-"));
});

afterEach(() => {
  rmSync(wbRoot, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
});

function writeHere(rel: string, harness: string, pstack: string, matt: string): void {
  const abs = join(homeDir, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    [
      `- 宿主：${harness}`,
      `- 对照表：harness/${harness}.md`,
      `- \`<pstack>\`：${pstack}`,
      `- \`<matt>\`：${matt}`,
    ].join("\n"),
    "utf-8",
  );
}

test("no JStack installed produces zero diagnostics", () => {
  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
    globalSkillNames: () => ["harness-config"],
    userSkillsRoot: () => join(homeDir, ".agents", "skills"),
    jstackHome: () => homeDir,
  });
  expect(diags).toEqual([]);
});

test("project-level jstack.lock.json in workbench root emits warning even without jstackHome", () => {
  mkdirSync(join(wbRoot, ".claude"), { recursive: true });
  writeFileSync(join(wbRoot, ".claude", "jstack.lock.json"), "{}", "utf-8");
  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
  });
  expect(diags.length).toBe(1);
  expect(diags[0]?.severity).toBe("warning");
  expect(diags[0]?.code).toBe("jstack.project_in_workbench");
});

test("healthy personal here.md emits jstack.personal_ready info with zero warnings", () => {
  const pstack = join(homeDir, ".agents", "jstack", "pstack");
  const matt = join(homeDir, ".agents", "jstack", "matt");
  mkdirSync(pstack, { recursive: true });
  mkdirSync(matt, { recursive: true });
  writeHere(".agents/jstack/route/here.md", "agents", pstack, matt);

  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
    globalSkillNames: () => ["harness-config"],
    userSkillsRoot: () => join(homeDir, ".agents", "skills"),
    jstackHome: () => homeDir,
  });
  expect(diags).toEqual([
    {
      severity: "info",
      code: "jstack.personal_ready",
      path: "jstack",
      message: "personal JStack runtime index ready (agents)",
    },
  ]);
});

test("broken here.md target emits jstack.here_broken warning", () => {
  const pstack = join(homeDir, ".agents", "jstack", "pstack");
  mkdirSync(pstack, { recursive: true });
  writeHere(".agents/jstack/route/here.md", "agents", pstack, join(homeDir, "missing-matt"));

  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
    jstackHome: () => homeDir,
  });
  const broken = diags.find((d) => d.code === "jstack.here_broken");
  expect(broken?.severity).toBe("warning");
  expect(broken?.message).toContain("matt");
  expect(diags.find((d) => d.code === "jstack.personal_ready")).toBeUndefined();
});

test("dangling external symlink under ~/.agents/skills emits jstack.agents_link_broken without duplicating official skills", () => {
  const userSkills = join(homeDir, ".agents", "skills");
  mkdirSync(userSkills, { recursive: true });
  symlinkSync("../missing/poteto-mode", join(userSkills, "poteto-mode"));
  symlinkSync("../missing/jspace-use", join(userSkills, "jspace-use"));
  symlinkSync("../missing/harness-config", join(userSkills, "harness-config"));

  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
    globalSkillNames: () => ["harness-config"],
    userSkillsRoot: () => userSkills,
    jstackHome: () => homeDir,
  });
  expect(diags.length).toBe(1);
  expect(diags[0]?.severity).toBe("warning");
  expect(diags[0]?.code).toBe("jstack.agents_link_broken");
  expect(diags[0]?.message).toContain("poteto-mode");
  expect(diags[0]?.message).not.toContain("jspace-use");
  expect(diags[0]?.message).not.toContain("harness-config");
});

test("codex + agents overlap emits warning and claude-code + cursor overlap emits info", () => {
  const pstack = join(homeDir, ".agents", "jstack", "pstack");
  const matt = join(homeDir, ".agents", "jstack", "matt");
  mkdirSync(pstack, { recursive: true });
  mkdirSync(matt, { recursive: true });
  writeHere(".agents/jstack/route/here.md", "agents", pstack, matt);
  writeHere(".codex/plugins/.jstack-marketplace/jstack/skills/route/here.md", "codex", pstack, matt);
  writeHere(".claude/plugins/.jstack-marketplace/jstack/skills/route/here.md", "claude-code", pstack, matt);
  writeHere(".cursor/plugins/local/jstack/skills/route/here.md", "cursor", pstack, matt);

  const diags = checkJstack(wbRoot, {
    officialSkillNames: () => ["jspace-use"],
    jstackHome: () => homeDir,
  });
  expect(diags.find((d) => d.code === "jstack.codex_agents_overlap")?.severity).toBe("warning");
  expect(diags.find((d) => d.code === "jstack.claude_cursor_overlap")?.severity).toBe("info");
  expect(diags.find((d) => d.code === "jstack.personal_ready")?.message).toContain(
    "agents, claude-code, codex, cursor",
  );
});
