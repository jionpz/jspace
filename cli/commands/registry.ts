// cli/commands/registry.ts — top-level CommandSpec tree.
import type { CommandSpec } from "../../application/commands/command.ts";
import { doctorCommandRun } from "../../application/diagnostics/doctor.ts";
import { skillProjections } from "../../application/workspace/manifest.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { SKILLS_MANIFEST } from "../skills.generated.ts";
import { b, cronDeps } from "./helpers.ts";
import { initSpec } from "./init.ts";
import { statusSpec } from "./status.ts";
import { briefSpec } from "./brief.ts";
import { addSpec } from "./add.ts";
import { rememberSpec } from "./remember.ts";
import { memoryReviewSpec } from "./memory-review.ts";
import { projectSpec } from "./project.ts";
import { cronSpec } from "./cron.ts";
import { secretSpec } from "./secret.ts";
import { updateSpec, workspaceSpec } from "./workspace.ts";
import { contextSpec } from "./context.ts";
import { installHandler } from "./skills.ts";

const doctorSpec: CommandSpec = {
  name: "doctor",
  summary: "validate workbench health, optionally run --deep audit or --fix mechanical drift",
  features: { dir: true, json: true, dryRun: true },
  options: [
    { name: "--verbose", dest: "verbose", takesValue: false, help: "also print info-level diagnostics (human mode)" },
    { name: "--deep", dest: "deep", takesValue: false, help: "run cross-store filehub + memory audit" },
    { name: "--fix", dest: "fix", takesValue: false, help: "repair safe mechanical drift (nav blocks, skill links, root skills migration, retired projections, global skills, retryable pending)" },
  ],
  handler: (ctx, args) =>
    doctorCommandRun(
      ctx.root,
      cronDeps,
      {
        verbose: b(args.verbose),
        deep: b(args.deep),
        fix: b(args.fix),
        dryRun: b(args.dryRun),
      },
      {
        gbrain: () => realGbrain(),
        fix: {
          gbrain: () => realGbrain(),
          skillNames: () => SKILLS_MANIFEST.workbench.map((s) => s.name),
          globalSkillNames: () => SKILLS_MANIFEST.global.map((s) => s.name),
          projectionDirs: () => skillProjections(),
          syncGlobalSkills: (dryRun) =>
            installHandler({ root: ctx.root, json: false, dryRun, dir: ctx.dir, cwd: ctx.cwd }, { refresh: false }),
        },
      },
    ),
};

function retiredTopCommand(name: string, replacement: string): CommandSpec {
  return {
    name,
    summary: `retired (use ${replacement})`,
    hidden: true,
    features: { dir: true, json: true },
    positionals: [{ name: "args", rest: true, help: "legacy arguments" }],
    handler: () => ({
      exitCode: 1,
      lines: [],
      errors: [`"jspace ${name}" is retired; use ${replacement}`],
    }),
  };
}

const WORKBENCH_SECTION = "workbench commands";
const PROTOCOL_SECTION = "protocol & maintenance (used by hooks / migrations)";

const withSection = (section: string, spec: CommandSpec): CommandSpec => ({ ...spec, section });

export const COMMANDS: CommandSpec[] = [
  withSection(WORKBENCH_SECTION, initSpec),
  withSection(WORKBENCH_SECTION, statusSpec),
  withSection(WORKBENCH_SECTION, briefSpec),
  withSection(WORKBENCH_SECTION, addSpec),
  withSection(WORKBENCH_SECTION, rememberSpec),
  withSection(WORKBENCH_SECTION, memoryReviewSpec),
  withSection(WORKBENCH_SECTION, projectSpec),
  withSection(WORKBENCH_SECTION, cronSpec),
  withSection(WORKBENCH_SECTION, secretSpec),
  withSection(WORKBENCH_SECTION, doctorSpec),
  withSection(WORKBENCH_SECTION, workspaceSpec),
  withSection(PROTOCOL_SECTION, contextSpec),
  withSection(PROTOCOL_SECTION, updateSpec),
  withSection(PROTOCOL_SECTION, retiredTopCommand("ingest", '"jspace add <path> --to <owner>"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("pending", '"jspace doctor --fix" / "jspace workspace pending list|ack"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("memory", '"jspace remember" / "jspace doctor --deep"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("domain", '"jspace project domain"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("resource", '"jspace project resource"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("filehub", '"jspace project filehub" / "jspace doctor --fix"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("inbox", '"jspace project inbox"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("skills", '"jspace doctor --fix" / "jspace workspace skills"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("harness", '"jspace init" / "jspace workspace harness"')),
  withSection(PROTOCOL_SECTION, retiredTopCommand("integration", '"workspace"')),
];
