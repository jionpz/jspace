import { fail } from "../../core/shared/errors.ts";
import { isWindowsInstallable, parseSchedule } from "../../core/shared/schedule.ts";
import type { CronDefinition } from "../../core/contracts/cron.ts";
import { schedulerSpawn } from "./spawn.ts";
import { taskIdFor, workbenchTag, type InstalledTask, type SchedulerAdapter, type SchedulerIdentity, type SchedulerOp } from "./types.ts";

export const SCHTASKS_TR_MAX_LEN = 260;
const SCHTASKS_DAYS: Record<string, number> = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
const win32TaskName = (tag: string, cronId: string): string => `JSpaceCron_${tag}_${cronId}`;
const xmlUnescape = (s: string): string => s.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

export const csvTaskName = (raw: string): string => raw.split(",")[0].replace(/^"|"$/g, "").replace(/^\\/, "");
export const cronIdFromTaskName = (taskName: string, tag: string): string => csvTaskName(taskName).slice(win32TaskName(tag, "").length);

export function queryTasksFromOutput(out: string, tag: string): string[] {
  const prefix = win32TaskName(tag, "");
  return out.split(/\r?\n/).filter((l) => l.trim() !== "").map(csvTaskName).filter((n) => n.startsWith(prefix));
}

function queryTasks(tag: string): string[] {
  const res = schedulerSpawn("schtasks", ["/query", "/fo", "csv", "/nh"]);
  return queryTasksFromOutput(res.status === 0 ? (res.stdout ?? "") : "", tag);
}

export function parseSchtasksXml(xml: string): { schedule: string; argv: string } | null {
  const boundary = xml.match(/<StartBoundary>([^<]+)<\/StartBoundary>/);
  const time = boundary?.[1].match(/T(\d{2}):(\d{2})/);
  if (!time) return null;
  const minute = String(Number(time[2])), hour = String(Number(time[1]));
  let dow: number | null = null;
  if (/<ScheduleByWeek>/.test(xml)) {
    const day = xml.match(/<DaysOfWeek>\s*<(\w+)\/>/);
    if (!day || !(day[1] in SCHTASKS_DAYS)) return null;
    dow = SCHTASKS_DAYS[day[1]];
  } else if (!/<ScheduleByDay>/.test(xml)) return null;

  const argsEl = xml.match(/<Arguments[^>]*>([^<]*)<\/Arguments>/);
  if (!argsEl) return null;
  const args = xmlUnescape(argsEl[1]);
  const root = args.match(/--dir\s+"([^"]+)"/), id = args.match(/--id\s+"([^"]+)"/) ?? args.match(/--id\s+(\S+)/);
  if (!root || !id) return null;
  const cmdEl = xml.match(/<Command[^>]*>([^<]*)<\/Command>/);
  const bin = cmdEl ? xmlUnescape(cmdEl[1]).trim().replace(/^"(.*)"$/, "$1") : undefined;
  const timeout = args.match(/--timeout\s+"?(\d+)"?/)?.[1];
  const tailArgv = `cron run --id ${id[1]} --dir ${root[1]}${timeout === undefined ? "" : ` --timeout ${timeout}`}`;
  return { schedule: dow === null ? `${minute} ${hour} * * *` : `${minute} ${hour} * * ${dow}`, argv: bin ? `${bin} ${tailArgv}` : tailArgv };
}

export function schtasksArgs(cron: CronDefinition, jspaceBin: string, root: string, taskName: string): string[] | null {
  const d = parseSchedule(cron.schedule);
  if (!isWindowsInstallable(cron.schedule)) return null;
  for (const v of [jspaceBin, root, cron.id, taskName]) {
    if (/[\n\r\u0000"]/.test(v)) fail(`schtasks values must not contain newline/CR/NUL/quote: ${JSON.stringify(v)}`);
  }
  const st = `${String(d.Hour).padStart(2, "0")}:${String(d.Minute).padStart(2, "0")}`;
  const timeout = cron.timeoutSec === undefined ? "" : ` --timeout "${cron.timeoutSec}"`;
  const tr = `"${jspaceBin}" cron run --dir "${root}" --id "${cron.id}"${timeout}`;
  if (tr.length > SCHTASKS_TR_MAX_LEN) fail(`cron ${cron.id}: schtasks /tr exceeds ${SCHTASKS_TR_MAX_LEN} characters (${tr.length}); shorten the workbench or jspace binary path`);
  const base = ["/create", "/tn", taskName, "/tr", tr, "/st", st, "/f", "/it"];
  if (d.Weekday === undefined) return [...base, "/sc", "DAILY"];
  const days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  return [...base, "/sc", "WEEKLY", "/d", days[d.Weekday % 7]];
}

export function parseOpContent(content: string): string[] {
  try {
    const v: unknown = JSON.parse(content);
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  } catch { /* fall through */ }
  fail(`invalid schtasks args payload: ${content}`);
  return [];
}

function applyOne(op: SchedulerOp): string[] {
  if (op.action === "delete") {
    const res = schedulerSpawn("schtasks", ["/delete", "/tn", op.taskId, "/f"]);
    if (res.status !== 0) fail(`schtasks delete failed for ${op.taskId}: ${(res.stderr ?? "").trim()}`);
    return [`jspace: ok: removed ${op.taskId}`];
  }
  const res = schedulerSpawn("schtasks", parseOpContent(op.content));
  if (res.status !== 0) fail(`schtasks create failed for ${op.taskId}: ${(res.stderr ?? "").trim()}`);
  return [`jspace: ok: installed cron ${op.taskId.split("_").pop()} -> ${op.taskId}`];
}

export const win32Adapter: SchedulerAdapter = {
  platform: "win32",
  identity: (tag, cronId): SchedulerIdentity => ({ logicalId: taskIdFor(tag, cronId), taskId: win32TaskName(tag, cronId) }),
  buildContent(cron, tag, root, env) {
    const args = schtasksArgs(cron, env.jspaceBinary, root, win32TaskName(tag, cron.id));
    if (!args) fail(`cron ${cron.id}: schedule "${cron.schedule}" not supported on Windows (MVP: DAILY/WEEKLY with month=*)`);
    return JSON.stringify(args);
  },
  inspect(tag): InstalledTask[] {
    return queryTasks(tag).map((n) => {
      const res = schedulerSpawn("schtasks", ["/query", "/tn", n, "/xml"]);
      const parsed = res.status === 0 ? parseSchtasksXml(res.stdout ?? "") : null;
      return { taskId: n, cronId: cronIdFromTaskName(n, tag), schedule: parsed?.schedule ?? "", argv: parsed?.argv ?? "" };
    });
  },
  applyBatch: (ops) => ops.flatMap(applyOne),
  uninstallAll(tag) {
    const tasks = queryTasks(tag), lines: string[] = [];
    for (const t of tasks) {
      const res = schedulerSpawn("schtasks", ["/delete", "/tn", t, "/f"]);
      if (res.status !== 0) fail(`schtasks delete failed for ${t}: ${(res.stderr ?? "").trim()}`);
      lines.push(`jspace: ok: removed ${t}`);
    }
    return tasks.length === 0 ? ["jspace: ok: no jspace scheduled tasks to remove"] : lines;
  },
};

export { workbenchTag };
