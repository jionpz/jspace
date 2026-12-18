import { mcpServerPath } from "../../adapters/harness/mcp-path.ts";
// application/harness/status.ts — per-harness runtime trust verification & multi-surface matrix.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCapabilities } from "../../adapters/harness/registry.ts";
import type { HarnessCapability, HarnessHandoffMode, HarnessSurface } from "../../adapters/harness/types.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import { isBriefingStale, isHarnessBriefingStale, readBriefing } from "../context/briefing.ts";
import { inspectSessionStartConfig } from "../diagnostics/checks/session-hooks.ts";
import type { CmdResult } from "../commands/command.ts";

export type HarnessTrustState =
  | "runtime_verified"
  | "config_written_unverified"
  | "untrusted_or_stale"
  | "manual_handoff"
  | "unsupported"
  | "unknown";

export type HookConfigStatus = "wired" | "missing" | "invalid_json" | "not_applicable";
export type McpWireStatus = "wired" | "skillsdir_only" | "unwired" | "missing_config" | "invalid_config" | "manual";

export interface HarnessStatusRow {
  name: string;
  surface: HarnessSurface;
  handoff_mode: HarnessHandoffMode;
  hook_status: HookConfigStatus;
  mcp_status: McpWireStatus;
  trust_state: HarnessTrustState;
  last_verified_at: string | null;
  receipt_count: number;
  detail: string;
}

export interface HarnessStatusDeps {
  readFile?: (p: string) => string | null;
  homedir?: () => string;
  nowMs?: () => number;
}

const defaultReadFile = (p: string): string | null => {
  try {
    return existsSync(p) ? readFileSync(p, "utf-8") : null;
  } catch {
    return null;
  }
};

const expandHome = (p: string, home: string): string =>
  p === "~" ? home : p.startsWith("~/") || p.startsWith("~\\") ? join(home, p.slice(2)) : p;

function tomlSectionBody(toml: string, header: string): string | null {
  const lines = toml.split("\n");
  const section = lines.findIndex((l) => l.trim() === `[${header}]`);
  if (section === -1) return null;
  const rest = lines.slice(section + 1);
  const nextHeader = rest.findIndex((l) => /^\s*\[/.test(l));
  return (nextHeader === -1 ? rest : rest.slice(0, nextHeader)).join("\n");
}

function getByPath(doc: unknown, key: string): Record<string, unknown> | null {
  let cur: unknown = doc;
  for (const seg of key.split(".")) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur && typeof cur === "object" ? (cur as Record<string, unknown>) : null;
}

function inspectMcpStatus(
  cap: HarnessCapability,
  wbSkillsDir: string,
  expectedSurface: string,
  read: (p: string) => string | null,
  home: string,
): McpWireStatus {
  const cfg = cap.mcp_config;
  if (!cfg) return "manual";
  const abs = expandHome(cfg.path, home);
  const raw = read(abs);
  if (raw === null) return "missing_config";
  if (cfg.format === "toml") {
    try {
      Bun.TOML.parse(raw);
    } catch {
      return "invalid_config";
    }
    const bodies = [tomlSectionBody(raw, cfg.server_key), tomlSectionBody(raw, `${cfg.server_key}.env`)].filter(
      (b): b is string => b !== null,
    );
    let skills = false;
    let surface = false;
    for (const b of bodies) {
      const mSk = b.match(/GBRAIN_SKILLS_DIR\s*=\s*["']([^"']*)["']/);
      if (mSk?.[1] === wbSkillsDir) skills = true;
      const mSf = b.match(/GBRAIN_SURFACE\s*=\s*["']([^"']*)["']/);
      if (mSf?.[1] === expectedSurface) surface = true;
    }
    if (skills && surface) return "wired";
    return skills ? "skillsdir_only" : "unwired";
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "invalid_config";
  }
  const server = getByPath(parsed, mcpServerPath(parsed, cfg.server_key));
  if (!server) return "unwired";
  const env = server[cfg.env_key ?? "env"];
  if (!env || typeof env !== "object") return "unwired";
  const rec = env as Record<string, unknown>;
  const skills = rec.GBRAIN_SKILLS_DIR === wbSkillsDir;
  const surface = rec.GBRAIN_SURFACE === expectedSurface;
  if (skills && surface) return "wired";
  return skills ? "skillsdir_only" : "unwired";
}

export function evaluateHarnessTrust(root: string, deps: HarnessStatusDeps = {}): HarnessStatusRow[] {
  const read = deps.readFile ?? defaultReadFile;
  const home = deps.homedir ? deps.homedir() : homedir();
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const caps = loadCapabilities();
  const wbSkillsDir = join(root, CONFIG_DIR, "skills");
  const briefing = readBriefing(root);
  const rows: HarnessStatusRow[] = [];

  for (const [name, capData] of Object.entries(caps.harnesses)) {
    const cap: HarnessCapability = { ...capData, name };
    const mcpStatus = inspectMcpStatus(cap, wbSkillsDir, caps.gbrain.mcp_surface, read, home);
    const receipt = briefing.state?.harnesses?.[name];

    if (cap.handoff_mode === "explicit_brief") {
      rows.push({
        name,
        surface: cap.surface,
        handoff_mode: cap.handoff_mode,
        hook_status: "not_applicable",
        mcp_status: mcpStatus,
        trust_state: "manual_handoff",
        last_verified_at: null,
        receipt_count: 0,
        detail: "explicit handoff only: run `jspace brief <project> --handoff <file>` and `jspace brief --verify-handoff <file>`",
      });
      continue;
    }

    const ss = cap.session_start;
    let hookStatus: HookConfigStatus = "not_applicable";
    if (ss) {
      const isMachine = ss.path.startsWith("~/") || ss.path.startsWith("~\\") || ss.path.startsWith("/");
      const abs = isMachine ? expandHome(ss.path, home) : join(root, ss.path);
      const raw = read(abs);
      if (raw === null) {
        hookStatus = "missing";
      } else {
        const inspected = inspectSessionStartConfig(raw, ss.format, ss.key);
        hookStatus = inspected.invalidJson !== undefined ? "invalid_json" : inspected.wired ? "wired" : "missing";
      }
    }

    let trustState: HarnessTrustState;
    let detail: string;
    if (hookStatus === "not_applicable") {
      trustState = "unsupported";
      detail = "no session-start hook surface declared";
    } else if (hookStatus === "invalid_json") {
      trustState = "untrusted_or_stale";
      detail = "session-start hook config contains invalid JSON; repair syntax";
    } else if (hookStatus === "missing") {
      trustState = "untrusted_or_stale";
      detail = "session-start hook config missing or lacks `jspace context session-start`";
    } else if (receipt) {
      if (!isHarnessBriefingStale(briefing.state, name, nowMs)) {
        trustState = "runtime_verified";
        detail = `verified via ${receipt.channel ?? receipt.event} (${receipt.count} session(s))`;
      } else {
        trustState = "untrusted_or_stale";
        detail = `last verified receipt (${receipt.last_verified_at}) exceeded 7d threshold`;
      }
    } else if (briefing.state && !briefing.state.harnesses && !isBriefingStale(briefing.state, nowMs)) {
      trustState = "config_written_unverified";
      detail = "legacy global briefing exists without per-harness tag; trigger a session on this harness to verify";
    } else {
      trustState = "config_written_unverified";
      detail = "hook config is present, but no runtime execution receipt is recorded for this harness yet";
    }

    rows.push({
      name,
      surface: cap.surface,
      handoff_mode: cap.handoff_mode,
      hook_status: hookStatus,
      mcp_status: mcpStatus,
      trust_state: trustState,
      last_verified_at: receipt?.last_verified_at ?? null,
      receipt_count: receipt?.count ?? 0,
      detail,
    });
  }

  // Always surface Remote Bot as a first-class explicit-handoff contract entry.
  rows.push({
    name: "remote_bot",
    surface: "remote_bot",
    handoff_mode: "explicit_brief",
    hook_status: "not_applicable",
    mcp_status: "manual",
    trust_state: "manual_handoff",
    last_verified_at: null,
    receipt_count: 0,
    detail: "remote bot channel: use `jspace brief <project> --handoff > handoff.md` and `jspace brief --verify-handoff handoff.md`; authorized writeback must set `--origin` and `--source-harness remote_bot`",
  });

  return rows;
}

export function harnessStatusCommand(root: string, json: boolean, deps: HarnessStatusDeps = {}): CmdResult {
  const rows = evaluateHarnessTrust(root, deps);
  if (json) return { lines: [], data: { root, harnesses: rows } };
  const lines = rows.map(
    (r) =>
      `${r.name} [${r.surface}/${r.handoff_mode}] trust=${r.trust_state} hook=${r.hook_status} mcp=${r.mcp_status}${r.last_verified_at ? ` verified=${r.last_verified_at}` : ""} — ${r.detail}`,
  );
  return { lines };
}
