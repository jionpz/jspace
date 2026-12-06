export type Severity = "error" | "warning" | "info";
export interface ContractIssue { code: string; path: string; message: string; }
export type DecodeResult<T> = { ok: true; value: T } | { ok: false; issues: ContractIssue[] };
export interface RegistryDiagnostic extends ContractIssue { severity: Severity; }
export type FileRead<T> = { status: "missing" } | { status: "invalid"; issues: ContractIssue[] } | { status: "ok"; value: T };

export class IssueCollector {
  readonly issues: ContractIssue[] = [];
  add(code: string, path: string, message: string): void { this.issues.push({ code, path, message }); }
  get ok(): boolean { return this.issues.length === 0; }
}

export const success = <T>(value: T): DecodeResult<T> => ({ ok: true, value });
export const failure = <T>(issues: ContractIssue[]): DecodeResult<T> => ({ ok: false, issues });
export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

export function checkNoUnknownFields(obj: Record<string, unknown>, allowed: readonly string[], prefix: string, code: string, issues: IssueCollector): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) issues.add(code, `${prefix}.${key}`, `unknown field: ${key}`);
}

export function readRequiredString(obj: Record<string, unknown>, key: string, prefix: string, code: string, issues: IssueCollector): string | undefined {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0) { issues.add(code, `${prefix}.${key}`, `${key} must be a non-empty string`); return undefined; }
  return v;
}

export const readOptionalString = (obj: Record<string, unknown>, key: string, prefix: string, code: string, issues: IssueCollector): string | undefined =>
  obj[key] === undefined ? undefined : readRequiredString(obj, key, prefix, code, issues);

export function readEnum<T extends string>(issues: IssueCollector, code: string, path: string, value: unknown, allowed: readonly T[]): T | undefined {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) { issues.add(code, path, `must be one of ${allowed.join(", ")}`); return undefined; }
  return value as T;
}

export function readUuid(issues: IssueCollector, code: string, path: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) { issues.add(code, path, "must be a uuid"); return undefined; }
  return value;
}

export function readBool(issues: IssueCollector, code: string, path: string, value: unknown): boolean | undefined {
  if (typeof value !== "boolean") { issues.add(code, path, "must be a boolean"); return undefined; }
  return value;
}

export function readVersion(issues: IssueCollector, code: string, path: string, value: unknown, expected: number[]): number | undefined {
  if (typeof value !== "number" || !expected.includes(value)) {
    const actual = typeof value === "number" ? String(value) : JSON.stringify(value) ?? String(value);
    issues.add(code, path, `schema_version ${actual} is not supported by this jspace (supports ${expected.join(", ")})`);
    return undefined;
  }
  return value;
}

export const SCHEMA_VERSION_REPAIR_HINT =
  "if this workbench was written by a newer jspace, run `jspace update`; " +
  "otherwise back the file up and migrate it by hand to the supported schema_version (a newer jspace never silently rewrites an older file)";

export const formatDecoderIssue = (i: ContractIssue): string =>
  `${i.message} (${i.code})${i.code.endsWith(".version.unsupported") ? `; ${SCHEMA_VERSION_REPAIR_HINT}` : ""}`;
