import {
  checkNoUnknownFields,
  failure,
  isRecord,
  IssueCollector,
  readRequiredString,
  success,
  type DecodeResult,
} from "./diagnostics.ts";
import { isId } from "./ids.ts";
import { portabilityIssues } from "./paths.ts";

export type FilehubOwner = `project:${string}` | `area:${string}` | `resource:${string}`;
export type FilehubGovernance = "manual" | "paused";
export type FilehubConceptStatus = "active" | "deprecated";
export type FilehubDedupeMode = "owner_only" | "reference";
export type FilehubVisibility = "private" | "work" | "shared";

export interface FilehubException { owner: FilehubOwner; path?: string; reason: string; }
export interface FilehubExcludedPath {
  path: string;
  reason: string;
  sensitive?: boolean;
}
export interface FilehubConcept {
  id: string;
  owner: FilehubOwner;
  label: string;
  aliases: string[];
  purpose: string;
  parent_id: string | null;
  segment: string;
  child_axis: string | null;
  status: FilehubConceptStatus;
  replacement_id: string | null;
}
export interface FilehubRuleMatch {
  filename_contains?: string[];
  filename_prefix?: string;
  source_dir_contains?: string;
  topics?: string[];
  extensions?: string[];
}
export interface FilehubClassificationRule {
  id: string;
  owner: FilehubOwner;
  concept_id: string;
  priority: number;
  confirmed: boolean;
  match: FilehubRuleMatch;
}
export interface FilehubPolicy {
  schema_version: 1;
  revision: number;
  scope: "filehub";
  defaults: { governance: FilehubGovernance; dedupe?: FilehubDedupeMode };
  authorization: {
    governance_writer: string | null;
    allow_new_subcategories?: boolean;
    owner_visibility?: Partial<Record<FilehubOwner, FilehubVisibility>>;
  };
  exceptions: FilehubException[];
  excluded_paths?: FilehubExcludedPath[];
  concepts: FilehubConcept[];
  rules?: FilehubClassificationRule[];
}

const POLICY_FIELDS = ["schema_version", "revision", "scope", "defaults", "authorization", "exceptions", "excluded_paths", "concepts", "rules"] as const;
const CONCEPT_FIELDS = ["id", "owner", "label", "aliases", "purpose", "parent_id", "segment", "child_axis", "status", "replacement_id"] as const;
const RULE_FIELDS = ["id", "owner", "concept_id", "priority", "confirmed", "match"] as const;
const RULE_MATCH_FIELDS = ["filename_contains", "filename_prefix", "source_dir_contains", "topics", "extensions"] as const;

/** Fold human labels consistently for both collision checks and lookup. */
export function foldFilehubName(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("und").trim().replace(/\s+/gu, " ");
}

function validOwner(value: string): value is FilehubOwner {
  if (value.startsWith("project:")) return isId(value.slice("project:".length));
  if (value.startsWith("resource:")) return isId(value.slice("resource:".length));
  if (value.startsWith("area:")) {
    const id = value.slice("area:".length);
    return id.length > 0 && segmentIssues(id).length === 0;
  }
  return false;
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
function segmentIssues(segment: string): string[] {
  const issues = portabilityIssues(segment);
  if (segment === "." || segment === "..") issues.push("must not be . or ..");
  if (segment.includes("/") || segment.includes("\\")) issues.push("must be a single directory name");
  if (segment.normalize("NFKC").toLocaleLowerCase("und") === ".jspace") issues.push(".jspace is reserved");
  if (/[. ]$/u.test(segment)) issues.push("must not end with a dot or whitespace");
  if (WINDOWS_RESERVED.test(segment)) issues.push("must not be a reserved Windows device name");
  if (/[<>:"|?*\u0000-\u001f]/u.test(segment)) issues.push("contains a character that is not portable in a directory name");
  return issues;
}

function decodeOwner(value: unknown, path: string, issues: IssueCollector): FilehubOwner | undefined {
  if (typeof value !== "string" || !validOwner(value)) {
    issues.add("filehub.policy.owner.invalid", path, "owner must be project:<portable-id>, area:<id>, or resource:<portable-id>");
    return undefined;
  }
  return value;
}

function decodeConcepts(value: unknown, issues: IssueCollector): FilehubConcept[] {
  const concepts: FilehubConcept[] = [];
  if (!Array.isArray(value)) { issues.add("filehub.policy.concepts.type", "filehub.policy.concepts", "concepts must be an array"); return concepts; }
  value.forEach((raw, index) => {
    const path = `filehub.policy.concepts[${index}]`;
    if (!isRecord(raw)) { issues.add("filehub.policy.concept.type", path, "concept must be an object"); return; }
    const before = issues.issues.length;
    checkNoUnknownFields(raw, CONCEPT_FIELDS, path, "filehub.policy.concept.unknown-field", issues);
    const id = readRequiredString(raw, "id", path, "filehub.policy.concept.id.invalid", issues);
    if (id !== undefined && !isId(id)) issues.add("filehub.policy.concept.id.invalid", `${path}.id`, "id must be a portable identifier");
    const owner = decodeOwner(raw.owner, `${path}.owner`, issues);
    const label = readRequiredString(raw, "label", path, "filehub.policy.concept.label.invalid", issues);
    if (label !== undefined && !label.trim()) issues.add("filehub.policy.concept.label.invalid", `${path}.label`, "label must not be whitespace only");
    const purpose = readRequiredString(raw, "purpose", path, "filehub.policy.concept.purpose.invalid", issues);
    if (purpose !== undefined && !purpose.trim()) issues.add("filehub.policy.concept.purpose.invalid", `${path}.purpose`, "purpose must not be whitespace only");
    const segment = readRequiredString(raw, "segment", path, "filehub.policy.concept.segment.invalid", issues);
    if (segment !== undefined) for (const problem of segmentIssues(segment)) issues.add("filehub.policy.concept.segment.invalid", `${path}.segment`, `segment ${problem}`);
    if (!Array.isArray(raw.aliases) || !raw.aliases.every((alias) => typeof alias === "string" && alias.trim().length > 0)) {
      issues.add("filehub.policy.concept.aliases.invalid", `${path}.aliases`, "aliases must be an array of non-empty strings");
    }
    let aliases: string[] = [];
    if (Array.isArray(raw.aliases) && raw.aliases.every((alias): alias is string => typeof alias === "string" && alias.trim().length > 0)) aliases = raw.aliases;
    const parentId = raw.parent_id === null ? null : typeof raw.parent_id === "string" && raw.parent_id.length > 0 ? raw.parent_id : undefined;
    if (parentId === undefined) issues.add("filehub.policy.concept.parent.invalid", `${path}.parent_id`, "parent_id must be a non-empty id or null");
    const childAxis = raw.child_axis === null ? null : typeof raw.child_axis === "string" && raw.child_axis.trim().length > 0 ? raw.child_axis : undefined;
    if (childAxis === undefined) issues.add("filehub.policy.concept.child-axis.invalid", `${path}.child_axis`, "child_axis must be a non-empty string or null");
    const status = raw.status === "active" || raw.status === "deprecated" ? raw.status : undefined;
    if (status === undefined) issues.add("filehub.policy.concept.status.invalid", `${path}.status`, 'status must be "active" or "deprecated"');
    const replacementId = raw.replacement_id === null ? null : typeof raw.replacement_id === "string" && raw.replacement_id.length > 0 ? raw.replacement_id : undefined;
    if (replacementId === undefined) issues.add("filehub.policy.concept.replacement.invalid", `${path}.replacement_id`, "replacement_id must be a non-empty id or null");
    if (issues.issues.length === before && id !== undefined && owner !== undefined && label !== undefined && purpose !== undefined && segment !== undefined && parentId !== undefined && childAxis !== undefined && status !== undefined && replacementId !== undefined) {
      concepts.push({ id, owner, label, aliases, purpose, parent_id: parentId, segment, child_axis: childAxis, status, replacement_id: replacementId });
    }
  });
  return concepts;
}

function checkConceptRelations(concepts: FilehubConcept[], issues: IssueCollector): void {
  const byId = new Map<string, FilehubConcept>();
  const names = new Map<string, { id: string; path: string }>();
  const segments = new Map<string, { id: string; path: string }>();
  concepts.forEach((concept, index) => {
    const path = `filehub.policy.concepts[${index}]`;
    if (byId.has(concept.id)) issues.add("filehub.policy.concept.id.duplicate", `${path}.id`, `duplicate concept id: ${concept.id}`);
    else byId.set(concept.id, concept);
    const sibling = `${concept.owner}\u0000${concept.parent_id ?? ""}`;
    for (const name of [concept.label, ...concept.aliases]) {
      const key = `${sibling}\u0000${foldFilehubName(name)}`;
      const prior = names.get(key);
      if (prior !== undefined && prior.id !== concept.id) issues.add("filehub.policy.concept.name.duplicate", `${path}.label`, `name or alias conflicts with concept at ${prior.path}`);
      else names.set(key, { id: concept.id, path });
    }
    const segmentKey = `${sibling}\u0000${foldFilehubName(concept.segment)}`;
    const segmentPrior = segments.get(segmentKey);
    if (segmentPrior !== undefined && segmentPrior.id !== concept.id) issues.add("filehub.policy.concept.segment.duplicate", `${path}.segment`, `segment conflicts with a sibling segment at ${segmentPrior.path}`);
    else segments.set(segmentKey, { id: concept.id, path });
  });
  concepts.forEach((concept, index) => {
    const path = `filehub.policy.concepts[${index}]`;
    if (concept.parent_id !== null) {
      const parent = byId.get(concept.parent_id);
      if (!parent) issues.add("filehub.policy.concept.parent.ref", `${path}.parent_id`, `unknown parent id: ${concept.parent_id}`);
      else {
        if (parent.owner !== concept.owner) issues.add("filehub.policy.concept.parent.owner", `${path}.parent_id`, "parent must have the same owner");
        if (parent.status === "deprecated" && concept.status === "active") issues.add("filehub.policy.concept.parent.deprecated", `${path}.parent_id`, "active concept cannot have a deprecated parent");
        if (parent.child_axis === null) issues.add("filehub.policy.concept.parent.axis", `filehub.policy.concepts[${concepts.indexOf(parent)}].child_axis`, "parent with children must define child_axis");
      }
    }
    if (concept.replacement_id !== null) {
      const replacement = byId.get(concept.replacement_id);
      if (concept.status !== "deprecated") issues.add("filehub.policy.concept.replacement.status", `${path}.replacement_id`, "only deprecated concepts may have a replacement");
      if (!replacement) issues.add("filehub.policy.concept.replacement.ref", `${path}.replacement_id`, `unknown replacement id: ${concept.replacement_id}`);
      else if (replacement.owner !== concept.owner || replacement.status !== "active") issues.add("filehub.policy.concept.replacement.target", `${path}.replacement_id`, "replacement must be an active concept with the same owner");
    }
  });
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (concept: FilehubConcept): void => {
    if (visited.has(concept.id)) return;
    if (visiting.has(concept.id)) { issues.add("filehub.policy.concept.parent.cycle", `filehub.policy.concepts.${concept.id}.parent_id`, "parent references must be acyclic"); return; }
    visiting.add(concept.id);
    const parent = concept.parent_id === null ? undefined : byId.get(concept.parent_id);
    if (parent) visit(parent);
    visiting.delete(concept.id);
    visited.add(concept.id);
  };
  for (const concept of concepts) visit(concept);
}

function readNonEmptyStringArray(value: unknown, path: string, code: string, issues: IssueCollector): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && v.trim().length > 0)) {
    issues.add(code, path, "must be a non-empty array of non-empty strings");
    return undefined;
  }
  return value.map((v) => v.trim());
}

function decodeRuleMatch(value: unknown, path: string, issues: IssueCollector): FilehubRuleMatch | undefined {
  if (!isRecord(value)) { issues.add("filehub.policy.rule.match.type", path, "match must be an object"); return undefined; }
  const before = issues.issues.length;
  checkNoUnknownFields(value, RULE_MATCH_FIELDS, path, "filehub.policy.rule.match.unknown-field", issues);
  const match: FilehubRuleMatch = {};
  if (value.filename_contains !== undefined) {
    const arr = readNonEmptyStringArray(value.filename_contains, `${path}.filename_contains`, "filehub.policy.rule.match.invalid", issues);
    if (arr) match.filename_contains = arr;
  }
  if (value.filename_prefix !== undefined) {
    if (typeof value.filename_prefix !== "string" || !value.filename_prefix.trim()) {
      issues.add("filehub.policy.rule.match.invalid", `${path}.filename_prefix`, "filename_prefix must be a non-empty string");
    } else match.filename_prefix = value.filename_prefix.trim();
  }
  if (value.source_dir_contains !== undefined) {
    if (typeof value.source_dir_contains !== "string" || !value.source_dir_contains.trim()) {
      issues.add("filehub.policy.rule.match.invalid", `${path}.source_dir_contains`, "source_dir_contains must be a non-empty string");
    } else match.source_dir_contains = value.source_dir_contains.trim();
  }
  if (value.topics !== undefined) {
    const arr = readNonEmptyStringArray(value.topics, `${path}.topics`, "filehub.policy.rule.match.invalid", issues);
    if (arr) match.topics = arr;
  }
  if (value.extensions !== undefined) {
    const arr = readNonEmptyStringArray(value.extensions, `${path}.extensions`, "filehub.policy.rule.match.invalid", issues);
    if (arr) {
      if (arr.some((ext) => !ext.startsWith(".") || ext.length < 2)) {
        issues.add("filehub.policy.rule.match.invalid", `${path}.extensions`, "each extension must start with '.'");
      } else match.extensions = arr;
    }
  }
  if (Object.keys(match).length === 0 && issues.issues.length === before) {
    issues.add("filehub.policy.rule.match.empty", path, "match must specify at least one predicate");
  }
  return issues.issues.length === before ? match : undefined;
}

function decodeRules(value: unknown, concepts: FilehubConcept[], issues: IssueCollector): FilehubClassificationRule[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) { issues.add("filehub.policy.rules.type", "filehub.policy.rules", "rules must be an array"); return undefined; }
  const byConceptId = new Map(concepts.map((c) => [c.id, c]));
  const seenIds = new Set<string>();
  const rules: FilehubClassificationRule[] = [];
  value.forEach((raw, index) => {
    const path = `filehub.policy.rules[${index}]`;
    if (!isRecord(raw)) { issues.add("filehub.policy.rule.type", path, "rule must be an object"); return; }
    const before = issues.issues.length;
    checkNoUnknownFields(raw, RULE_FIELDS, path, "filehub.policy.rule.unknown-field", issues);
    const id = readRequiredString(raw, "id", path, "filehub.policy.rule.id.invalid", issues);
    if (id !== undefined) {
      if (!isId(id)) issues.add("filehub.policy.rule.id.invalid", `${path}.id`, "id must be a portable identifier");
      else if (seenIds.has(id)) issues.add("filehub.policy.rule.id.duplicate", `${path}.id`, `duplicate rule id: ${id}`);
      else seenIds.add(id);
    }
    const owner = decodeOwner(raw.owner, `${path}.owner`, issues);
    const conceptId = readRequiredString(raw, "concept_id", path, "filehub.policy.rule.concept.invalid", issues);
    if (conceptId !== undefined && owner !== undefined) {
      const target = byConceptId.get(conceptId);
      if (!target) issues.add("filehub.policy.rule.concept.ref", `${path}.concept_id`, `unknown concept_id: ${conceptId}`);
      else {
        if (target.owner !== owner) issues.add("filehub.policy.rule.concept.owner", `${path}.concept_id`, "rule concept_id must belong to the same owner");
        if (target.status !== "active") issues.add("filehub.policy.rule.concept.deprecated", `${path}.concept_id`, "rule concept_id must reference an active concept");
      }
    }
    const priority = raw.priority;
    if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority <= 0) {
      issues.add("filehub.policy.rule.priority.invalid", `${path}.priority`, "priority must be a positive safe integer");
    }
    const confirmed = raw.confirmed;
    if (typeof confirmed !== "boolean") {
      issues.add("filehub.policy.rule.confirmed.invalid", `${path}.confirmed`, "confirmed must be a boolean");
    }
    const match = decodeRuleMatch(raw.match, `${path}.match`, issues);
    if (
      issues.issues.length === before && id !== undefined && owner !== undefined && conceptId !== undefined &&
      typeof priority === "number" && typeof confirmed === "boolean" && match !== undefined
    ) {
      rules.push({ id, owner, concept_id: conceptId, priority, confirmed, match });
    }
  });
  return rules;
}

export function decodeFilehubPolicy(input: unknown): DecodeResult<FilehubPolicy> {
  const issues = new IssueCollector();
  if (!isRecord(input)) { issues.add("filehub.policy.root.type", "filehub.policy", "policy must be an object"); return failure(issues.issues); }
  checkNoUnknownFields(input, POLICY_FIELDS, "filehub.policy", "filehub.policy.unknown-field", issues);
  const version = input.schema_version;
  if (version !== 1) issues.add("filehub.policy.version.unsupported", "filehub.policy.schema_version", "schema_version must be 1");
  const revision = input.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) issues.add("filehub.policy.revision.invalid", "filehub.policy.revision", "revision must be a positive safe integer");
  if (input.scope !== "filehub") issues.add("filehub.policy.scope.invalid", "filehub.policy.scope", 'scope must be "filehub"');
  let dedupe: FilehubDedupeMode | undefined;
  if (!isRecord(input.defaults)) issues.add("filehub.policy.defaults.type", "filehub.policy.defaults", "defaults must be an object");
  else {
    checkNoUnknownFields(input.defaults, ["governance", "dedupe"], "filehub.policy.defaults", "filehub.policy.defaults.unknown-field", issues);
    if (input.defaults.governance !== "manual" && input.defaults.governance !== "paused") issues.add("filehub.policy.defaults.governance.invalid", "filehub.policy.defaults.governance", 'governance must be "manual" or "paused"');
    if (input.defaults.dedupe !== undefined) {
      if (input.defaults.dedupe !== "owner_only" && input.defaults.dedupe !== "reference") {
        issues.add("filehub.policy.defaults.dedupe.invalid", "filehub.policy.defaults.dedupe", 'dedupe must be "owner_only" or "reference"');
      } else dedupe = input.defaults.dedupe;
    }
  }
  let allowNewSubcategories: boolean | undefined;
  let ownerVis: Partial<Record<FilehubOwner, FilehubVisibility>> | undefined;
  if (!isRecord(input.authorization)) issues.add("filehub.policy.authorization.type", "filehub.policy.authorization", "authorization must be an object");
  else {
    checkNoUnknownFields(input.authorization, ["governance_writer", "allow_new_subcategories", "owner_visibility"], "filehub.policy.authorization", "filehub.policy.authorization.unknown-field", issues);
    if (input.authorization.governance_writer !== null && (typeof input.authorization.governance_writer !== "string" || input.authorization.governance_writer.trim().length === 0)) issues.add("filehub.policy.authorization.writer.invalid", "filehub.policy.authorization.governance_writer", "governance_writer must be a logical writer id or null");
    if (input.authorization.allow_new_subcategories !== undefined) {
      if (typeof input.authorization.allow_new_subcategories !== "boolean") issues.add("filehub.policy.authorization.allow-new.invalid", "filehub.policy.authorization.allow_new_subcategories", "allow_new_subcategories must be a boolean");
      else allowNewSubcategories = input.authorization.allow_new_subcategories;
    }
    if (input.authorization.owner_visibility !== undefined) {
      if (!isRecord(input.authorization.owner_visibility)) {
        issues.add("filehub.policy.authorization.visibility.type", "filehub.policy.authorization.owner_visibility", "owner_visibility must be an object");
      } else {
        ownerVis = {};
        for (const [rawOwner, rawVis] of Object.entries(input.authorization.owner_visibility)) {
          const owner = decodeOwner(rawOwner, `filehub.policy.authorization.owner_visibility.${rawOwner}`, issues);
          if (rawVis !== "private" && rawVis !== "work" && rawVis !== "shared") {
            issues.add("filehub.policy.authorization.visibility.invalid", `filehub.policy.authorization.owner_visibility.${rawOwner}`, 'visibility must be "private", "work", or "shared"');
          } else if (owner !== undefined) ownerVis[owner] = rawVis;
        }
      }
    }
  }
  const exceptions: FilehubException[] = [];
  if (!Array.isArray(input.exceptions)) issues.add("filehub.policy.exceptions.type", "filehub.policy.exceptions", "exceptions must be an array");
  else input.exceptions.forEach((raw, index) => {
    const path = `filehub.policy.exceptions[${index}]`;
    if (!isRecord(raw)) { issues.add("filehub.policy.exception.type", path, "exception must be an object"); return; }
    const before = issues.issues.length;
    checkNoUnknownFields(raw, ["owner", "path", "reason"], path, "filehub.policy.exception.unknown-field", issues);
    const owner = decodeOwner(raw.owner, `${path}.owner`, issues);
    const reason = readRequiredString(raw, "reason", path, "filehub.policy.exception.reason.invalid", issues);
    if (reason !== undefined && !reason.trim()) issues.add("filehub.policy.exception.reason.invalid", `${path}.reason`, "reason must not be whitespace only");
    let exceptionPath: string | undefined;
    if (raw.path !== undefined) {
      if (typeof raw.path !== "string" || raw.path.includes("\\") || !raw.path.split("/").every((part) => part.length > 0 && segmentIssues(part).length === 0)) issues.add("filehub.policy.exception.path.invalid", `${path}.path`, "path must be a portable relative path beneath its owner");
      else exceptionPath = raw.path;
    }
    if (issues.issues.length === before && owner !== undefined && reason !== undefined) exceptions.push({ owner, ...(exceptionPath !== undefined ? { path: exceptionPath } : {}), reason });
  });
  const concepts = decodeConcepts(input.concepts, issues);
  let excludedPaths: FilehubExcludedPath[] | undefined;
  if (input.excluded_paths !== undefined) {
    if (!Array.isArray(input.excluded_paths)) {
      issues.add("filehub.policy.excluded_paths.type", "filehub.policy.excluded_paths", "excluded_paths must be an array");
    } else {
      excludedPaths = [];
      input.excluded_paths.forEach((raw, index) => {
        const path = `filehub.policy.excluded_paths[${index}]`;
        if (!isRecord(raw)) {
          issues.add("filehub.policy.excluded_path.type", path, "excluded_path must be an object");
          return;
        }
        const before = issues.issues.length;
        checkNoUnknownFields(raw, ["path", "reason", "sensitive"], path, "filehub.policy.excluded_path.unknown-field", issues);
        const exPath = readRequiredString(raw, "path", path, "filehub.policy.excluded_path.path.invalid", issues);
        if (exPath !== undefined) {
          if (
            exPath.trim() !== exPath ||
            exPath.includes("\\") ||
            exPath.startsWith("/") ||
            exPath.endsWith("/") ||
            !exPath.split("/").every((part) => part.length > 0 && segmentIssues(part).length === 0)
          ) {
            issues.add("filehub.policy.excluded_path.path.invalid", `${path}.path`, "path must be a portable relative path without backslashes or leading/trailing slashes");
          }
        }
        const reason = readRequiredString(raw, "reason", path, "filehub.policy.excluded_path.reason.invalid", issues);
        if (reason !== undefined && !reason.trim()) {
          issues.add("filehub.policy.excluded_path.reason.invalid", `${path}.reason`, "reason must not be whitespace only");
        }
        let sensitive: boolean | undefined;
        if (raw.sensitive !== undefined) {
          if (typeof raw.sensitive !== "boolean") {
            issues.add("filehub.policy.excluded_path.sensitive.invalid", `${path}.sensitive`, "sensitive must be a boolean");
          } else {
            sensitive = raw.sensitive;
          }
        }
        if (issues.issues.length === before && exPath !== undefined && reason !== undefined) {
          excludedPaths!.push({ path: exPath, reason, ...(sensitive !== undefined ? { sensitive } : {}) });
        }
      });
    }
  }
  checkConceptRelations(concepts, issues);
  const rules = decodeRules(input.rules, concepts, issues);
  if (!issues.ok || typeof revision !== "number" || !Number.isSafeInteger(revision) || !isRecord(input.defaults) || !isRecord(input.authorization)) return failure(issues.issues);
  const governance = input.defaults.governance;
  const governanceWriter = input.authorization.governance_writer;
  if ((governance !== "manual" && governance !== "paused") || (governanceWriter !== null && typeof governanceWriter !== "string")) return failure(issues.issues);
  return success({
    schema_version: 1,
    revision,
    scope: "filehub",
    defaults: { governance, ...(dedupe !== undefined ? { dedupe } : {}) },
    authorization: {
      governance_writer: governanceWriter,
      ...(allowNewSubcategories !== undefined ? { allow_new_subcategories: allowNewSubcategories } : {}),
      ...(ownerVis !== undefined ? { owner_visibility: ownerVis } : {}),
    },
    exceptions,
    ...(excludedPaths !== undefined ? { excluded_paths: excludedPaths } : {}),
    concepts,
    ...(rules !== undefined ? { rules } : {}),
  });
}

export function resolveFilehubConcept(policy: FilehubPolicy, owner: FilehubOwner, parentId: string | null, name: string): FilehubConcept | undefined {
  const foldedName = foldFilehubName(name);
  return policy.concepts.find((concept) => concept.owner === owner && concept.parent_id === parentId && [concept.label, ...concept.aliases].some((candidate) => foldFilehubName(candidate) === foldedName));
}

export function conceptPathSegments(policy: FilehubPolicy, conceptId: string): string[] {
  const byId = new Map(policy.concepts.map((c) => [c.id, c]));
  const segments: string[] = [];
  const seen = new Set<string>();
  let cur = byId.get(conceptId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    segments.unshift(cur.segment);
    cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
  }
  return segments;
}

export type ConceptChainResolution =
  | { kind: "resolved"; concept: FilehubConcept; pathSegments: string[]; replacedFrom?: string }
  | { kind: "deprecated_no_replacement"; concept: FilehubConcept }
  | { kind: "ambiguous"; concepts: FilehubConcept[] }
  | { kind: "not_found" };

function matchConceptToken(concept: FilehubConcept, foldedToken: string): boolean {
  return foldFilehubName(concept.id) === foldedToken
    || foldFilehubName(concept.segment) === foldedToken
    || [concept.label, ...concept.aliases].some((candidate) => foldFilehubName(candidate) === foldedToken);
}

function finalizeConceptResolution(policy: FilehubPolicy, matched: FilehubConcept): ConceptChainResolution {
  if (matched.status === "deprecated") {
    if (!matched.replacement_id) return { kind: "deprecated_no_replacement", concept: matched };
    const byId = new Map(policy.concepts.map((c) => [c.id, c]));
    const replacement = byId.get(matched.replacement_id);
    if (!replacement || replacement.owner !== matched.owner || replacement.status !== "active") {
      return { kind: "deprecated_no_replacement", concept: matched };
    }
    return {
      kind: "resolved",
      concept: replacement,
      pathSegments: conceptPathSegments(policy, replacement.id),
      replacedFrom: matched.id,
    };
  }
  return { kind: "resolved", concept: matched, pathSegments: conceptPathSegments(policy, matched.id) };
}

export function resolveConceptChain(policy: FilehubPolicy, owner: FilehubOwner, query: string): ConceptChainResolution {
  const parts = query.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return { kind: "not_found" };
  const ownerConcepts = policy.concepts.filter((c) => c.owner === owner);
  if (parts.length === 1) {
    const folded = foldFilehubName(parts[0]!);
    const exactId = ownerConcepts.find((c) => foldFilehubName(c.id) === folded);
    if (exactId) return finalizeConceptResolution(policy, exactId);
    const matches = ownerConcepts.filter((c) => matchConceptToken(c, folded));
    if (matches.length === 0) return { kind: "not_found" };
    if (matches.length === 1) return finalizeConceptResolution(policy, matches[0]!);
    const active = matches.filter((c) => c.status === "active");
    if (active.length === 1) return finalizeConceptResolution(policy, active[0]!);
    return { kind: "ambiguous", concepts: matches };
  }
  let parentId: string | null = null;
  let current: FilehubConcept | undefined;
  for (const part of parts) {
    const folded = foldFilehubName(part);
    current = ownerConcepts.find((c) => c.parent_id === parentId && matchConceptToken(c, folded));
    if (!current) return { kind: "not_found" };
    parentId = current.id;
  }
  return current ? finalizeConceptResolution(policy, current) : { kind: "not_found" };
}

export function resolveConceptByDirPath(policy: FilehubPolicy, owner: FilehubOwner, dirRel: string): FilehubConcept | undefined {
  const parts = dirRel.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  let parentId: string | null = null;
  let current: FilehubConcept | undefined;
  for (const part of parts) {
    const folded = foldFilehubName(part);
    current = policy.concepts.find((c) => c.owner === owner && c.parent_id === parentId && foldFilehubName(c.segment) === folded);
    if (!current) return undefined;
    parentId = current.id;
  }
  return current;
}

export function ownerVisibility(policy: FilehubPolicy | null, owner: FilehubOwner): FilehubVisibility {
  return policy?.authorization.owner_visibility?.[owner] ?? "shared";
}

export function canShareAcrossOwners(policy: FilehubPolicy | null, fromOwner: FilehubOwner, toOwner: FilehubOwner): boolean {
  const fromVis = ownerVisibility(policy, fromOwner);
  const toVis = ownerVisibility(policy, toOwner);
  return fromVis !== "private" && toVis !== "private" && fromVis === toVis;
}

export function isExceptionPath(policy: FilehubPolicy, owner: FilehubOwner, relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return policy.exceptions.some((ex) => {
    if (ex.owner !== owner) return false;
    if (ex.path === undefined) return true;
    const exNorm = ex.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return norm === exNorm || norm.startsWith(`${exNorm}/`);
  });
}

/** Match a FileHub-relative path against policy-level excluded directories/files. */
export function matchExcludedPath(policy: FilehubPolicy | null, relPath: string): FilehubExcludedPath | undefined {
  if (!policy?.excluded_paths?.length) return undefined;
  const norm = foldFilehubName(relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
  if (!norm) return undefined;
  return policy.excluded_paths.find((ex) => {
    const exNorm = foldFilehubName(ex.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
    return exNorm !== "" && (norm === exNorm || norm.startsWith(`${exNorm}/`));
  });
}
