// application/ingest/use-cases.ts — single-entry asset ingest orchestration (`ingestRun`).
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import { bundleMemberPathIssue } from "../../core/contracts/asset-bundle.ts";
import { validateAssetEvidenceStatus, validateProducedAt, validateSupersedesSlug } from "../../core/contracts/asset-context.ts";
import type { GbrainContentOrigin, GbrainDeps, GbrainErrorCode } from "../../core/contracts/gbrain.ts";
import type { IngestBundleGbrainEvidence, IngestGbrainEvidence, IngestIndexEvidence, IngestJournal, IngestOwnerKind } from "../../core/contracts/ingest.ts";
import { provenanceTags } from "../../core/contracts/memory.ts";
import { findFrontmatterRange, parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import type { CmdResult } from "../commands/command.ts";
import { ensureCurrentIndexRow, isCurrentOwnershipLine, ownerRootFromIndexPath, ownershipRowMatchIssue, parseCurrentOwnershipLine, type ExpectedOwnershipRow } from "../filehub/index-parse.ts";
import { validateTargetAgainstPolicy } from "../filehub/classify.ts";
import { isBundleMetadataPath, isRestrictedPath } from "../filehub/path-policy.ts";
import { withIngestMutationLock, withPendingMutationLock } from "../lock.ts";
import { applyPending } from "../pending/apply.ts";
import { readEnvelopes, stageEnvelope } from "../pending/envelope.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { confinedWithin, resolveRealPath } from "../registry/helpers.ts";
import { localStamp } from "../time.ts";
import { sha256Of } from "../workspace/manifest.ts";
import { beginBundleIngest, completeBundleIngest, prepareBundlePlan, recordBundleGbrainCheckpoint, recordBundleIndexCheckpoint, runCreatedBundleCopy } from "./bundle.ts";
import { advanceIngest, beginIngest, completeIngest, completeRetryCommand, isCleanupPending, readJournal, readJournals, writeJournal, type IngestFileOps } from "./journal.ts";
import { resolveAssetOwner } from "./owner.ts";
import { readFilehubPolicy, requireReadableFilehubPolicy } from "../filehub/policy.ts";

export interface IngestBeginArgs {
  file: string; target: string; slug: string; ownerKind: IngestOwnerKind; ownerId: string;
  indexLine: string; bundle?: boolean; entry?: string;
}
export interface IngestRunArgs extends IngestBeginArgs {
  pageFile?: string; pageContent?: string; allowExternalSource?: boolean; retainSource?: boolean;
  origin?: GbrainContentOrigin; expectedRevision?: string; json?: boolean;
}
export interface IngestRunDeps { gbrain?: GbrainDeps; sleepMs?: (ms: number) => Promise<void>; }

const TRANSIENT_CODES = new Set<GbrainErrorCode>(["lock", "timeout", "process_error", "unknown", "write_pending"]);
const RETRY_DELAYS_MS = [250, 750] as const;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const errResult = (err: string, lines: string[], json: boolean, data?: Record<string, unknown>): CmdResult =>
  ({ exitCode: 1, errors: [err], lines: json ? [] : lines, ...(json && data ? { data } : {}) });

function filehubRoot(root: string): string {
  const cfg = resolveFilehubRoot(root);
  if (!cfg) fail(`no filehub registered for workbench ${root}; run "jspace project filehub init" first`);
  if (!existsSync(cfg)) fail(`registered filehub root does not exist: ${cfg}`);
  try { return resolveRealPath(cfg); } catch (e) { fail(`registered filehub root unreadable: ${cfg}: ${(e as Error).message}`); }
}

function filehubOps(root: string, allowExternal = false): IngestFileOps {
  const fh = filehubRoot(root);
  const inbox = confinedWithin(join(fh, "_inbox"), fh);
  const confined = (p: string, verb: string): string => {
    const real = confinedWithin(isAbsolute(p) ? p : resolve(p), fh);
    if (!real) fail(`refusing to ${verb} a file outside the filehub: ${p}`);
    return real;
  };
  return {
    copyFileExclusive: (src, dst) => {
      const s = allowExternal ? resolveRealPath(src) : confined(src, "copy"), t = confined(dst, "copy");
      mkdirSync(dirname(t), { recursive: true });
      copyFileSync(s, t, fsConstants.COPYFILE_EXCL);
    },
    unlink: (p) => {
      if (allowExternal && (!inbox || !confinedWithin(isAbsolute(p) ? p : resolve(p), inbox))) return;
      unlinkSync(confined(p, "remove"));
    },
    readIndex: (relPath) => readFileSync(confined(join(fh, relPath), "read"), "utf-8"),
  };
}

function resolveOwner(root: string, fh: string, kind: IngestOwnerKind, id: string): { ownerRootRel: string; indexPath: string } {
  const owner = resolveAssetOwner(root, fh, `${kind}:${id}`);
  const ownerRootRel = owner.ownerRootRel;
  const indexPath = `${ownerRootRel}/index.md`, indexAbs = join(fh, indexPath);
  if (kind === "project") return { ownerRootRel, indexPath };
  let iSt: ReturnType<typeof lstatSync>;
  try { iSt = lstatSync(indexAbs); } catch { fail(`${kind} index missing: ${indexPath}`); }
  if (iSt.isSymbolicLink() || !iSt.isFile()) fail(`invalid ${kind} index: ${indexPath}`);
  const { fields } = parseMarkdown(readFileSync(indexAbs, "utf-8"));
  if (fields.type && fields.type.trim() !== `${kind}-index`) fail(`${kind} index type must be "${kind}-index" or omitted`);
  const declOwner = (fields.owner ?? fields[kind] ?? "").trim();
  if (declOwner && declOwner !== id) fail(`${kind} index owner must be ${id}`);
  return { ownerRootRel, indexPath };
}

function prepareValidatedPlan(root: string, fh: string, args: IngestBeginArgs, allowExternal = false) {
  let source: string;
  if (allowExternal) {
    const abs = isAbsolute(args.file) ? args.file : resolve(args.file);
    const cleanupMatch = !existsSync(abs)
      ? readJournals(root).records.find((j) => isCleanupPending(j) && j.source === abs && j.ownerKind === args.ownerKind && j.ownerId === args.ownerId)
      : undefined;
    if (cleanupMatch) {
      source = cleanupMatch.source;
    } else {
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(abs); } catch { fail(`source does not exist: ${args.file}`); }
      if (st.isSymbolicLink()) fail(`source must not be a symlink: ${args.file}`);
      source = resolveRealPath(abs);
    }
  } else {
    const inbox = confinedWithin(join(fh, "_inbox"), fh);
    const confined = inbox ? confinedWithin(resolve(args.file), inbox) : null;
    if (!confined) fail(`source must be inside _inbox: ${args.file}`);
    source = confined;
  }

  const owner = resolveOwner(root, fh, args.ownerKind, args.ownerId);
  const bundle = args.bundle === true;
  if (bundle && !args.entry?.trim()) fail("--bundle requires --entry <rel>");
  if (!bundle && args.entry !== undefined) fail("--entry is only valid with --bundle");

  const target = confinedWithin(isAbsolute(args.target) ? args.target : join(fh, args.target), fh);
  if (!target || target === fh) fail(`invalid target under filehub: ${args.target}`);
  const rel = relative(fh, target).replace(/\\/g, "/");
  if (!rel.startsWith(`${owner.ownerRootRel}/`) || (bundle && rel === owner.ownerRootRel)) fail(`target must live inside ${owner.ownerRootRel}/`);
  if (rel === owner.indexPath || basename(rel) === "index.md") fail(`target must not replace owner index: ${rel}`);

  const slugParts = args.slug.split("/");
  if (slugParts.some((p) => !p || p === "." || p === "..") || slugParts[0] !== "assets" || slugParts[1] !== args.ownerId || (bundle ? slugParts.length !== 3 : slugParts.length < 3)) {
    fail(`invalid slug for ${args.ownerId}: ${args.slug}`);
  }

  let entry = "";
  if (bundle) {
    entry = args.entry!.replace(/\\/g, "/").replace(/^\.\//, "");
    const eIssue = bundleMemberPathIssue(entry);
    if (eIssue || isRestrictedPath(entry) || isBundleMetadataPath(entry)) fail(`invalid --entry: ${eIssue ?? "restricted"}`);
    if (rel.includes("/.jspace/") || rel.endsWith("/.jspace")) fail("bundle root must not overlap .jspace");
  }

  const expectedRelPath = bundle ? `${rel}/${entry}` : rel;
  const expectedRow: ExpectedOwnershipRow = { ownerRoot: owner.ownerRootRel, relPath: expectedRelPath, slug: args.slug };
  const parsed = parseCurrentOwnershipLine(args.indexLine);
  if (!parsed) fail("--index-line must be a 4-column current ownership table row");
  const rowIssue = ownershipRowMatchIssue(parsed, expectedRow);
  if (rowIssue) fail(`--index-line does not match planned asset: ${rowIssue}`);

  return { kind: (bundle ? "bundle" : "single") as "bundle" | "single", source, owner, target, relPath: rel, entry, expectedRelPath, expectedRow };
}

const expectedPageRelPath = (j: IngestJournal, fh: string): string =>
  j.schema_version === 3 ? `${relative(fh, j.target).replace(/\\/g, "/")}/${j.relPath}` : j.relPath;

function requireAssetMetadata(j: IngestJournal, content: string, fh: string) {
  const { fields, tags } = parseMarkdown(content);
  if (fields.project !== j.ownerId) fail(`gbrain page project must be ${j.ownerId}`);
  const pageRelPath = expectedPageRelPath(j, fh);
  if (fields.rel_path !== pageRelPath) fail(`gbrain page rel_path must be ${pageRelPath}`);
  if (fields.owner_kind && fields.owner_kind !== j.ownerKind) fail(`gbrain page owner_kind must be ${j.ownerKind}`);
  if (fields.produced_at !== undefined) {
    const err = validateProducedAt(fields.produced_at);
    if (err) fail(`gbrain page produced_at invalid (${fields.produced_at}): ${err}`);
  }
  if (fields.evidence_status !== undefined) {
    const err = validateAssetEvidenceStatus(fields.evidence_status);
    if (err) fail(`gbrain page evidence_status invalid (${fields.evidence_status}): ${err}`);
  }
  if (fields.supersedes !== undefined) {
    const err = validateSupersedesSlug(fields.supersedes, j.slug);
    if (err) fail(`gbrain page supersedes invalid (${fields.supersedes}): ${err}`);
  }
  const d = fields.source_sha256;
  if (d !== undefined && (!/^[0-9a-f]{64}$/.test(d) || d !== j.targetHash)) fail("gbrain page source_sha256 invalid or mismatches targetHash");
  if (j.gbrainEvidence?.sourceSha256 && d !== j.gbrainEvidence.sourceSha256) fail("gbrain page source_sha256 changed after checkpoint");
  if (!tags.includes("asset") || provenanceTags(tags).length !== 1) fail("gbrain asset page requires asset + unique source tag");

  let bundle: Omit<IngestBundleGbrainEvidence, "verifiedAt" | "revision" | "contentHash" | "slug" | "ownerKind" | "ownerId" | "relPath" | "tags" | "sourceSha256"> | undefined;
  if (j.schema_version === 3) {
    const rootRel = relative(fh, j.target).replace(/\\/g, "/");
    if (fields.asset_kind !== "bundle" || !d) fail("gbrain bundle page requires asset_kind=bundle and source_sha256");
    for (const [k, v] of [["bundle_root", rootRel], ["bundle_manifest", j.manifestRelPath], ["bundle_sha256", j.aggregateSha256], ["bundle_manifest_sha256", j.manifestSha256]] as const) {
      if (fields[k] !== v) fail(`gbrain bundle page ${k} must equal ${v}`);
    }
    bundle = { assetKind: "bundle", bundleRoot: rootRel, bundleManifest: j.manifestRelPath, bundleSha256: j.aggregateSha256, bundleManifestSha256: j.manifestSha256 };
  } else if (fields.asset_kind === "bundle") {
    fail("asset_kind bundle is only valid for bundle ingest");
  }
  return { tags, ...(d !== undefined ? { sourceSha256: d } : {}), ...(bundle ? { bundle } : {}) };
}

async function verifyGbrainPage(j: IngestJournal, gbrain: GbrainDeps, fh: string): Promise<IngestGbrainEvidence | IngestBundleGbrainEvidence> {
  const res = await gbrain.getPage(j.slug);
  if (!res.ok) fail(`gbrain readback failed for ${j.slug}: ${res.code}: ${res.message}`);
  const p = res.page;
  if (p.slug !== j.slug) fail(`gbrain readback returned ${p.slug}, expected ${j.slug}`);
  const meta = requireAssetMetadata(j, p.content, fh);
  if (!p.tags.includes("asset") || p.tags.filter((t) => t === "source:session" || t === "source:cron").length !== 1) {
    fail("gbrain metadata tags require asset + unique source tag");
  }
  const rel = expectedPageRelPath(j, fh);
  if (j.ownerKind === "project" && !rel.startsWith("projects/")) fail(`project asset rel_path must begin with projects/: ${rel}`);
  if (j.ownerKind === "area" && !rel.startsWith(`areas/${j.ownerId}/`)) fail(`area asset rel_path must begin with areas/${j.ownerId}/: ${rel}`);
  if (j.ownerKind === "resource" && !rel.startsWith(`resources/${j.ownerId}/`)) fail(`resource asset rel_path must begin with resources/${j.ownerId}/: ${rel}`);
  return {
    verifiedAt: localStamp(), revision: p.revision, contentHash: p.contentHash,
    slug: p.slug, ownerKind: j.ownerKind, ownerId: j.ownerId, relPath: j.relPath,
    tags: [...new Set([...p.tags, ...meta.tags])],
    ...(meta.sourceSha256 !== undefined ? { sourceSha256: meta.sourceSha256 } : {}),
    ...(meta.bundle ?? {}),
  };
}

function readConfinedIndex(fh: string, indexPath: string) {
  const abs = join(fh, indexPath), confined = confinedWithin(abs, fh);
  if (!confined) fail(`owner index escapes filehub: ${indexPath}`);
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch { fail(`owner index is missing: ${indexPath}`); }
  if (st.isSymbolicLink() || !st.isFile()) fail(`invalid owner index: ${indexPath}`);
  try { accessSync(confined, fsConstants.W_OK); } catch { fail(`owner index not writable: ${indexPath}`); }
  return { absPath: confined, content: readFileSync(confined, "utf-8"), mode: st.mode & 0o777, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
}

function writeConfinedIndex(fh: string, indexPath: string, indexEntry: string, expectedRow: ExpectedOwnershipRow): void {
  const cur = readConfinedIndex(fh, indexPath);
  const next = ensureCurrentIndexRow(cur.content, indexEntry, expectedRow);
  if (!next.changed) return;
  const st = lstatSync(cur.absPath);
  if (st.isSymbolicLink() || !st.isFile() || st.ino !== cur.ino || st.size !== cur.size || st.mtimeMs !== cur.mtimeMs) {
    fail(`owner index changed concurrently during ingest: ${indexPath}`);
  }
  writeBytesAtomic(cur.absPath, next.content, cur.mode);
}

function stampFrontmatter(raw: string, j: IngestJournal, fh: string): string {
  const fm = findFrontmatterRange(raw);
  if (!fm || !j.targetHash) fail("invalid page frontmatter or missing targetHash");
  const { fields } = parseMarkdown(raw);
  const pairs: Array<[string, string]> = [["source_sha256", j.targetHash]];
  if (j.schema_version === 3) {
    pairs.push(["asset_kind", "bundle"], ["bundle_root", relative(fh, j.target).replace(/\\/g, "/")], ["bundle_manifest", j.manifestRelPath], ["bundle_sha256", j.aggregateSha256], ["bundle_manifest_sha256", j.manifestSha256]);
  }
  const inject: string[] = [];
  for (const [k, v] of pairs) {
    if (fields[k] !== undefined) {
      if (fields[k] !== v) fail(k === "source_sha256" ? "gbrain page source_sha256 must equal the journal targetHash" : `gbrain bundle page ${k} must equal ${v}`);
    } else inject.push(`${k}: ${v}`);
  }
  let stamped = raw;
  if (inject.length) {
    const eol = raw.includes("\r\n") ? "\r\n" : "\n", before = raw.slice(0, fm.closeLineStart);
    stamped = before + (before && !before.endsWith("\n") && !before.endsWith("\r") ? eol : "") + inject.join(eol) + eol + raw.slice(fm.closeLineStart);
  }
  requireAssetMetadata(j, stamped, fh);
  return stamped;
}

async function ensureGbrainStep(
  root: string, j: IngestJournal, pageContent: string, args: IngestRunArgs, fh: string, gbrain: GbrainDeps, sleepMs: (ms: number) => Promise<void>,
): Promise<CmdResult | null> {
  const contentHash = sha256Of(pageContent);
  const env = readEnvelopes(root).records.find((e) => e.status === "staged" && e.producer === "asset-ingest" && e.slug === j.slug && e.contentHash === contentHash);
  let resolved = false;
  if (env) {
    const applied = await applyPending(root, gbrain, env.id);
    if (applied.applied.length || applied.recovered.length) resolved = true;
    else if (applied.terminal.length) {
      return errResult(`ingest ${j.id}: pending envelope ${env.id} reached terminal_failed`, [`jspace: ingest ${j.id}: gbrain write conflicted`], args.json === true, { outcome: "pending_terminal", journalId: j.id, pendingId: env.id, status: "staged" });
    } else {
      return errResult(`ingest ${j.id}: gbrain unavailable; staged pending write ${env.id}`, [`jspace: ingest ${j.id}: staged target + pending ${env.id}`], args.json === true, { outcome: "staged_pending", journalId: j.id, pendingId: env.id, status: "staged", reason: "busy" });
    }
  }
  if (!resolved && args.expectedRevision === undefined) {
    const pre = await gbrain.getPage(j.slug);
    if (pre.ok) {
      let same = false;
      try {
        const m = requireAssetMetadata(j, pre.page.content, fh);
        same = pre.page.tags.includes("asset") && pre.page.tags.filter((t) => t === "source:session" || t === "source:cron").length === 1 && (m.sourceSha256 === j.targetHash || sha256Of(pre.page.content) === contentHash);
      } catch { same = false; }
      if (same) resolved = true;
      else return errResult(`ingest ${j.id}: gbrain page ${j.slug} already exists`, [`jspace: ingest ${j.id}: gbrain page ${j.slug} already exists`], args.json === true, { outcome: "gbrain_conflict", journalId: j.id, slug: j.slug, status: "staged" });
    } else if (pre.code !== "not_found" && !TRANSIENT_CODES.has(pre.code)) {
      return errResult(`ingest ${j.id}: gbrain preflight failed (${pre.code}): ${pre.message}`, [`jspace: ingest ${j.id}: gbrain preflight failed`], args.json === true, { outcome: "gbrain_error", journalId: j.id, code: pre.code, status: "staged" });
    }
  }
  if (!resolved) {
    let requestId: string = j.gbrainRequestId ?? "";
    if (requestId) {
      const priorRec = await gbrain.getWriteRequest(requestId);
      if (priorRec.ok && priorRec.receipt.state === "committed") resolved = true;
    }
    if (!resolved) {
      requestId = requestId || crypto.randomUUID();
      if (j.gbrainRequestId !== requestId) {
        withIngestMutationLock(root, () => {
          const cur = readJournal(root, j.id);
          if (cur.status === "staged" && !cur.gbrainRequestId) {
            writeJournal(root, { ...cur, gbrainRequestId: requestId, updatedAt: localStamp() });
          }
        });
      }
    }
    const origin: GbrainContentOrigin = args.origin ?? "inferred";
    let lastError = "unknown gbrain error";
    for (let i = 0; !resolved && i <= RETRY_DELAYS_MS.length; i++) {
      if (i > 0) {
        await sleepMs(RETRY_DELAYS_MS[i - 1]!);
        const rec = await gbrain.getWriteRequest(requestId);
        if (rec.ok && rec.receipt.state === "committed") { resolved = true; break; }
      }
      const put = await gbrain.putPage({
        slug: j.slug, content: pageContent, requestId, contentOrigin: origin, sourceId: `jspace:ingest:${j.id}`,
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
      if (put.ok) { resolved = true; break; }
      lastError = `${put.code}: ${put.message}`;
      if (!TRANSIENT_CODES.has(put.code)) {
        return errResult(`ingest ${j.id}: gbrain put_page failed (${put.code}): ${put.message}`, [`jspace: ingest ${j.id}: gbrain write failed (${lastError})`], args.json === true, { outcome: "gbrain_error", journalId: j.id, code: put.code, status: "staged" });
      }
    }
    if (!resolved) {
      const stagedEnv = withPendingMutationLock(root, () => stageEnvelope(root, {
        requestId, producer: "asset-ingest", slug: j.slug, content: pageContent,
        intent: args.expectedRevision !== undefined ? "replace" : "create", contentOrigin: origin,
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      }));
      return errResult(`ingest ${j.id}: gbrain unavailable (${lastError}); staged pending write ${stagedEnv.id}`, [`jspace: ingest ${j.id}: staged target + pending ${stagedEnv.id}`], args.json === true, { outcome: "staged_pending", journalId: j.id, pendingId: stagedEnv.id, status: "staged", reason: lastError });
    }
  }
  if (j.schema_version === 3) {
    const ev = await verifyGbrainPage(j, gbrain, fh);
    if (!("assetKind" in ev) || ev.assetKind !== "bundle") fail(`ingest ${j.id}: bundle readback missing bundle fields`);
    recordBundleGbrainCheckpoint(root, j.id, ev);
  } else {
    await advanceIngest(root, j.id, "gbrain", (rec) => verifyGbrainPage(rec, gbrain, fh));
  }
  return null;
}

export async function ingestRun(root: string, args: IngestRunArgs, deps: IngestRunDeps = {}): Promise<CmdResult> {
  const gbrain = deps.gbrain ?? realGbrain(), sleepMs = deps.sleepMs ?? defaultSleep, fh = filehubRoot(root);
  const policyRead = requireReadableFilehubPolicy(fh);
  const allowExternal = args.allowExternalSource === true, json = args.json === true;
  const plan = prepareValidatedPlan(root, fh, args, allowExternal);
  if (policyRead.status === "ok") {
    const policyIssue = validateTargetAgainstPolicy(policyRead.value, `${args.ownerKind}:${args.ownerId}`, plan.owner.ownerRootRel, plan.relPath);
    if (policyIssue) fail(policyIssue);
  }
  const inbox = confinedWithin(join(fh, "_inbox"), fh);
  const sourceInsideInbox = inbox !== null && confinedWithin(plan.source, inbox) !== null;
  const ops = filehubOps(root, allowExternal && !sourceInsideInbox);

  try { ensureCurrentIndexRow(readConfinedIndex(fh, plan.owner.indexPath).content, args.indexLine, plan.expectedRow); }
  catch (e) { fail(`owner index preflight failed for ${plan.owner.indexPath}: ${(e as Error).message}`); }

  const rawPage = args.pageContent ?? (args.pageFile && existsSync(args.pageFile) ? readFileSync(args.pageFile, "utf-8") : fail("missing pageContent or readable --page-file"));
  if (!findFrontmatterRange(rawPage)) fail("page-file must start with YAML frontmatter");
  const { fields, tags } = parseMarkdown(rawPage);
  if (fields.project !== args.ownerId || (fields.owner_kind && fields.owner_kind !== args.ownerKind) || fields.rel_path !== plan.expectedRelPath) {
    fail("gbrain page project/owner_kind/rel_path mismatch");
  }
  if (!tags.includes("asset")) fail("gbrain asset page tags must include asset");
  if (provenanceTags(tags).length !== 1) fail("gbrain page requires unique source tag");
  if (fields.source_sha256 && !/^[0-9a-f]{64}$/.test(fields.source_sha256)) fail("gbrain page source_sha256 invalid");
  if (plan.kind === "single" && fields.asset_kind === "bundle") fail("asset_kind bundle invalid for single ingest");

  let journal: IngestJournal;
  if (plan.kind === "bundle") {
    const bp = prepareBundlePlan({ source: plan.source, target: plan.target, ownerRootRel: plan.owner.ownerRootRel, rootRelPath: plan.relPath, entry: plan.entry, ownerKind: args.ownerKind, ownerId: args.ownerId, slug: args.slug, indexPath: plan.owner.indexPath, indexEntry: args.indexLine });
    const begin = beginBundleIngest(root, bp, fh);
    if (begin.kind === "duplicate") return { lines: json ? [] : [`jspace: ok: already archived as verified bundle (${begin.journal?.id})`], ...(json ? { data: { outcome: "duplicate", journalId: begin.journal?.id, sourceRetained: begin.journal?.source } } : {}) };
    if (begin.kind !== "created" && begin.kind !== "resume") {
      const msg = begin.message ?? `bundle ingest ${begin.kind}: ${plan.target}`;
      return errResult(msg, [`jspace: ingest bundle ${begin.kind}: ${msg}`], json, { outcome: begin.kind, ...(begin.journal ? { journalId: begin.journal.id } : {}), ...(begin.message ? { reason: begin.message } : {}) });
    }
    journal = begin.journal!;
    if (begin.kind === "created") {
      const copy = runCreatedBundleCopy(root, begin.journal!, fh);
      if (copy.kind === "failed") {
        return errResult(`ingest ${journal.id}: bundle copy failed: ${copy.error?.message ?? "unknown"}`, [`jspace: ingest ${journal.id}: bundle copy did not finish; re-run "jspace add"`], json, { outcome: "copy_failed", journalId: journal.id, status: "failed" });
      }
      journal = readJournal(root, journal.id);
    }
  } else {
    const begin = beginIngest(root, { source: plan.source, target: plan.target, relPath: plan.relPath, ownerKind: args.ownerKind, ownerId: args.ownerId, slug: args.slug, indexPath: plan.owner.indexPath, indexEntry: args.indexLine }, ops);
    if (begin.kind === "target-exists") return errResult(`ingest target already exists: ${plan.target}`, [`jspace: ingest conflict: target already exists: ${plan.target}`], json, { outcome: "target_exists", target: plan.target });
    if (begin.kind === "duplicate") return { lines: json ? [] : [`jspace: ok: already ingested (${begin.journal.id})`], ...(json ? { data: { outcome: "duplicate", journalId: begin.journal.id } } : {}) };
    if (begin.kind === "failed") return errResult(`ingest ${begin.journal.id} is already failed`, [`jspace: ingest ${begin.journal.id}: failed`], json, { outcome: "failed", journalId: begin.journal.id, failedStep: begin.journal.failedStep });
    if (begin.kind === "cleanup-pending") journal = begin.journal;
    else journal = begin.journal;
  }

  const pageContent = stampFrontmatter(rawPage, journal, fh);
  if (journal.status === "staged") {
    const halted = await ensureGbrainStep(root, journal, pageContent, args, fh, gbrain, sleepMs);
    if (halted) return halted;
    journal = readJournal(root, journal.id);
  }
  if (journal.status === "gbrain") {
    writeConfinedIndex(fh, journal.indexPath, journal.indexEntry, plan.expectedRow);
    const verifyIdx = (r: IngestJournal): IngestIndexEvidence => {
      const c = ops.readIndex(r.indexPath), expRel = expectedPageRelPath(r, fh);
      if (!isCurrentOwnershipLine(c, r.indexEntry, { ownerRoot: ownerRootFromIndexPath(r.indexPath), relPath: expRel, slug: r.slug })) fail(`index ${r.indexPath} missing planned row`);
      return { verifiedAt: localStamp(), path: r.indexPath, contentHash: createHash("sha256").update(c).digest("hex"), line: r.indexEntry };
    };
    if (journal.schema_version === 3) recordBundleIndexCheckpoint(root, journal.id, verifyIdx(journal));
    else await advanceIngest(root, journal.id, "index", (r) => Promise.resolve(verifyIdx(r)));
    journal = readJournal(root, journal.id);
  }
  if (journal.status === "index" || isCleanupPending(journal)) {
    const refreshed = await verifyGbrainPage(journal, gbrain, fh);
    if (journal.schema_version === 3) {
      if (!("assetKind" in refreshed) || refreshed.assetKind !== "bundle") fail(`ingest ${journal.id}: missing bundle fields`);
      const done = completeBundleIngest(root, journal.id, fh, ops.readIndex, refreshed);
      if (done.kind === "blocked") return errResult(`ingest ${journal.id}: ${done.error.message}`, [`jspace: ingest ${journal.id}: blocked: ${done.error.message}`], json, { outcome: "blocked", journalId: journal.id, reason: done.error.message, sourceRetained: true });
      const data = { outcome: "committed", journalId: journal.id, status: "committed", owner: `${journal.ownerKind}:${journal.ownerId}`, slug: journal.slug, indexPath: journal.indexPath, target: journal.target, sourceRetained: done.journal.source };
      return { lines: json ? [] : [`jspace: ok: ingest ${journal.id} -> committed`, `  slug=${journal.slug} index=${journal.indexPath}`, `  source_retained: ${done.journal.source}`], ...(json ? { data } : {}) };
    }
    if ("assetKind" in refreshed) fail(`ingest ${journal.id}: schema-2 cannot carry bundle evidence`);
    const retainSource = args.retainSource === true;
    const done = completeIngest(root, journal.id, ops, undefined, refreshed, {
      retainSource,
      externalSource: !sourceInsideInbox,
    });
    if (done.kind === "blocked") return errResult(`ingest ${journal.id}: ${done.error.message}`, [`jspace: ingest ${journal.id}: blocked: ${done.error.message}`], json, { outcome: "blocked", journalId: journal.id, reason: done.error.message });
    if (done.kind === "cleanup-pending") return errResult(`ingest ${journal.id}: source cleanup failed: ${done.error.message}`, [`jspace: ingest ${journal.id}: cleanup pending; ${completeRetryCommand(journal.id)}`], json, { outcome: "cleanup_pending", journalId: journal.id, retry: completeRetryCommand(journal.id) });
    const sourceRemoved = sourceInsideInbox && !retainSource;
    const data = { outcome: "committed", journalId: journal.id, status: "committed", owner: `${journal.ownerKind}:${journal.ownerId}`, slug: journal.slug, indexPath: journal.indexPath, target: journal.target, sourceRemoved, sourceRetained: !sourceRemoved };
    return { lines: json ? [] : [`jspace: ok: ingest ${journal.id} -> committed`, `  slug=${journal.slug} index=${journal.indexPath} target=${journal.relPath}${!sourceRemoved ? " (source retained)" : ""}`], ...(json ? { data } : {}) };
  }
  fail(`ingest ${journal.id}: unexpected journal state ${journal.status}`);
}

export async function reconcileIngestBySlug(
  root: string,
  slug: string,
  gbrain: GbrainDeps,
): Promise<{ reconciled: number; warnings: string[] }> {
  const fh = resolveFilehubRoot(root);
  if (!fh || !existsSync(fh)) return { reconciled: 0, warnings: [] };
  const fhReal = resolveRealPath(fh);
  const policyRead = readFilehubPolicy(fhReal);
  if (policyRead.status === "invalid") {
    return { reconciled: 0, warnings: [`filehub policy invalid: ${policyRead.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`] };
  }
  const inbox = confinedWithin(join(fhReal, "_inbox"), fhReal);
  const matching = readJournals(root).records.filter(
    (j) => j.slug === slug && (j.status === "staged" || j.status === "gbrain" || j.status === "index" || isCleanupPending(j)),
  );
  let reconciled = 0;
  const warnings: string[] = [];
  for (let journal of matching) {
    try {
      const sourceInsideInbox = inbox !== null && confinedWithin(journal.source, inbox) !== null;
      const ops = filehubOps(root, !sourceInsideInbox);
      const expRel = expectedPageRelPath(journal, fhReal);
      const expectedRow: ExpectedOwnershipRow = { ownerRoot: ownerRootFromIndexPath(journal.indexPath), relPath: expRel, slug: journal.slug };
      if (journal.status === "staged") {
        const ev = await verifyGbrainPage(journal, gbrain, fhReal);
        if (journal.schema_version === 3) {
          if (!("assetKind" in ev) || ev.assetKind !== "bundle") throw new Error("missing bundle fields");
          recordBundleGbrainCheckpoint(root, journal.id, ev);
        } else {
          await advanceIngest(root, journal.id, "gbrain", () => Promise.resolve(ev));
        }
        journal = readJournal(root, journal.id);
      }
      if (journal.status === "gbrain") {
        writeConfinedIndex(fhReal, journal.indexPath, journal.indexEntry, expectedRow);
        const verifyIdx = (r: IngestJournal): IngestIndexEvidence => {
          const c = ops.readIndex(r.indexPath);
          if (!isCurrentOwnershipLine(c, r.indexEntry, expectedRow)) throw new Error(`index ${r.indexPath} missing planned row`);
          return { verifiedAt: localStamp(), path: r.indexPath, contentHash: createHash("sha256").update(c).digest("hex"), line: r.indexEntry };
        };
        if (journal.schema_version === 3) recordBundleIndexCheckpoint(root, journal.id, verifyIdx(journal));
        else await advanceIngest(root, journal.id, "index", (r) => Promise.resolve(verifyIdx(r)));
        journal = readJournal(root, journal.id);
      }
      if (journal.status === "index" || isCleanupPending(journal)) {
        const refreshed = await verifyGbrainPage(journal, gbrain, fhReal);
        if (journal.schema_version === 3) {
          if (!("assetKind" in refreshed) || refreshed.assetKind !== "bundle") throw new Error("missing bundle fields");
          const done = completeBundleIngest(root, journal.id, fhReal, ops.readIndex, refreshed);
          if (done.kind === "blocked") warnings.push(`ingest ${journal.id}: ${done.error.message}`);
          else reconciled++;
        } else {
          if ("assetKind" in refreshed) throw new Error("schema-2 cannot carry bundle evidence");
          const done = completeIngest(root, journal.id, ops, undefined, refreshed, { externalSource: !sourceInsideInbox });
          if (done.kind !== "committed") warnings.push(`ingest ${journal.id}: ${done.error.message}`);
          else reconciled++;
        }
      }
    } catch (e) {
      warnings.push(`ingest ${journal.id} reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { reconciled, warnings };
}
