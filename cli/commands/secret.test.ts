import { expect, test } from "bun:test";
import { join } from "node:path";

const entry = join(import.meta.dir, "../main.ts");
const invoke = (...argv: string[]) => Bun.spawnSync(
  [process.execPath, "run", entry, ...argv],
  { env: { PATH: process.env.PATH, JSPACE_SYNTHETIC_SECRET: "SYNTHETIC_CLI_ONLY_VALUE" } },
);

test("1Password routing returns only an official handoff and never claims a connection", () => {
  const cases = {
    manage: "1password_app",
    browser: "1password_agentic_autofill",
    task: "1password_developer_tools",
  };
  for (const [purpose, handoff] of Object.entries(cases)) {
    const result = invoke("secret", "route", "1password", purpose, "--json");
    const stdout = result.stdout.toString();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ backend: "1password", purpose, handoff, status: "handoff_only" });
    expect(stdout).not.toContain("SYNTHETIC_CLI_ONLY_VALUE");
    expect(result.stderr.toString()).toBe("");
  }
});

test("missing/unknown routes fail and invalid purpose is not echoed", () => {
  for (const args of [
    ["secret", "route", "1password"],
    ["secret", "route", "other", "manage"],
    ["secret", "route", "1password", "SYNTHETIC_INVALID_VALUE"],
  ]) {
    const result = invoke(...args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).not.toContain("SYNTHETIC_INVALID_VALUE");
  }
});
