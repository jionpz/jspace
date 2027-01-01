// application/diagnostics/checks/jstack.ts — optional JStack v7 runtime health & workbench guard.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";
import type { JstackDeps } from "../deps.ts";

const PERSONAL_HERE_PATHS: ReadonlyArray<{ readonly harness: string; readonly rel: string }> = [
  { harness: "agents", rel: ".agents/jstack/route/here.md" },
  { harness: "claude-code", rel: ".claude/plugins/.jstack-marketplace/jstack/skills/route/here.md" },
  { harness: "codex", rel: ".codex/plugins/.jstack-marketplace/jstack/skills/route/here.md" },
  { harness: "opencode", rel: ".config/opencode/skills/route/here.md" },
  { harness: "pi", rel: ".pi/agent/jstack/jstack/skills/route/here.md" },
  { harness: "cursor", rel: ".cursor/plugins/local/jstack/skills/route/here.md" },
  { harness: "omp", rel: ".omp/plugins/.jstack-marketplace/jstack/skills/route/here.md" },
];

function inspectHereMd(absPath: string): { present: boolean; missing: string[] } {
  if (!existsSync(absPath)) return { present: false, missing: [] };
  const found = new Map<string, string>();
  try {
    const content = readFileSync(absPath, "utf-8");
    for (const rawLine of content.split(/\r?\n/)) {
      const m = /`<(pstack|matt)>`\s*[：:]\s*(.+)$/.exec(rawLine.trim());
      if (m?.[1] && m[2]) found.set(m[1], m[2].trim());
    }
  } catch {
    return { present: true, missing: ["pstack", "matt"] };
  }
  const missing: string[] = [];
  for (const key of ["pstack", "matt"] as const) {
    const target = found.get(key);
    if (!target || !existsSync(target)) missing.push(key);
  }
  return { present: true, missing };
}

export function checkJstack(root: string, deps: JstackDeps): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [];

  if (existsSync(join(root, ".claude", "jstack.lock.json"))) {
    diags.push({
      severity: "warning",
      code: "jstack.project_in_workbench",
      path: ".claude/jstack.lock.json",
      message: `project-level JStack (.claude/jstack.lock.json) detected inside workbench root; run './jstack uninstall --project ${root}' (only install --project in standalone Git code repositories)`,
    });
  }

  if (deps.jstackHome === undefined) return diags;

  const home = deps.jstackHome();
  const presentHarnesses = new Set<string>();
  const healthyHarnesses: string[] = [];

  for (const entry of PERSONAL_HERE_PATHS) {
    const inspected = inspectHereMd(join(home, entry.rel));
    if (!inspected.present) continue;
    presentHarnesses.add(entry.harness);
    if (inspected.missing.length > 0) {
      diags.push({
        severity: "warning",
        code: "jstack.here_broken",
        path: entry.rel,
        message: `JStack route index ~/${entry.rel} points to missing upstream directory (${inspected.missing.join(", ")}); run './jstack update' or './jstack doctor' in your JStack clone`,
      });
    } else {
      healthyHarnesses.push(entry.harness);
    }
  }

  const userRoot = deps.userSkillsRoot?.() ?? join(home, ".agents", "skills");
  if (existsSync(userRoot)) {
    const owned = new Set([...deps.officialSkillNames(), ...(deps.globalSkillNames?.() ?? [])]);
    const broken: string[] = [];
    try {
      for (const name of readdirSync(userRoot).sort()) {
        if (name.startsWith(".") || owned.has(name)) continue;
        const abs = join(userRoot, name);
        try {
          if (lstatSync(abs).isSymbolicLink()) realpathSync(abs);
        } catch {
          try {
            lstatSync(abs);
            broken.push(name);
          } catch {
            // entry removed concurrently
          }
        }
      }
    } catch {
      // unreadable user skills directory; skip silently
    }
    if (broken.length > 0) {
      diags.push({
        severity: "warning",
        code: "jstack.agents_link_broken",
        path: "skills",
        message: `broken external/JStack skill link(s) at ${userRoot}: ${broken.join(", ")}; run './jstack update' or prune stale links`,
      });
    }
  }

  const hasCodexReceipt = existsSync(join(home, ".codex", "plugins", ".jstack-receipts", "jstack.json"));
  if (presentHarnesses.has("agents") && (presentHarnesses.has("codex") || hasCodexReceipt)) {
    diags.push({
      severity: "warning",
      code: "jstack.codex_agents_overlap",
      path: "jstack",
      message: "personal JStack is installed on both 'codex' and 'agents' (~/.agents/skills); Codex loads duplicate skills — run './jstack uninstall --harness codex'",
    });
  }

  if (presentHarnesses.has("claude-code") && presentHarnesses.has("cursor")) {
    diags.push({
      severity: "info",
      code: "jstack.claude_cursor_overlap",
      path: "jstack",
      message: "personal JStack is installed on both 'claude-code' and 'cursor'; Cursor with thirdPartyExtensibility also reads ~/.claude plugins",
    });
  }

  if (healthyHarnesses.length > 0) {
    diags.push({
      severity: "info",
      code: "jstack.personal_ready",
      path: "jstack",
      message: `personal JStack runtime index ready (${healthyHarnesses.join(", ")})`,
    });
  }

  return diags;
}
