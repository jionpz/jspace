import {
  checkNoUnknownFields, failure, isRecord, IssueCollector,
  readBool, readEnum, readRequiredString, readVersion, success, type DecodeResult,
} from "./diagnostics.ts";
import { ID_PATTERN, isId } from "./ids.ts";
import { parseSchedule } from "../../core/shared/schedule.ts";

export type Harness = string;
export interface CronSkillTarget { kind: "skill"; skill: string; entrypoint: string; input: string; }
export interface CronDefinition {
  id: string; schedule: string; harness: Harness; prompt?: string; target?: CronSkillTarget;
  tools?: string; model?: string; timeoutSec?: number; stallSec?: number; preventSleep?: boolean; enabled: boolean;
}
export const DEFAULT_TIMEOUT_SEC = 1800;
export interface CronsFile { schema_version: 1; crons: CronDefinition[]; }
export interface CronRunInvocation { workbench: string; cronId: string; timeoutSec?: number; force?: boolean; }

function readOptionalNonEmpty(item: Record<string, unknown>, key: string, code: string, msg: string, prefix: string, issues: IssueCollector): string | undefined {
  const v = item[key];
  if (v === undefined) return undefined;
  if (typeof v === "string" && v.trim().length > 0) return v;
  issues.add(code, `${prefix}.${key}`, msg);
  return undefined;
}

function readOptionalInt(item: Record<string, unknown>, key: string, min: number, code: string, msg: string, prefix: string, issues: IssueCollector): number | undefined {
  const v = item[key];
  if (v === undefined) return undefined;
  if (typeof v === "number" && Number.isInteger(v) && v >= min) return v;
  issues.add(code, `${prefix}.${key}`, msg);
  return undefined;
}

function decodeSkillTarget(raw: unknown, prefix: string, issues: IssueCollector): CronSkillTarget | undefined {
  if (!isRecord(raw)) { issues.add("cron.target.type", prefix, "target must be an object"); return undefined; }
  const before = issues.issues.length;
  checkNoUnknownFields(raw, ["kind", "skill", "entrypoint", "input"], prefix, "cron.target.unknown-field", issues);
  const kind = readRequiredString(raw, "kind", prefix, "cron.target.kind.invalid", issues);
  const skill = readRequiredString(raw, "skill", prefix, "cron.target.skill.invalid", issues);
  const entrypoint = readRequiredString(raw, "entrypoint", prefix, "cron.target.entrypoint.invalid", issues);
  const input = readRequiredString(raw, "input", prefix, "cron.target.input.invalid", issues);
  if (kind !== undefined && kind !== "skill") issues.add("cron.target.kind.invalid", `${prefix}.kind`, 'kind must be "skill"');
  if (skill !== undefined && !isId(skill)) issues.add("cron.target.skill.invalid", `${prefix}.skill`, `skill must match ${ID_PATTERN}`);
  return issues.issues.length === before ? { kind: "skill", skill: skill!, entrypoint: entrypoint!, input: input! } : undefined;
}

export function decodeCrons(input: unknown, harnessEnum: readonly string[]): DecodeResult<CronsFile> {
  const issues = new IssueCollector();
  if (!isRecord(input)) { issues.add("cron.root.type", "cron", "cron.json root must be an object"); return failure(issues.issues); }
  checkNoUnknownFields(input, ["schema_version", "crons"], "cron", "cron.unknown-field", issues);
  readVersion(issues, "cron.version.unsupported", "cron.version", input.schema_version, [1]);
  const crons: CronDefinition[] = [];
  if (!Array.isArray(input.crons)) {
    issues.add("cron.crons.type", "cron.crons", "crons must be an array");
  } else {
    input.crons.forEach((item, i) => {
      const prefix = `cron.crons[${i}]`;
      if (!isRecord(item)) return issues.add("cron.entry.type", prefix, "cron entry must be an object");
      const before = issues.issues.length;
      checkNoUnknownFields(item, ["id", "schedule", "harness", "prompt", "target", "tools", "model", "timeoutSec", "stallSec", "preventSleep", "enabled"], prefix, "cron.entry.unknown-field", issues);
      const id = readRequiredString(item, "id", prefix, "cron.id.invalid", issues);
      const schedule = readRequiredString(item, "schedule", prefix, "cron.schedule.invalid", issues);
      readEnum(issues, "cron.harness.invalid", `${prefix}.harness`, item.harness, harnessEnum);
      if (schedule !== undefined) {
        try { parseSchedule(schedule); } catch { issues.add("cron.schedule.invalid", `${prefix}.schedule`, `invalid schedule: ${schedule}`); }
      }
      const hasPrompt = item.prompt !== undefined, hasTarget = item.target !== undefined;
      let prompt: string | undefined;
      if (hasPrompt) {
        if (typeof item.prompt === "string") prompt = item.prompt;
        else issues.add("cron.prompt.invalid", `${prefix}.prompt`, "prompt must be a string");
      }
      const target = hasTarget ? decodeSkillTarget(item.target, `${prefix}.target`, issues) : undefined;
      if (hasPrompt === hasTarget) issues.add("cron.entry.prompt_or_target", `${prefix}.target`, "exactly one of prompt or target must be set");
      if (id !== undefined && !isId(id)) issues.add("cron.id.invalid", `${prefix}.id`, `id must match ${ID_PATTERN}`);
      readBool(issues, "cron.enabled.invalid", `${prefix}.enabled`, item.enabled);
      const tools = readOptionalNonEmpty(item, "tools", "cron.tools.invalid", "tools must be a non-empty string (harness tool-list syntax)", prefix, issues);
      const model = readOptionalNonEmpty(item, "model", "cron.model.invalid", "model must be a non-empty string (harness model id)", prefix, issues);
      const timeoutSec = readOptionalInt(item, "timeoutSec", 1, "cron.timeoutSec.invalid", "timeoutSec must be a positive integer (seconds)", prefix, issues);
      const stallSec = readOptionalInt(item, "stallSec", 0, "cron.stallSec.invalid", "stallSec must be a non-negative integer (seconds; 0 disables)", prefix, issues);
      let preventSleep: boolean | undefined;
      if (item.preventSleep !== undefined) {
        if (typeof item.preventSleep === "boolean") preventSleep = item.preventSleep;
        else issues.add("cron.preventSleep.invalid", `${prefix}.preventSleep`, "preventSleep must be a boolean");
      }
      if (issues.issues.length === before) {
        crons.push({
          id: id!, schedule: schedule!, harness: item.harness as Harness,
          ...(prompt !== undefined ? { prompt } : {}), ...(target !== undefined ? { target } : {}),
          ...(tools !== undefined ? { tools } : {}), ...(model !== undefined ? { model } : {}),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}), ...(stallSec !== undefined ? { stallSec } : {}),
          ...(preventSleep !== undefined ? { preventSleep } : {}), enabled: item.enabled as boolean,
        });
      }
    });
  }
  return issues.ok ? success({ schema_version: 1, crons }) : failure(issues.issues);
}
