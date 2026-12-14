// cli/commands/add.ts — zero-ceremony `jspace add <source> --to <owner>` command.
import type { CommandSpec } from "../../application/commands/command.ts";
import { addAsset } from "../../application/ingest/add.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import { CliError } from "../../core/shared/errors.ts";
import { b, optS, s } from "./helpers.ts";

export const addSpec: CommandSpec = {
  name: "add",
  summary: "archive a file or directory into filehub + index.md + gbrain in one step",
  examples: [
    "jspace add ./report.pdf --to project:alpha --dry-run",
    "jspace add ./research --to project:alpha --entry README.md --dry-run",
  ],
  features: { dir: true, json: true, dryRun: true },
  positionals: [{ name: "source", required: true, help: "file or directory to archive" }],
  options: [
    { name: "--to", required: true, takesValue: true, metavar: "OWNER", help: "project:<id>, area:<id>, resource:<id>, or a unique legacy owner id" },
    { name: "--slug", takesValue: true, metavar: "SLUG", help: "semantic leaf or full assets/<owner>/<leaf> slug" },
    { name: "--type", takesValue: true, metavar: "KIND", help: "asset type column (document, spreadsheet, bundle, ...)" },
    { name: "--target", takesValue: true, metavar: "PATH", help: "target relative path under the owner root" },
    { name: "--category", takesValue: true, metavar: "NAME", help: "policy concept id, label, alias, or path under the owner" },
    { name: "--topic", dest: "topics", takesValue: true, repeatable: true, metavar: "TOPIC", help: "classification topic hint for policy rule matching (repeatable)" },
    { name: "--candidate", dest: "candidates", takesValue: true, repeatable: true, metavar: "NAME", help: "candidate concept label/alias from caller or harness (repeatable)" },
    { name: "--no-reuse", dest: "noReuse", takesValue: false, help: "ingest a separate copy instead of referencing an existing cross-owner asset" },
    { name: "--summary", takesValue: true, metavar: "TEXT", help: "short summary for the generated gbrain asset page" },
    { name: "--page-file", dest: "pageFile", takesValue: true, metavar: "FILE", help: "custom curated markdown file for the gbrain page" },
    { name: "--entry", takesValue: true, metavar: "REL", help: "entry file inside a directory asset (auto-detects README.md/index.md)" },
    { name: "--retain-source", dest: "retainSource", takesValue: false, help: "keep the _inbox source file after verified archive (do not delete)" },
    { name: "--cron", takesValue: false, help: "tag gbrain write with source:cron instead of source:session" },
    {
      name: "--origin",
      takesValue: true,
      metavar: "ORIGIN",
      validate: (v) =>
        v === "user_said" || v === "tool_output" || v === "inferred"
          ? null
          : "--origin must be user_said, tool_output, or inferred",
      help: "gbrain content origin: user_said | tool_output | inferred (default: inferred)",
    },
    {
      name: "--expected-revision",
      dest: "expectedRevision",
      takesValue: true,
      metavar: "REVISION",
      help: "opaque target revision when replacing an existing gbrain page",
    },
  ],
  handler: (ctx, args) => {
    const expectedRevision = optS(args.expectedRevision)?.trim();
    if (expectedRevision !== undefined && expectedRevision === "") {
      throw new CliError("argument --expected-revision: expected a non-empty opaque revision", 2);
    }
    return addAsset(ctx.root, {
      source: s(args.source),
      to: s(args.to),
      ...(optS(args.slug) !== undefined ? { slug: optS(args.slug) } : {}),
      ...(optS(args.type) !== undefined ? { type: optS(args.type) } : {}),
      ...(optS(args.target) !== undefined ? { target: optS(args.target) } : {}),
      ...(optS(args.category) !== undefined ? { category: optS(args.category) } : {}),
      ...(Array.isArray(args.topics) && args.topics.length ? { topics: args.topics as string[] } : {}),
      ...(Array.isArray(args.candidates) && args.candidates.length ? { candidates: args.candidates as string[] } : {}),
      noReuse: b(args.noReuse),
      ...(optS(args.summary) !== undefined ? { summary: optS(args.summary) } : {}),
      ...(optS(args.pageFile) !== undefined ? { pageFile: optS(args.pageFile) } : {}),
      ...(optS(args.entry) !== undefined ? { entry: optS(args.entry) } : {}),
      retainSource: b(args.retainSource),
      dryRun: b(args.dryRun),
      cwd: ctx.cwd,
      cron: b(args.cron),
      origin: (optS(args.origin) ?? "inferred") as GbrainContentOrigin,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      json: b(args.json),
    });
  },
};
