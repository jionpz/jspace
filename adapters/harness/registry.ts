import { fail } from "../../core/shared/errors.ts";
import { CAPABILITIES } from "./capabilities.generated.ts";
import type { HarnessCapabilitiesFile, HarnessCapability } from "./types.ts";

const GLOBAL_CONTEXT_KINDS = ["symlink", "symlink-or-import", "manual", "unverified"] as const;
const FILE_GLOBAL_CONTEXT_KINDS = new Set<string>(["symlink", "symlink-or-import"]);
const GBRAIN_MCP_SURFACES = ["verbs", "starter", "full"] as const;
const HARNESS_SURFACES = ["cli", "desktop_ide", "remote_bot"] as const;
const HANDOFF_MODES = ["hook_and_brief", "explicit_brief"] as const;
const MCP_WRITERS = ["existing-server-env-json", "merge-json-server", "merge-opencode-local"] as const;

export const RETIRED_HARNESS_NAMES = ["grok"] as const;
export const RETIRED_WORKBENCH_PROJECTION_DIRS = [".grok/skills"] as const;
export const RETIRED_HARNESS_SEED_RELS = [".grok/hooks/jspace.json"] as const;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function validateGlobalGovernance(raw: HarnessCapabilitiesFile): void {
  const g: unknown = raw.global_governance;
  if (!isRecord(g)) fail("capabilities: missing global_governance declaration");
  if (typeof g.source !== "string" || g.source.trim() === "") fail("capabilities: global_governance.source must be a non-empty string");
  if (!Array.isArray(g.required_headings) || g.required_headings.length === 0 || g.required_headings.some((h) => typeof h !== "string" || h.trim() === "")) {
    fail("capabilities: global_governance.required_headings must be a non-empty string array");
  }
}

function validateGbrainConfig(raw: HarnessCapabilitiesFile): void {
  const gb: unknown = raw.gbrain;
  if (!isRecord(gb)) fail("capabilities: missing gbrain declaration");
  if (typeof gb.mcp_surface !== "string" || !(GBRAIN_MCP_SURFACES as readonly string[]).includes(gb.mcp_surface)) {
    fail(`capabilities: gbrain.mcp_surface must be one of ${GBRAIN_MCP_SURFACES.join(", ")}`);
  }
}

function validateGlobalContext(name: string, value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) fail(`capabilities: ${name} global_context must be an object`);
  if (typeof value.kind !== "string" || !(GLOBAL_CONTEXT_KINDS as readonly string[]).includes(value.kind)) {
    fail(`capabilities: ${name} has unknown global_context.kind: ${String(value.kind)}`);
  }
  const fileBased = FILE_GLOBAL_CONTEXT_KINDS.has(value.kind);
  if (fileBased && (typeof value.path !== "string" || value.path.trim() === "")) fail(`capabilities: ${name} global_context kind ${value.kind} requires a non-empty path`);
  if (!fileBased && value.path !== undefined) fail(`capabilities: ${name} global_context kind ${value.kind} must not declare a path`);
  if (value.override_path !== undefined && (typeof value.override_path !== "string" || value.override_path.trim() === "")) {
    fail(`capabilities: ${name} global_context.override_path must be a non-empty string when declared`);
  }
}

export function resolveCapabilities(raw: HarnessCapabilitiesFile): Record<string, HarnessCapability> {
  validateGlobalGovernance(raw);
  validateGbrainConfig(raw);
  const harnesses: Record<string, HarnessCapability> = {};
  for (const [name, data] of Object.entries(raw.harnesses)) {
    if (data.headless === null && data.cron_harness_enum_value !== null) fail(`capabilities: ${name} has no headless CLI but declares a cron enum value`);
    if (typeof data.surface !== "string" || !(HARNESS_SURFACES as readonly string[]).includes(data.surface)) {
      fail(`capabilities: ${name} surface must be one of ${HARNESS_SURFACES.join(", ")}`);
    }
    if (typeof data.handoff_mode !== "string" || !(HANDOFF_MODES as readonly string[]).includes(data.handoff_mode)) {
      fail(`capabilities: ${name} handoff_mode must be one of ${HANDOFF_MODES.join(", ")}`);
    }
    if (data.headless !== null && data.headless.length === 0) fail(`capabilities: ${name} has an empty headless prefix`);
    if (data.lifecycle === undefined) fail(`capabilities: ${name} is missing lifecycle grades`);
    if (data.sessions.some((s) => /session.?start/i.test(s.name)) && data.session_start === undefined) {
      fail(`capabilities: ${name} declares a session-start event but no session_start materialization path`);
    }
    const hasPermission = data.argv_flags?.permission !== undefined;
    if (data.supports_tool_restriction !== hasPermission) fail(`capabilities: ${name} supports_tool_restriction must match argv_flags.permission presence`);
    if (hasPermission && data.argv_flags?.tools_value === undefined) fail(`capabilities: ${name} declares argv_flags.permission without argv_flags.tools_value`);
    if (data.argv_flags?.output !== undefined && data.argv_flags.output_value === undefined) fail(`capabilities: ${name} declares argv_flags.output without argv_flags.output_value`);
    if (data.cron_env === undefined) fail(`capabilities: ${name} is missing cron_env declaration`);
    validateGlobalContext(name, data.global_context);
    if (data.mcp_config !== null) {
      if (!(MCP_WRITERS as readonly string[]).includes(data.mcp_config.writer)) fail(`capabilities: ${name} has unknown mcp_config.writer: ${data.mcp_config.writer}`);
      if (data.mcp_config.format !== "json") {
        fail(`capabilities: ${name} mcp_config.writer ${data.mcp_config.writer} is incompatible with format ${data.mcp_config.format}`);
      }
    }
    harnesses[name] = { ...data, name };
  }
  return harnesses;
}

const HARNESSES = resolveCapabilities(CAPABILITIES);
export const loadCapabilities = (): HarnessCapabilitiesFile => CAPABILITIES;
export const wireHarnessNamesFrom = (caps: HarnessCapabilitiesFile): string[] => Object.entries(caps.harnesses).filter(([, cap]) => cap.mcp_config !== null).map(([n]) => n);
export const cronHarnessNamesFrom = (caps: HarnessCapabilitiesFile): string[] => Object.values(caps.harnesses).map((c) => c.cron_harness_enum_value).filter((n): n is string => n !== null).sort();

export function getCapability(name: string): HarnessCapability {
  const cap = HARNESSES[name];
  if (!cap) fail(`unsupported harness: ${name}`);
  return cap;
}

export const harnessNames = (): string[] => Object.keys(HARNESSES);
export const wireHarnessNames = (): string[] => wireHarnessNamesFrom(CAPABILITIES);
export const cronHarnessNames = (): string[] => cronHarnessNamesFrom(CAPABILITIES);
export const supportsToolRestriction = (harness: string): boolean => getCapability(harness).supports_tool_restriction;

export function assertHarnessSupportsTools(harness: string, tools?: string): void {
  if (tools !== undefined && tools.trim() !== "" && !supportsToolRestriction(harness)) {
    fail(`harness ${harness} does not support --tools (tool restriction is not available for this harness)`);
  }
}

export function assertHarnessSupportsModel(harness: string, model?: string): void {
  if (model !== undefined && model.trim() !== "" && getCapability(harness).argv_flags.model === undefined) {
    fail(`harness ${harness} does not support a per-cron model (no model flag is declared for this harness)`);
  }
}

export function sharedWorkbenchProjectionDirs(): string[] {
  return [...CAPABILITIES.shared_workbench_projection];
}

export function perHarnessProjectionMap(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, cap] of Object.entries(HARNESSES)) {
    if (cap.workbench_projection.length > 0) out[name] = [...cap.workbench_projection];
  }
  return out;
}

export function workbenchProjectionDirs(): string[] {
  const dirs = new Set<string>(CAPABILITIES.shared_workbench_projection);
  for (const cap of Object.values(HARNESSES)) for (const p of cap.workbench_projection) dirs.add(p);
  return [...dirs];
}
