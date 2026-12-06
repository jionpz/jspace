import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { getCapability } from "../harness/registry.ts";

const MAX_OUTPUT_BYTES = 1_048_576;
const SIGKILL_GRACE_MS = 3000;
const TASKKILL_TIMEOUT_MS = 5_000;
const FORCE_RESOLVE_SLACK_MS = 500;
const SYNTHETIC_TIMEOUT_EXIT = 124;
const CAFFEINATE_BIN = "/usr/bin/caffeinate";

export type PreventSleepOutcome = "armed" | "unavailable";

export interface SpawnResult {
  exit: number; output: string; stdout: string; stderr: string;
  timedOut: boolean; stalled: boolean; forced: boolean; preventSleep?: PreventSleepOutcome;
}

export interface SpawnOpts {
  cwd: string; platform: string; timeoutMs: number; killGraceMs?: number; stallMs?: number; input?: string;
  env?: Record<string, string>; killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  preventSleep?: boolean; preventSleepBin?: string;
}

export interface Win32Spawn { command: string; args: string[]; verbatim: boolean; }

const cmdEscapeArg = (a: string): string =>
  /[\s&|<>^%!"]/.test(a) ? `"${a.replace(/"/g, `""`).replace(/%/g, "^%")}"` : a;

export function win32SpawnTarget(argv: string[]): Win32Spawn {
  const first = argv[0];
  if (!/\.(cmd|bat)$/i.test(first)) return { command: first, args: argv.slice(1), verbatim: false };
  const cmdline = [`"${first}"`, ...argv.slice(1).map(cmdEscapeArg)].join(" ");
  return { command: "cmd.exe", args: ["/d", "/s", "/c", `"${cmdline}"`], verbatim: true };
}

const CRON_ENV_BASE_KEYS = [
  "PATH", "HOME", "TERM", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "TMPDIR", "NO_COLOR", "CLICOLOR", "BUN_INSTALL",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
] as const;
const CRON_ENV_WIN32_KEYS = ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "COMSPEC", "TEMP", "TMP"] as const;

export function cronSpawnEnv(platform: string, harness: string): Record<string, string> {
  const cap = getCapability(harness);
  const allowKeys = new Set<string>([...CRON_ENV_BASE_KEYS, ...(platform === "win32" ? CRON_ENV_WIN32_KEYS : []), ...(cap.cron_env.allow_keys ?? [])]);
  const allowPrefixes = [...cap.cron_env.allow_prefixes], out: Record<string, string> = {};
  for (const key of allowKeys) { const v = process.env[key]; if (v !== undefined) out[key] = v; }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GBRAIN_") || allowPrefixes.some((p) => key.startsWith(p))) out[key] = process.env[key] as string;
  }
  if (out.PATH === undefined) out.PATH = platform === "win32" ? "C:\\Windows\\system32;C:\\Windows" : "/usr/local/bin:/usr/bin:/bin";
  return out;
}

export function withPreventSleep(
  argv: string[], opts: { platform: string; requested?: boolean; exists?: (p: string) => boolean; bin?: string },
): { argv: string[]; outcome?: PreventSleepOutcome } {
  if (!opts.requested || opts.platform !== "darwin") return { argv };
  const bin = opts.bin ?? CAFFEINATE_BIN;
  if (!(opts.exists ?? existsSync)(bin)) return { argv, outcome: "unavailable" };
  return { argv: [bin, "-i", ...argv], outcome: "armed" };
}

export async function spawnProcess(argv: string[], opts: SpawnOpts): Promise<SpawnResult> {
  const defaultPath = opts.platform === "win32" ? "C:\\Windows\\system32;C:\\Windows" : "/usr/local/bin:/usr/bin:/bin";
  const env = opts.env ?? { ...process.env, PATH: process.env.PATH ?? defaultPath };
  const guarded = withPreventSleep(argv, { platform: opts.platform, requested: opts.preventSleep, bin: opts.preventSleepBin });
  const outChunks: Buffer[] = [], errChunks: Buffer[] = [];
  let outBytes = 0, errBytes = 0;
  const cappedPush = (bufs: Buffer[], bytes: number, d: Buffer): number => {
    if (bytes >= MAX_OUTPUT_BYTES) return bytes;
    const take = Math.min(d.length, MAX_OUTPUT_BYTES - bytes);
    bufs.push(d.subarray(0, take));
    return bytes + take;
  };
  const target = opts.platform === "win32" ? win32SpawnTarget(guarded.argv) : { command: guarded.argv[0], args: guarded.argv.slice(1), verbatim: false };
  const child = spawn(target.command, target.args, {
    cwd: opts.cwd, env, detached: opts.platform !== "win32", windowsVerbatimArguments: target.verbatim,
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (opts.input !== undefined && child.stdin) { child.stdin.write(opts.input); child.stdin.end(); }

  const killGroup = opts.killGroup ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  let timedOut = false, stalled = false, forced = false, settled = false;
  let resolveExit: ((code: number) => void) | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined, stallTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined, forceTimer: ReturnType<typeof setTimeout> | undefined;

  const stopTimers = (): void => { clearTimeout(timeoutTimer); clearTimeout(stallTimer); clearTimeout(killTimer); clearTimeout(forceTimer); };
  const finish = (code: number): void => { if (settled) return; settled = true; stopTimers(); resolveExit?.(code); };

  const killTree = (kind: "timeout" | "stall"): void => {
    if (timedOut || stalled) return;
    if (kind === "timeout") timedOut = true; else stalled = true;
    clearTimeout(timeoutTimer); clearTimeout(stallTimer);
    if (child.pid === undefined) return finish(1);
    const graceMs = opts.killGraceMs ?? SIGKILL_GRACE_MS;
    if (opts.platform === "win32") {
      try { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { timeout: TASKKILL_TIMEOUT_MS }); } catch { /* ignore */ }
    } else {
      try {
        killGroup(-child.pid, "SIGTERM");
        killTimer = setTimeout(() => { try { killGroup(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* ignore */ } } }, graceMs);
      } catch { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
    }
    forceTimer = setTimeout(() => {
      if (settled) return;
      forced = true;
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.unref(); } catch { /* ignore */ }
      finish(SYNTHETIC_TIMEOUT_EXIT);
    }, (opts.platform === "win32" ? TASKKILL_TIMEOUT_MS : graceMs) + FORCE_RESOLVE_SLACK_MS);
  };

  const armStall = (): void => {
    if (opts.stallMs === undefined || opts.stallMs <= 0 || settled || timedOut || stalled) return;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => killTree("stall"), opts.stallMs);
  };

  child.stdout?.on("data", (d: Buffer) => { outBytes = cappedPush(outChunks, outBytes, d); armStall(); });
  child.stderr?.on("data", (d: Buffer) => { errBytes = cappedPush(errChunks, errBytes, d); armStall(); });
  armStall();
  timeoutTimer = setTimeout(() => killTree("timeout"), opts.timeoutMs);

  const exited = await new Promise<number>((resolve) => {
    resolveExit = resolve;
    child.on("error", (e) => { errBytes = cappedPush(errChunks, errBytes, Buffer.from(`jspace: spawn error: ${e.message}\n`)); finish(1); });
    child.on("exit", (code) => finish(code ?? 1));
  });
  stopTimers();
  const stdout = Buffer.concat(outChunks).toString("utf-8"), stderr = Buffer.concat(errChunks).toString("utf-8");
  return { exit: exited, output: `${stdout}${stderr}`, stdout, stderr, timedOut, stalled, forced, ...(guarded.outcome !== undefined ? { preventSleep: guarded.outcome } : {}) };
}
