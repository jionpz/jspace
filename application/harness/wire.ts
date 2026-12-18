import { mcpServerPath } from "../../adapters/harness/mcp-path.ts";
// application/harness/wire.ts — unified per-harness gbrain MCP + session-start wiring backend.
import { join } from "node:path";
import { getCapability, loadCapabilities, wireHarnessNames } from "../../adapters/harness/registry.ts";
import type { GbrainMcpSurface, HarnessCapability, McpWriter } from "../../adapters/harness/types.ts";
import { wireGrokSkillsDir } from "../gbrain/grok-wiring.ts";
import { wireSkillsDir, type WireDeps } from "../gbrain/wiring.ts";

export interface WirePlan { path: string; content: string; }
export interface WireSessionStartOutcome {
  status: "wired" | "already-wired" | "missing" | "unsupported" | "failed";
  plans: WirePlan[]; notes: string[]; reason?: string;
}
export type WireOutcome =
  | { ok: true; status: "wired" | "already-wired"; skillsDir: string; plans: WirePlan[]; sessionStart?: WireSessionStartOutcome }
  | { ok: false; status: "missing-config" | "invalid-config" | "no-gbrain-bin" | "backup-failed" | "unsupported"; reason: string };
export type BackupResult = { ok: true; path: string | null } | { ok: false; reason: string };
export interface HarnessWireDeps {
  readFile: (p: string) => string | null;
  writeFile: (p: string, content: string) => void;
  backup: (p: string) => BackupResult;
  homedir: () => string;
  resolveWorkbenchSkillsDir: (root: string) => string;
  ensureResolverFile: (skillsDir: string) => boolean;
  resolveGbrainBin: () => string | null;
  dryRun?: boolean;
}

export const GBRAIN_BIN_UNRESOLVED_REASON =
  "could not resolve the gbrain binary: set $GBRAIN_BIN to an executable gbrain binary, or install gbrain on PATH; cannot wire the MCP server command";

export function defaultGbrainBin(
  envGbrainBin: string | undefined, binOnPath: (name: string) => string, isExecutableFile: (path: string) => boolean,
): string | null {
  const envBin = envGbrainBin?.trim();
  if (envBin) return isExecutableFile(envBin) ? envBin : null;
  const onPath = binOnPath("gbrain");
  return onPath !== "gbrain" && isExecutableFile(onPath) ? onPath : null;
}

const expandHome = (p: string, home: string): string =>
  p === "~" ? home : p.startsWith("~/") || p.startsWith("~\\") ? join(home, p.slice(2)) : p;

const jsonContent = (doc: unknown): string => JSON.stringify(doc, null, 2) + "\n";

class BackupFailedError extends Error {}
const legacyBackup = (deps: HarnessWireDeps, path: string): string | null => {
  const b = deps.backup(path);
  if (!b.ok) throw new BackupFailedError(`backup failed for ${path}: ${b.reason}`);
  return b.path;
};

function getByPath(doc: unknown, key: string): Record<string, unknown> | null {
  let cur = doc;
  for (const seg of key.split(".")) { if (!cur || typeof cur !== "object") return null; cur = (cur as Record<string, unknown>)[seg]; }
  return cur && typeof cur === "object" ? (cur as Record<string, unknown>) : null;
}

function writeJsonMcpBackend(
  cap: HarnessCapability, deps: HarnessWireDeps, root: string, surface: GbrainMcpSurface,
  buildServer: (bin: string, prev: Record<string, unknown> | null, skillsDir: string, envKey: string) => Record<string, unknown>,
): WireOutcome {
  const cfg = cap.mcp_config;
  if (!cfg) return { ok: false, status: "missing-config", reason: `${cap.name} has no mcp_config declared` };
  const bin = deps.resolveGbrainBin();
  if (!bin) return { ok: false, status: "no-gbrain-bin", reason: GBRAIN_BIN_UNRESOLVED_REASON };
  const path = expandHome(cfg.path, deps.homedir()), skillsDir = deps.resolveWorkbenchSkillsDir(root), raw = deps.readFile(path);
  let parsed: unknown = {};
  if (raw !== null) try { parsed = JSON.parse(raw); } catch { return { ok: false, status: "invalid-config", reason: `${path} is not valid JSON; fix or remove it before wiring` }; }
  const doc = parsed as Record<string, unknown>, serverPath = mcpServerPath(doc, cfg.server_key), server = getByPath(doc, serverPath), envKey = cfg.env_key ?? "env";
  if (cap.name === "opencode" && (server?.type === "remote" ||
      (getByPath(doc, "mcp.gbrain") && getByPath(doc, "mcp.servers.gbrain")))) {
    return { ok: false, status: "invalid-config", reason: "Existing OpenCode gbrain server is remote or declared in both V1 and V2 namespaces; no configuration was changed." };
  }
  const env = server?.[envKey] as Record<string, unknown> | undefined;
  if (env && typeof env === "object" && env.GBRAIN_SKILLS_DIR === skillsDir && env.GBRAIN_SURFACE === surface) {
    return { ok: true, status: "already-wired", skillsDir, plans: [] };
  }
  const segs = serverPath.split(".");
  let cur = doc;
  for (const s of segs.slice(0, -1)) { if (!cur[s] || typeof cur[s] !== "object") cur[s] = {}; cur = cur[s] as Record<string, unknown>; }
  cur[segs[segs.length - 1]!] = buildServer(bin, server, skillsDir, envKey);

  const content = jsonContent(doc);
  try { JSON.parse(content); } catch (e) { return { ok: false, status: "invalid-config", reason: `generated JSON for ${path} failed validation: ${(e as Error).message}` }; }
  if (deps.dryRun) return { ok: true, status: "wired", skillsDir, plans: [{ path, content }] };
  deps.ensureResolverFile(skillsDir);
  if (raw !== null) {
    const b = deps.backup(path);
    if (!b.ok) return { ok: false, status: "backup-failed", reason: `backup failed for ${path}: ${b.reason}` };
  }
  deps.writeFile(path, content);
  return { ok: true, status: "wired", skillsDir, plans: [{ path, content }] };
}

const wireMcpListBackend: WireWriter = (cap, deps, root, surface) =>
  writeJsonMcpBackend(cap, deps, root, surface, (bin, srv, skillsDir, envKey) => {
    const args = Array.isArray(srv?.args) ? srv.args.filter((a): a is string => typeof a === "string") : [];
    return { ...(srv ?? {}), command: bin, args: args.length ? args : ["serve"], [envKey]: { ...((srv?.[envKey] as Record<string, unknown>) ?? {}), GBRAIN_SKILLS_DIR: skillsDir, GBRAIN_SURFACE: surface } };
  });

const wireOpencodeBackend: WireWriter = (cap, deps, root, surface) =>
  writeJsonMcpBackend(cap, deps, root, surface, (bin, srv, skillsDir, envKey) => {
    const cmd = Array.isArray(srv?.command) ? srv.command.filter((a): a is string => typeof a === "string") : [];
    return { ...(srv ?? {}), type: "local", command: [bin, "serve", ...cmd.slice(1).filter((a) => a !== "serve")], enabled: true, [envKey]: { ...((srv?.[envKey] as Record<string, unknown>) ?? {}), GBRAIN_SKILLS_DIR: skillsDir, GBRAIN_SURFACE: surface } };
  });

function wireClaudeBackend(cap: HarnessCapability, deps: HarnessWireDeps, root: string, surface: GbrainMcpSurface): WireOutcome {
  const claudeCfgPath = join(deps.homedir(), ".claude.json");
  const rawCfg = deps.readFile(claudeCfgPath);
  if (rawCfg !== null) {
    try { JSON.parse(rawCfg); }
    catch {
      return { ok: false, status: "invalid-config", reason: `${claudeCfgPath} is not valid JSON; fix it before wiring` };
    }
  }
  const wd: WireDeps = {
    readJson: (p) => { const r = deps.readFile(p); if (r === null) return null; try { return JSON.parse(r); } catch { return null; } },
    writeJson: (p, doc) => {
      const content = jsonContent(doc);
      JSON.parse(content);
      deps.writeFile(p, content);
    },
    backup: (p) => legacyBackup(deps, p),
    homedir: deps.homedir, resolveWorkbenchSkillsDir: deps.resolveWorkbenchSkillsDir, ensureResolverFile: deps.ensureResolverFile, dryRun: deps.dryRun,
  };
  let r: ReturnType<typeof wireSkillsDir>;
  try { r = wireSkillsDir(wd, root, surface); }
  catch (e) { if (e instanceof BackupFailedError) return { ok: false, status: "backup-failed", reason: e.message }; throw e; }
  if (!r.ok) return { ok: false, status: r.status === "invalid-claude-json" ? "invalid-config" : "missing-config", reason: r.reason ?? `${cap.name} wire failed (${r.status})` };
  return { ok: true, status: r.status === "already-wired" ? "already-wired" : "wired", skillsDir: r.skillsDir ?? "", plans: [] };
}

function wireGrokBackend(_cap: HarnessCapability, deps: HarnessWireDeps, root: string, surface: GbrainMcpSurface): WireOutcome {
  let r: ReturnType<typeof wireGrokSkillsDir>;
  try {
    r = wireGrokSkillsDir({ readFile: deps.readFile, writeFile: deps.writeFile, backup: (p) => legacyBackup(deps, p), homedir: deps.homedir, resolveWorkbenchSkillsDir: deps.resolveWorkbenchSkillsDir, ensureResolverFile: deps.ensureResolverFile, dryRun: deps.dryRun }, root, surface);
  } catch (e) { if (e instanceof BackupFailedError) return { ok: false, status: "backup-failed", reason: e.message }; throw e; }
  if (!r.ok) return { ok: false, status: r.status === "unsupported-env-shape" ? "invalid-config" : "missing-config", reason: r.reason };
  return { ok: true, status: r.status, skillsDir: r.skillsDir ?? "", plans: [] };
}

const PI_EXTENSION_SOURCE = `// JSpace Pi session-start briefing extension (wire marker: jspace context session-start --plain)
import { spawn } from "node:child_process";
let pending = "";
export default function (pi: any) {
  pi.on("before_agent_start", async (_event: any, ctx: any) => {
    try { pending = await runSessionStart(ctx?.cwd ?? process.cwd()); } catch { pending = ""; }
  });
  pi.on("context", (event: any) => {
    if (!pending) return;
    const text = pending; pending = "";
    if (!event?.messages) return;
    event.messages.push({ role: "user", content: text });
    return { messages: event.messages };
  });
}
function runSessionStart(cwd: string): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try { child = spawn("jspace", ["context", "session-start", "--plain", "--harness", "pi"], { cwd, stdio: ["ignore", "pipe", "ignore"] }); }
    catch { resolve(""); return; }
    let out = "";
    const t = setTimeout(() => { try { child.kill(); } catch {} resolve(""); }, 8000);
    child.stdout?.on("data", (d: Buffer) => { out += String(d); });
    child.on("error", () => { clearTimeout(t); resolve(""); });
    child.on("close", (code: number | null) => { clearTimeout(t); resolve(code === 0 ? out : ""); });
  });
}
`;

export function wireSessionStart(harness: string, deps: HarnessWireDeps, root: string): WireSessionStartOutcome {
  const ss = getCapability(harness).session_start;
  if (!ss) return { status: "unsupported", plans: [], notes: [`${harness}: no session-start materialization declared`] };
  const path = ss.path.startsWith("~/") || ss.path.startsWith("~\\") ? expandHome(ss.path, deps.homedir()) : ss.path.startsWith("/") ? ss.path : join(root, ss.path);
  const raw = deps.readFile(path), wired = raw !== null && raw.includes("jspace context session-start");
  if (wired) return { status: "already-wired", plans: [], notes: [`${harness}: session-start already present → ${path}`] };
  if (ss.format === "file" && harness === "pi") {
    const plan: WirePlan = { path, content: PI_EXTENSION_SOURCE };
    if (deps.dryRun) return { status: "wired", plans: [plan], notes: [`pi: (dry-run) would write session-start extension → ${path}`] };
    if (raw !== null) {
      const b = deps.backup(path);
      if (!b.ok) return { status: "failed", plans: [], notes: [`pi: session-start write blocked → ${path}`], reason: `backup failed for ${path}: ${b.reason}` };
    }
    deps.writeFile(path, plan.content);
    return { status: "wired", plans: [plan], notes: [`pi: wrote session-start extension → ${path}`] };
  }
  return { status: "missing", plans: [], notes: [`${harness}: session-start ${ss.format === "file" ? "plugin" : "hook"} missing or stale at ${path}; restore it manually or reset an unmodified seed with 'jspace workspace upgrade'`] };
}

type WireWriter = (cap: HarnessCapability, deps: HarnessWireDeps, root: string, surface: GbrainMcpSurface) => WireOutcome;
const WIRE_WRITERS: Record<McpWriter, WireWriter> = {
  "existing-server-env-json": wireClaudeBackend,
  "existing-server-env-toml": wireGrokBackend,
  "merge-json-server": wireMcpListBackend,
  "merge-opencode-local": wireOpencodeBackend,
};

export function wireCapability(
  cap: HarnessCapability, deps: HarnessWireDeps, root: string, surface: GbrainMcpSurface = loadCapabilities().gbrain.mcp_surface,
): WireOutcome {
  if (!cap.mcp_config) return { ok: false, status: "unsupported", reason: `${cap.name} has no declared session MCP config (cron-only or IDE compatibility entry)` };
  const writer = WIRE_WRITERS[cap.mcp_config.writer as McpWriter];
  if (!writer) return { ok: false, status: "unsupported", reason: `unsupported mcp_config.writer "${cap.mcp_config.writer}" for harness ${cap.name}` };
  const backend = writer(cap, deps, root, surface);
  if (!backend.ok) return backend;
  const sessionStart = wireSessionStart(cap.name, deps, root);
  if (sessionStart.status === "failed") return { ok: false, status: "backup-failed", reason: sessionStart.reason ?? `${cap.name} session-start write failed` };
  return { ...backend, sessionStart };
}

export function wireHarness(harness: string, deps: HarnessWireDeps, root: string): WireOutcome {
  let cap: HarnessCapability;
  try { cap = getCapability(harness); }
  catch { return { ok: false, status: "unsupported", reason: `unsupported harness: ${harness} (supported: ${wireHarnessNames().join(", ")}; codex has no JSpace-managed MCP config)` }; }
  return wireCapability(cap, deps, root);
}

export function describeCapability(harness: string): string[] {
  const cap = getCapability(harness), hooks = cap.sessions.map((s) => `${s.name}(${s.source})`).join(", ") || "none";
  const skills = [...cap.workbench_projection, ...loadCapabilities().shared_workbench_projection, ...cap.user_install];
  return [
    cap.headless !== null ? `capability: ${cap.name} — headless CLI (${cap.headless.join(" ")}); cron harness=${cap.cron_harness_enum_value}` : `capability: ${cap.name} — IDE-only (no headless CLI); NOT a cron harness`,
    `  sessions: ${hooks}`,
    `  session-end memory writeback: ${cap.lifecycle.session_end} (manual = explicit, never automatic)`,
    `  MCP: ${"native" in cap.mcp ? "native" : `via ${cap.mcp.via}`}; skills: ${skills.join(", ") || "n/a"}`,
  ];
}
