import { basename, dirname, posix } from "node:path";
import {
  conceptPathSegments,
  foldFilehubName,
  isExceptionPath,
  resolveConceptByDirPath,
  resolveConceptChain,
  type FilehubClassificationRule,
  type FilehubOwner,
  type FilehubPolicy,
  type FilehubRuleMatch,
} from "../../core/contracts/filehub-policy.ts";

export type ClassificationDecisionSource =
  | "explicit_target"
  | "explicit_target_exception"
  | "explicit_category"
  | "confirmed_rule"
  | "concept_match"
  | "owner_root";

export type ClassificationBlockReason =
  | "governance_paused"
  | "rule_conflict"
  | "candidate_ambiguous"
  | "category_unmatched"
  | "target_unapproved"
  | "concept_deprecated";

export type ClassificationDecision =
  | {
      kind: "resolved";
      dirRel: string;
      conceptId: string | null;
      replacedFrom?: string;
      ruleIds: string[];
      decisionSource: ClassificationDecisionSource;
      policyRevision: number | null;
      evidence: string[];
    }
  | {
      kind: "blocked";
      reason: ClassificationBlockReason;
      message: string;
      policyRevision: number | null;
      ruleIds: string[];
      candidateConceptIds: string[];
      evidence: string[];
    };

export interface ClassifyIngestInput {
  policy: FilehubPolicy | null;
  owner: FilehubOwner;
  ownerRootRel: string;
  sourcePath: string;
  bundle?: boolean;
  explicitTarget?: string;
  explicitCategory?: string;
  topics?: readonly string[];
  candidates?: readonly string[];
}

function normalizeRel(raw: string): string {
  return posix.normalize(raw.replace(/\\/g, "/").replace(/^\.\//, "")).replace(/^\/+|\/+$/g, "");
}

export function relativeToOwner(ownerRootRel: string, targetRel: string): string {
  const normOwner = normalizeRel(ownerRootRel);
  const normTarget = normalizeRel(targetRel);
  if (normTarget.startsWith(`${normOwner}/`)) return normTarget.slice(normOwner.length + 1);
  return normTarget;
}

export function categoryDirFromTarget(relFromOwner: string): string {
  const d = posix.dirname(normalizeRel(relFromOwner));
  return d === "." ? "" : d;
}

function ownerHasActiveConcepts(policy: FilehubPolicy, owner: FilehubOwner): boolean {
  return policy.concepts.some((c) => c.owner === owner && c.status === "active");
}

function ruleMatchesSource(match: FilehubRuleMatch, sourcePath: string, topics: readonly string[]): { matched: boolean; reasons: string[] } {
  const normSource = sourcePath.replace(/\\/g, "/");
  const fileName = basename(normSource);
  const foldedFile = foldFilehubName(fileName);
  const parentDir = foldFilehubName(dirname(normSource));
  const foldedTopics = new Set(topics.map((t) => foldFilehubName(t)).filter(Boolean));
  const reasons: string[] = [];

  if (match.filename_prefix !== undefined) {
    if (!foldedFile.startsWith(foldFilehubName(match.filename_prefix))) return { matched: false, reasons: [] };
    reasons.push(`filename_prefix=${match.filename_prefix}`);
  }
  if (match.filename_contains !== undefined) {
    const hit = match.filename_contains.find((needle) => foldedFile.includes(foldFilehubName(needle)));
    if (!hit) return { matched: false, reasons: [] };
    reasons.push(`filename_contains=${hit}`);
  }
  if (match.source_dir_contains !== undefined) {
    if (!parentDir.includes(foldFilehubName(match.source_dir_contains))) return { matched: false, reasons: [] };
    reasons.push(`source_dir_contains=${match.source_dir_contains}`);
  }
  if (match.extensions !== undefined) {
    const lower = fileName.toLowerCase();
    const hit = match.extensions.find((ext) => lower.endsWith(ext.toLowerCase()));
    if (!hit) return { matched: false, reasons: [] };
    reasons.push(`extension=${hit}`);
  }
  if (match.topics !== undefined) {
    const hit = match.topics.find((t) => foldedTopics.has(foldFilehubName(t)));
    if (!hit) return { matched: false, reasons: [] };
    reasons.push(`topic=${hit}`);
  }
  return { matched: reasons.length > 0, reasons };
}

export function validateTargetAgainstPolicy(
  policy: FilehubPolicy | null,
  owner: FilehubOwner,
  ownerRootRel: string,
  targetRel: string,
): string | null {
  if (!policy) return null;
  const relFromOwner = relativeToOwner(ownerRootRel, targetRel);
  const dirRel = categoryDirFromTarget(relFromOwner);
  if (!dirRel) return null;
  const matchedConcept = resolveConceptByDirPath(policy, owner, dirRel);
  if (matchedConcept) {
    if (matchedConcept.status === "deprecated" && !isExceptionPath(policy, owner, relFromOwner)) {
      return `target directory maps to deprecated concept ${matchedConcept.id} (${dirRel})`;
    }
    return null;
  }
  if (isExceptionPath(policy, owner, relFromOwner)) return null;
  if (ownerHasActiveConcepts(policy, owner) && policy.authorization.allow_new_subcategories !== true) {
    return `target directory "${dirRel}" is not an approved concept or exception in .jspace/policy.json for ${owner}`;
  }
  return null;
}

export function classifyIngestTarget(input: ClassifyIngestInput): ClassificationDecision {
  const { policy, owner, ownerRootRel, sourcePath } = input;
  const policyRevision = policy?.revision ?? null;
  const topics = input.topics ?? [];
  const candidates = (input.candidates ?? []).map((c) => c.trim()).filter(Boolean);

  if (input.explicitTarget?.trim()) {
    const relFromOwner = relativeToOwner(ownerRootRel, input.explicitTarget);
    const dirRel = categoryDirFromTarget(relFromOwner);
    if (policy && dirRel) {
      const concept = resolveConceptByDirPath(policy, owner, dirRel);
      if (concept) {
        if (concept.status === "deprecated" && !isExceptionPath(policy, owner, relFromOwner)) {
          return {
            kind: "blocked",
            reason: "concept_deprecated",
            message: `target directory "${dirRel}" belongs to deprecated concept "${concept.id}"`,
            policyRevision,
            ruleIds: [],
            candidateConceptIds: concept.replacement_id ? [concept.replacement_id] : [],
            evidence: [`explicit_target=${relFromOwner}`, `concept=${concept.id}:deprecated`],
          };
        }
        if (concept.status === "active") {
          const canonicalDir = conceptPathSegments(policy, concept.id).join("/");
          return {
            kind: "resolved",
            dirRel: canonicalDir,
            conceptId: concept.id,
            ruleIds: [],
            decisionSource: "explicit_target",
            policyRevision,
            evidence: [`explicit_target=${relFromOwner}`, `concept=${concept.id}`],
          };
        }
      }
      if (isExceptionPath(policy, owner, relFromOwner)) {
        return {
          kind: "resolved",
          dirRel,
          conceptId: null,
          ruleIds: [],
          decisionSource: "explicit_target_exception",
          policyRevision,
          evidence: [`explicit_target=${relFromOwner}`, "exception=matched"],
        };
      }
      if (ownerHasActiveConcepts(policy, owner) && policy.authorization.allow_new_subcategories !== true) {
        return {
          kind: "blocked",
          reason: "target_unapproved",
          message: `target directory "${dirRel}" is not an approved concept or exception in .jspace/policy.json for ${owner}`,
          policyRevision,
          ruleIds: [],
          candidateConceptIds: [],
          evidence: [`explicit_target=${relFromOwner}`, `allow_new_subcategories=false`],
        };
      }
    }
    return {
      kind: "resolved",
      dirRel,
      conceptId: null,
      ruleIds: [],
      decisionSource: "explicit_target",
      policyRevision,
      evidence: [`explicit_target=${relFromOwner}`],
    };
  }

  if (input.explicitCategory?.trim()) {
    const query = input.explicitCategory.trim();
    if (!policy) {
      return {
        kind: "blocked",
        reason: "category_unmatched",
        message: `cannot resolve --category "${query}" without .jspace/policy.json`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: [],
        evidence: [`explicit_category=${query}`, "policy=missing"],
      };
    }
    const res = resolveConceptChain(policy, owner, query);
    if (res.kind === "resolved") {
      return {
        kind: "resolved",
        dirRel: res.pathSegments.join("/"),
        conceptId: res.concept.id,
        ...(res.replacedFrom !== undefined ? { replacedFrom: res.replacedFrom } : {}),
        ruleIds: [],
        decisionSource: "explicit_category",
        policyRevision,
        evidence: [
          `explicit_category=${query}`,
          `concept=${res.concept.id}`,
          ...(res.replacedFrom ? [`replaced_from=${res.replacedFrom}`] : []),
        ],
      };
    }
    if (res.kind === "deprecated_no_replacement") {
      return {
        kind: "blocked",
        reason: "concept_deprecated",
        message: `category "${query}" maps to deprecated concept "${res.concept.id}" with no replacement`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: [],
        evidence: [`explicit_category=${query}`, `concept=${res.concept.id}:deprecated`],
      };
    }
    if (res.kind === "ambiguous") {
      return {
        kind: "blocked",
        reason: "candidate_ambiguous",
        message: `category "${query}" matches multiple concepts under ${owner}: ${res.concepts.map((c) => c.id).join(", ")}`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: res.concepts.map((c) => c.id),
        evidence: [`explicit_category=${query}`, `matches=${res.concepts.map((c) => c.id).join(",")}`],
      };
    }
    return {
      kind: "blocked",
      reason: "category_unmatched",
      message: `unknown category "${query}" for ${owner} in .jspace/policy.json`,
      policyRevision,
      ruleIds: [],
      candidateConceptIds: [],
      evidence: [`explicit_category=${query}`, "match=none"],
    };
  }

  const confirmedRules = (policy?.rules ?? []).filter((r) => r.owner === owner && r.confirmed);
  const matchedRules: Array<{ rule: FilehubClassificationRule; reasons: string[] }> = [];
  for (const rule of confirmedRules) {
    const m = ruleMatchesSource(rule.match, sourcePath, topics);
    if (m.matched) matchedRules.push({ rule, reasons: m.reasons });
  }

  if (policy?.defaults.governance === "paused" && (matchedRules.length > 0 || candidates.length > 0)) {
    return {
      kind: "blocked",
      reason: "governance_paused",
      message: `filehub governance is paused (policy revision ${policy.revision}); specify --target or --category explicitly`,
      policyRevision,
      ruleIds: matchedRules.map((m) => m.rule.id),
      candidateConceptIds: [],
      evidence: ["governance=paused", ...(matchedRules.length ? [`matched_rules=${matchedRules.map((m) => m.rule.id).join(",")}`] : [`candidates=${candidates.join(",")}`])],
    };
  }

  if (policy && matchedRules.length > 0) {
    const minPriority = Math.min(...matchedRules.map((m) => m.rule.priority));
    const topMatches = matchedRules.filter((m) => m.rule.priority === minPriority);
    const conceptIds = [...new Set(topMatches.map((m) => m.rule.concept_id))];
    if (conceptIds.length > 1) {
      return {
        kind: "blocked",
        reason: "rule_conflict",
        message: `conflicting confirmed rules at priority ${minPriority} for ${owner}: ${topMatches.map((m) => `${m.rule.id}->${m.rule.concept_id}`).join(", ")}`,
        policyRevision,
        ruleIds: topMatches.map((m) => m.rule.id),
        candidateConceptIds: conceptIds,
        evidence: topMatches.flatMap((m) => [`rule:${m.rule.id}`, ...m.reasons]),
      };
    }
    const chosenConceptId = conceptIds[0]!;
    const concept = policy.concepts.find((c) => c.id === chosenConceptId);
    if (!concept || concept.status !== "active") {
      return {
        kind: "blocked",
        reason: "concept_deprecated",
        message: `rule ${topMatches[0]!.rule.id} targets inactive concept ${chosenConceptId}`,
        policyRevision,
        ruleIds: topMatches.map((m) => m.rule.id),
        candidateConceptIds: [],
        evidence: [`rule:${topMatches[0]!.rule.id}`, `concept=${chosenConceptId}:inactive`],
      };
    }
    return {
      kind: "resolved",
      dirRel: conceptPathSegments(policy, chosenConceptId).join("/"),
      conceptId: chosenConceptId,
      ruleIds: topMatches.map((m) => m.rule.id),
      decisionSource: "confirmed_rule",
      policyRevision,
      evidence: topMatches.flatMap((m) => [`rule=${m.rule.id}(p=${m.rule.priority})`, ...m.reasons]),
    };
  }

  if (policy && candidates.length > 0) {
    const resolvedConcepts = new Map<string, { pathSegments: string[]; replacedFrom?: string }>();
    const ambiguousIds = new Set<string>();
    const deprecatedIds: string[] = [];
    const unmatched: string[] = [];
    for (const cand of candidates) {
      const res = resolveConceptChain(policy, owner, cand);
      if (res.kind === "resolved") {
        if (!resolvedConcepts.has(res.concept.id)) {
          resolvedConcepts.set(res.concept.id, {
            pathSegments: res.pathSegments,
            ...(res.replacedFrom !== undefined ? { replacedFrom: res.replacedFrom } : {}),
          });
        }
      } else if (res.kind === "ambiguous") {
        for (const c of res.concepts) ambiguousIds.add(c.id);
      } else if (res.kind === "deprecated_no_replacement") {
        deprecatedIds.push(res.concept.id);
      } else {
        unmatched.push(cand);
      }
    }
    if (ambiguousIds.size > 0 || resolvedConcepts.size > 1) {
      const allIds = [...new Set([...resolvedConcepts.keys(), ...ambiguousIds])];
      return {
        kind: "blocked",
        reason: "candidate_ambiguous",
        message: `classification candidates map to multiple concepts for ${owner}: ${allIds.join(", ")}`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: allIds,
        evidence: [`candidates=${candidates.join(",")}`, `matched=${allIds.join(",")}`],
      };
    }
    if (resolvedConcepts.size === 1) {
      const [conceptId, info] = [...resolvedConcepts.entries()][0]!;
      return {
        kind: "resolved",
        dirRel: info.pathSegments.join("/"),
        conceptId,
        ...(info.replacedFrom !== undefined ? { replacedFrom: info.replacedFrom } : {}),
        ruleIds: [],
        decisionSource: "concept_match",
        policyRevision,
        evidence: [`candidates=${candidates.join(",")}`, `concept=${conceptId}`],
      };
    }
    if (deprecatedIds.length > 0) {
      return {
        kind: "blocked",
        reason: "concept_deprecated",
        message: `candidates match only deprecated concept(s) without replacement: ${deprecatedIds.join(", ")}`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: [],
        evidence: [`candidates=${candidates.join(",")}`, `deprecated=${deprecatedIds.join(",")}`],
      };
    }
    if (ownerHasActiveConcepts(policy, owner)) {
      return {
        kind: "blocked",
        reason: "category_unmatched",
        message: `none of the candidates (${unmatched.join(", ")}) matched an existing concept for ${owner}; move to _inbox or specify --category/--target`,
        policyRevision,
        ruleIds: [],
        candidateConceptIds: [],
        evidence: [`candidates=${candidates.join(",")}`, "match=none"],
      };
    }
  }

  return {
    kind: "resolved",
    dirRel: "",
    conceptId: null,
    ruleIds: [],
    decisionSource: "owner_root",
    policyRevision,
    evidence: [policy ? "owner_root_fallback" : "no_policy_legacy"],
  };
}
