import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "../../core/shared/errors.ts";
import { parseSchedule } from "../../core/shared/schedule.ts";
import type { CronDefinition } from "../../core/contracts/cron.ts";
import { schedulerSpawn, type SchedulerSpawn } from "./spawn.ts";
import { taskIdFor, posixIdentity, type InstalledTask, type LinuxCronHealth, type SchedulerAdapter, type SchedulerIdentity } from "./types.ts";

export const CRON_BLOCK_START = (tag: string): string => `# jspace crons ${tag} (managed) DO NOT EDIT`;
export const CRON_BLOCK_END = (tag: string): string => `# end jspace ${tag}`;
const LEGACY_BLOCK_START = "# jspace crons (managed) DO NOT EDIT";
const LEGACY_BLOCK_END = "# end jspace";
const CRONTAB_MISSING_HINT = "install the cron package first (Debian/Ubuntu: sudo apt-get install cron; RHEL/Fedora: sudo dnf install cronie), see docs/PLATFORMS.md";

const shq = (s: string): string => "'" + s.replace(/'/g, `'\\''`) + "'";
const unshq = (v: string): string => v.slice(1, -1).replace(/'\\''/g, "'").replace(/\\%/g, "%");

function quotedTokenLen(s: string): number {
  if (s[0] !== "'") return -1;
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "'" && s[i + 1] === "\\" && s[i + 2] === "'" && s[i + 3] === "'") { i += 3; continue; }
    if (s[i] === "'") return i + 1;
  }
  return -1;
}

function rejectControlChars(...vals: string[]): void {
  for (const v of vals) if (/[\n\r\u0000]/.test(v)) fail(`crontab values must not contain newline/CR/NUL: ${JSON.stringify(v)}`);
}

export function crontabLine(c: CronDefinition, tag: string, root: string, jspaceBin: string, path: string, home: string): string {
  const d = parseSchedule(c.schedule), log = join(root, ".jspace", "logs", "cron", `crontab-${c.id}.log`);
  rejectControlChars(root, path, home, jspaceBin, c.id, log);
  const timeout = c.timeoutSec === undefined ? "" : ` --timeout ${c.timeoutSec}`;
  const line = `${d.Minute} ${d.Hour} ${d.Day ?? "*"} ${d.Month ?? "*"} ${d.Weekday ?? "*"}  ` +
    `cd ${shq(root)} && PATH=${shq(path)} HOME=${shq(home)} ${shq(jspaceBin)} cron run --dir ${shq(root)} --id ${shq(c.id)}${timeout} >> ${shq(log)} 2>&1  # ${taskIdFor(tag, c.id)}`;
  if (line.length > 1000) fail(`crontab line for ${c.id} exceeds 1000 characters`);
  return line.replace(/%/g, "\\%");
}

export function crontabBlock(crons: CronDefinition[], tag: string, root: string, jspaceBin: string, path: string, home: string): string {
  const lines = crons.filter((c) => c.enabled).map((c) => crontabLine(c, tag, root, jspaceBin, path, home));
  return `${CRON_BLOCK_START(tag)}\n${lines.join("\n")}\n${CRON_BLOCK_END(tag)}\n`;
}

export function replaceManagedBlock(existing: string, block: string, tag: string): string {
  const lines = existing.split("\n"), startMark = CRON_BLOCK_START(tag), endMark = CRON_BLOCK_END(tag);
  const starts = lines.map((l, i) => (l.trim() === startMark ? i : -1)).filter((i) => i !== -1);
  const ends = lines.map((l, i) => (l.trim() === endMark ? i : -1)).filter((i) => i !== -1);
  if (lines.some((l) => l.trim() === LEGACY_BLOCK_START || l.trim() === LEGACY_BLOCK_END)) {
    fail("crontab has a legacy untagged jspace block; remove it manually before reinstalling (old \"# jspace crons (managed)\" markers)");
  }
  if (starts.length > 1) fail(`crontab has multiple jspace blocks for workbench ${tag}; clean manually`);
  if (ends.length > 1) fail(`crontab has multiple jspace end markers for workbench ${tag}; clean manually`);
  if (starts.length === 1 && ends.length === 0) fail(`crontab has an unterminated jspace block for workbench ${tag}`);
  if (starts.length === 0 && ends.length === 1) fail(`crontab has a stray jspace end marker for workbench ${tag}`);
  if (starts.length === 1 && ends.length === 1 && ends[0] < starts[0]) fail(`crontab jspace markers out of order for workbench ${tag}`);
  const removing = block.trim() === "";
  if (starts.length === 0) {
    if (removing) return existing;
    const base = existing.replace(/\s+$/, "");
    return base ? `${base}\n${block}` : block;
  }
  const blockLines = removing ? [] : block.replace(/\n$/, "").split("\n");
  let result = [...lines.slice(0, starts[0]), ...blockLines, ...lines.slice(ends[0] + 1)].join("\n").replace(/\n{3,}/g, "\n\n");
  return result.endsWith("\n") ? result : result + "\n";
}

export function extractTagBlock(existing: string, tag: string): string {
  const lines = existing.split("\n"), s = lines.findIndex((l) => l.trim() === CRON_BLOCK_START(tag));
  if (s === -1) return "";
  const e = lines.findIndex((l, i) => i > s && l.trim() === CRON_BLOCK_END(tag));
  return e === -1 ? "" : lines.slice(s, e + 1).join("\n");
}

export interface CrontabIO { readCrontab(): string; writeCrontab(content: string): void; }

export function crontabUnavailable(res: { status: number | null; signal?: NodeJS.Signals | null; stderr?: string; error?: Error }): string | null {
  if (res.signal) return `crontab was killed by ${res.signal} (timeout?); retry, or check the cron package installation`;
  if (res.error) return `crontab command not available (${res.error.message}); ${CRONTAB_MISSING_HINT}`;
  if (res.status === null || res.status === undefined) {
    const detail = (res.stderr ?? "").trim();
    return `crontab command could not be executed${detail === "" ? "" : ` (${detail})`}; ${CRONTAB_MISSING_HINT}`;
  }
  return null;
}

const defaultIO: CrontabIO = {
  readCrontab() {
    const res = schedulerSpawn("crontab", ["-l"]), unavail = crontabUnavailable(res);
    if (unavail !== null) fail(unavail);
    if (res.status === 0) return (res.stdout ?? "").replace(/\s+$/, "") + "\n";
    if (res.status === 1) return "";
    fail(`crontab -l failed (status ${res.status}): ${(res.stderr ?? "").trim()}`);
    return "";
  },
  writeCrontab(content) {
    const r = schedulerSpawn("crontab", ["-"], { input: content }), unavail = crontabUnavailable(r);
    if (unavail !== null) fail(unavail);
    if (r.status !== 0) fail(`crontab write failed: ${(r.stderr ?? "").trim()}`);
  },
};

function readProcStatusFile(): string {
  try { return readFileSync("/proc/self/status", "utf-8"); } catch { return ""; }
}

function optionQuoted(s: string, opt: string): string | null {
  const at = s.indexOf(opt);
  if (at === -1) return null;
  const rest = s.slice(at + opt.length).trimStart(), len = quotedTokenLen(rest);
  return len === -1 ? null : unshq(rest.slice(0, len));
}

export function envPathFromLine(line: string): string | undefined {
  const at = line.indexOf("PATH=");
  if (at === -1) return "";
  const rest = line.slice(at + 5), len = quotedTokenLen(rest);
  return len === -1 ? "" : unshq(rest.slice(0, len));
}

export function pidNamespaceIsolated(procStatus: string): boolean {
  for (const line of procStatus.split("\n")) {
    if (line.startsWith("NSpid:")) return line.slice(6).trim().split(/\s+/).filter(Boolean).length >= 2;
  }
  return false;
}

export function parseManagedLine(line: string, tag: string): InstalledTask | null {
  const scheduleM = line.trimStart().match(/^(\S+ \S+ \S+ \S+ \S+)\s+/);
  const runAt = line.indexOf("cron run");
  const taskM = line.match(/# (com\.jspace\.cron\.\S+)\s*$/);
  if (!scheduleM || runAt === -1 || !taskM) return null;
  const taskId = taskM[1], tail = line.slice(runAt + 8);
  if (taskId.replace(/^com\.jspace\.cron\./, "").split(".")[0] !== tag) return null;
  const dir = optionQuoted(tail, "--dir"), id = optionQuoted(tail, "--id");
  if (dir === null || id === null) return null;
  const binM = line.slice(0, runAt).match(/'((?:[^']|'\\'')*)'\s*$/);
  const bin = binM ? binM[1].replace(/'\\''/g, "'") : null;
  const timeout = tail.match(/--timeout\s+(\d+)(?=\s|$)/)?.[1];
  const tailArgv = `cron run --id ${id} --dir ${dir}${timeout === undefined ? "" : ` --timeout ${timeout}`}`;
  return { taskId, cronId: id, schedule: scheduleM[1], argv: bin ? `${bin} ${tailArgv}` : tailArgv, envPath: envPathFromLine(line) };
}

export function makeLinuxAdapter(deps: { io?: CrontabIO; spawn?: SchedulerSpawn; readProcStatus?: () => string } = {}): SchedulerAdapter {
  const io = deps.io ?? defaultIO, spawnFn = deps.spawn ?? schedulerSpawn, readProc = deps.readProcStatus ?? readProcStatusFile;
  const backupCrontab = (root: string, existing: string): void => {
    const backup = join(root, ".jspace", "logs", "cron", "crontab.backup");
    mkdirSync(dirname(backup), { recursive: true });
    writeFileSync(backup, existing, "utf-8");
  };
  return {
    platform: "linux",
    identity: (tag, cronId): SchedulerIdentity => posixIdentity(tag, cronId),
    buildContent: (cron, tag, root, env) => crontabLine(cron, tag, root, env.jspaceBinary, env.path, env.home),
    inspect: (tag) => io.readCrontab().split("\n").map((l) => parseManagedLine(l, tag)).filter((x): x is InstalledTask => x !== null),
    applyBatch(_ops, enabled, tag, root, env) {
      const existing = io.readCrontab(), block = enabled.length === 0 ? "" : crontabBlock(enabled, tag, root, env.jspaceBinary, env.path, env.home);
      backupCrontab(root, existing);
      io.writeCrontab(replaceManagedBlock(existing, block, tag));
      return [`jspace: ok: installed cron block (${enabled.length} cron(s))`];
    },
    uninstallAll(tag, root) {
      const existing = io.readCrontab(), merged = replaceManagedBlock(existing, "", tag);
      backupCrontab(root, existing);
      if (merged.trim() === "") {
        const r = spawnFn("crontab", ["-r"]), unavail = crontabUnavailable(r);
        if (unavail !== null) fail(unavail);
        if (r.status !== 0 && r.status !== 1) fail(`crontab -r failed: ${(r.stderr ?? "").trim()}`);
        return ["jspace: ok: removed jspace crons (empty crontab removed)"];
      }
      io.writeCrontab(merged);
      return ["jspace: ok: removed jspace crons from crontab"];
    },
    health() {
      const isolated = pidNamespaceIsolated(readProc());
      const s = spawnFn("sh", ["-c", "pgrep -x crond >/dev/null 2>&1 || pgrep -x cron >/dev/null 2>&1"]);
      const service: LinuxCronHealth["service"] = s.status === 0 ? "ok" : isolated ? "unverifiable" : "stopped";
      const c = spawnFn("sh", ["-c", "command -v crontab"]);
      let crontab: LinuxCronHealth["crontab"] = "missing-cmd";
      if ((c.stdout ?? "").trim() !== "") {
        const r = spawnFn("crontab", ["-l"]);
        crontab = r.status === 0 ? "ok" : r.status === 1 ? (isolated ? "unverifiable" : "missing") : "unverifiable";
      }
      return { crontab, service };
    },
  };
}

export const linuxAdapter = makeLinuxAdapter();
