// cli/commands/init.ts — one-step `jspace init` orchestration:
// workbench template + optional `--filehub` init/register + `--integration` +
// machine-global skill sync + best-effort local harness detection & wiring.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CmdContext, CmdResult, CommandSpec } from "../../application/commands/command.ts";
import { enableJstack, preflightInitJstack } from "../../application/integrations/jstack.ts";
import { filehubInit } from "../../application/registry/filehub.ts";
import { installSkills, type InstallDeps } from "../../application/skills/install.ts";
import { wireHarness, defaultGbrainBin, type HarnessWireDeps } from "../../application/harness/wire.ts";
import { initWorkbench } from "../../application/workspace/init.ts";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { isExecutableFile, resolveHarnessBin } from "../../adapters/harness/bin.ts";
import { getCapability, wireHarnessNames } from "../../adapters/harness/registry.ts";
import { CONFIG_DIR, MARKER_FILE } from "../../core/contracts/files.ts";
import { fail } from "../../core/shared/errors.ts";
import { devRoot, expandTilde, filehubReadme, isCompiled, materializeTree } from "../embed.ts";
import { BUNDLE_MANIFEST } from "../manifest.generated.ts";
import { resolvePath } from "../paths.ts";
import { SKILLS_MANIFEST } from "../skills.generated.ts";
import { backupConfig, writeConfigAtomic } from "./harness.ts";
import { b, optS } from "./helpers.ts";
import { bundledJstackBridge } from "./integration.ts";
import { embeddedSkillAssets, userSkillsRoot } from "./skills.ts";

export interface DetectHarnessDeps {
  homedir: () => string;
  exists: (p: string) => boolean;
  binInstalled: (cmd: string) => boolean;
}

export interface OneStepInitDeps {
  initWorkbench: typeof initWorkbench;
  filehubInit: typeof filehubInit;
  enableJstack: typeof enableJstack;
  preflightInitJstack: typeof preflightInitJstack;
  installGlobalSkills: (names: string[]) => string[];
  detectHarnesses: () => string[];
  wireOneHarness: (harness: string, wbRoot: string) => { ok: boolean; line: string };
  resolvePath: (p: string) => string;
  expandTilde: (p: string) => string;
  isCompiled: () => boolean;
  devRoot: () => string;
  materialize: typeof materializeTree;
  filehubReadme: typeof filehubReadme;
  manifest: typeof BUNDLE_MANIFEST;
  globalSkillNames: () => string[];
  bundledBridge: () => string;
}

function defaultBinInstalled(cmd: string): boolean {
  const resolved = resolveHarnessBin(cmd, process.platform);
  return resolved !== cmd && isExecutableFile(resolved, process.platform);
}

/** Detect installed session harnesses from PATH headless binaries or declared
 *  machine config roots without touching or mutating anything. */
export function detectInstalledHarnesses(
  deps: DetectHarnessDeps = {
    homedir,
    exists: existsSync,
    binInstalled: defaultBinInstalled,
  },
): string[] {
  const home = deps.homedir();
  const detected: string[] = [];
  for (const name of wireHarnessNames()) {
    const cap = getCapability(name);
    const bin = cap.headless?.[0];
    const hasBin = typeof bin === "string" && deps.binInstalled(bin);
    const cfgPath = cap.mcp_config?.path;
    const expandedCfg = cfgPath
      ? cfgPath.startsWith("~/") || cfgPath.startsWith("~\\")
        ? join(home, cfgPath.slice(2))
        : cfgPath
      : null;
    const hasCfg = expandedCfg !== null && deps.exists(expandedCfg);
    const hasAppDir = name === "cursor" && deps.exists(join(home, ".cursor"));
    const hasOpencodeDir = name === "opencode" && deps.exists(join(home, ".config", "opencode"));
    const hasPiDir = name === "pi" && deps.exists(join(home, ".pi", "agent"));
    if (hasBin || hasCfg || hasAppDir || hasOpencodeDir || hasPiDir) {
      detected.push(name);
    }
  }
  return detected;
}

function defaultInstallGlobalSkills(names: string[]): string[] {
  if (names.length === 0) return [];
  const root = userSkillsRoot();
  const deps: InstallDeps = {
    ...embeddedSkillAssets(),
    userSkillsRoot: () => root,
    writeFile: (abs, content) => writeBytesAtomic(abs, content),
    exists: existsSync,
    readFile: (p) => {
      try {
        return readFileSync(p, "utf-8");
      } catch {
        return null;
      }
    },
    dryRun: false,
  };
  const r = installSkills(deps, names, { refresh: false });
  const createdCount = r.skills.reduce((sum, s) => sum + s.created.length, 0);
  if (createdCount === 0) {
    return [`jspace: ok: machine-global skills already present in ${root} (${names.join(", ")})`];
  }
  return [`jspace: ok: synced ${createdCount} machine-global skill file(s) to ${root} (${names.join(", ")})`];
}

function defaultWireDeps(): HarnessWireDeps {
  return {
    readFile: (p) => {
      try {
        return readFileSync(p, "utf-8");
      } catch {
        return null;
      }
    },
    writeFile: writeConfigAtomic,
    backup: backupConfig,
    homedir,
    resolveWorkbenchSkillsDir: (r) => join(r, ".jspace", "skills"),
    ensureResolverFile: (skillsDir) => {
      const p = join(skillsDir, "RESOLVER.md");
      if (existsSync(p)) return false;
      mkdirSync(skillsDir, { recursive: true });
      writeFileSync(p, "", "utf-8");
      return true;
    },
    resolveGbrainBin: () =>
      defaultGbrainBin(
        process.env.GBRAIN_BIN,
        (name) => resolveHarnessBin(name, process.platform),
        (p) => isExecutableFile(p, process.platform),
      ),
    dryRun: false,
  };
}

function defaultWireOneHarness(harness: string, wbRoot: string): { ok: boolean; line: string } {
  const r = wireHarness(harness, defaultWireDeps(), wbRoot);
  if (r.ok) {
    return {
      ok: true,
      line:
        r.status === "already-wired"
          ? `jspace: ok: ${harness} gbrain already wired → ${r.skillsDir}`
          : `jspace: ok: wired ${harness} gbrain → ${r.skillsDir}`,
    };
  }
  return {
    ok: false,
    line: `jspace: info: ${harness} detected, skipped auto-wire (${r.reason}); finish later with: jspace harness wire --harness ${harness} --dir ${wbRoot}`,
  };
}

function defaultDeps(): OneStepInitDeps {
  return {
    initWorkbench,
    filehubInit,
    enableJstack,
    preflightInitJstack,
    installGlobalSkills: defaultInstallGlobalSkills,
    detectHarnesses: () => detectInstalledHarnesses(),
    wireOneHarness: defaultWireOneHarness,
    resolvePath,
    expandTilde,
    isCompiled,
    devRoot,
    materialize: materializeTree,
    filehubReadme,
    manifest: BUNDLE_MANIFEST,
    globalSkillNames: () => SKILLS_MANIFEST.global.map((s) => s.name),
    bundledBridge: bundledJstackBridge,
  };
}

function validateDryRunTarget(target: string, force: boolean, filehubTarget: string | undefined): void {
  if (existsSync(target) && !statSync(target).isDirectory()) {
    fail(`target is not a directory: ${target}`);
  }
  if (existsSync(target) && readdirSync(target).length > 0 && !force) {
    fail(`target directory is not empty: ${target} (use --force to initialize anyway)`);
  }
  if (existsSync(join(target, MARKER_FILE))) {
    fail(`target is already a JSpace workbench: ${target} (use jspace workspace upgrade to update it)`);
  }
  const legacyRoot = [join(target, "hub.json"), join(target, ".jspace.json")].some((p) => existsSync(p));
  if (legacyRoot && !existsSync(join(target, CONFIG_DIR, "marker.json"))) {
    fail(`legacy layout files present at ${target} (root hub.json/.jspace.json); remove them and re-run init`);
  }
  if (filehubTarget !== undefined && existsSync(filehubTarget) && !statSync(filehubTarget).isDirectory()) {
    fail(`not a directory: ${filehubTarget}`);
  }
}

/** `jspace init` handler — exported for isolated behavior tests with injected deps. */
export function initHandler(
  ctx: CmdContext,
  args: Record<string, unknown>,
  deps: OneStepInitDeps = defaultDeps(),
): CmdResult {
  const integrations = (args.integration as string[] | undefined) ?? [];
  if (integrations.some((name) => name !== "jstack")) {
    fail(`unsupported integration: ${integrations.filter((name) => name !== "jstack").join(", ")} (supported: jstack)`);
  }
  const bridge = integrations.includes("jstack") ? deps.bundledBridge() : null;
  if (bridge !== null) deps.preflightInitJstack(ctx.root, bridge);

  const force = b(args.force);
  const dryRun = b(args.dryRun) || ctx.dryRun;
  const noWire = b(args.noWire);
  const filehubArg = optS(args.filehub);
  const target = deps.resolvePath(deps.expandTilde(ctx.root));
  const filehubTarget =
    filehubArg !== undefined ? deps.resolvePath(deps.expandTilde(filehubArg)) : undefined;

  if (dryRun) {
    validateDryRunTarget(target, force, filehubTarget);
    const lines = [`jspace: dry-run: would initialize workbench at ${target}`];
    if (filehubTarget !== undefined) {
      lines.push(`jspace: dry-run: would initialize & register filehub at ${filehubTarget}`);
    }
    if (bridge !== null) lines.push("jspace: dry-run: would enable integration jstack");
    if (!noWire) {
      const globalNames = deps.globalSkillNames();
      if (globalNames.length > 0) {
        lines.push(`jspace: dry-run: would sync global skills (${globalNames.join(", ")}) -> ~/.agents/skills/`);
      }
      const detected = deps.detectHarnesses();
      lines.push(
        detected.length > 0
          ? `jspace: dry-run: would auto-wire detected harness(es): ${detected.join(", ")}`
          : "jspace: dry-run: no installed harness detected for auto-wire",
      );
    }
    lines.push("jspace: dry-run: no files or machine configs were changed");
    return { lines };
  }

  const initialized = deps.initWorkbench(ctx.root, force, {
    resolvePath: deps.resolvePath,
    expandTilde: deps.expandTilde,
    isCompiled: deps.isCompiled,
    devRoot: deps.devRoot,
    materialize: deps.materialize,
    manifest: deps.manifest,
  });
  const lines = [...initialized.lines];
  const warnings: string[] = [];

  if (filehubArg !== undefined) {
    const fhResult = deps.filehubInit(
      filehubArg,
      true,
      undefined,
      {
        resolvePath: deps.resolvePath,
        expandTilde: deps.expandTilde,
        filehubReadme: deps.filehubReadme,
        devRoot: deps.devRoot,
        wbRoot: target,
      },
      false,
    );
    lines.push(...fhResult.lines);
  }

  if (bridge !== null) {
    const enabled = deps.enableJstack(target, bridge);
    lines.push(...enabled.lines);
  }

  if (!noWire) {
    try {
      lines.push(...deps.installGlobalSkills(deps.globalSkillNames()));
    } catch (e) {
      warnings.push(`global skill sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
    const detected = deps.detectHarnesses();
    if (detected.length === 0) {
      lines.push("jspace: info: no installed harness detected; wire later with: jspace harness wire --harness <name> --dir " + target);
    } else {
      for (const h of detected) {
        try {
          lines.push(deps.wireOneHarness(h, target).line);
        } catch (e) {
          warnings.push(`${h} auto-wire skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  return { lines, ...(warnings.length > 0 ? { warnings } : {}) };
}

export const initSpec: CommandSpec = {
  name: "init",
  summary: "initialize a new JSpace workbench (with optional filehub, global skills, and harness wiring)",
  features: { dir: true, dryRun: true },
  options: [
    { name: "--force", takesValue: false, help: "allow initialization into a non-empty directory" },
    { name: "--filehub", takesValue: true, metavar: "PATH", help: "initialize and register a filehub directory in the same step" },
    { name: "--no-wire", dest: "noWire", takesValue: false, help: "skip machine-global skill sync and local harness auto-wiring" },
    { name: "--integration", takesValue: true, repeatable: true, metavar: "NAME", help: "enable an optional integration at creation (currently: jstack)" },
  ],
  handler: (ctx, args) => initHandler(ctx, args),
};
