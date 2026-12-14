// application/filehub/plan.ts — read-only FileHub governance plan builder & staleness checker.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import type { CheckFinding } from "../../core/contracts/check.ts";
import {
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
import { parseOwnerIndex } from "./index-parse.ts";
import { readFilehubPolicy } from "./policy.ts";

export interface FilehubPlanOptions extends FilehubCheckOptions {
  scope?: string;
}

export const FILEHUB_PLANS_DIR = join(CONFIG_DIR, "state", "filehub-plans");

const UNVERIFIED_BOUNDARIES = [
  "non-markdown external references (CAD, Office, OS links) are not verified",
];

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

function scopeToOwnerPrefix(scope: string): string | null {
  const trimmed = scope.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === "all") return null;
  if (trimmed.startsWith("project:")) return `projects/${trimmed.slice("project:".length)}`;
  if (trimmed.startsWith("area:")) return `areas/${trimmed.slice("area:".length)}`;
  if (trimmed.startsWith("resource:")) return `resources/${trimmed.slice("resource:".length)}`;
  return trimmed;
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

function collectKnownReferences(rootReal: string): Map<string, Set<string>> {
  const refsByTargetOrSlug = new Map<string, Set<string>>();
  const addRef = (key: string, refSource: string): void => {
    const set = refsByTargetOrSlug.get(key) ?? new Set<string>();
    set.add(refSource);
    refsByTargetOrSlug.set(key, set);
  };
  for (const domain of ["projects", "areas", "resources"]) {
    const domainAbs = join(rootReal, domain);
    if (!existsSync(domainAbs)) continue;
    let entries: string[];
    try { entries = readdirSync(domainAbs); } catch { continue; }
    for (const ownerName of entries) {
      if (ownerName.startsWith(".")) continue;
      const ownerRootRel = `${domain}/${ownerName}`;
      const indexRel = `${ownerRootRel}/index.md`;
      const indexAbs = join(rootReal, indexRel);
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
      return { action: "review_structure", confidence: "candidate", risk: "medium" };
    case "asset.reference_broken":
    case "asset.reference_digest_mismatch":
      return { action: "repair_reference", confidence: "deterministic", risk: "low" };
    case "filehub.structure.duplicate_content":
      return { action: "dedupe_reference", confidence: "candidate", risk: "medium" };
    case "filehub.structure.empty_dir":
      return { action: "review_empty_dir", confidence: "candidate", risk: "low" };
    case "filehub.structure.depth_hint":
    case "filehub.structure.width_hint":
      return { action: "review_structure", confidence: "candidate", risk: "low" };
    default:
      return null;
  }
}

export async function buildFilehubPlan(
  gbrain: GbrainDeps,
  input: FilehubCheckInput,
  opts: FilehubPlanOptions = {},
): Promise<FilehubGovernancePlanV1> {
  const report = await auditFilehubStore(gbrain, input, opts);
  const rootReal = input.root && existsSync(input.root) ? realpathSync(input.root) : null;
  const policyRead = rootReal ? readFilehubPolicy(rootReal) : null;
  const policyRevision = policyRead?.status === "ok" ? policyRead.value.revision : null;
  const scopePrefix = opts.scope ? scopeToOwnerPrefix(opts.scope) : null;
  const refsIndex = rootReal ? collectKnownReferences(rootReal) : new Map<string, Set<string>>();

  const candidates: FilehubPlanItem[] = [];
  for (const finding of report.findings) {
    const mapped = mapFindingToAction(finding);
    if (!mapped) continue;
    const sourcePath = finding.path ?? finding.slug ?? ".";
    if (scopePrefix && sourcePath !== scopePrefix && !sourcePath.startsWith(`${scopePrefix}/`)) continue;

    const ownerRoot = ownerRootFromPath(sourcePath);
    const owner = ownerTagFromPath(sourcePath);
    const indexRel = ownerRoot ? `${ownerRoot}/index.md` : undefined;
    const sourceSha256 = rootReal && finding.path ? safeFileSha256(join(rootReal, finding.path)) : undefined;
    const indexSha256 = rootReal && indexRel ? safeFileSha256(join(rootReal, indexRel)) : undefined;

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

    const itemCore = {
      action: mapped.action,
      owner,
      findingCode: finding.code,
      confidence: mapped.confidence,
      risk: mapped.risk,
      sourcePath,
      ...(mapped.targetPath !== undefined ? { targetPath: mapped.targetPath } : {}),
      ...(finding.slug !== undefined ? { slug: finding.slug } : {}),
      ...(mapped.conceptId !== undefined ? { conceptId: mapped.conceptId } : {}),
      evidence: [finding.message],
      preconditions: {
        policyRevision,
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        ...(indexRel !== undefined && indexSha256 !== undefined ? { indexPath: indexRel, indexSha256 } : {}),
        ...(pageRevision !== undefined ? { pageRevision } : {}),
      },
      knownReferences: [...refs].sort(),
      unverifiedBoundaries: [...UNVERIFIED_BOUNDARIES],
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

export async function checkFilehubPlanStaleness(
  filehubRoot: string,
  plan: FilehubGovernancePlanV1,
  gbrain?: GbrainDeps,
): Promise<{ stale: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  if (!existsSync(filehubRoot)) {
    return { stale: true, reasons: [`filehub root does not exist: ${filehubRoot}`] };
  }
  const rootReal = realpathSync(filehubRoot);
  const policyRead = readFilehubPolicy(rootReal);
  const liveRev = policyRead.status === "ok" ? policyRead.value.revision : null;
  if (policyRead.status === "invalid") {
    reasons.push("filehub policy is invalid");
  } else if (liveRev !== plan.policyRevision) {
    reasons.push(`policy revision changed (${plan.policyRevision ?? "none"} -> ${liveRev ?? "none"})`);
  }

  for (const item of plan.items) {
    if (item.preconditions.sourceSha256 !== undefined) {
      const liveSourceSha = safeFileSha256(join(rootReal, item.sourcePath));
      if (liveSourceSha !== item.preconditions.sourceSha256) {
        reasons.push(`item ${item.id} source changed or vanished: ${item.sourcePath}`);
      }
    }
    if (item.preconditions.indexPath && item.preconditions.indexSha256 !== undefined) {
      const liveIndexSha = safeFileSha256(join(rootReal, item.preconditions.indexPath));
      if (liveIndexSha !== item.preconditions.indexSha256) {
        reasons.push(`item ${item.id} owner index changed: ${item.preconditions.indexPath}`);
      }
    }
    if (gbrain && item.slug && item.preconditions.pageRevision !== undefined) {
      const pageRes = await gbrain.getPage(item.slug);
      if (!pageRes.ok || pageRes.page.revision !== item.preconditions.pageRevision) {
        reasons.push(`item ${item.id} gbrain page revision changed: ${item.slug}`);
      }
    }
  }
  return { stale: reasons.length > 0, reasons };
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
