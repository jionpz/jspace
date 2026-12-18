import { mcpServerPath } from "../../../adapters/harness/mcp-path.ts";
// application/diagnostics/checks/gbrain.ts — gbrain MCP wiring + Cursor skills links.
import { homedir } from "node:os";
import { join } from "node:path";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";
import { CONFIG_DIR } from "../../../core/contracts/files.ts";
import { loadCapabilities } from "../../../adapters/harness/registry.ts";
import type { CursorSkillsDeps, GbrainDeps } from "../deps.ts";

/** Is a TOML config's `<server_key>` section already pointing GBRAIN_SKILLS_DIR
 *  at the workbench skills dir? (grok's config.toml, issue #8 #16.) Scoped to
 *  the target section only — a sibling server section carrying the same env key
 *  must not mask a missing wire (issue #9 #9-07). */
function tomlSectionBody(toml: string, header: string): string | null {
  const lines = toml.split("\n");
  const section = lines.findIndex((l) => l.trim() === `[${header}]`);
  if (section === -1) return null;
  const rest = lines.slice(section + 1);
  const nextHeader = rest.findIndex((l) => /^\s*\[/.test(l));
  return (nextHeader === -1 ? rest : rest.slice(0, nextHeader)).join("\n");
}

function tomlSkillsDirAndSurface(
  toml: string,
  serverKey: string,
  wbSkillsDir: string,
  expectedSurface: string,
): { skillsWired: boolean; surfaceWired: boolean } {
  const bodies = [
    tomlSectionBody(toml, serverKey),
    tomlSectionBody(toml, `${serverKey}.env`),
  ].filter((b): b is string => b !== null);
  let skillsWired = false;
  let surfaceWired = false;
  for (const body of bodies) {
    const sk = body.match(/GBRAIN_SKILLS_DIR\s*=\s*["']([^"']*)["']/);
    if (sk !== null && sk[1] === wbSkillsDir) skillsWired = true;
    const sf = body.match(/GBRAIN_SURFACE\s*=\s*["']([^"']*)["']/);
    if (sf !== null && sf[1] === expectedSurface) surfaceWired = true;
  }
  return { skillsWired, surfaceWired };
}

/** Resolve a dot-path `server_key` (`mcpServers.gbrain`, `mcp.gbrain`) through a
 *  JSON doc — the json branch of checkGBrain mirrors the wire backend instead of
 *  hard-coding the top-level `mcpServers.gbrain` shape (opencode's local servers
 *  live under `mcp.<name>`, issue #12). */
function serverAtKeyPath(doc: unknown, key: string): Record<string, unknown> | null {
  let cur = doc;
  for (const seg of key.split(".")) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur && typeof cur === "object" ? (cur as Record<string, unknown>) : null;
}

/** True when the server's env (field name per `env_key`, default "env";
 *  opencode uses "environment") points GBRAIN_SKILLS_DIR at dir, plus GBRAIN_SURFACE check. */
function serverEnvWired(
  server: Record<string, unknown>,
  envKey: string,
  dir: string,
  expectedSurface: string,
): { skillsWired: boolean; surfaceWired: boolean } {
  const env = server[envKey];
  if (!env || typeof env !== "object") return { skillsWired: false, surfaceWired: false };
  const rec = env as Record<string, unknown>;
  return {
    skillsWired: rec.GBRAIN_SKILLS_DIR === dir,
    surfaceWired: rec.GBRAIN_SURFACE === expectedSurface,
  };
}

/** gbrain skill-routing wiring (info), for EVERY harness that has a declared
 *  `capabilities.mcp_config` (including Pi via pi_mcp_adapter — single source, issue #8 #16 / #75). */
export function checkGBrain(root: string, cron: GbrainDeps): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [];
  const wbSkillsDir = join(root, CONFIG_DIR, "skills");
  const home = homedir();
  const caps = loadCapabilities();
  const expectedSurface = caps.gbrain.mcp_surface;
  for (const [name, cap] of Object.entries(caps.harnesses)) {
    const cfg = cap.mcp_config;
    if (cfg === null) continue;
    if (cap.mcp === undefined) continue;
    const cfgPath = cfg.path.replace("~", home);
    const raw = cron.readHarnessConfig?.(cfgPath);
    if (raw === null || raw === undefined) continue;
    let invalidJson = false;
    const status =
      cfg.format === "toml"
        ? tomlSkillsDirAndSurface(raw, cfg.server_key, wbSkillsDir, expectedSurface)
        : (() => {
            try {
              const doc: unknown = JSON.parse(raw);
              const server = serverAtKeyPath(doc, mcpServerPath(doc, cfg.server_key));
              return server !== null
                ? serverEnvWired(server, cfg.env_key ?? "env", wbSkillsDir, expectedSurface)
                : { skillsWired: false, surfaceWired: false };
            } catch {
              invalidJson = true;
              diags.push({
                severity: "info",
                code: "gbrain.config_invalid_json",
                path: "gbrain",
                message: `harness config for ${name} is not valid JSON; fix JSON syntax then run jspace workspace harness wire --harness ${name} to re-wire GBRAIN_SKILLS_DIR`,
              });
              return { skillsWired: false, surfaceWired: false };
            }
          })();
    if (invalidJson) continue;
    if (!status.skillsWired) {
      const cmd = `jspace workspace harness wire --harness ${name}`;
      diags.push({
        severity: "info",
        code: "gbrain.skillsdir_unwired",
        path: "gbrain",
        message: `gbrain resolver for ${name} not pointed at this workbench's official skills (${wbSkillsDir}); run ${cmd} to wire GBRAIN_SKILLS_DIR`,
      });
    } else if (!status.surfaceWired) {
      const cmd = `jspace workspace harness wire --harness ${name}`;
      diags.push({
        severity: "info",
        code: "gbrain.surface_unwired",
        path: "gbrain",
        message: `gbrain MCP for ${name} lacks GBRAIN_SURFACE=${expectedSurface}; run ${cmd} to pin tool surface`,
      });
    }
  }
  return diags;
}

/** Cursor's RETIRED user-level skill chain (old issue #12 wiring:
 *  `~/.cursor/skills/<name>` → `~/.agents/skills/<name>` → one workbench).
 *  Cursor now reads the workbench's own `.agents/skills` projection, so any
 *  leftover entry is stale machine state that can only ever name one workbench.
 *  Info only: doctor surfaces it, never deletes. */
export function checkCursorSkills(cron: CursorSkillsDeps): RegistryDiagnostic[] {
  const leftover = cron.cursorLegacySkillLinks?.() ?? [];
  if (leftover.length === 0) return [];
  return [
    {
      severity: "info",
      code: "cursor.skills_legacy_user_links",
      path: "cursor",
      message: `legacy Cursor user-level skill links still present: ${leftover.join(", ")} (~/.cursor/skills). Cursor discovers workbench skills from this workbench's .agents/skills projection — delete those entries; a user-level link can only point at one workbench.`,
    },
  ];
}
