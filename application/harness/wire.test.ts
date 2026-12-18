// application/harness/wire.test.ts — unified per-harness gbrain MCP wiring.
// All backends are exercised with injected fs deps (nothing touches a real home
// dir): dry-run plans, idempotent re-run, merge-preserves-fields (opencode.json
// can carry provider apiKeys), backup-on-write, no-gbrain-bin, unsupported.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { wireCapability, wireHarness, describeCapability, defaultGbrainBin, type HarnessWireDeps, type WirePlan } from "./wire.ts";
import { getCapability } from "../../adapters/harness/registry.ts";

const HOME = "/Users/t";
const ROOT = "/Users/t/wb";
const WB_SKILLS = join(ROOT, ".jspace", "skills");

interface Ctx {
  files: Map<string, string>;
  writes: { path: string; content: string }[];
  backups: string[];
  deps: HarnessWireDeps;
}

function makeCtx(overrides: { files?: Record<string, string>; dryRun?: boolean; gbrainBin?: string | null } = {}): Ctx {
  const ctx: Ctx = {
    files: new Map(Object.entries(overrides.files ?? {})),
    writes: [],
    backups: [],
    deps: {
      readFile: (p) => ctx.files.get(p) ?? null,
      writeFile: (p, content) => ctx.writes.push({ path: p, content }),
      backup: (p) => {
        ctx.backups.push(p);
        return { ok: true, path: `${p}.jspace-bak` };
      },
      homedir: () => HOME,
      resolveWorkbenchSkillsDir: () => WB_SKILLS,
      ensureResolverFile: () => true,
      resolveGbrainBin: () => overrides.gbrainBin === undefined ? "/usr/local/bin/gbrain" : overrides.gbrainBin,
      dryRun: overrides.dryRun ?? false,
    },
  };
  return ctx;
}

function planPaths(plans: WirePlan[]): string[] {
  return plans.map((p) => p.path);
}

describe("harness wire — dispatch", () => {
  test("unknown harness fails loud", () => {
    const { deps } = makeCtx();
    const r = wireHarness("codex", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("unsupported");
  });

  test("describeCapability prints honest boundary lines", () => {
    const cursor = describeCapability("cursor");
    expect(cursor[0]).toContain("IDE-only");
    expect(cursor[0]).toContain("NOT a cron harness");
    const grok = describeCapability("grok");
    expect(grok[0]).toContain("cron harness=grok");
  });

  test("declared mcp writer selects a strategy; unknown writer fails loud", () => {
    expect(getCapability("claude").mcp_config?.writer).toBe("existing-server-env-json");
    expect(getCapability("grok").mcp_config?.writer).toBe("existing-server-env-toml");
    expect(getCapability("cursor").mcp_config?.writer).toBe("merge-json-server");
    expect(getCapability("opencode").mcp_config?.writer).toBe("merge-opencode-local");

    const cursor = getCapability("cursor");
    const bad = {
      ...cursor,
      mcp_config: { ...cursor.mcp_config!, writer: "not-a-writer" as never },
    };
    const r = wireCapability(bad, makeCtx().deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("unsupported");
      expect(r.reason).toContain("unsupported mcp_config.writer");
    }
  });
});

describe("harness wire — cursor (MCP-list create/merge)", () => {
  const CURSOR_MCP = join(HOME, ".cursor", "mcp.json");

  test("dry-run plans ~/.cursor/mcp.json without writing", () => {
    const { deps, writes, backups } = makeCtx({ dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    expect(planPaths(r.plans)).toEqual([CURSOR_MCP]);
    expect(writes.length).toBe(0);
    expect(backups.length).toBe(0);
    const plan = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(plan.mcpServers.gbrain.command).toBe("/usr/local/bin/gbrain");
    expect(plan.mcpServers.gbrain.args).toEqual(["serve"]);
    expect(plan.mcpServers.gbrain.env.GBRAIN_SKILLS_DIR).toBe(WB_SKILLS);
    expect(plan.mcpServers.gbrain.env.GBRAIN_SURFACE).toBe("starter");
  });

  test("real wire writes + backs up the file", () => {
    const { deps, writes, backups } = makeCtx({ files: { [CURSOR_MCP]: "{}" } });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe(CURSOR_MCP);
    expect(backups).toEqual([CURSOR_MCP]);
  });

  test("existing target + backup failure blocks the write and preserves bytes", () => {
    const existing = JSON.stringify({ keep: true, mcpServers: {} });
    const ctx = makeCtx({ files: { [CURSOR_MCP]: existing } });
    ctx.deps.backup = () => ({ ok: false, reason: "EACCES: backup denied" });
    const r = wireHarness("cursor", ctx.deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("backup-failed");
      expect(r.reason).toContain(CURSOR_MCP);
      expect(r.reason).toContain("EACCES");
    }
    expect(ctx.writes).toHaveLength(0);
    expect(ctx.files.get(CURSOR_MCP)).toBe(existing);
  });

  test("missing target skips backup and writes directly", () => {
    let backupCalled = false;
    const ctx = makeCtx();
    ctx.deps.backup = () => {
      backupCalled = true;
      return { ok: false, reason: "must not be called" };
    };
    const r = wireHarness("cursor", ctx.deps, ROOT);
    expect(r.ok).toBe(true);
    expect(backupCalled).toBe(false);
    expect(ctx.writes).toHaveLength(1);
  });

  test("idempotent: already-correct server → already-wired, no write", () => {
    const existing = JSON.stringify({
      mcpServers: { gbrain: { command: "/usr/local/bin/gbrain", args: ["serve"], env: { GBRAIN_SKILLS_DIR: WB_SKILLS, GBRAIN_SURFACE: "starter" } } },
    });
    const { deps, writes } = makeCtx({ files: { [CURSOR_MCP]: existing }, dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("already-wired");
    expect(r.plans).toEqual([]);
    expect(writes.length).toBe(0);
  });

  test("skills-dir-only config → rewires, adds surface, preserves existing args", () => {
    const existing = JSON.stringify({
      mcpServers: {
        gbrain: {
          command: "/usr/local/bin/gbrain",
          args: ["serve", "--verbose"],
          env: { GBRAIN_SKILLS_DIR: WB_SKILLS },
        },
      },
    });
    const { deps } = makeCtx({ files: { [CURSOR_MCP]: existing }, dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    const doc = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(doc.mcpServers.gbrain.args).toEqual(["serve", "--verbose"]);
    expect(doc.mcpServers.gbrain.env.GBRAIN_SURFACE).toBe("starter");
  });

  test("merge preserves unrelated MCP servers and fields", () => {
    const existing = JSON.stringify({
      mcpServers: {
        other: { command: "some-tool", args: [] },
        gbrain: { command: "/old/bin", args: ["serve"], env: { KEEP: "me" } },
      },
    });
    const { deps } = makeCtx({ files: { [CURSOR_MCP]: existing }, dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    const doc = JSON.parse(r.ok && r.plans[0] ? r.plans[0].content : "{}") as Record<string, any>;
    expect(doc.mcpServers.other.command).toBe("some-tool"); // unrelated server untouched
    expect(doc.mcpServers.gbrain.command).toBe("/usr/local/bin/gbrain"); // bin refreshed
    expect(doc.mcpServers.gbrain.env.KEEP).toBe("me"); // other env vars preserved
    expect(doc.mcpServers.gbrain.env.GBRAIN_SKILLS_DIR).toBe(WB_SKILLS);
    expect(doc.mcpServers.gbrain.env.GBRAIN_SURFACE).toBe("starter");
  });

  test("no gbrain binary → no-gbrain-bin failure (no guess)", () => {
    const { deps } = makeCtx({ gbrainBin: null });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("no-gbrain-bin");
  });

  test("malformed existing mcp.json → invalid-config", () => {
    const { deps } = makeCtx({ files: { [CURSOR_MCP]: "{ not json" }, dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("invalid-config");
  });

  test("workbench session-start seed missing → sessionStart missing + upgrade hint", () => {
    const { deps } = makeCtx({ dryRun: true });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionStart?.status).toBe("missing");
    expect(r.sessionStart?.notes.join("\n")).toContain("workspace upgrade");
  });

  test("workbench session-start seed already wired → sessionStart already-wired", () => {
    const { deps } = makeCtx({
      files: { [join(ROOT, ".cursor", "hooks.json")]: JSON.stringify({ hooks: { sessionStart: [{ command: "jspace context session-start --envelope cursor" }] } }) },
      dryRun: true,
    });
    const r = wireHarness("cursor", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionStart?.status).toBe("already-wired");
  });
});

describe("harness wire — opencode (mcp.<name> local-server shape)", () => {
  const OPENCODE_JSON = join(HOME, ".config", "opencode", "opencode.json");

  test("an existing remote or dual gbrain definition is not overwritten", () => {
    for (const mcp of [{servers:{gbrain:{type:"remote",url:"https://example.invalid"}}},
      {gbrain:{type:"local"},servers:{gbrain:{type:"local"}}}]) {
      const {deps,writes}=makeCtx({files:{[OPENCODE_JSON]:JSON.stringify({mcp})}});
      expect(wireHarness("opencode",deps,ROOT).ok).toBe(false);
      expect(writes.length).toBe(0);
    }
  });

  test("V2 native servers stay in their existing namespace", () => {
    const raw = JSON.stringify({mcp:{servers:{other:{type:"local",command:["other"]}}}});
    const {deps} = makeCtx({dryRun:true, files:{[OPENCODE_JSON]:raw}});
    const result = wireHarness("opencode",deps,ROOT);
    expect(result.ok).toBe(true); if (!result.ok) return;
    const doc = JSON.parse(result.plans[0].content);
    expect(doc.mcp.servers.gbrain.command).toEqual(["/usr/local/bin/gbrain", "serve"]);
    expect(doc.mcp.servers.other.command).toEqual(["other"]);
    expect(doc.mcp.gbrain).toBeUndefined();
  });

  test("dry-run writes mcp.gbrain with local-server shape + environment", () => {
    const { deps, writes } = makeCtx({ dryRun: true });
    const r = wireHarness("opencode", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(planPaths(r.plans)).toEqual([OPENCODE_JSON]);
    expect(writes.length).toBe(0);
    const doc = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(doc.mcp.gbrain.type).toBe("local");
    expect(doc.mcp.gbrain.command).toEqual(["/usr/local/bin/gbrain", "serve"]);
    expect(doc.mcp.gbrain.enabled).toBe(true);
    expect(doc.mcp.gbrain.environment.GBRAIN_SKILLS_DIR).toBe(WB_SKILLS);
    expect(doc.mcp.gbrain.environment.GBRAIN_SURFACE).toBe("starter");
  });

  test("merge preserves unrelated config (e.g. provider apiKey) — never whole-file rewrite", () => {
    const existing = JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      provider: { opencodego: { apiKey: "sk-secret", baseURL: "https://example.com" } },
      mcp: { context7: { type: "local", command: ["npx", "-y", "context7"], enabled: true } },
    });
    const { deps } = makeCtx({ files: { [OPENCODE_JSON]: existing }, dryRun: true });
    const r = wireHarness("opencode", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const doc = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(doc.provider.opencodego.apiKey).toBe("sk-secret"); // preserved
    expect(doc.mcp.context7.command).toEqual(["npx", "-y", "context7"]); // preserved
    expect(doc.mcp.gbrain.environment.GBRAIN_SKILLS_DIR).toBe(WB_SKILLS);
    expect(doc.mcp.gbrain.environment.GBRAIN_SURFACE).toBe("starter");
  });

  test("idempotent opencode re-run → already-wired", () => {
    const existing = JSON.stringify({
      mcp: {
        gbrain: {
          type: "local",
          command: ["/usr/local/bin/gbrain", "serve"],
          enabled: true,
          environment: { GBRAIN_SKILLS_DIR: WB_SKILLS, GBRAIN_SURFACE: "starter" },
        },
      },
    });
    const { deps, writes } = makeCtx({ files: { [OPENCODE_JSON]: existing }, dryRun: true });
    const r = wireHarness("opencode", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("already-wired");
    expect(writes.length).toBe(0);
  });

  test("skills-dir-only opencode config → rewires, adds surface, preserves trailing command args", () => {
    const existing = JSON.stringify({
      mcp: {
        gbrain: {
          type: "local",
          command: ["/usr/local/bin/gbrain", "serve", "--verbose"],
          enabled: true,
          environment: { GBRAIN_SKILLS_DIR: WB_SKILLS },
        },
      },
    });
    const { deps } = makeCtx({ files: { [OPENCODE_JSON]: existing }, dryRun: true });
    const r = wireHarness("opencode", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    const doc = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(doc.mcp.gbrain.command).toEqual(["/usr/local/bin/gbrain", "serve", "--verbose"]);
    expect(doc.mcp.gbrain.environment.GBRAIN_SURFACE).toBe("starter");
  });

  test("no gbrain binary → no-gbrain-bin", () => {
    const { deps } = makeCtx({ gbrainBin: null });
    const r = wireHarness("opencode", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("no-gbrain-bin");
  });
});

describe("harness wire — pi (MCP-list, ~/.pi/agent/mcp.json)", () => {
  const PI_MCP = join(HOME, ".pi", "agent", "mcp.json");
  const PI_EXT = join(HOME, ".pi", "agent", "extensions", "jspace", "index.ts");

  test("dry-run writes claude-shaped gbrain server", () => {
    const { deps, writes } = makeCtx({ dryRun: true });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(planPaths(r.plans)).toEqual([PI_MCP]);
    expect(writes.length).toBe(0);
    const doc = JSON.parse(r.plans[0].content) as Record<string, any>;
    expect(doc.mcpServers.gbrain.command).toBe("/usr/local/bin/gbrain");
    expect(doc.mcpServers.gbrain.args).toEqual(["serve"]);
    expect(doc.mcpServers.gbrain.env.GBRAIN_SKILLS_DIR).toBe(WB_SKILLS);
    expect(doc.mcpServers.gbrain.env.GBRAIN_SURFACE).toBe("starter");
  });

  test("dry-run also plans the Pi session-start extension", () => {
    const { deps, writes } = makeCtx({ dryRun: true });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionStart?.status).toBe("wired");
    expect(r.sessionStart?.plans).toHaveLength(1);
    expect(r.sessionStart?.plans[0].path).toBe(PI_EXT);
    expect(r.sessionStart?.plans[0].content).toContain("jspace context session-start");
    expect(writes.length).toBe(0);
  });

  test("real wire writes MCP + Pi session-start extension", () => {
    const { deps, writes, backups } = makeCtx({ files: { [PI_MCP]: "{}" } });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(writes.map((w) => w.path).sort()).toEqual([PI_EXT, PI_MCP].sort());
    expect(r.sessionStart?.status).toBe("wired");
    expect(backups).toEqual([PI_MCP]); // missing extension has no backup
  });

  test("pi session-start extension already wired → already-wired, no extra write", () => {
    const existing = "// jspace context session-start\nconst x = 1;\n";
    const { deps, writes } = makeCtx({
      files: { [PI_EXT]: existing, [PI_MCP]: "{}" },
      dryRun: true,
    });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionStart?.status).toBe("already-wired");
    expect(r.sessionStart?.plans).toEqual([]);
    expect(writes.length).toBe(0);
  });

  test("pi session-start: existing extension + backup failure ⇒ extension untouched, outcome backup-failed", () => {
    const existingExt = "// prior user extension\nconst y = 2;\n";
    const ctx = makeCtx({ files: { [PI_MCP]: "{}", [PI_EXT]: existingExt } });
    ctx.deps.backup = (p) =>
      p === PI_EXT ? { ok: false, reason: "EACCES: backup denied" } : { ok: true, path: `${p}.jspace-bak` };
    const r = wireHarness("pi", ctx.deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("backup-failed");
      expect(r.reason).toContain("EACCES");
    }
    // The extension must never be clobbered when its backup fails.
    expect(ctx.files.get(PI_EXT)).toBe(existingExt);
    expect(ctx.writes.some((w) => w.path === PI_EXT)).toBe(false);
  });

  test("pi session-start dry-run: plans the extension, no backup, no write", () => {
    const { deps, writes, backups } = makeCtx({ files: { [PI_MCP]: "{}" }, dryRun: true });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionStart?.status).toBe("wired");
    expect(r.sessionStart?.plans[0].path).toBe(PI_EXT);
    expect(writes.length).toBe(0);
    expect(backups.length).toBe(0);
  });

  test("idempotent pi re-run → already-wired", () => {
    const existing = JSON.stringify({
      mcpServers: { gbrain: { command: "/usr/local/bin/gbrain", args: ["serve"], env: { GBRAIN_SKILLS_DIR: WB_SKILLS, GBRAIN_SURFACE: "starter" } } },
    });
    const { deps, writes } = makeCtx({ files: { [PI_MCP]: existing }, dryRun: true });
    const r = wireHarness("pi", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("already-wired");
    expect(writes.length).toBe(0);
  });
});

describe("harness wire — claude (reuses application/gbrain/wiring.ts)", () => {
  const CLAUDE_JSON = join(HOME, ".claude.json");

  test("dry-run: existing gbrain server without env → wired plan", () => {
    const existing = JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", args: ["serve"] } } });
    const { deps, writes } = makeCtx({ files: { [CLAUDE_JSON]: existing }, dryRun: true });
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    expect(writes.length).toBe(0); // dry-run
    // wireSkillsDir returns plans:[] today; the CLI surfaces the skillsDir in its message
    expect(r.skillsDir).toBe(WB_SKILLS);
  });

  test("already-wired claude → already-wired, no write", () => {
    const existing = JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", args: ["serve"], env: { GBRAIN_SKILLS_DIR: WB_SKILLS, GBRAIN_SURFACE: "starter" } } } });
    const { deps, writes } = makeCtx({ files: { [CLAUDE_JSON]: existing }, dryRun: true });
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("already-wired");
    expect(writes.length).toBe(0);
  });

  test("skills-dir-only claude config → rewires and adds surface", () => {
    const existing = JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", args: ["serve"], env: { GBRAIN_SKILLS_DIR: WB_SKILLS } } } });
    const { deps, writes } = makeCtx({ files: { [CLAUDE_JSON]: existing }, dryRun: true });
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    expect(writes.length).toBe(0); // dry-run
  });

  test("no gbrain server in ~/.claude.json → missing-config (never creates)", () => {
    const existing = JSON.stringify({ mcpServers: { other: {} } });
    const { deps } = makeCtx({ files: { [CLAUDE_JSON]: existing }, dryRun: true });
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("missing-config");
  });

  test("backup failure → backup-failed outcome, no write, bytes unchanged (legacy writer path)", () => {
    const existing = JSON.stringify({ mcpServers: { gbrain: { command: "gbrain", args: ["serve"] } } });
    const ctx = makeCtx({ files: { [CLAUDE_JSON]: existing } });
    ctx.deps.backup = () => ({ ok: false, reason: "EACCES: backup denied" });
    const r = wireHarness("claude", ctx.deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("backup-failed");
      expect(r.reason).toContain(CLAUDE_JSON);
      expect(r.reason).toContain("EACCES");
    }
    expect(ctx.writes).toHaveLength(0);
    expect(ctx.files.get(CLAUDE_JSON)).toBe(existing);
  });

  test("missing ~/.claude.json → missing-config", () => {
    const { deps } = makeCtx();
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("missing-config");
  });
});

describe("harness wire — grok (reuses application/gbrain/grok-wiring.ts)", () => {
  const GROK_TOML = join(HOME, ".grok", "config.toml");

  test("dry-run: existing [mcp_servers.gbrain] without env → wired", () => {
    const toml = "[mcp_servers.gbrain]\ncommand = \"gbrain\"\nargs = [\"serve\"]\n";
    const { deps, writes } = makeCtx({ files: { [GROK_TOML]: toml }, dryRun: true });
    const r = wireHarness("grok", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
    expect(writes.length).toBe(0);
  });

  test("already-wired grok → already-wired", () => {
    // TOML basic strings escape backslashes; on Windows a raw path would be an
    // invalid escape, so the fixture must use the same JSON encoding the writer does.
    const toml = `[mcp_servers.gbrain]\ncommand = "gbrain"\nenv = { GBRAIN_SKILLS_DIR = ${JSON.stringify(WB_SKILLS)}, GBRAIN_SURFACE = "starter" }\n`;
    const { deps, writes } = makeCtx({ files: { [GROK_TOML]: toml }, dryRun: true });
    const r = wireHarness("grok", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("already-wired");
    expect(writes.length).toBe(0);
  });

  test("skills-dir-only grok config → rewires and adds surface", () => {
    const toml = `[mcp_servers.gbrain]\ncommand = "gbrain"\nenv = { GBRAIN_SKILLS_DIR = ${JSON.stringify(WB_SKILLS)} }\n`;
    const { deps } = makeCtx({ files: { [GROK_TOML]: toml }, dryRun: true });
    const r = wireHarness("grok", deps, ROOT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe("wired");
  });

  test("multiline grok env → invalid-config with manual fix (not false already-wired)", () => {
    const toml = "[mcp_servers.gbrain]\nenv = {\n  OTHER = \"keep\"\n}\n";
    const { deps } = makeCtx({ files: { [GROK_TOML]: toml }, dryRun: true });
    const r = wireHarness("grok", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("invalid-config");
      expect(r.reason).toContain("GBRAIN_SURFACE");
    }
  });

  test("backup failure → backup-failed outcome, no write, bytes unchanged (legacy writer path)", () => {
    const toml = "[mcp_servers.gbrain]\ncommand = \"gbrain\"\nargs = [\"serve\"]\n";
    const ctx = makeCtx({ files: { [GROK_TOML]: toml } });
    ctx.deps.backup = () => ({ ok: false, reason: "EACCES: backup denied" });
    const r = wireHarness("grok", ctx.deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe("backup-failed");
      expect(r.reason).toContain(GROK_TOML);
      expect(r.reason).toContain("EACCES");
    }
    expect(ctx.writes).toHaveLength(0);
    expect(ctx.files.get(GROK_TOML)).toBe(toml);
  });

  test("missing grok config → missing-config", () => {
    const { deps } = makeCtx();
    const r = wireHarness("grok", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("missing-config");
  });
});

// The resolver red line (legacy-removal audit A7): never guess an install
// directory. A guessed `~/.bun/bin/gbrain` would be written into the harness's
// machine config and only fail later, at MCP spawn time.
describe("defaultGbrainBin", () => {
  const usable = () => true;
  const unusable = () => false;

  test("$GBRAIN_BIN wins when it is an executable file", () => {
    expect(defaultGbrainBin("/opt/gbrain", () => "/usr/local/bin/gbrain", usable)).toBe("/opt/gbrain");
  });

  test("a broken $GBRAIN_BIN fails instead of falling back to PATH", () => {
    // An explicit override that cannot run must be surfaced, not silently
    // replaced by another binary the user did not choose.
    expect(defaultGbrainBin("/opt/not-executable", () => "/usr/local/bin/gbrain", unusable)).toBeNull();
  });

  test("PATH result is used when $GBRAIN_BIN is unset", () => {
    expect(defaultGbrainBin(undefined, () => "/usr/local/bin/gbrain", usable)).toBe("/usr/local/bin/gbrain");
    expect(defaultGbrainBin("   ", () => "/usr/local/bin/gbrain", usable)).toBe("/usr/local/bin/gbrain");
  });

  test("PATH miss returns null — the ~/.bun/bin/gbrain guess is gone", () => {
    // binOnPath returns the bare name when `which`/`where` found nothing.
    expect(defaultGbrainBin(undefined, () => "gbrain", usable)).toBeNull();
    expect(defaultGbrainBin(undefined, () => "/stale/gbrain", unusable)).toBeNull();
  });

  test("claude invalid JSON returns invalid-config rather than missing-config", () => {
    const { deps } = makeCtx({ files: { [join(HOME, ".claude.json")]: "{ broken json" } });
    const r = wireHarness("claude", deps, ROOT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("invalid-config");
  });
});
