export type WeeklyPeriodStatus = "in_progress" | "complete";
export interface WeeklyPeriod {
  schema_version: 1; timezone: string; week_start: string; week_end_exclusive: string;
  window_start: string; window_end_exclusive: string; observed_through: string;
  status: WeeklyPeriodStatus; is_current_week: boolean;
}
interface DateParts { year: number; month: number; day: number; hour: number; minute: number; second: number; }
export interface WeeklyPeriodOptions { timeZone?: string; monday?: string; lastComplete?: boolean; }

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();
const pad = (n: number, len = 2): string => String(n).padStart(len, "0");

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = FORMATTERS.get(timeZone);
  if (cached !== undefined) return cached;
  const f = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  FORMATTERS.set(timeZone, f);
  return f;
}

function resolveTimeZone(input?: string): string {
  const req = input?.trim();
  const tz = req && req.length > 0 ? req : new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return formatterFor(tz).resolvedOptions().timeZone;
}

function partsAt(epochMs: number, timeZone: string): DateParts {
  const f = new Map(formatterFor(timeZone).formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]));
  return { year: Number(f.get("year")), month: Number(f.get("month")), day: Number(f.get("day")), hour: Number(f.get("hour")), minute: Number(f.get("minute")), second: Number(f.get("second")) };
}

function parseYmd(value: string): DateParts {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new RangeError("date must be a real YYYY-MM-DD value");
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) throw new RangeError("date must be a real YYYY-MM-DD value");
  return { year, month, day, hour: 0, minute: 0, second: 0 };
}

const ymd = (p: Pick<DateParts, "year" | "month" | "day">): string => `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
const wallUtc = (p: DateParts): number => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);

function addDays(value: string, days: number): string {
  const p = parseYmd(value), s = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return ymd({ year: s.getUTCFullYear(), month: s.getUTCMonth() + 1, day: s.getUTCDate() });
}

const weekday = (value: string): number => { const p = parseYmd(value); return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); };
export function isMondayDate(value: string): boolean { try { return weekday(value) === 1; } catch { return false; } }

function localMidnight(value: string, timeZone: string): number {
  const desired = wallUtc(parseYmd(value));
  let guess = desired;
  for (let i = 0; i < 6; i++) {
    const delta = desired - wallUtc(partsAt(guess, timeZone));
    if (delta === 0) return guess;
    guess += delta;
  }
  throw new RangeError(`cannot resolve local midnight for ${value} in ${timeZone}`);
}

function zonedIso(epochMs: number, timeZone: string): string {
  const p = partsAt(epochMs, timeZone);
  const offsetMin = Math.round((wallUtc(p) - Math.trunc(epochMs / 1000) * 1000) / 60_000);
  const abs = Math.abs(offsetMin);
  return `${ymd(p)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${offsetMin >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function weeklyPeriod(now: Date, options: WeeklyPeriodOptions = {}): WeeklyPeriod {
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a valid instant");
  if (options.monday !== undefined && options.lastComplete) throw new RangeError("monday and lastComplete are mutually exclusive");
  const timeZone = resolveTimeZone(options.timeZone), nowMs = Math.trunc(now.getTime() / 1000) * 1000;
  const nowDate = ymd(partsAt(nowMs, timeZone));
  const currentMonday = addDays(nowDate, -((weekday(nowDate) + 6) % 7));
  const weekStart = options.monday ?? (options.lastComplete ? addDays(currentMonday, -7) : currentMonday);
  if (weekday(weekStart) !== 1) throw new RangeError("monday must be a Monday date");
  const startMs = localMidnight(weekStart, timeZone), endDate = addDays(weekStart, 7), endMs = localMidnight(endDate, timeZone);
  if (startMs > nowMs) throw new RangeError("target week has not started");
  const complete = nowMs >= endMs;
  return {
    schema_version: 1, timezone: timeZone, week_start: weekStart, week_end_exclusive: endDate,
    window_start: zonedIso(startMs, timeZone), window_end_exclusive: zonedIso(endMs, timeZone),
    observed_through: zonedIso(complete ? endMs : nowMs, timeZone),
    status: complete ? "complete" : "in_progress", is_current_week: weekStart === currentMonday,
  };
}
