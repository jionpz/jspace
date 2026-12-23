// application/diagnostics/checks/skills.ts — skill materialization + projection health.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";
import { CONFIG_DIR } from "../../../core/contracts/files.ts";
import { isFile } from "../../fs.ts";
import { RETIRED_WORKBENCH_PROJECTION_DIRS } from "../../../adapters/harness/registry.ts";
import { effectiveSkillProjections, readMaterializedJournal } from "../../workspace/journal.ts";
import { isInternalDanglingSymlink } from "../../workspace/skill-maintenance.ts";
import type { SkillsDeps } from "../deps.ts";
import { activeHarnesses, BLOCK_END, diffDirs, editedSeedRepair, harnessFindingSeverity, RETIRED_SKILL_NAMES, SEED_HOOK_REPAIR } from "./shared.ts";

const present = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

export function checkSkills(root: string, deps: SkillsDeps): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [];
  const wbNames = deps.officialSkillNames(), official = new Set(wbNames), projDirs = effectiveSkillProjections(root);
  let journal: ReturnType<typeof readMaterializedJournal> | null = null;
  try { journal = readMaterializedJournal(root); } catch { /* damaged journal */ }
  const recorded = new Set(Object.keys(journal?.files ?? {}));

  const skillsDir = join(root, CONFIG_DIR, "skills");
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const name of readdirSync(skillsDir)) {
      if (official.has(name) || name.startsWith(".") || !statSync(join(skillsDir, name)).isDirectory()) continue;
      const rel = `${CONFIG_DIR}/skills/${name}`;
      if ([...recorded].some((r) => r === rel || r.startsWith(`${rel}/`))) continue;
      diags.push({ severity: "warning", code: "skills.orphan_dir", path: `skills.${name}`, message: `orphan skill dir: ${rel} (not in current bundle or journal)` });
    }
  }

  const active = activeHarnesses(root, deps);
  const claudeMd = join(root, "CLAUDE.md"), mdPresent = existsSync(claudeMd) && statSync(claudeMd).isFile();
  let mdImports = false;
  if (mdPresent) try { mdImports = /@(?:\.\/)?AGENTS\.md/.test(readFileSync(claudeMd, "utf-8")); } catch { /* skip */ }
  if (!mdImports) {
    diags.push({
      severity: harnessFindingSeverity("claude", active), code: "claude.pointer_missing", path: "CLAUDE.md",
      message: mdPresent ? `CLAUDE.md exists but no longer imports @AGENTS.md; ${editedSeedRepair("the @AGENTS.md import")}` : "CLAUDE.md missing or not a file; a missing seed is re-created by 'jspace workspace upgrade'",
    });
  }

  const settingsPath = join(root, ".claude", "settings.json");
  if (existsSync(settingsPath) && statSync(settingsPath).isFile()) {
    try {
      if (!readFileSync(settingsPath, "utf-8").includes("jspace context")) {
        diags.push({ severity: harnessFindingSeverity("claude", active), code: "hooks.not_wired", path: ".claude/settings.json", message: `.claude/settings.json lacks jspace context hooks; ${SEED_HOOK_REPAIR}` });
      }
    } catch { /* skip */ }
  }

  for (const proj of projDirs) {
    for (const name of wbNames) {
      const src = join(root, CONFIG_DIR, "skills", name), dst = join(root, proj, name);
      if (!existsSync(src)) continue;
      if (!existsSync(dst)) {
        const recordedLink = journal?.links?.[`${proj}/${name}`] !== undefined;
        const recordedFile = [...recorded].some((r) => r.startsWith(`${proj}/${name}/`));
        const dangling = present(dst);
        if (recordedLink || recordedFile || dangling) {
          diags.push({ severity: "warning", code: "skills.projection_drift", path: `${proj}.${name}`, message: `skill projection missing: ${proj}/${name}; run jspace workspace upgrade (or 'jspace workspace skills prune' if harness retired)` });
        }
        continue;
      }
      const diffs = diffDirs(src, dst);
      if (diffs.length) {
        diags.push({ severity: "warning", code: "skills.projection_drift", path: `${proj}.${name}`, message: `skill projection drift: ${proj}/${name} differs (${diffs.slice(0, 3).join(", ")})` });
      }
    }
  }

  const copies = Object.entries(journal?.links ?? {}).filter(([, l]) => l.mode === "copy").map(([r]) => r);
  if (copies.length) diags.push({ severity: "info", code: "skills.copy_fallback", path: "skills", message: `skill projection(s) copied instead of symlinked: ${copies.slice(0, 3).join(", ")}` });

  const userRoot = deps.userSkillsRoot?.(), globalNames = deps.globalSkillNames?.() ?? [];
  if (userRoot !== undefined) {
    const broken: string[] = [];
    for (const name of [...wbNames, ...globalNames]) {
      const p = join(userRoot, name);
      try { if (lstatSync(p).isSymbolicLink()) realpathSync(p); } catch { if (present(p)) broken.push(name); }
    }
    if (broken.length) diags.push({ severity: "warning", code: "skills.user_link_broken", path: "skills", message: `broken user-level skill link(s) at ${userRoot}: ${broken.join(", ")}` });

    if (deps.classifyUserSkill) {
      for (const name of wbNames) {
        const cls = deps.classifyUserSkill(root, name);
        if (cls === "absent" || cls === "link-dangling") continue;
        if (cls === "link-foreign") {
          diags.push({ severity: "warning", code: "skills.user_link_foreign", path: `skills.${name}`, message: `user skill ${join(userRoot, name)} points at another workbench; run jspace workspace upgrade` });
        } else {
          diags.push({
            severity: "warning", code: "skills.user_level_workbench", path: `skills.${name}`,
            message: cls === "user-owned"
              ? `workbench skill "${name}" at ${join(userRoot, name)} differs from official copy (left alone); delete manually if stale`
              : `workbench skill "${name}" materialized at user level (${join(userRoot, name)}, ${cls}); run jspace workspace upgrade to remove`,
          });
        }
      }
    }
    const retiredLeft: string[] = [];
    for (const name of RETIRED_SKILL_NAMES) {
      for (const rel of ["skills", ...projDirs]) {
        const entry = rel === "skills" ? join(root, CONFIG_DIR, "skills", name) : join(root, rel, name);
        if (present(entry)) retiredLeft.push(`${rel === "skills" ? `${CONFIG_DIR}/skills` : rel}/${name}`);
      }
      if (present(join(userRoot, name))) retiredLeft.push(`~/.agents/skills/${name}`);
    }
    if (retiredLeft.length) diags.push({ severity: "warning", code: "skills.retired_present", path: "skills", message: `retired official skill(s) still present: ${retiredLeft.join(", ")}; run jspace workspace upgrade` });
  }

  for (const retiredProj of RETIRED_WORKBENCH_PROJECTION_DIRS) {
    const abs = join(root, retiredProj);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      const entries = readdirSync(abs);
      if (entries.length > 0) {
        diags.push({
          severity: "warning",
          code: "skills.retired_projection",
          path: retiredProj,
          message: `retired harness skill projection present at ${retiredProj} (${entries.length} item(s)); run 'jspace workspace skills prune', 'jspace doctor --fix', or 'jspace workspace upgrade' to remove`,
        });
      }
    }
  }

  const rootSkills = join(root, "skills");
  if (existsSync(rootSkills) && statSync(rootSkills).isDirectory()) {
    const legacySet = new Set([...wbNames, ...RETIRED_SKILL_NAMES]);
    const globalSet = new Set(globalNames);
    for (const name of readdirSync(rootSkills).sort()) {
      if (name.startsWith(".")) continue;
      const entryAbs = join(rootSkills, name);
      let lst;
      try { lst = lstatSync(entryAbs); } catch { continue; }
      if (lst.isSymbolicLink()) {
        if (!existsSync(entryAbs)) {
          diags.push({
            severity: "warning",
            code: "skills.stale_projection",
            path: `skills.${name}`,
            message: `dangling skill symlink skills/${name}; run 'jspace workspace skills prune' or 'jspace doctor --fix'`,
          });
        }
        continue;
      }
      if (!lst.isDirectory()) continue;
      if (legacySet.has(name)) {
        diags.push({ severity: "warning", code: "skills.legacy_root_copy", path: `skills.${name}`, message: `legacy official skill copy in skills/${name}; official skills live in .jspace/skills/` });
      } else if (globalSet.has(name)) {
        diags.push({ severity: "warning", code: "skills.global_in_workbench", path: `skills.${name}`, message: `global skill copy in skills/${name}; machine-global skills live in ~/.agents/skills/` });
      } else {
        diags.push({
          severity: "warning",
          code: "skills.root_user_unmigrated",
          path: `skills.${name}`,
          message: `user skill directory skills/${name} should live at .agents/skills/${name} (with skills/${name} as compatibility symlink); run 'jspace workspace skills migrate' or 'jspace doctor --fix'`,
        });
      }
    }
  }

  for (const proj of projDirs) {
    const abs = join(root, proj);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith(".") || official.has(name)) continue;
      const entryAbs = join(abs, name);
      if (isInternalDanglingSymlink(entryAbs, root)) {
        diags.push({
          severity: "warning",
          code: "skills.stale_projection",
          path: `${proj}.${name}`,
          message: `dangling skill symlink ${proj}/${name}; run 'jspace workspace skills prune' or 'jspace doctor --fix'`,
        });
      }
    }
  }

  if (globalNames.length) {
    const hits: string[] = [];
    for (const name of globalNames) {
      if (present(join(root, CONFIG_DIR, "skills", name))) hits.push(`${CONFIG_DIR}/skills/${name}`);
      for (const proj of projDirs) if (present(join(root, proj, name))) hits.push(`${proj}/${name}`);
    }
    if (hits.length) diags.push({ severity: "warning", code: "skills.global_in_workbench", path: "skills", message: `global skill(s) materialized inside workbench: ${hits.join(", ")}; delete from workbench (run jspace workspace skills install for user level)` });
  }

  const wbStale = deps.bundleStaleSkills?.(root) ?? [];
  if (wbStale.length) diags.push({ severity: "info", code: "skills.bundle_stale", path: "skills", message: `workbench skill(s) differ from bundle: ${wbStale.join(", ")}; run jspace workspace upgrade` });
  const glStale = deps.globalStaleSkills?.() ?? [];
  if (glStale.length) diags.push({ severity: "info", code: "skills.global_stale", path: "skills", message: `global skill(s) differ from bundle: ${glStale.join(", ")}; run jspace workspace skills install --refresh` });
  for (const g of deps.globalSkills?.() ?? []) {
    if (!isFile(join(g.installPath, "SKILL.md"))) diags.push({ severity: "info", code: "skills.global_missing", path: `skills.${g.name}`, message: `global skill not installed: ${g.name} at ${g.installPath}; run jspace workspace skills install` });
  }

  const agentsPath = join(root, "AGENTS.md"), body = isFile(agentsPath) ? readFileSync(agentsPath, "utf-8") : null;
  const endIdx = body?.indexOf(BLOCK_END) ?? -1;
  if (body && endIdx !== -1) {
    const outside = body.slice(endIdx + BLOCK_END.length), hits: string[] = [];
    for (const m of ["JSPACE-BRAIN-OPS:BEGIN", "TRELLIS-BRAIN-OPS:BEGIN", "TRELLIS-SKILL-GOV:BEGIN"]) if (outside.includes(m)) hits.push(`generated block ${m}`);
    for (const r of RETIRED_SKILL_NAMES) if (outside.includes(r)) hits.push(`retired skill name ${r}`);
    if (hits.length) diags.push({ severity: "warning", code: "agentsmd.stale_outside_block", path: "AGENTS.md", message: `AGENTS.md carries stale residue outside JSPACE block (${hits.join(", ")})` });
  }
  return diags;
}
