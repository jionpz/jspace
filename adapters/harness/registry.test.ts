// adapters/harness/registry.test.ts — capabilities registry contract (single
// source of truth). Decodes the embedded generated module, asserts every
// capability is structurally valid, and pins the derived projection/cron sets.
// Run: bun test adapters/harness/registry.test.ts
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  cronHarnessNamesFrom,
  cronHarnessNames,
  getCapability,
  harnessNames,
  loadCapabilities,
  resolveCapabilities,
  wireHarnessNamesFrom,
  workbenchProjectionDirs,
} from "./registry.ts";
import { getAdapter } from "./index.ts";
import { createAdapter } from "./generic.ts";
import type { HarnessCapabilitiesFile } from "./types.ts";

test("capabilities file has the full support set (5 session + codex compat)", () => {
  const caps = loadCapabilities();
  expect(harnessNames().sort()).toEqual(["claude", "codex", "cursor", "opencode", "pi"]);
  expect(caps.schema_version).toBe(1);
  expect(caps.shared_workbench_projection).toContain(".agents/skills");
  expect(caps.global_governance.source).toBe("~/.agents/AGENTS.md");
  expect(caps.global_governance.required_headings).toEqual(["安全与隐私红线", "决策原则", "维护约定"]);
  expect(caps.gbrain.mcp_surface).toBe("starter");
});

test("registry rejects a missing or invalid gbrain surface", () => {
  const missing = structuredClone(loadCapabilities()) as unknown as Record<string, unknown>;
  delete missing.gbrain;
  expect(() => resolveCapabilities(missing as unknown as HarnessCapabilitiesFile)).toThrow(/missing gbrain declaration/);

  const invalid = structuredClone(loadCapabilities());
  (invalid.gbrain as { mcp_surface: string }).mcp_surface = "everything";
  expect(() => resolveCapabilities(invalid)).toThrow(/gbrain.mcp_surface must be one of/);
});

test("registry rejects invalid global_context kinds and missing file paths", () => {
  const invalidKind = structuredClone(loadCapabilities());
  (invalidKind.harnesses.claude as { global_context?: unknown }).global_context = { kind: "mystery", path: "~/.claude/CLAUDE.md" };
  expect(() => resolveCapabilities(invalidKind)).toThrow(/unknown global_context.kind/);

  const missingPath = structuredClone(loadCapabilities());
  (missingPath.harnesses.claude as { global_context?: unknown }).global_context = { kind: "symlink" };
  expect(() => resolveCapabilities(missingPath)).toThrow(/requires a non-empty path/);
});

test("every capability is structurally valid", () => {
  const caps = loadCapabilities();
  for (const [key, cap] of Object.entries(caps.harnesses)) {
    // resolved capability carries name = key
    expect(getCapability(key).name).toBe(key);
    // headless-only harnesses never declare a cron enum value (cursor)
    if (cap.headless === null) expect(cap.cron_harness_enum_value).toBeNull();
    else expect(cap.headless.length).toBeGreaterThan(0);
    // lifecycle is fully graded
    expect(cap.lifecycle.session_start).toMatch(/^(automated|best_effort|manual|unsupported)$/);
    expect(cap.lifecycle.session_end).toMatch(/^(automated|best_effort|manual|unsupported)$/);
    expect(cap.lifecycle.fallback).toMatch(/^(automated|best_effort|manual|unsupported)$/);
    expect(cap.lifecycle.crash_recovery).toMatch(/^(automated|best_effort|manual|unsupported)$/);
    // sessions carry a channel source
    for (const s of cap.sessions) expect(["hook", "plugin", "extension"]).toContain(s.source);
  }
});

test("cron harness set excludes cursor (no headless) and matches the contract enum", () => {
  expect(cronHarnessNames().sort()).toEqual(["claude", "codex", "opencode", "pi"]);
  expect(cronHarnessNames()).not.toContain("cursor");
  expect(cronHarnessNames()).not.toContain("grok");
});

test("fixture capabilities drive wire/cron sets without code edits", () => {
  const caps = structuredClone(loadCapabilities());
  caps.harnesses["fixture-wire"] = {
    ...caps.harnesses.claude,
    mcp_config: { path: "~/.fixture-wire.json", format: "json", server_key: "mcpServers.gbrain", writer: "merge-json-server" },
    cron_harness_enum_value: null,
  };
  caps.harnesses["fixture-cron"] = {
    ...caps.harnesses.claude,
    mcp_config: null,
    cron_harness_enum_value: "fixture-cron",
  };

  expect(wireHarnessNamesFrom(caps)).toContain("fixture-wire");
  expect(wireHarnessNamesFrom(caps)).not.toContain("fixture-cron");
  expect(cronHarnessNamesFrom(caps)).toContain("fixture-cron");
  expect(cronHarnessNamesFrom(caps)).not.toContain("fixture-wire");
  // The doc set is the full capability key set — every harness is a formal,
  // documented entry (no compatibility-only exemption).
  expect(harnessNames()).toEqual(["claude", "opencode", "cursor", "pi", "codex"]);
});

test("workbench projection dirs union per-harness + shared, no duplicates", () => {
  const dirs = workbenchProjectionDirs();
  expect(dirs).toContain(".claude/skills");
  expect(dirs).toContain(".agents/skills");
  expect(dirs).toContain(".opencode/skills"); // P3 projection already declared
  expect(dirs).not.toContain(".grok/skills"); // Grok Build retired
  expect(new Set(dirs).size).toBe(dirs.length);
});

test("unknown harness fails loudly through the adapter registry", () => {
  expect(() => getCapability("definitely-not-a-harness")).toThrow(/unsupported harness/);
  expect(() => getAdapter("definitely-not-a-harness")).toThrow(/unsupported harness/);
});

test("every adapter resolves and owns the declared capability", () => {
  for (const name of harnessNames()) {
    const adapter = getAdapter(name);
    expect(adapter.name).toBe(name);
    expect(adapter.capability.name).toBe(name);
  }
});

test("headless-capable harnesses assemble argv through their adapter", () => {
  // spot-check one capability-driven shape end-to-end (registry -> adapter -> argv)
  expect(getAdapter("claude").headlessArgv("x", "darwin", "/bin/claude")).toEqual([
    "/bin/claude",
    "-p",
    "x",
    "--output-format",
    "text",
    "--allowedTools",
    "Bash,Read,Write,Edit,mcp__gbrain__*",
  ]);
});

test("a fixture capability generates an adapter without a harness-specific file", () => {
  const cap = {
    ...getCapability("claude"),
    name: "fixture-headless",
    headless: ["fixture", "--headless"],
    argv_flags: { permission: "--tools", tools_value: "Read", output: "--format", output_value: "json" },
    session_start: { path: ".fixture/hooks.json", format: "json" as const, key: "hooks.start" },
  };
  const adapter = createAdapter(cap);
  expect(adapter.headlessArgv("do it", "darwin", "/bin/fixture", "Write")).toEqual([
    "/bin/fixture",
    "--headless",
    "do it",
    "--format",
    "json",
    "--tools",
    "Write",
  ]);
  expect(adapter.hookFilePath?.("/wb")).toBe(join("/wb", ".fixture/hooks.json"));
});

test("cursor adapter fails on headless argv (IDE-only) but exposes a hook path", () => {
  const cursor = getAdapter("cursor");
  expect(() => cursor.headlessArgv("x", "darwin", "/bin/x")).toThrow(/no headless CLI/);
  expect(cursor.hookFilePath?.("/wb")).toBe(join("/wb", ".cursor/hooks.json"));
});

test("pi capability declares the honest adapter boundary", () => {
  const cap = getCapability("pi");
  // third-party MCP channel, not native
  expect(cap.mcp).toEqual({ via: "pi_mcp_adapter" });
  // extension-channel session events (need pi-mcp-adapter), not native hooks
  expect(cap.sessions.map((s) => s.name)).toEqual(["session_start", "before_agent_start"]);
  expect(cap.sessions.every((s) => s.source === "extension")).toBe(true);
  // no Claude-style hooks, no native memory
  expect(cap.hook_format).toBe("none");
  expect(cap.native_memory).toBe("none");
  // user-level skill location (wired by skills install, never init/upgrade)
  expect(cap.user_install).toEqual(["~/.agents/skills"]);
  expect(cap.headless).toEqual(["pi", "-p"]);
});

test("pi adapter headless argv is pi -p <prompt>", () => {
  expect(getAdapter("pi").headlessArgv("整理 inbox", "darwin", "/bin/pi")).toEqual(["/bin/pi", "-p", "整理 inbox"]);
});
