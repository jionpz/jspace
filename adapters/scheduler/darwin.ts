import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../../core/shared/errors.ts";
import { parseSchedule, type ScheduleDict } from "../../core/shared/schedule.ts";
import { schedulerSpawn } from "./spawn.ts";
import { taskIdFor, posixIdentity, type InstalledTask, type SchedulerAdapter, type SchedulerEnv, type SchedulerOp, type SchedulerIdentity } from "./types.ts";

const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function rejectControlChars(...vals: string[]): void {
  for (const v of vals) if (/[\n\r\u0000]/.test(v)) fail(`plist values must not contain newline/CR/NUL: ${JSON.stringify(v)}`);
}

export function buildPlist(id: string, tag: string, schedule: ScheduleDict, root: string, jspaceBin: string, home: string, path: string, timeoutSec?: number): string {
  const launchdDir = join(root, ".jspace", "logs", "cron");
  const keys = ["Minute", "Hour", "Day", "Month", "Weekday"] as const;
  const dict = keys.filter((k) => schedule[k] !== undefined).map((k) => `    <key>${k}</key>\n    <integer>${schedule[k]}</integer>`).join("\n");
  const taskId = taskIdFor(tag, id);
  rejectControlChars(id, tag, root, jspaceBin, home, path);
  const timeoutXml = timeoutSec === undefined ? "" : ["--timeout", String(timeoutSec)].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(taskId)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(jspaceBin)}</string>
    <string>cron</string>
    <string>run</string>
    <string>--id</string>
    <string>${xmlEscape(id)}</string>${timeoutXml === "" ? "" : `\n${timeoutXml}`}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
${dict}
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape(path)}</string>
    <key>HOME</key><string>${xmlEscape(home)}</string>
  </dict>
  <key>WorkingDirectory</key><string>${xmlEscape(root)}</string>
  <key>StandardOutPath</key><string>${xmlEscape(join(launchdDir, `launchd-${id}.log`))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(launchdDir, `launchd-${id}.log`))}</string>
  <key>RunAtLoad</key><false/>
</dict>
</plist>
`;
}

export const plistPath = (tag: string, id: string, home: string): string =>
  join(home, "Library", "LaunchAgents", `${taskIdFor(tag, id)}.plist`);

function listPlists(home: string): string[] {
  const dir = join(home, "Library", "LaunchAgents");
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("com.jspace.cron.") && n.endsWith(".plist")) : [];
}

export function parsePlistName(name: string): { taskId: string; tag: string; cronId: string } | null {
  const m = name.match(/^(com\.jspace\.cron\.)([^.]+)\.([^.]+)\.plist$/);
  return m ? { taskId: m[1] + m[2] + "." + m[3], tag: m[2], cronId: m[3] } : null;
}

export function plistBelongsToTag(name: string, tag: string): boolean {
  const parsed = parsePlistName(name);
  return parsed !== null && parsed.tag === tag;
}

export function scheduleFromIntervalDict(d: Record<string, number>): string {
  return `${d.Minute ?? "*"} ${d.Hour ?? "*"} ${d.Day ?? "*"} ${d.Month ?? "*"} ${d.Weekday ?? "*"}`;
}

function plistSchedule(name: string, home: string): string {
  const p = join(home, "Library", "LaunchAgents", name);
  if (!existsSync(p)) return "";
  const res = schedulerSpawn("plutil", ["-extract", "StartCalendarInterval", "json", "-o", "-", p]);
  if (res.status !== 0) return "";
  try { return scheduleFromIntervalDict(JSON.parse(res.stdout ?? "{}")); } catch { return ""; }
}

export function argvFromPlistStdout(stdout: string, name: string): string {
  const wd = stdout.match(/"WorkingDirectory" => "([^"]+)"/)?.[1] ?? "";
  const id = name.replace(/\.plist$/, "").split(".").at(-1) ?? "";
  const bin = stdout.match(/"ProgramArguments"\s*=>\s*\[\s*0\s*=>\s*"((?:[^"\\]|\\.)*)"/);
  const timeout = stdout.match(/"--timeout"\s+\d+\s*=>\s*"(\d+)"/);
  const tail = `cron run --id ${id} --dir ${wd}${timeout ? ` --timeout ${timeout[1]}` : ""}`;
  return bin ? `${bin[1]} ${tail}` : tail;
}

export function envPathFromPlistStdout(stdout: string): string | undefined {
  const start = stdout.match(/"EnvironmentVariables"\s*=>\s*\{/);
  if (!start || start.index === undefined) return "";
  const rest = stdout.slice(start.index + start[0].length), end = rest.search(/\n\s*\}/);
  return (end === -1 ? rest : rest.slice(0, end)).match(/"PATH"\s*=>\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? "";
}

function readPlistDump(name: string, home: string): string | null {
  const p = join(home, "Library", "LaunchAgents", name);
  if (!existsSync(p)) return null;
  const res = schedulerSpawn("plutil", ["-p", p]);
  return res.status === 0 ? (res.stdout ?? "") : null;
}

export function inspectDarwin(tag: string, env: SchedulerEnv, isLoaded: (taskId: string) => boolean): InstalledTask[] {
  const out: InstalledTask[] = [];
  for (const name of listPlists(env.home)) {
    if (!plistBelongsToTag(name, tag)) continue;
    const parsed = parsePlistName(name)!;
    if (!isLoaded(parsed.taskId)) continue;
    const dump = readPlistDump(name, env.home);
    out.push({ taskId: parsed.taskId, cronId: parsed.cronId, schedule: plistSchedule(name, env.home), argv: dump === null ? "" : argvFromPlistStdout(dump, name), envPath: dump === null ? undefined : envPathFromPlistStdout(dump) });
  }
  return out;
}

function applyOne(op: SchedulerOp, tag: string, root: string, env: SchedulerEnv): string[] {
  const cronId = op.taskId.split(".").pop() ?? op.taskId, p = plistPath(tag, cronId, env.home);
  if (op.action === "create" || op.action === "update") {
    mkdirSync(join(root, ".jspace", "logs", "cron"), { recursive: true });
    if (existsSync(p)) unlinkSync(p);
    writeFileSync(p, op.content, "utf-8");
    const lint = schedulerSpawn("plutil", ["-lint", p]);
    if (lint.status !== 0) fail(`plutil lint failed for ${p}: ${(lint.stderr ?? "").trim()}`);
    schedulerSpawn("launchctl", ["unload", p]);
    const load = schedulerSpawn("launchctl", ["load", p]);
    if (load.status !== 0) fail(`launchctl load failed for ${p}: ${(load.stderr ?? "").trim()}`);
    return [`jspace: ok: installed cron ${cronId} -> ${p.split("/").pop()}`];
  }
  schedulerSpawn("launchctl", ["unload", p]);
  if (existsSync(p)) unlinkSync(p);
  return [`jspace: ok: removed ${op.taskId}.plist`];
}

export const darwinAdapter: SchedulerAdapter = {
  platform: "darwin",
  identity: (tag, cronId): SchedulerIdentity => posixIdentity(tag, cronId),
  buildContent: (cron, tag, root, env) => buildPlist(cron.id, tag, parseSchedule(cron.schedule), root, env.jspaceBinary, env.home, env.path, cron.timeoutSec),
  inspect: (tag, env) => inspectDarwin(tag, env, (taskId) => schedulerSpawn("launchctl", ["list", taskId]).status === 0),
  applyBatch: (ops, _enabled, tag, root, env) => ops.flatMap((o) => applyOne(o, tag, root, env)),
  uninstallAll(tag, _root, env) {
    const lines: string[] = [];
    for (const name of listPlists(env.home)) {
      if (!plistBelongsToTag(name, tag)) continue;
      const p = join(env.home, "Library", "LaunchAgents", name);
      schedulerSpawn("launchctl", ["unload", p]);
      if (existsSync(p)) unlinkSync(p);
      lines.push(`jspace: ok: removed ${name}`);
    }
    return lines;
  },
};
