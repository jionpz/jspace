// application/ingest/add.ts — zero-ceremony `jspace add <path> --to <owner>`.
// Derives owner kind, semantic target path, asset slug, 4-column index row,
// and default gbrain page frontmatter mechanically, then delegates to ingestRun.
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { readWorkbenchState, writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import type { CmdResult } from "../commands/command.ts";
import type { GbrainContentOrigin } from "../../core/contracts/gbrain.ts";
import type { IngestOwnerKind } from "../../core/contracts/ingest.ts";
import { serializeFrontmatter } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { confinedWithin, resolveRealPath } from "../registry/helpers.ts";
import { localDate } from "../time.ts";
import { isCleanupPending, readJournals } from "./journal.ts";
import { ingestRun, type IngestRunArgs, type IngestRunDeps } from "./use-cases.ts";

export interface AddAssetArgs {
  source: string;
  to: string;
  slug?: string;
  type?: string;
  target?: string;
  summary?: string;
  pageFile?: string;
  entry?: string;
  cron?: boolean;
  retainSource?: boolean;
  dryRun?: boolean;
  cwd?: string;
  origin?: GbrainContentOrigin;
  expectedRevision?: string;
  json?: boolean;
}

const EXT_TYPE_MAP: Record<string, string> = {
  ".pdf": "document",
  ".md": "document",
  ".txt": "document",
  ".doc": "document",
  ".docx": "document",
  ".xls": "spreadsheet",
  ".xlsx": "spreadsheet",
  ".csv": "spreadsheet",
  ".ppt": "presentation",
  ".pptx": "presentation",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
};

function inferAssetType(sourcePath: string, bundle: boolean): string {
  if (bundle) return "bundle";
  return EXT_TYPE_MAP[extname(sourcePath).toLowerCase()] ?? "file";
}

function sanitizeSlugLeaf(rawName: string, isDir: boolean): string {
  const withoutDate = rawName.replace(/^\d{4}-\d{2}-\d{2}-/, "");
  const stem = isDir ? withoutDate : withoutDate.slice(0, withoutDate.length - extname(withoutDate).length) || withoutDate;
  const normalized = stem
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[\\/?#[\]`|]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  return normalized || "asset";
}

function resolveAutoEntry(dirAbs: string): string {
  const entries = readdirSync(dirAbs, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && !e.isSymbolicLink() && e.isFile())
    .map((e) => e.name)
    .sort();
  for (const preferred of ["README.md", "readme.md", "index.md"]) {
    if (entries.includes(preferred)) return preferred;
  }
  if (entries.length === 1) return entries[0]!;
  fail("directory asset requires --entry <rel> (no unique README.md / index.md found at directory root)");
}

function resolveOwnerForAdd(
  root: string,
  fh: string,
  ownerId: string,
): { ownerKind: IngestOwnerKind; ownerRootRel: string } {
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok") fail(`cannot read hub.json for workbench ${root}`);
  const project = reads.hub.value.projects.find((p) => p.id === ownerId);
  if (project) {
    if (project.status !== "active") fail(`project ${ownerId} is ${project.status}; choose an active owner`);
    return { ownerKind: "project", ownerRootRel: project.asset_rel_path };
  }
  const areaRel = `areas/${ownerId}`;
  const areaConfined = confinedWithin(join(fh, areaRel), fh);
  if (areaConfined) {
    try {
      const st = lstatSync(areaConfined);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        return { ownerKind: "area", ownerRootRel: areaRel };
      }
    } catch {
      /* not an existing area */
    }
  }
  fail(`unknown asset owner "${ownerId}"; register a project with "jspace project add ${ownerId}" or create areas/${ownerId}`);
}

function ensureOwnerIndexExists(fh: string, ownerId: string, ownerRootRel: string): void {
  const indexRel = `${ownerRootRel}/index.md`;
  const ownerAbs = confinedWithin(join(fh, ownerRootRel), fh);
  if (!ownerAbs) fail(`owner root escapes the filehub: ${ownerRootRel}`);
  mkdirSync(ownerAbs, { recursive: true });
  const indexAbs = join(fh, indexRel);
  let exists = false;
  try {
    const st = lstatSync(indexAbs);
    if (st.isSymbolicLink()) fail(`owner index must not be a symlink: ${indexRel}`);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (exists) return;
  const content = [
    `# ${ownerId}`,
    "",
    "| 文件 | 类型 | 日期 | gbrain slug |",
    "| --- | --- | --- | --- |",
    "",
  ].join("\n");
  writeBytesAtomic(indexAbs, content);
}

function resolveSourceCandidate(root: string, fh: string, rawSource: string, cwd?: string): string {
  if (isAbsolute(rawSource)) return rawSource;
  const fromCwd = resolve(cwd ?? root, rawSource);
  if (existsSync(fromCwd)) return fromCwd;
  const fromFh = resolve(fh, rawSource);
  if (existsSync(fromFh)) return fromFh;
  // Fall back to filehub-relative for cleanup-pending journals (e.g. `_inbox/doc.pdf`).
  if (rawSource.replace(/\\/g, "/").startsWith("_inbox/")) return fromFh;
  return fromCwd;
}

export function deriveAssetPlan(
  root: string,
  args: AddAssetArgs,
  nowDate = localDate(),
): IngestRunArgs & { ownerRootRel: string } {
  const configuredFh = resolveFilehubRoot(root);
  if (!configuredFh) fail(`no filehub registered for workbench ${root}; run "jspace project filehub init <path> --register" first`);
  const fh = resolveRealPath(configuredFh);

  const absSource = resolveSourceCandidate(root, fh, args.source, args.cwd);
  const cleanupMatch = !existsSync(absSource)
    ? readJournals(root).records.find((j) => isCleanupPending(j) && j.source === absSource && j.ownerId === args.to)
    : undefined;

  let bundle = false;
  let realSource = absSource;
  if (cleanupMatch) {
    if (args.entry !== undefined) fail("--entry is only valid when source is a directory");
    return {
      file: cleanupMatch.source,
      target: cleanupMatch.target,
      slug: cleanupMatch.slug,
      ownerKind: cleanupMatch.ownerKind,
      ownerId: cleanupMatch.ownerId,
      ownerRootRel: cleanupMatch.ownerKind === "project" ? `projects/${cleanupMatch.ownerId}` : `areas/${cleanupMatch.ownerId}`,
      indexLine: cleanupMatch.indexEntry,
      pageContent: [
        serializeFrontmatter(
          {
            project: cleanupMatch.ownerId,
            owner_kind: cleanupMatch.ownerKind,
            rel_path: cleanupMatch.relPath,
            source: "jspace-cli",
          },
          { tags: ["asset", args.cron ? "source:cron" : "source:session"] },
        ),
        `# ${basename(cleanupMatch.source)}`,
        "",
        args.summary?.trim() || `Archived asset from ${basename(cleanupMatch.source)}.`,
        "",
        `- Pointer: \`${cleanupMatch.relPath}\``,
        "",
      ].join("\n"),
      allowExternalSource: true,
      bundle: false,
      retainSource: args.retainSource === true,
      origin: args.origin ?? "inferred",
      ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      json: args.json,
    };
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(absSource);
  } catch {
    fail(`source does not exist: ${args.source}`);
  }
  if (st.isSymbolicLink()) fail(`source must not be a symlink: ${args.source}`);
  bundle = st.isDirectory();
  if (!bundle && !st.isFile()) fail(`source must be a regular file or directory: ${args.source}`);
  if (!bundle && args.entry !== undefined) fail("--entry is only valid when source is a directory");

  realSource = resolveRealPath(absSource);
  const { ownerKind, ownerRootRel } = resolveOwnerForAdd(root, fh, args.to);

  const base = basename(realSource);
  const entry = bundle ? (args.entry?.trim() || resolveAutoEntry(realSource)) : undefined;
  const rawTarget = args.target?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const defaultName = /^\d{4}-\d{2}-\d{2}-/.test(base) ? base : `${nowDate}-${base}`;
  const targetRel = rawTarget
    ? (rawTarget.startsWith(`${ownerRootRel}/`) ? rawTarget : `${ownerRootRel}/${rawTarget}`)
    : `${ownerRootRel}/${defaultName}`;

  const rawSlug = args.slug?.trim();
  const slug = rawSlug
    ? (rawSlug.startsWith("assets/") ? rawSlug : `assets/${args.to}/${rawSlug}`)
    : `assets/${args.to}/${sanitizeSlugLeaf(base, bundle)}`;
  if (args.pageFile !== undefined && !existsSync(args.pageFile)) {
    fail(`page-file not found: ${args.pageFile}`);
  }

  const assetType = args.type?.trim() || inferAssetType(realSource, bundle);
  const relFromOwner = targetRel.slice(ownerRootRel.length + 1);
  const rowRel = bundle ? `${relFromOwner}/${entry}` : relFromOwner;
  const indexLine = `| ${rowRel} | ${assetType} | ${nowDate} | \`${slug}\` |`;
  const expectedPageRelPath = bundle ? `${targetRel}/${entry}` : targetRel;

  let pageContent: string | undefined;
  if (args.pageFile === undefined) {
    const provenanceTag = args.cron ? "source:cron" : "source:session";
    const summaryText = args.summary?.trim() || `Archived asset from ${base}.`;
    const fm = serializeFrontmatter(
      {
        project: args.to,
        owner_kind: ownerKind,
        rel_path: expectedPageRelPath,
        source: "jspace-cli",
      },
      { tags: ["asset", provenanceTag] },
    );
    pageContent = `${fm}# ${base}\n\n${summaryText}\n\n- Pointer: \`${expectedPageRelPath}\`\n`;
  }

  return {
    file: realSource,
    target: targetRel,
    slug,
    ownerKind,
    ownerId: args.to,
    ownerRootRel,
    indexLine,
    ...(args.pageFile !== undefined ? { pageFile: args.pageFile } : { pageContent }),
    allowExternalSource: true,
    bundle,
    ...(entry !== undefined ? { entry } : {}),
    retainSource: args.retainSource === true,
    origin: args.origin ?? "inferred",
    ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
    json: args.json,
  };
}

export async function addAsset(
  root: string,
  args: AddAssetArgs,
  deps: IngestRunDeps = {},
): Promise<CmdResult> {
  const { ownerRootRel, ...plan } = deriveAssetPlan(root, args);
  const fh = resolveRealPath(resolveFilehubRoot(root)!);
  if (args.dryRun) {
    const data = {
      outcome: "dry_run",
      source: plan.file,
      target: plan.target,
      slug: plan.slug,
      owner: `${plan.ownerKind}:${plan.ownerId}`,
      bundle: plan.bundle === true,
      retainSource: plan.retainSource === true,
      indexLine: plan.indexLine,
    };
    return args.json
      ? { lines: [], data }
      : {
          lines: [
            `jspace: dry-run: would ingest ${plan.file} -> ${plan.target} (${plan.slug})`,
            `  owner=${plan.ownerKind}:${plan.ownerId} retainSource=${plan.retainSource === true}`,
          ],
        };
  }
  ensureOwnerIndexExists(fh, args.to, ownerRootRel);
  return ingestRun(root, plan, deps);
}
