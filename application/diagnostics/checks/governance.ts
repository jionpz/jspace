// application/diagnostics/checks/governance.ts — read-only machine-global governance checks.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { binaryOnPath } from "../../../adapters/harness/bin.ts";
import { loadCapabilities } from "../../../adapters/harness/registry.ts";
import type { HarnessGlobalContext } from "../../../adapters/harness/types.ts";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";
import type { GovernanceDeps, HarnessCheckDeps } from "../deps.ts";
import { activeHarnesses, harnessFindingSeverity } from "./shared.ts";

type GovernanceCheckDeps = GovernanceDeps & Pick<HarnessCheckDeps, "harnessBinOnPath" | "platform" | "loadCrons">;
type FileGlobalContext = Extract<HarnessGlobalContext, { path: string }>;

const isFileCtx = (c: HarnessGlobalContext | undefined): c is FileGlobalContext =>
  c?.kind === "symlink" || c?.kind === "symlink-or-import";

const resolveHome = (p: string, home: string): string => {
  if (p === "~") return home;
  const tail = p.replace(/^~[\\/]/, "");
  return isAbsolute(tail) ? tail : join(home, tail);
};

const symlinkPointsAt = (entry: string, source: string): boolean => {
  try { return lstatSync(entry).isSymbolicLink() && realpathSync(entry) === realpathSync(source); } catch { return false; }
};

function verifyHarnessContext(name: string, ctx: FileGlobalContext, srcDecl: string, srcPath: string, home: string): string | null {
  let target = resolveHome(ctx.path, home), shadow = false;
  if (name === "codex" && ctx.kind === "symlink" && ctx.override_path) {
    const ov = resolveHome(ctx.override_path, home);
    try { if (readFileSync(ov, "utf-8").trim()) { target = ov; shadow = true; } } catch { /* skip */ }
  }
  const imports = (() => {
    try { const b = readFileSync(target, "utf-8"); return [`@${srcDecl}`, `@${srcPath}`, srcDecl, srcPath].some((n) => b.includes(n)); }
    catch { return false; }
  })();
  if (symlinkPointsAt(target, srcPath) || (ctx.kind !== "symlink" && imports)) return null;
  return `global governance is not wired for ${name}${shadow ? " (Codex AGENTS.override.md shadows AGENTS.md)" : ""}: ${target} does not point at ${srcDecl}; run harness-config to repair`;
}

export function checkGovernance(root: string, deps: GovernanceCheckDeps): RegistryDiagnostic[] {
  if (!deps.globalGovernanceHome) return [];
  const caps = loadCapabilities(), home = deps.globalGovernanceHome(), srcDecl = caps.global_governance.source, srcPath = resolveHome(srcDecl, home);
  let body: string;
  try { body = readFileSync(srcPath, "utf-8"); } catch { body = ""; }
  if (!body.trim()) {
    return [{ severity: "warning", code: "governance.source_missing", path: srcDecl, message: `global governance source missing or unreadable at ${srcDecl}; run harness-config` }];
  }
  const diags: RegistryDiagnostic[] = [];
  const heads = body.split(/\r?\n/).map((l) => /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(l)?.[1]?.replace(/\s+/g, " ").trim()).filter((h): h is string => !!h);
  const missing = caps.global_governance.required_headings.filter((t) => !heads.some((h) => h.includes(t)));
  if (missing.length) {
    diags.push({ severity: "warning", code: "governance.core_missing", path: srcDecl, message: `global governance missing topic(s): ${missing.join(", ")} (${srcPath}); run harness-config` });
  }
  const binOnPath = deps.harnessBinOnPath ?? ((n: string) => binaryOnPath(n, deps.platform ?? process.platform));
  const active = activeHarnesses(root, deps);
  for (const [name, cap] of Object.entries(caps.harnesses)) {
    if (!isFileCtx(cap.global_context) || !binOnPath(name)) continue;
    const msg = verifyHarnessContext(name, cap.global_context, srcDecl, srcPath, home);
    if (msg) diags.push({ severity: harnessFindingSeverity(name, active), code: "governance.harness_unwired", path: `harness.${name}`, message: msg });
  }
  return diags;
}
