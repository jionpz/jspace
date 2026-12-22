// application/harness/status.test.ts — per-harness runtime trust isolation tests.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { touchBriefing } from "../context/briefing.ts";
import { initWorkbench } from "../workspace/init.ts";
import { evaluateHarnessTrust } from "./status.ts";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-hstatus-"));
  initWorkbench(root, false, initDeps);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("runtime_verified is strictly per-harness: Claude firing does not mark OpenCode or Cursor verified", () => {
  const now = new Date();
  touchBriefing(root, now, { harness: "claude", event: "session-start", channel: "hook" });
  const rows = evaluateHarnessTrust(root, {
    homedir: () => root,
    readFile: (p) => {
      if (p.endsWith(".claude.json")) {
        return JSON.stringify({
          mcpServers: {
            gbrain: { command: "gbrain", env: { GBRAIN_SKILLS_DIR: join(root, ".jspace", "skills"), GBRAIN_SURFACE: "starter" } },
          },
        });
      }
      try {
        return require("node:fs").readFileSync(p, "utf-8") as string;
      } catch {
        return null;
      }
    },
    nowMs: () => now.getTime() + 1000,
  });

  const claude = rows.find((r) => r.name === "claude")!;
  const opencode = rows.find((r) => r.name === "opencode")!;
  const cursor = rows.find((r) => r.name === "cursor")!;
  const codex = rows.find((r) => r.name === "codex")!;
  const bot = rows.find((r) => r.name === "remote_bot")!;

  expect(claude.trust_state).toBe("runtime_verified");
  expect(claude.mcp_status).toBe("wired");
  expect(opencode.trust_state).toBe("config_written_unverified");
  expect(cursor.trust_state).toBe("config_written_unverified");
  expect(codex.trust_state).toBe("manual_handoff");
  expect(bot.surface).toBe("remote_bot");
  expect(bot.handoff_mode).toBe("explicit_brief");
});

test("invalid JSON hook config yields untrusted_or_stale instead of config_written_unverified", () => {
  mkdirSync(join(root, ".cursor"), { recursive: true });
  writeFileSync(join(root, ".cursor", "hooks.json"), "{ invalid json");
  const rows = evaluateHarnessTrust(root, { homedir: () => root });
  const cursor = rows.find((r) => r.name === "cursor")!;
  expect(cursor.hook_status).toBe("invalid_json");
  expect(cursor.trust_state).toBe("untrusted_or_stale");
});
