// adapters/harness/types.ts — HarnessCapability contract.
//
// Field names mirror adapters/harness/capabilities.yaml exactly (snake_case),
// so scripts/gen-assets.ts can render the yaml into
// adapters/harness/capabilities.generated.ts with no key remapping. The compiled
// binary embeds that generated module via the import graph — no yaml at runtime.

export type LifecycleGrade = "automated" | "best_effort" | "manual" | "unsupported";

export type SessionSource = "hook" | "plugin" | "extension";

export interface HarnessSession {
  name: string;
  source: SessionSource;
}

/** Where the session-start briefing hook is materialized. `path` may be a
 *  workbench-relative path (checked under the workbench root) or a `~`-expanded
 *  machine-level path (e.g. Pi extension). `format: file` means file presence is
 *  the wiring signal; `json`/`toml` use `key` as the dot-path/TOML section. */
export interface HarnessSessionStart {
  path: string;
  format: "json" | "toml" | "file";
  key?: string;
}

export type GlobalContextKind = "symlink" | "symlink-or-import" | "manual" | "unverified";

/** How a harness loads the machine-global governance source. File-based kinds
 *  carry their verified path; manual/unverified are explicit non-checks and must
 *  not invent a path. `override_path` is Codex-specific: a non-empty override
 *  shadows its lower-precedence AGENTS.md. */
export type HarnessGlobalContext =
  | { kind: "symlink"; path: string; override_path?: string }
  | { kind: "symlink-or-import"; path: string }
  | { kind: "manual" | "unverified"; path?: never; override_path?: never };

/** Machine-global governance source + the minimum heading topics doctor checks. */
export interface GlobalGovernance {
  source: string;
  required_headings: string[];
}

/** `{ native: true }` (harness-native MCP) or `{ via: "<adapter>" }` (third-party
 *  extension channel, e.g. pi_mcp_adapter). */
export type McpBinding = { native: true } | { via: string };

/** Where a harness keeps its gbrain MCP server config (issue #8 #16 — single
 *  source for `harness wire` and doctor's wiring check; all five
 *  session harnesses have a real wire today). `env_key` overrides the env field
 *  name inside the server object (default "env"; opencode's local-server shape
 *  uses "environment"). `path` may start with `~` (expanded per home dir). */
export type McpWriter =
  | "existing-server-env-json"
  | "existing-server-env-toml"
  | "merge-json-server"
  | "merge-opencode-local";

export type McpConfig =
  | { path: string; format: "json" | "toml"; server_key: string; env_key?: string; writer: McpWriter }
  | null;

export type NativeMemory = "none" | "full";

export interface HarnessLifecycle {
  session_start: LifecycleGrade;
  session_end: LifecycleGrade;
  fallback: LifecycleGrade;
  crash_recovery: LifecycleGrade;
}

/** Raw capability data as it appears in capabilities.yaml / the generated module
 *  (`name` is the harness key, derived at registry load — not duplicated here). */
export interface HarnessCronEnv {
  /** Env key prefixes allowed for this harness's headless cron child. */
  allow_prefixes: string[];
  /** Extra exact env keys (e.g. NODE_OPTIONS when explicitly needed). */
  allow_keys?: string[];
}

export type HarnessSurface = "cli" | "desktop_ide" | "remote_bot";
export type HarnessHandoffMode = "hook_and_brief" | "explicit_brief";

export interface HarnessCapabilityData {
  /** Entry surface classification for cross-surface handoff parity (issue #75). */
  surface: HarnessSurface;
  /** How workbench continuity handoff operates on this surface. */
  handoff_mode: HarnessHandoffMode;
  /** Headless invocation prefix; `null` for IDE-only harnesses (no CLI). */
  headless: string[] | null;
  /** Extra flags appended by the generic adapter (output, then permission, then
   *  model). `model` names the flag carrying a per-cron model; absent = the
   *  harness takes no model flag and a cron `model` must fail loud. */
  argv_flags: { permission?: string; tools_value?: string; output?: string; output_value?: string; model?: string };
  /** Session events jspace wires (or plans to wire); source = channel kind. */
  sessions: HarnessSession[];
  /** Where the session-start briefing hook is materialized (absent for harnesses
   *  that declare no session-start event, e.g. codex). */
  session_start?: HarnessSessionStart;
  /** How this harness loads the machine-global governance source. */
  global_context?: HarnessGlobalContext;
  mcp: McpBinding;
  mcp_config: McpConfig;
  /** Workbench-relative skill projection dirs materialized by init/upgrade. */
  workbench_projection: string[];
  /** User-level install paths (doctor reports existence only). */
  user_install: string[];
  /** Hook/plugin channel type, or `none`. */
  hook_format: string | null;
  native_memory: NativeMemory;
  lifecycle: HarnessLifecycle;
  /** Value valid in cron.json `harness`; null for IDE-only harnesses. */
  cron_harness_enum_value: string | null;
  /** true when cron.json `tools` / `--tools` may restrict headless tool access. */
  supports_tool_restriction: boolean;
  /** Per-harness env whitelist for headless cron spawns (cronSpawnEnv SSOT). */
  cron_env: HarnessCronEnv;
}

/** Machine-wide gbrain MCP policy. `mcp_surface` is the stdio tool surface
 *  pinned into every harness's gbrain server env as `GBRAIN_SURFACE`. */
export type GbrainMcpSurface = "verbs" | "starter" | "full";

export interface GbrainConfig {
  mcp_surface: GbrainMcpSurface;
}

/** A capability with `name` resolved from the harness key (registry output). */
export type HarnessCapability = HarnessCapabilityData & { name: string };

export interface HarnessCapabilitiesFile {
  schema_version: 1;
  global_governance: GlobalGovernance;
  shared_workbench_projection: string[];
  gbrain: GbrainConfig;
  harnesses: Record<string, HarnessCapabilityData>;
}

/** Per-harness behavior built on the declared capability. */
export interface HarnessAdapter {
  name: string;
  capability: HarnessCapability;
  /** Assemble the headless argv. `bin` is the resolved binary (override or PATH
   *  resolution); fails for harnesses without a headless CLI. `tools` is an
   *  optional per-cron override of the capability-declared tools (absent → the
   *  harness default). `model` is an optional per-cron model; the caller must
   *  have checked `assertHarnessSupportsModel` first. */
  headlessArgv: (prompt: string, platform: string, bin: string, tools?: string, model?: string) => string[];
  /** Workbench-relative hook/plugin file, or null when hook_format is none. */
  hookFilePath?: (workbench: string) => string | null;
}
