import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULTS = ["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];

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

test("official CLI builds opt out of repository-local runtime dotenv and bunfig", () => {
  const root = join(import.meta.dir, "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const key of ["build", "build:linux", "build:win"]) {
    for (const flag of DEFAULTS) expect(pkg.scripts[key]).toContain(flag);
  }
  for (const path of ["scripts/build-all.ts", ".github/workflows/build.yml"]) {
    const text = readFileSync(join(root, path), "utf8");
    for (const flag of DEFAULTS) expect(text).toContain(flag);
  }
});

test("compiled launch from a repository does not import that repository's dotenv", () => {
  const box = mkdtempSync(join(tmpdir(), "jspace-compile-env-"));
  try {
    const input = join(box, "probe.ts"), cwd = join(box, "untrusted-project");
    const bin = join(box, process.platform === "win32" ? "probe.exe" : "probe");
    mkdirSync(cwd);
    writeFileSync(input, 'console.log(process.env.JSPACE_COMPILE_TEST_SENTINEL ?? "not-read");\n');
    writeFileSync(join(cwd, ".env"), "JSPACE_COMPILE_TEST_SENTINEL=repo-value\n");
    const r = Bun.spawnSync([process.execPath, "build", "--compile", ...DEFAULTS, input, "--outfile", bin], { cwd: box });
    expect(r.exitCode).toBe(0);
    const env = { ...process.env };
    delete env.JSPACE_COMPILE_TEST_SENTINEL;
    const probe = Bun.spawnSync([bin], { cwd, env });
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout.toString().trim()).toBe("not-read");
  } finally { rmTreeWithRetry(box); }
}, 30000);
