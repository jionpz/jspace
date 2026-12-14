import { expect, test } from "bun:test";
import { join } from "node:path";

// The opt-in launcher targets POSIX terminals (including WSL), not native Windows.
test.skipIf(process.platform === "win32")("Claude and Codex isolated project-start PTY contracts", () => {
  const result = Bun.spawnSync(["python3", "-I", join(import.meta.dir, "project-start-native.test.py")], {
    stdout: "pipe", stderr: "pipe", timeout: 45_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}, 50_000);
