// cli/commands/registry.ts — top-level CommandSpec tree (root assembly).
//
// Single source for the whole command surface. Command families live in their
// own files (domain / resource / project / cron / ingest / pending / workspace);
// this file only owns the top-level init + doctor commands and the COMMANDS
// order (which fixes the help listing). Handlers bind CommandSpec args to
// application use cases; cron scheduling reconciles through the automation
// layer + scheduler adapters (dry-run and real install share one engine).
import type { CommandSpec } from "../../application/commands/command.ts";
import { doctorCommandRun } from "../../application/diagnostics/doctor.ts";
import { skillProjections } from "../../application/workspace/manifest.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { SKILLS_MANIFEST } from "../skills.generated.ts";
import { b, cronDeps } from "./helpers.ts";
import { initSpec } from "./init.ts";
import { statusSpec } from "./status.ts";
import { addSpec } from "./add.ts";
import { briefSpec } from "./brief.ts";
import { rememberSpec } from "./remember.ts";
import { domainSpec } from "./domain.ts";
import { resourceSpec } from "./resource.ts";
import { filehubSpec, inboxSpec, projectSpec } from "./project.ts";
import { cronSpec } from "./cron.ts";
import { ingestSpec } from "./ingest.ts";
import { pendingSpec } from "./pending.ts";
import { updateSpec, workspaceSpec } from "./workspace.ts";
import { contextSpec } from "./context.ts";
import { installHandler, skillsSpec } from "./skills.ts";
import { harnessSpec } from "./harness.ts";
import { memorySpec } from "./memory.ts";
import { integrationSpec } from "./integration.ts";

const doctorSpec: CommandSpec = {
  name: "doctor",
  summary: "validate workbench health, optionally run --deep audit or --fix mechanical drift",
  features: { dir: true, json: true, dryRun: true },
  options: [
    { name: "--verbose", dest: "verbose", takesValue: false, help: "also print info-level diagnostics (human mode)" },
    { name: "--deep", dest: "deep", takesValue: false, help: "run cross-store filehub + memory audit" },
    { name: "--fix", dest: "fix", takesValue: false, help: "repair safe mechanical drift (nav blocks, skill links, global skills, retryable pending)" },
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
          projectionDirs: () => skillProjections(),
          syncGlobalSkills: (dryRun) =>
            installHandler({ root: ctx.root, json: false, dryRun, dir: ctx.dir, cwd: ctx.cwd }, { refresh: false }),
        },
      },
    ),
};

const WORKBENCH_SECTION = "workbench commands";
const PROTOCOL_SECTION = "protocol & recovery commands (used by skills / hooks)";

const withSection = (section: string, spec: CommandSpec): CommandSpec => ({ ...spec, section });

export const COMMANDS: CommandSpec[] = [
  withSection(WORKBENCH_SECTION, initSpec),
  withSection(WORKBENCH_SECTION, statusSpec),
  withSection(WORKBENCH_SECTION, briefSpec),
  withSection(WORKBENCH_SECTION, addSpec),
  withSection(WORKBENCH_SECTION, rememberSpec),
  withSection(WORKBENCH_SECTION, doctorSpec),
  withSection(WORKBENCH_SECTION, workspaceSpec),
  withSection(WORKBENCH_SECTION, updateSpec),
  withSection(WORKBENCH_SECTION, harnessSpec),
  withSection(WORKBENCH_SECTION, skillsSpec),
  withSection(WORKBENCH_SECTION, cronSpec),
  withSection(WORKBENCH_SECTION, domainSpec),
  withSection(WORKBENCH_SECTION, resourceSpec),
  withSection(WORKBENCH_SECTION, projectSpec),
  withSection(WORKBENCH_SECTION, filehubSpec),
  withSection(WORKBENCH_SECTION, inboxSpec),
  withSection(WORKBENCH_SECTION, integrationSpec),
  withSection(PROTOCOL_SECTION, ingestSpec),
  withSection(PROTOCOL_SECTION, pendingSpec),
  withSection(PROTOCOL_SECTION, contextSpec),
  withSection(PROTOCOL_SECTION, memorySpec),
];
