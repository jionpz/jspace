// cli/commands/ingest.ts — `jspace ingest` command family (run/status/list + retired step stubs).
import type { CommandSpec } from "../../application/commands/command.ts";
import {
  ingestList,
  ingestRun,
  ingestStatus,
} from "../../application/ingest/use-cases.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import type { IngestOwnerKind } from "../../core/contracts/ingest.ts";
import { CliError } from "../../core/shared/errors.ts";
import { b, optS, s } from "./helpers.ts";

const ingestRunSpec: CommandSpec = {
  name: "run",
  summary: "run the mechanical ingest pipeline (prefer `jspace add` for zero-ceremony filing)",
  features: { dir: true, json: true },
  positionals: [{ name: "file", required: true, help: "inbox file, or inbox directory with --bundle" }],
  options: [
    { name: "--bundle", takesValue: false, help: "treat the positional as an inbox directory and ingest a verified bundle" },
    { name: "--entry", takesValue: true, metavar: "PATH", help: "bundle-relative regular entry file (required with --bundle)" },
    { name: "--target", takesValue: true, required: true, metavar: "PATH", help: "target path under the declared owner" },
    { name: "--slug", takesValue: true, required: true, metavar: "SLUG", help: "gbrain slug assets/<owner-id>/<semantic>" },
    {
      name: "--owner-kind",
      takesValue: true,
      required: true,
      metavar: "KIND",
      validate: (value) => (value === "project" || value === "area" ? null : "must be project or area"),
      help: "asset owner kind",
    },
    { name: "--owner-id", takesValue: true, required: true, metavar: "ID", help: "registered project id or existing area id" },
    { name: "--index-line", takesValue: true, required: true, metavar: "LINE", help: "exact line to ensure in the owner index" },
    { name: "--page-file", takesValue: true, required: true, metavar: "FILE", help: "markdown file containing the curated gbrain asset page" },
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
      help: "opaque target revision captured before replacing an existing gbrain page",
    },
  ],
  handler: (ctx, args) => {
    const expectedRevision = optS(args.expectedRevision)?.trim();
    if (expectedRevision !== undefined && expectedRevision === "") {
      throw new CliError("argument --expected-revision: expected a non-empty opaque revision", 2);
    }
    const origin = (optS(args.origin) ?? "inferred") as GbrainContentOrigin;
    return ingestRun(ctx.root, {
      file: s(args.file),
      target: s(args.target),
      slug: s(args.slug),
      ownerKind: s(args.owner_kind) as IngestOwnerKind,
      ownerId: s(args.owner_id),
      indexLine: s(args.index_line),
      pageFile: s(args.page_file),
      origin,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      bundle: b(args.bundle),
      ...(args.entry !== undefined ? { entry: s(args.entry) } : {}),
      json: b(args.json),
    });
  },
};

function retiredStepSpec(name: string): CommandSpec {
  const msg = `jspace ingest ${name} was retired; re-run idempotent "jspace add <path> --to <owner>" (or "jspace ingest run") instead`;
  return {
    name,
    summary: `[retired] replaced by idempotent "jspace add"`,
    positionals: [{ name: "target", help: "unused (retired subcommand)" }],
    options: [
      { name: "--gbrain", takesValue: false, help: "retired" },
      { name: "--index", takesValue: false, help: "retired" },
      { name: "--complete", takesValue: false, help: "retired" },
      { name: "--resume-copy", takesValue: false, help: "retired" },
      { name: "--reason", takesValue: true, help: "retired" },
    ],
    features: { dir: true },
    handler: () => ({ exitCode: 1, errors: [msg], lines: [] }),
  };
}

const ingestStatusSpec: CommandSpec = {
  name: "status",
  summary: "show one ingest journal",
  features: { dir: true, json: true },
  positionals: [{ name: "id", required: true, help: "ingest journal id" }],
  handler: (ctx, args) => ingestStatus(ctx.root, s(args.id), b(args.json)),
};

const ingestListSpec: CommandSpec = {
  name: "list",
  summary: "list ingest journals",
  features: { dir: true, json: true },
  handler: (ctx, args) => ingestList(ctx.root, b(args.json)),
};

export const ingestSpec: CommandSpec = {
  name: "ingest",
  summary: "file-hub ingest journal (run/status/list; prefer `jspace add`)",
  commandArgName: "ingest_command",
  children: [
    ingestRunSpec,
    ingestStatusSpec,
    ingestListSpec,
    retiredStepSpec("begin"),
    retiredStepSpec("advance"),
    retiredStepSpec("fail"),
    retiredStepSpec("rollback"),
  ],
};
