// application/ingest/add.ts — zero-ceremony `jspace add <path> --to <owner>`.
// Derives owner kind, policy-driven semantic target path, asset slug, 4-column index row,
// cross-owner reference reuse, and default gbrain page frontmatter, then delegates to ingestRun.
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import {
  buildSemanticAssetFilename,
  extractAssetContextFromPage,
  isPlaceholderAssetSummary,
  sanitizeSingleLineField,
  validateAssetEvidenceStatus,
  validateProducedAt,
  validateSupersedesSlug,
  type AssetEvidenceStatus,
  type ExtractedAssetContext,
} from "../../core/contracts/asset-context.ts";
import type { FilehubOwner, FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import { canShareAcrossOwners } from "../../core/contracts/filehub-policy.ts";
import type { GbrainContentOrigin, GbrainPage } from "../../core/contracts/gbrain.ts";
import { serializeFrontmatter } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { scanBundleTree } from "../filehub/bundle.ts";
import { classifyIngestTarget, type ClassificationDecision } from "../filehub/classify.ts";
import { ensureReferenceIndexRow, ownerRootFromIndexPath, parseOwnerIndex, type ExpectedReferenceRow } from "../filehub/index-parse.ts";
import { requireReadableFilehubPolicy } from "../filehub/policy.ts";
import { refreshOwnerAssetNav, type OwnerNavRefreshResult } from "../filehub/refresh.ts";
import { withIngestMutationLock, withIngestMutationLockAsync } from "../lock.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { confinedWithin, resolveRealPath } from "../registry/helpers.ts";
import { localDate } from "../time.ts";
import { isCleanupPending, readJournals, sha256File } from "./journal.ts";
import { parseOwnerReference, resolveAssetOwner } from "./owner.ts";
import { recordClassificationReceipt } from "./receipt.ts";
import { ingestRun, type IngestRunArgs, type IngestRunDeps } from "./use-cases.ts";

export interface AddAssetArgs {
  source: string;
  to: string;
  slug?: string;
  type?: string;
  target?: string;
  category?: string;
  topics?: string[];
  candidates?: string[];
  noReuse?: boolean;
  summary?: string;
  title?: string;
  purpose?: string;
  workstream?: string;
  producedAt?: string;
  evidenceSource?: string;
  evidenceStatus?: AssetEvidenceStatus;
  docRef?: string;
  supersedes?: string;
  preserveName?: boolean;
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

function ensureOwnerIndexExists(fh: string, ownerId: string, ownerRootRel: string, ownerKind: "project" | "area" | "resource"): void {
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
  if (ownerKind === "resource") fail(`resource owner index missing: ${indexRel}`);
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

function validateTargetPlacement(fh: string, ownerRootRel: string, targetRel: string, bundle: boolean): void {
  if (isAbsolute(targetRel)) fail(`target must be relative under ${ownerRootRel}: ${targetRel}`);
  const confined = confinedWithin(join(fh, targetRel), fh);
  if (!confined || confined === fh) fail(`invalid target under filehub: ${targetRel}`);
  const rel = relative(fh, confined).replace(/\\/g, "/");
  if (!rel.startsWith(`${ownerRootRel}/`) || (bundle && rel === ownerRootRel)) {
    fail(`target must live inside ${ownerRootRel}/`);
  }
  if (rel === `${ownerRootRel}/index.md` || basename(rel) === "index.md") {
    fail(`target must not replace owner index: ${rel}`);
  }
  if (rel.includes("/.jspace/") || rel.endsWith("/.jspace") || rel === ".jspace") {
    fail(`target must not overlap .jspace: ${rel}`);
  }
}

interface ReusableReferenceMatch {
  authoritativeOwner: FilehubOwner;
  authoritativeSlug: string;
  relLink: string;
  digest: ExpectedReferenceRow["digest"];
  referenceLine: string;
  sourceHash: string;
}

function findAuthoritativeReuse(
  root: string,
  fh: string,
  policy: FilehubPolicy | null,
  targetOwner: FilehubOwner,
  targetOwnerRootRel: string,
  realSource: string,
  base: string,
  bundle: boolean,
  explicitSlug?: string,
  noReuse?: boolean,
): ReusableReferenceMatch | null {
  if (!policy || policy.defaults.dedupe !== "reference" || noReuse || explicitSlug?.trim()) return null;
  const journals = readJournals(root).records;
  if (!bundle) {
    const sourceHash = sha256File(realSource);
    for (const j of journals) {
      if (j.schema_version !== 2 || j.status !== "committed" || j.sourceHash !== sourceHash) continue;
      const existingOwner: FilehubOwner = `${j.ownerKind}:${j.ownerId}`;
      if (existingOwner === targetOwner) continue;
      if (!canShareAcrossOwners(policy, existingOwner, targetOwner)) continue;
      if (!existsSync(j.target)) continue;
      try {
        if (sha256File(j.target) !== sourceHash) continue;
      } catch {
        continue;
      }
      const relLink = posix.relative(targetOwnerRootRel, j.relPath.replace(/\\/g, "/"));
      const digest: ExpectedReferenceRow["digest"] = { algorithm: "sha256", value: sourceHash };
      return {
        authoritativeOwner: existingOwner,
        authoritativeSlug: j.slug,
        relLink,
        digest,
        referenceLine: `- [${base}](${relLink}) \`${j.slug}\` \`${digest.algorithm}:${digest.value}\``,
        sourceHash,
      };
    }
    return null;
  }

  const scan = scanBundleTree(realSource);
  if (scan.state !== "ok" || !scan.aggregateSha256) return null;
  const aggHash = scan.aggregateSha256;
  for (const j of journals) {
    if (j.schema_version !== 3 || j.status !== "committed" || j.aggregateSha256 !== aggHash) continue;
    const existingOwner: FilehubOwner = `${j.ownerKind}:${j.ownerId}`;
    if (existingOwner === targetOwner) continue;
    if (!canShareAcrossOwners(policy, existingOwner, targetOwner)) continue;
    if (!existsSync(j.target)) continue;
    const liveScan = scanBundleTree(j.target);
    if (liveScan.state !== "ok" || liveScan.aggregateSha256 !== aggHash) continue;
    const rootRel = relative(fh, j.target).replace(/\\/g, "/");
    const entryRel = `${rootRel}/${j.relPath.replace(/\\/g, "/")}`;
    const relLink = posix.relative(targetOwnerRootRel, entryRel);
    const digest: ExpectedReferenceRow["digest"] = { algorithm: "bundle-sha256", value: aggHash };
    return {
      authoritativeOwner: existingOwner,
      authoritativeSlug: j.slug,
      relLink,
      digest,
      referenceLine: `- [${base}](${relLink}) \`${j.slug}\` \`${digest.algorithm}:${digest.value}\``,
      sourceHash: aggHash,
    };
  }
  return null;
}

type PlannedAddAsset =
  | {
      kind: "blocked";
      owner: FilehubOwner;
      source: string;
      decision: Extract<ClassificationDecision, { kind: "blocked" }>;
      policyRead: ReturnType<typeof requireReadableFilehubPolicy>;
    }
  | {
      kind: "reference";
      ownerKind: "project" | "area" | "resource";
      ownerId: string;
      owner: FilehubOwner;
      ownerRootRel: string;
      source: string;
      bundle: boolean;
      retainSource: boolean;
      reuse: ReusableReferenceMatch;
      decision: Extract<ClassificationDecision, { kind: "resolved" }>;
      policyRead: ReturnType<typeof requireReadableFilehubPolicy>;
    }
  | {
      kind: "ingest";
      ownerRootRel: string;
      policyRead: ReturnType<typeof requireReadableFilehubPolicy>;
      decision: Extract<ClassificationDecision, { kind: "resolved" }>;
      context: ExtractedAssetContext;
      plan: IngestRunArgs;
    };

function planAddAsset(root: string, fh: string, args: AddAssetArgs, nowDate = localDate()): PlannedAddAsset {
  if (args.producedAt !== undefined) {
    const err = validateProducedAt(args.producedAt);
    if (err) fail(`invalid --produced-at "${args.producedAt}": ${err}`);
  }
  if (args.evidenceStatus !== undefined) {
    const err = validateAssetEvidenceStatus(args.evidenceStatus);
    if (err) fail(`invalid --evidence-status "${args.evidenceStatus}": ${err}`);
  }

  const policyRead = requireReadableFilehubPolicy(fh);
  const policy = policyRead.status === "ok" ? policyRead.value : null;

  const absSource = resolveSourceCandidate(root, fh, args.source, args.cwd);
  const requested = parseOwnerReference(args.to);
  const cleanupMatches = !existsSync(absSource)
    ? readJournals(root).records.filter((j) => isCleanupPending(j) && j.source === absSource && j.ownerId === requested.id && (!requested.kind || j.ownerKind === requested.kind))
    : [];
  if (cleanupMatches.length > 1) fail(`multiple cleanup-pending journals match ${args.to}; use a typed --to owner and resolve the ambiguity`);
  const cleanupMatch = cleanupMatches[0];

  if (cleanupMatch) {
    if (args.entry !== undefined) fail("--entry is only valid when source is a directory");
    const ownerRootRel = ownerRootFromIndexPath(cleanupMatch.indexPath);
    const cleanupPageContent = [
      serializeFrontmatter(
        {
          type: "asset",
          project: cleanupMatch.ownerId,
          owner_kind: cleanupMatch.ownerKind,
          rel_path: cleanupMatch.relPath,
          source: "jspace-cli",
          ingested_at: nowDate,
          produced_at: "unknown",
          evidence_status: "unknown",
        },
        { tags: ["asset", args.cron ? "source:cron" : "source:session"] },
      ),
      `# ${basename(cleanupMatch.source)}`,
      "",
      args.summary?.trim() || `Archived asset from ${basename(cleanupMatch.source)}.`,
      "",
      `- Pointer: \`${cleanupMatch.relPath}\``,
      "",
    ].join("\n");
    return {
      kind: "ingest",
      ownerRootRel,
      policyRead,
      decision: {
        kind: "resolved",
        dirRel: "",
        conceptId: null,
        ruleIds: [],
        decisionSource: "owner_root",
        policyRevision: policy?.revision ?? null,
        evidence: [`cleanup_pending=${cleanupMatch.id}`],
      },
      context: extractAssetContextFromPage(cleanupPageContent, ["asset", args.cron ? "source:cron" : "source:session"]),
      plan: {
        file: cleanupMatch.source,
        target: cleanupMatch.target,
        slug: cleanupMatch.slug,
        ownerKind: cleanupMatch.ownerKind,
        ownerId: cleanupMatch.ownerId,
        indexLine: cleanupMatch.indexEntry,
        pageContent: cleanupPageContent,
        allowExternalSource: true,
        bundle: false,
        retainSource: args.retainSource === true,
        origin: args.origin ?? "inferred",
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
        json: args.json,
      },
    };
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(absSource);
  } catch {
    fail(`source does not exist: ${args.source}`);
  }
  if (st.isSymbolicLink()) fail(`source must not be a symlink: ${args.source}`);
  const bundle = st.isDirectory();
  if (!bundle && !st.isFile()) fail(`source must be a regular file or directory: ${args.source}`);
  if (!bundle && args.entry !== undefined) fail("--entry is only valid when source is a directory");

  const realSource = resolveRealPath(absSource);
  const { ownerKind, ownerId, ownerRootRel } = resolveAssetOwner(root, fh, args.to);
  const owner: FilehubOwner = `${ownerKind}:${ownerId}`;

  const base = basename(realSource);
  const entry = bundle ? (args.entry?.trim() || resolveAutoEntry(realSource)) : undefined;
  const rawTarget = args.target?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (rawTarget) {
    const candidateTarget = rawTarget.startsWith(`${ownerRootRel}/`) ? rawTarget : `${ownerRootRel}/${rawTarget}`;
    validateTargetPlacement(fh, ownerRootRel, candidateTarget, bundle);
  }

  const effectiveCandidates = [...(args.candidates ?? [])];
  if (args.workstream?.trim() && !args.category?.trim() && !effectiveCandidates.includes(args.workstream.trim())) {
    effectiveCandidates.push(args.workstream.trim());
  }

  const decision = classifyIngestTarget({
    policy,
    owner,
    ownerRootRel,
    sourcePath: realSource,
    bundle,
    ...(rawTarget ? { explicitTarget: rawTarget } : {}),
    ...(args.category?.trim() ? { explicitCategory: args.category.trim() } : {}),
    ...(args.topics?.length ? { topics: args.topics } : {}),
    ...(effectiveCandidates.length ? { candidates: effectiveCandidates } : {}),
  });

  if (decision.kind === "blocked") {
    return { kind: "blocked", owner, source: realSource, decision, policyRead };
  }

  const reuse = findAuthoritativeReuse(root, fh, policy, owner, ownerRootRel, realSource, base, bundle, args.slug, args.noReuse);
  if (reuse) {
    return {
      kind: "reference",
      ownerKind,
      ownerId,
      owner,
      ownerRootRel,
      source: realSource,
      bundle,
      retainSource: args.retainSource === true,
      reuse,
      decision,
      policyRead,
    };
  }

  const defaultName = buildSemanticAssetFilename(base, {
    title: args.title,
    producedAt: args.producedAt,
    nowDate,
    bundle,
    preserveOriginalName: args.preserveName,
  });
  const targetRel = rawTarget
    ? (rawTarget.startsWith(`${ownerRootRel}/`) ? rawTarget : `${ownerRootRel}/${rawTarget}`)
    : decision.dirRel
      ? `${ownerRootRel}/${decision.dirRel}/${defaultName}`
      : `${ownerRootRel}/${defaultName}`;
  validateTargetPlacement(fh, ownerRootRel, targetRel, bundle);

  const rawSlug = args.slug?.trim();
  const slug = rawSlug
    ? (rawSlug.startsWith("assets/") ? rawSlug : `assets/${ownerId}/${rawSlug}`)
    : `assets/${ownerId}/${sanitizeSlugLeaf(args.title?.trim() && !bundle ? defaultName : base, bundle)}`;
  if (args.supersedes !== undefined) {
    const supErr = validateSupersedesSlug(args.supersedes, slug);
    if (supErr) fail(`invalid --supersedes "${args.supersedes}": ${supErr}`);
  }
  if (args.pageFile !== undefined && !existsSync(args.pageFile)) {
    fail(`page-file not found: ${args.pageFile}`);
  }

  const assetType = args.type?.trim() || inferAssetType(realSource, bundle);
  const relFromOwner = targetRel.slice(ownerRootRel.length + 1);
  const rowRel = bundle ? `${relFromOwner}/${entry}` : relFromOwner;
  const indexLine = `| ${rowRel} | ${assetType} | ${nowDate} | \`${slug}\` |`;
  const expectedPageRelPath = bundle ? `${targetRel}/${entry}` : targetRel;

  const provenanceTag = args.cron ? "source:cron" : "source:session";
  let pageContent: string | undefined;
  let context: ExtractedAssetContext;
  if (args.pageFile === undefined) {
    const effectivePurpose = sanitizeSingleLineField(args.purpose?.trim() || args.summary?.trim() || "");
    const producedAt = args.producedAt?.trim() || "unknown";
    const resolvedTitle = sanitizeSingleLineField(args.title?.trim() || base, 160) || base;
    const matchedConcept = decision.conceptId && policy
      ? policy.concepts.find((c) => c.id === decision.conceptId)
      : undefined;
    const workstreamValue = sanitizeSingleLineField(
      args.workstream?.trim() || matchedConcept?.label || decision.conceptId || "",
      120,
    );
    const evidenceSource = args.evidenceSource?.trim()
      ? sanitizeSingleLineField(args.evidenceSource.trim(), 160)
      : undefined;
    const hasProvidedContext = Boolean(
      effectivePurpose || args.title?.trim() || producedAt !== "unknown" || workstreamValue,
    );
    const evidenceStatus: AssetEvidenceStatus = args.evidenceStatus
      ?? (args.origin === "user_said" && hasProvidedContext ? "user_stated" : "unknown");
    const docRef = args.docRef?.trim() ? sanitizeSingleLineField(args.docRef.trim(), 200) : undefined;
    const supersedes = args.supersedes?.trim() || undefined;

    const fmFields: Record<string, string> = {
      type: "asset",
      project: ownerId,
      owner_kind: ownerKind,
      rel_path: expectedPageRelPath,
      source: "jspace-cli",
      ingested_at: nowDate,
      produced_at: producedAt,
      evidence_status: evidenceStatus,
    };
    if (args.title?.trim()) fmFields.asset_title = resolvedTitle;
    if (effectivePurpose && !isPlaceholderAssetSummary(effectivePurpose)) fmFields.purpose = effectivePurpose;
    if (workstreamValue) fmFields.workstream = workstreamValue;
    if (decision.conceptId) fmFields.concept_id = decision.conceptId;
    if (evidenceSource) fmFields.evidence_source = evidenceSource;
    if (docRef) fmFields.doc_ref = docRef;
    if (supersedes) fmFields.supersedes = supersedes;

    const summaryText = effectivePurpose || `Archived asset from ${base}.`;
    const fm = serializeFrontmatter(fmFields, { tags: ["asset", provenanceTag] });
    const bodyLines = [
      `${fm}# ${resolvedTitle}`,
      "",
      summaryText,
      "",
      `- Pointer: \`${expectedPageRelPath}\``,
    ];
    if (docRef) bodyLines.push(`- 关联文档: \`${docRef}\``);
    if (supersedes) bodyLines.push(`- Supersedes: [[${supersedes}]]`);
    bodyLines.push("");
    pageContent = bodyLines.join("\n");
    context = extractAssetContextFromPage(pageContent, ["asset", provenanceTag]);
  } else {
    context = extractAssetContextFromPage(readFileSync(args.pageFile, "utf-8"), ["asset", provenanceTag]);
  }

  if (decision.decisionSource === "owner_root" && !decision.conceptId) {
    const reason = policyRead.status === "missing" ? "no_policy_owner_root_fallback" : "owner_root_fallback";
    if (!context.degradedReasons.includes(reason)) context.degradedReasons.push(reason);
  }

  return {
    kind: "ingest",
    ownerRootRel,
    policyRead,
    decision,
    context,
    plan: {
      file: realSource,
      target: targetRel,
      slug,
      ownerKind,
      ownerId,
      indexLine,
      ...(args.pageFile !== undefined ? { pageFile: args.pageFile } : { pageContent }),
      allowExternalSource: true,
      bundle,
      ...(entry !== undefined ? { entry } : {}),
      retainSource: args.retainSource === true,
      origin: args.origin ?? "inferred",
      ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      json: args.json,
    },
  };
}

export function deriveAssetPlan(
  root: string,
  args: AddAssetArgs,
  nowDate = localDate(),
): IngestRunArgs & { ownerRootRel: string; policyRead: ReturnType<typeof requireReadableFilehubPolicy> } {
  const configuredFh = resolveFilehubRoot(root);
  if (!configuredFh) fail(`no filehub registered for workbench ${root}; run "jspace project filehub init <path> --register" first`);
  const fh = resolveRealPath(configuredFh);
  const planned = planAddAsset(root, fh, args, nowDate);
  if (planned.kind === "blocked") fail(planned.decision.message);
  if (planned.kind === "reference") fail(`asset already exists at ${planned.reuse.authoritativeOwner} (${planned.reuse.authoritativeSlug}); use addAsset for reference creation`);
  return { ...planned.plan, ownerRootRel: planned.ownerRootRel, policyRead: planned.policyRead };
}

function classificationSummary(decision: Extract<ClassificationDecision, { kind: "resolved" }>) {
  return {
    decisionSource: decision.decisionSource,
    conceptId: decision.conceptId,
    ...(decision.replacedFrom !== undefined ? { replacedFrom: decision.replacedFrom } : {}),
    ruleIds: decision.ruleIds,
    policyRevision: decision.policyRevision,
    dirRel: decision.dirRel,
    evidence: decision.evidence,
  };
}

export async function addAsset(
  root: string,
  args: AddAssetArgs,
  deps: IngestRunDeps = {},
): Promise<CmdResult> {
  const configuredFh = resolveFilehubRoot(root);
  if (!configuredFh) fail(`no filehub registered for workbench ${root}; run "jspace project filehub init <path> --register" first`);
  const fh = resolveRealPath(configuredFh);
  const planned = planAddAsset(root, fh, args);
  const json = args.json === true;

  if (planned.kind === "blocked") {
    const d = planned.decision;
    if (!args.dryRun) {
      recordClassificationReceipt(root, {
        source: planned.source,
        owner: planned.owner,
        policyRevision: d.policyRevision,
        decisionSource: "blocked",
        conceptId: null,
        ruleIds: d.ruleIds,
        candidates: args.candidates ?? [],
        target: "",
        outcome: "blocked",
        reason: d.reason,
        evidence: d.evidence,
      });
    }
    const data = {
      outcome: "blocked",
      reason: d.reason,
      policyRevision: d.policyRevision,
      ruleIds: d.ruleIds,
      candidateConceptIds: d.candidateConceptIds,
      evidence: d.evidence,
      message: d.message,
    };
    return {
      exitCode: 1,
      errors: [d.message],
      lines: json ? [] : [`jspace: add blocked (${d.reason}): ${d.message}`],
      ...(json ? { data } : {}),
    };
  }

  if (planned.kind === "reference") {
    const { reuse, decision, owner, ownerKind, ownerId, ownerRootRel, policyRead, source, bundle, retainSource } = planned;
    const indexRel = `${ownerRootRel}/index.md`;
    if (args.dryRun) {
      const data = {
        outcome: "dry_run_reference",
        source,
        owner,
        authoritativeOwner: reuse.authoritativeOwner,
        authoritativeSlug: reuse.authoritativeSlug,
        indexPath: indexRel,
        referenceLine: reuse.referenceLine,
        digest: reuse.digest,
        classification: classificationSummary(decision),
        policy: policyRead.status === "ok" ? { status: "valid", revision: policyRead.value.revision } : { status: "missing" },
      };
      return json
        ? { lines: [], data }
        : {
            lines: [
              `jspace: dry-run: would reference ${reuse.authoritativeSlug} (${reuse.authoritativeOwner}) in ${indexRel}`,
              `  owner=${owner} ref=${reuse.referenceLine}`,
              `  policy=valid revision=${policyRead.status === "ok" ? policyRead.value.revision : "none"}`,
            ],
          };
    }

    const inbox = confinedWithin(join(fh, "_inbox"), fh);
    const sourceInsideInbox = inbox !== null && confinedWithin(source, inbox) !== null;
    let sourceRemoved = false;

    withIngestMutationLock(root, () => {
      ensureOwnerIndexExists(fh, ownerId, ownerRootRel, ownerKind);
      const indexAbs = confinedWithin(join(fh, indexRel), fh);
      if (!indexAbs) fail(`owner index escapes filehub: ${indexRel}`);
      const st = lstatSync(indexAbs);
      if (st.isSymbolicLink() || !st.isFile()) fail(`invalid owner index: ${indexRel}`);
      accessSync(indexAbs, fsConstants.W_OK);
      const current = readFileSync(indexAbs, "utf-8");
      const updated = ensureReferenceIndexRow(current, reuse.referenceLine, {
        target: reuse.relLink,
        slug: reuse.authoritativeSlug,
        digest: reuse.digest,
      });
      if (updated.changed) {
        writeBytesAtomic(indexAbs, updated.content, st.mode & 0o777);
        const readBack = parseOwnerIndex(readFileSync(indexAbs, "utf-8"));
        const ok = readBack.references.some(
          (r) =>
            r.slug === reuse.authoritativeSlug &&
            r.digest?.algorithm === reuse.digest.algorithm &&
            r.digest?.value === reuse.digest.value,
        );
        if (!ok || readBack.issues.length) fail(`index readback failed after reference write: ${indexRel}`);
      }
      if (sourceInsideInbox && !retainSource && !bundle && existsSync(source)) {
        if (sha256File(source) === reuse.sourceHash) {
          unlinkSync(source);
          sourceRemoved = true;
        }
      }
    });

    recordClassificationReceipt(root, {
      source,
      owner,
      policyRevision: decision.policyRevision,
      decisionSource: decision.decisionSource,
      conceptId: decision.conceptId,
      ruleIds: decision.ruleIds,
      candidates: args.candidates ?? [],
      target: reuse.relLink,
      outcome: "referenced",
      authoritativeSlug: reuse.authoritativeSlug,
      evidence: [...decision.evidence, `reuse=${reuse.authoritativeOwner}:${reuse.authoritativeSlug}`],
    });

    const data = {
      outcome: "referenced",
      owner,
      authoritativeOwner: reuse.authoritativeOwner,
      authoritativeSlug: reuse.authoritativeSlug,
      indexPath: indexRel,
      referenceLine: reuse.referenceLine,
      digest: reuse.digest,
      sourceRemoved,
      sourceRetained: !sourceRemoved,
      classification: classificationSummary(decision),
    };
    return json
      ? { lines: [], data }
      : {
          lines: [
            `jspace: ok: referenced ${reuse.authoritativeSlug} (${reuse.authoritativeOwner}) in ${indexRel}${!sourceRemoved ? " (source retained)" : ""}`,
            `  ref=${reuse.referenceLine}`,
          ],
        };
  }

  const { ownerRootRel, policyRead, decision, context, plan } = planned;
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
      classification: classificationSummary(decision),
      context,
      policy: policyRead.status === "ok" ? { status: "valid", revision: policyRead.value.revision } : { status: "missing" },
    };
    return json
      ? { lines: [], data }
      : {
          lines: [
            `jspace: dry-run: would ingest ${plan.file} -> ${plan.target} (${plan.slug})`,
            `  owner=${plan.ownerKind}:${plan.ownerId} retainSource=${plan.retainSource === true}`,
            `  classification=${decision.decisionSource}${decision.conceptId ? ` concept=${decision.conceptId}` : ""}`,
            `  context=${context.contextState} produced_at=${context.producedAt} evidence=${context.evidenceStatus}${context.workstream ? ` workstream=${context.workstream}` : ""}`,
            `  policy=${policyRead.status === "ok" ? `valid revision=${policyRead.value.revision}` : "missing (legacy behavior)"}`,
          ],
        };
  }

  ensureOwnerIndexExists(fh, plan.ownerId, ownerRootRel, plan.ownerKind);
  const gbrain = deps.gbrain ?? realGbrain();
  const res = await ingestRun(root, plan, { ...deps, gbrain });
  const resData = (res.data && typeof res.data === "object" ? res.data : undefined) as Record<string, unknown> | undefined;
  const rawOutcome = typeof resData?.outcome === "string" ? resData.outcome : (res.exitCode ? "failed" : "committed");
  const receiptOutcome =
    rawOutcome === "committed" || rawOutcome === "staged_pending" || rawOutcome === "blocked" || rawOutcome === "duplicate"
      ? rawOutcome
      : "failed";
  recordClassificationReceipt(root, {
    source: plan.file,
    owner: `${plan.ownerKind}:${plan.ownerId}`,
    policyRevision: decision.policyRevision,
    decisionSource: decision.decisionSource,
    conceptId: decision.conceptId,
    ruleIds: decision.ruleIds,
    candidates: args.candidates ?? [],
    target: plan.target,
    outcome: receiptOutcome,
    ...(typeof resData?.reason === "string" ? { reason: resData.reason } : {}),
    evidence: decision.evidence,
  });

  let navRefresh: OwnerNavRefreshResult | undefined;
  if (res.exitCode === undefined && (rawOutcome === "committed" || rawOutcome === "duplicate")) {
    const policy = policyRead.status === "ok" ? policyRead.value : null;
    const pageCache = new Map<string, GbrainPage>();
    const justWritten = await gbrain.getPage(plan.slug).catch(() => null);
    if (justWritten?.ok) pageCache.set(plan.slug, justWritten.page);
    navRefresh = await withIngestMutationLockAsync(root, () =>
      refreshOwnerAssetNav(fh, ownerRootRel, { gbrain, policy, pageCache }),
    );
  }

  const extraLines: string[] = [];
  if (!json && res.exitCode === undefined) {
    if (context.degradedReasons.length > 0) {
      extraLines.push(
        `  info: context=${context.contextState} (${context.degradedReasons.join(", ")}); normal delivery continues without pending queue`,
      );
    }
    if (navRefresh?.status === "degraded") {
      extraLines.push(`  warning: owner nav refresh degraded (${navRefresh.detail ?? navRefresh.reason}); existing nav preserved`);
    } else if (navRefresh?.status === "conflict") {
      extraLines.push(`  warning: owner nav refresh skipped due to index conflict (${navRefresh.error})`);
    }
  }

  if (resData) {
    return {
      ...res,
      data: {
        ...resData,
        classification: classificationSummary(decision),
        context,
        ...(navRefresh ? { navRefresh } : {}),
      },
    };
  }
  return extraLines.length > 0 ? { ...res, lines: [...res.lines, ...extraLines] } : res;
}
