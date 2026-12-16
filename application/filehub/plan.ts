// application/filehub/plan.ts — read-only FileHub governance plan builder & staleness checker.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import type { CheckFinding } from "../../core/contracts/check.ts";
import {
  computeFilehubPlanDigest,
  type FilehubGovernancePlanV1,
  type FilehubPlanActionKind,
  type FilehubPlanConfidence,
  type FilehubPlanItem,
  type FilehubPlanRisk,
} from "../../core/contracts/filehub-plan.ts";
import { CONFIG_DIR } from "../../core/contracts/files.ts";
import type { GbrainDeps } from "../../core/contracts/gbrain.ts";
import {
  auditFilehubStore,
  type FilehubCheckInput,
  type FilehubCheckOptions,
} from "../diagnostics/deep-audit.ts";
import { localStamp } from "../time.ts";
import { scanBundleTree } from "./bundle.ts";
import { parseOwnerIndex } from "./index-parse.ts";
import { checkPathExcluded, filehubPathInScope, filehubPathIntersectsScope, filehubPlainPath, filehubScopePrefix, filehubTreeTouchesExcluded } from "./path-policy.ts";
import type { FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import { readFilehubPolicy } from "./policy.ts";

export interface FilehubPlanOptions extends FilehubCheckOptions {
  scope?: string;
}

export const FILEHUB_PLANS_DIR = join(CONFIG_DIR, "state", "filehub-plans");

export const FILEHUB_UNVERIFIED_BOUNDARIES = [
  "non-markdown external references (CAD, Office, OS links) are not verified",
  "GBrain external backup boundary is managed outside FileHub unless verified via --backup-dir with --include-gbrain",
  "no cross-store atomic transaction or whole-batch automatic rollback; resume per item from migration journal",
] as const;

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function safeFileSha256(absPath: string): string | undefined {
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return sha256Hex(readFileSync(absPath));
  } catch {
    return undefined;
  }
}

function ownerRootFromPath(relPath: string): string {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length >= 2 && (parts[0] === "projects" || parts[0] === "areas" || parts[0] === "resources")) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? "";
}

function ownerTagFromPath(relPath: string): string {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length >= 2) {
    if (parts[0] === "projects") return `project:${parts[1]}`;
    if (parts[0] === "areas") return `area:${parts[1]}`;
    if (parts[0] === "resources") return `resource:${parts[1]}`;
  }
  return "filehub";
}

function collectKnownReferences(rootReal: string, policy: FilehubPolicy | null, opts: FilehubPlanOptions): Map<string, Set<string>> {
  const refsByTargetOrSlug = new Map<string, Set<string>>();
  const addRef = (key: string, refSource: string): void => {
    const set = refsByTargetOrSlug.get(key) ?? new Set<string>();
    set.add(refSource);
    refsByTargetOrSlug.set(key, set);
  };
  for (const domain of ["projects", "areas", "resources"]) {
    if (!filehubPathIntersectsScope(domain, opts.readScopePrefix) || checkPathExcluded(policy, opts, domain, true)) continue;
    const domainAbs = filehubPlainPath(rootReal, domain);
    if (!domainAbs) continue;
    let entries: string[];
    try { entries = readdirSync(domainAbs); } catch { continue; }
    for (const ownerName of entries) {
      if (ownerName.startsWith(".")) continue;
      const ownerRootRel = `${domain}/${ownerName}`;
      const indexRel = `${ownerRootRel}/index.md`;
      if (!filehubPathIntersectsScope(ownerRootRel, opts.readScopePrefix) ||
          checkPathExcluded(policy, opts, ownerRootRel, true) ||
          checkPathExcluded(policy, opts, indexRel, false)) continue;
      const indexAbs = filehubPlainPath(rootReal, indexRel);
      if (!indexAbs) continue;
      try {
        const st = lstatSync(indexAbs);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const parsed = parseOwnerIndex(readFileSync(indexAbs, "utf-8"));
        for (const r of parsed.references) {
          if (r.kind === "relative") {
            const targetRel = posix.normalize(posix.join(ownerRootRel, r.target.split("#")[0] ?? ""));
            addRef(`path:${targetRel}`, `${indexRel}:${r.line}`);
          }
          if (r.slug) addRef(`slug:${r.slug}`, `${indexRel}:${r.line}`);
        }
      } catch { /* skip unreadable */ }
    }
  }
  return refsByTargetOrSlug;
}

function mapFindingToAction(f: CheckFinding): {
  action: FilehubPlanActionKind;
  confidence: FilehubPlanConfidence;
  risk: FilehubPlanRisk;
  targetPath?: string;
  conceptId?: string;
} | null {
  switch (f.code) {
    case "asset.unindexed":
      return { action: "register_unindexed", confidence: "deterministic", risk: "low" };
    case "filehub.structure.synonym_dir": {
      const m = f.message.match(/concept "([^"]+)" \(canonical segment "([^"]+)"\)/);
      const conceptId = m?.[1];
      const segment = m?.[2];
      const ownerRoot = f.path ? ownerRootFromPath(f.path) : "";
      const targetPath = ownerRoot && segment ? `${ownerRoot}/${segment}` : undefined;
      return {
        action: "merge_synonym_dir",
        confidence: "candidate",
        risk: "medium",
        ...(targetPath ? { targetPath } : {}),
        ...(conceptId ? { conceptId } : {}),
      };
    }
    case "filehub.structure.deprecated_concept": {
      const m = f.message.match(/concept "([^"]+)"(?: \(replacement: "([^"]+)"\))?/);
      return {
        action: "relocate_concept",
        confidence: m?.[2] ? "deterministic" : "candidate",
        risk: "medium",
        ...(m?.[2] ? { conceptId: m[2] } : m?.[1] ? { conceptId: m[1] } : {}),
      };
    }
    case "filehub.structure.unapproved_dir":
    case "filehub.top_level.nonstandard_dir":
    case "filehub.top_level.loose_file":
      return { action: "review_structure", confidence: "candidate", risk: "medium" };
    case "asset.reference_broken":
    case "asset.reference_digest_mismatch":
      return { action: "repair_reference", confidence: "deterministic", risk: "low" };
    case "filehub.structure.duplicate_content":
      return { action: "dedupe_reference", confidence: "candidate", risk: "medium" };
    case "filehub.structure.empty_dir":
    case "filehub.top_level.empty_dir":
      return { action: "review_empty_dir", confidence: "candidate", risk: "low" };
    case "filehub.structure.depth_hint":
    case "filehub.structure.width_hint":
      return { action: "review_structure", confidence: "candidate", risk: "low" };
    case "asset.context_placeholder":
      return { action: "enrich_context", confidence: "candidate", risk: "low" };
    case "asset.version_status_mismatch":
      return { action: "enrich_context", confidence: "candidate", risk: "medium" };
    case "filehub.owner_nav_stale":
      return { action: "review_structure", confidence: "deterministic", risk: "low" };
    case "filehub.owner_root_pileup":
      return { action: "review_structure", confidence: "candidate", risk: "low" };
    default:
      return null;
  }
}

function collectDirectoryMemberHashes(rootReal: string, relDir: string, policy: FilehubPolicy | null, opts: FilehubPlanOptions): Record<string, string> | undefined {
  const dirAbs = filehubPlainPath(rootReal, relDir);
  if (!dirAbs) return undefined;
  try {
    const st = lstatSync(dirAbs);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const out: Record<string, string> = {};
  const walk = (abs: string, curRel: string) => {
    let names: string[];
    try {
      names = readdirSync(abs).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "index.md" || name === "README.md") continue;
      const childAbs = join(abs, name);
      const childRel = `${curRel}/${name}`.replace(/\\/g, "/");
      try {
        const st = lstatSync(childAbs);
        if (st.isSymbolicLink() || checkPathExcluded(policy, opts, childRel, st.isDirectory())) continue;
        if (st.isDirectory()) walk(childAbs, childRel);
        else if (st.isFile()) {
          const digest = safeFileSha256(childAbs);
          if (digest) out[childRel] = digest;
        }
      } catch {
        /* skip unreadable */
      }
    }
  };
  walk(dirAbs, relDir.replace(/\\/g, "/").replace(/\/+$/, ""));
  return out;
}

export async function buildFilehubPlan(
  gbrain: GbrainDeps,
  input: FilehubCheckInput,
  opts: FilehubPlanOptions = {},
): Promise<FilehubGovernancePlanV1> {
  const report = await auditFilehubStore(gbrain, input, opts);
  const rootReal = input.root && existsSync(input.root) ? realpathSync(input.root) : null;
  const policyRead = rootReal ? readFilehubPolicy(rootReal) : null;
  const policy = policyRead?.status === "ok" ? policyRead.value : null;
  const policyRevision = policy?.revision ?? null;
  const scopePrefix = filehubScopePrefix(opts.scope);
  const refsIndex = rootReal ? collectKnownReferences(rootReal, policy, opts) : new Map<string, Set<string>>();

  const candidates: FilehubPlanItem[] = [];
  for (const finding of report.findings) {
    const mapped = mapFindingToAction(finding);
    if (!mapped) continue;
    const sourcePath = finding.path ?? finding.slug ?? ".";
    if (!filehubPathInScope(sourcePath, scopePrefix) || checkPathExcluded(policy, opts, sourcePath, false)) continue;
    if (mapped.targetPath && checkPathExcluded(policy, opts, mapped.targetPath, false)) continue;
    const directoryAction = mapped.action === "merge_synonym_dir" || mapped.action === "relocate_concept";
    if (directoryAction && filehubTreeTouchesExcluded(policy, opts, sourcePath)) continue;

    const ownerRoot = ownerRootFromPath(sourcePath);
    const owner = ownerTagFromPath(sourcePath);
    const indexRel = ownerRoot ? `${ownerRoot}/index.md` : undefined;
    const sourceAbs = rootReal && finding.path ? filehubPlainPath(rootReal, finding.path) : undefined;
    const indexAbs = rootReal && indexRel && !checkPathExcluded(policy, opts, indexRel, false)
      ? filehubPlainPath(rootReal, indexRel) : undefined;
    const sourceSha256 = sourceAbs ? safeFileSha256(sourceAbs) : undefined;
    const indexSha256 = indexAbs ? safeFileSha256(indexAbs) : undefined;

    let pageRevision: string | undefined;
    if (finding.slug) {
      try {
        const pageRes = await gbrain.getPage(finding.slug);
        if (pageRes.ok) pageRevision = pageRes.page.revision;
      } catch { /* unavailable */ }
    }

    const refs = new Set<string>();
    if (finding.path) for (const r of refsIndex.get(`path:${finding.path}`) ?? []) refs.add(r);
    if (finding.slug) for (const r of refsIndex.get(`slug:${finding.slug}`) ?? []) refs.add(r);

    const expectedMemberHashes =
      rootReal &&
      finding.path &&
      (mapped.action === "merge_synonym_dir" || mapped.action === "relocate_concept")
        ? collectDirectoryMemberHashes(rootReal, finding.path, policy, opts)
        : undefined;

    const itemCore = {
      action: mapped.action,
      owner,
      findingCode: finding.code,
      confidence: mapped.confidence,
      risk: mapped.risk,
      sourcePath,
      ...(mapped.targetPath !== undefined ? { targetPath: mapped.targetPath } : {}),
      ...(mapped.conceptId !== undefined ? { conceptId: mapped.conceptId } : {}),
      evidence: [finding.message],
      preconditions: {
        policyRevision,
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        ...(indexRel !== undefined && indexSha256 !== undefined ? { indexPath: indexRel, indexSha256 } : {}),
        ...(pageRevision !== undefined ? { pageRevision } : {}),
        ...(expectedMemberHashes !== undefined ? { expectedMemberHashes } : {}),
      },
      knownReferences: [...refs].sort(),
      unverifiedBoundaries: [...FILEHUB_UNVERIFIED_BOUNDARIES],
    };
    const itemId = `item-${sha256Hex(JSON.stringify(itemCore)).slice(0, 12)}`;
    candidates.push({ id: itemId, ...itemCore });
  }

  candidates.sort((a, b) => a.id.localeCompare(b.id));
  const scopeLabel = opts.scope?.trim() || "all";
  const planId = `plan-${sha256Hex(JSON.stringify({ scope: scopeLabel, policyRevision, items: candidates })).slice(0, 16)}`;

  return {
    schema_version: 1,
    planId,
    generatedAt: localStamp(),
    scope: scopeLabel,
    policyRevision,
    status: report.status,
    coverage: report.coverage,
    items: candidates,
  };
}

/** Plan-level precondition check (policy revision and immutable authorization digest). */
export function checkFilehubPlanLevelPreconditions(
  filehubRoot: string,
  plan: FilehubGovernancePlanV1,
): { ok: boolean; reasons: string[]; livePolicyRevision: number | null } {
  const reasons: string[] = [];
  if (!existsSync(filehubRoot)) {
    return { ok: false, reasons: [`filehub root does not exist: ${filehubRoot}`], livePolicyRevision: null };
  }
  const rootReal = realpathSync(filehubRoot);
  const policyRead = readFilehubPolicy(rootReal);
  const livePolicyRevision = policyRead.status === "ok" ? policyRead.value.revision : null;
  if (policyRead.status === "invalid") {
    reasons.push("filehub policy is invalid");
  } else if (livePolicyRevision !== plan.policyRevision) {
    reasons.push(`policy revision changed (${plan.policyRevision ?? "none"} -> ${livePolicyRevision ?? "none"})`);
  }
  if (plan.authorization) {
    if (plan.authorization.policyRevision !== plan.policyRevision) {
      reasons.push(
        `plan authorization policyRevision (${plan.authorization.policyRevision ?? "none"}) does not match plan (${plan.policyRevision ?? "none"})`,
      );
    }
    const digest = computeFilehubPlanDigest(plan, {
      allowedOwners: plan.authorization.allowedOwners,
      allowedPaths: plan.authorization.allowedPaths,
      allowedActions: plan.authorization.allowedActions,
      allowCleanupSource: plan.authorization.allowCleanupSource,
      allowCrossVisibility: plan.authorization.allowCrossVisibility,
      allowPolicyMutation: plan.authorization.allowPolicyMutation,
      policyRevision: plan.authorization.policyRevision,
    });
    if (digest !== plan.authorization.planDigest) {
      reasons.push("plan authorization digest mismatch (plan or authorization scope modified)");
    }
  }
  return { ok: reasons.length === 0, reasons, livePolicyRevision };
}

/** Per-item precondition check supporting in-batch expected index/page progression. */
export async function checkFilehubPlanItemPreconditions(
  filehubRoot: string,
  item: FilehubPlanItem,
  opts?: {
    gbrain?: GbrainDeps;
    expectedIndexShas?: ReadonlyMap<string, string>;
    expectedPageRevisions?: ReadonlyMap<string, string>;
  },
): Promise<{ ok: boolean; outcome?: "conflict" | "partial"; reasons: string[] }> {
  const reasons: string[] = [];
  let outcome: "conflict" | "partial" | undefined;
  const markConflict = (msg: string) => {
    reasons.push(msg);
    if (!outcome) outcome = "conflict";
  };
  const markPartial = (msg: string) => {
    reasons.push(msg);
    if (outcome !== "conflict") outcome = "partial";
  };

  if (!existsSync(filehubRoot)) {
    return { ok: false, outcome: "conflict", reasons: [`filehub root does not exist: ${filehubRoot}`] };
  }
  const rootReal = realpathSync(filehubRoot);
  const policyRead = readFilehubPolicy(rootReal);
  const liveRev = policyRead.status === "ok" ? policyRead.value.revision : null;
  if (policyRead.status === "invalid") {
    markConflict("filehub policy is invalid");
  } else if (liveRev !== item.preconditions.policyRevision) {
    markConflict(
      `item ${item.id} policy revision changed (${item.preconditions.policyRevision ?? "none"} -> ${liveRev ?? "none"})`,
    );
  }

  if (item.preconditions.sourceSha256 !== undefined) {
    const srcAbs = join(rootReal, item.sourcePath);
    let liveSourceSha: string | undefined;
    try {
      const st = lstatSync(srcAbs);
      if (st.isDirectory()) {
        const scan = scanBundleTree(srcAbs);
        if (scan.state === "ok") liveSourceSha = scan.aggregateSha256;
      } else if (!st.isSymbolicLink() && st.isFile()) {
        liveSourceSha = safeFileSha256(srcAbs);
      }
    } catch {
      liveSourceSha = undefined;
    }
    if (liveSourceSha !== item.preconditions.sourceSha256) {
      markConflict(`item ${item.id} source changed or vanished: ${item.sourcePath}`);
    }
  }

  if (item.preconditions.indexPath && item.preconditions.indexSha256 !== undefined) {
    const normIdx = item.preconditions.indexPath.replace(/\\/g, "/");
    const expectedIdxSha = opts?.expectedIndexShas?.get(normIdx) ?? item.preconditions.indexSha256;
    const liveIndexSha = safeFileSha256(join(rootReal, normIdx));
    if (liveIndexSha !== expectedIdxSha) {
      markConflict(`item ${item.id} owner index changed: ${item.preconditions.indexPath}`);
    }
  }

  if (opts?.gbrain && item.slug && item.preconditions.pageRevision !== undefined) {
    const expectedRev = opts.expectedPageRevisions?.get(item.slug) ?? item.preconditions.pageRevision;
    try {
      const pageRes = await opts.gbrain.getPage(item.slug);
      if (!pageRes.ok) {
        if (pageRes.code === "not_found") {
          markConflict(`item ${item.id} gbrain page vanished: ${item.slug}`);
        } else {
          markPartial(`item ${item.id} gbrain unavailable (${pageRes.code}): ${pageRes.message}`);
        }
      } else if (pageRes.page.revision !== expectedRev) {
        markConflict(`item ${item.id} gbrain page revision changed: ${item.slug}`);
      }
    } catch (err) {
      markPartial(`item ${item.id} gbrain unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return reasons.length === 0 ? { ok: true, reasons: [] } : { ok: false, outcome: outcome ?? "conflict", reasons };
}

export async function checkFilehubPlanStaleness(
  filehubRoot: string,
  plan: FilehubGovernancePlanV1,
  gbrain?: GbrainDeps,
): Promise<{
  stale: boolean;
  reasons: string[];
  planReasons: string[];
  itemReasons: Record<string, string[]>;
}> {
  const planLevel = checkFilehubPlanLevelPreconditions(filehubRoot, plan);
  const reasons = [...planLevel.reasons];
  const itemReasons: Record<string, string[]> = {};

  if (existsSync(filehubRoot)) {
    for (const item of plan.items) {
      const itemChk = await checkFilehubPlanItemPreconditions(filehubRoot, item, { gbrain });
      if (!itemChk.ok) {
        itemReasons[item.id] = itemChk.reasons;
        reasons.push(...itemChk.reasons);
      }
    }
  }
  return { stale: reasons.length > 0, reasons, planReasons: planLevel.reasons, itemReasons };
}

export function saveFilehubPlan(workbenchRoot: string, plan: FilehubGovernancePlanV1): string {
  const outPath = join(workbenchRoot, FILEHUB_PLANS_DIR, `${plan.planId}.json`);
  writeBytesAtomic(outPath, JSON.stringify(plan, null, 2) + "\n");
  return outPath;
}

export function renderFilehubPlan(plan: FilehubGovernancePlanV1, savedPath?: string): { lines: string[] } {
  const lines = [
    `filehub plan ${plan.planId}: status=${plan.status} scope=${plan.scope} policy_revision=${plan.policyRevision ?? "none"} items=${plan.items.length} (read-only)`,
    ...plan.items.map(
      (item) =>
        `  [${item.risk}/${item.confidence}] ${item.id} ${item.action} (${item.owner}) ${item.sourcePath}${item.targetPath ? ` -> ${item.targetPath}` : ""}: ${item.evidence[0] ?? item.findingCode}`,
    ),
  ];
  if (savedPath) lines.push(`  saved: ${savedPath}`);
  return { lines };
}
