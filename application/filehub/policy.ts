import { constants as fsConstants, fstatSync, lstatSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../../adapters/fs/workbench-state.ts";
import {
  decodeFilehubPolicy,
  foldFilehubName,
  type FilehubClassificationRule,
  type FilehubConcept,
  type FilehubOwner,
  type FilehubPolicy,
} from "../../core/contracts/filehub-policy.ts";
import type { ContractIssue, FileRead } from "../../core/contracts/diagnostics.ts";
import { fail } from "../../core/shared/errors.ts";

export type FilehubPolicyRead = FileRead<FilehubPolicy>;
const MAX_POLICY_BYTES = 1024 * 1024;

export function readFilehubPolicy(filehubRoot: string): FilehubPolicyRead {
  const meta = join(filehubRoot, ".jspace"), path = join(meta, "policy.json");
  let metaStat: ReturnType<typeof lstatSync>;
  try { metaStat = lstatSync(meta); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { status: "missing" } : { status: "invalid", issues: [{ code: "filehub.policy.unreadable", path: ".jspace", message: "metadata directory unreadable" }] };
  }
  if (metaStat.isSymbolicLink() || !metaStat.isDirectory()) return { status: "invalid", issues: [{ code: "filehub.policy.metadata.invalid", path: ".jspace", message: ".jspace must be a real directory" }] };
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { status: "missing" } : { status: "invalid", issues: [{ code: "filehub.policy.unreadable", path: ".jspace/policy.json", message: "policy file unreadable" }] };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { status: "invalid", issues: [{ code: "filehub.policy.file.invalid", path: ".jspace/policy.json", message: "policy.json must be a regular file" }] };
  if (stat.size > MAX_POLICY_BYTES) return { status: "invalid", issues: [{ code: "filehub.policy.too_large", path: ".jspace/policy.json", message: `policy.json exceeds ${MAX_POLICY_BYTES} byte limit` }] };
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); } catch { return { status: "invalid", issues: [{ code: "filehub.policy.unreadable", path: ".jspace/policy.json", message: "policy.json unreadable or symlinked" }] }; }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > MAX_POLICY_BYTES) return { status: "invalid", issues: [{ code: "filehub.policy.changed", path: ".jspace/policy.json", message: "policy.json changed during read" }] };
    const snapshot = { size: opened.size, mtimeMs: opened.mtimeMs, ctimeMs: opened.ctimeMs };
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, offset); if (n === 0) break; offset += n; }
    if (offset !== opened.size) return { status: "invalid", issues: [{ code: "filehub.policy.changed", path: ".jspace/policy.json", message: "policy.json changed during read" }] };
    const after = fstatSync(fd);
    if (after.size !== snapshot.size || after.mtimeMs !== snapshot.mtimeMs || after.ctimeMs !== snapshot.ctimeMs) return { status: "invalid", issues: [{ code: "filehub.policy.changed", path: ".jspace/policy.json", message: "policy.json changed during read" }] };
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return { status: "invalid", issues: [{ code: "filehub.policy.json.invalid", path: ".jspace/policy.json", message: "policy.json is not valid UTF-8 JSON" }] }; }
    const decoded = decodeFilehubPolicy(parsed);
    return decoded.ok ? { status: "ok", value: decoded.value } : { status: "invalid", issues: decoded.issues };
  } catch { return { status: "invalid", issues: [{ code: "filehub.policy.unreadable", path: ".jspace/policy.json", message: "policy.json unreadable" }] }; }
  finally { closeSync(fd); }
}

export function requireReadableFilehubPolicy(filehubRoot: string): FilehubPolicyRead {
  const read = readFilehubPolicy(filehubRoot);
  if (read.status === "invalid") fail(`filehub policy invalid: ${read.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  return read;
}

export type PolicyCasResult =
  | { ok: true; policy: FilehubPolicy }
  | {
      ok: false;
      code:
        | "policy_missing"
        | "policy_invalid"
        | "governance_paused"
        | "unauthorized_writer"
        | "policy_revision_conflict"
        | "rule_conflict"
        | "readback_mismatch";
      message: string;
      currentRevision?: number;
    };

function canonicalRuleMatch(match: FilehubClassificationRule["match"]): string {
  return JSON.stringify({
    filename_contains: match.filename_contains ? [...match.filename_contains].sort() : undefined,
    filename_prefix: match.filename_prefix,
    source_dir_contains: match.source_dir_contains,
    topics: match.topics ? [...match.topics].sort() : undefined,
    extensions: match.extensions ? [...match.extensions].sort() : undefined,
  });
}

function findConflictingRules(rules: readonly FilehubClassificationRule[] | undefined): string | null {
  if (!rules || rules.length < 2) return null;
  const byPredicate = new Map<string, FilehubClassificationRule>();
  for (const r of rules) {
    if (!r.confirmed) continue;
    const key = `${r.owner}|${r.priority}|${canonicalRuleMatch(r.match)}`;
    const prev = byPredicate.get(key);
    if (prev && prev.concept_id !== r.concept_id) {
      return `confirmed rule '${r.id}' (${r.concept_id}) conflicts with '${prev.id}' (${prev.concept_id}) at same owner/priority/match`;
    }
    byPredicate.set(key, r);
  }
  return null;
}

/** CAS-protected, authorization-checked, readback-verified writer for `.jspace/policy.json`. */
export function writeFilehubPolicyCas(
  filehubRoot: string,
  opts: {
    expectedRevision: number;
    writer: string;
    mutate: (current: FilehubPolicy) => FilehubPolicy;
  },
): PolicyCasResult {
  const read = readFilehubPolicy(filehubRoot);
  if (read.status === "missing") {
    return { ok: false, code: "policy_missing", message: "filehub .jspace/policy.json is missing" };
  }
  if (read.status === "invalid") {
    return {
      ok: false,
      code: "policy_invalid",
      message: read.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
    };
  }
  const current = read.value;
  if (current.defaults.governance === "paused") {
    return {
      ok: false,
      code: "governance_paused",
      message: "filehub policy governance is paused (defaults.governance = paused)",
      currentRevision: current.revision,
    };
  }
  if (!current.authorization.governance_writer || current.authorization.governance_writer !== opts.writer) {
    return {
      ok: false,
      code: "unauthorized_writer",
      message: `writer '${opts.writer}' is not authorized (policy governance_writer=${JSON.stringify(current.authorization.governance_writer)})`,
      currentRevision: current.revision,
    };
  }
  if (current.revision !== opts.expectedRevision) {
    return {
      ok: false,
      code: "policy_revision_conflict",
      message: `policy revision drift: expected ${opts.expectedRevision}, actual ${current.revision}`,
      currentRevision: current.revision,
    };
  }

  const mutated = opts.mutate(structuredClone(current));
  const next: FilehubPolicy = {
    ...mutated,
    revision: current.revision + 1,
  };
  const decoded = decodeFilehubPolicy(next);
  if (!decoded.ok) {
    return {
      ok: false,
      code: "policy_invalid",
      message: decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
      currentRevision: current.revision,
    };
  }
  const conflict = findConflictingRules(decoded.value.rules);
  if (conflict) {
    return { ok: false, code: "rule_conflict", message: conflict, currentRevision: current.revision };
  }

  const targetPath = join(filehubRoot, ".jspace", "policy.json");
  writeJsonAtomic(targetPath, decoded.value);

  const verify = readFilehubPolicy(filehubRoot);
  if (verify.status !== "ok" || verify.value.revision !== next.revision) {
    return {
      ok: false,
      code: "readback_mismatch",
      message: "post-write readback of .jspace/policy.json failed revision check",
    };
  }
  return { ok: true, policy: verify.value };
}

export interface ListConceptsResult {
  status: "missing" | "invalid" | "ok";
  revision: number | null;
  concepts: FilehubConcept[];
  issues?: ContractIssue[];
}

/** Read-only listing of FileHub policy concepts (optionally filtered by owner). */
export function listFilehubConcepts(filehubRoot: string, owner?: FilehubOwner): ListConceptsResult {
  const read = readFilehubPolicy(filehubRoot);
  if (read.status === "missing") {
    return { status: "missing", revision: null, concepts: [] };
  }
  if (read.status === "invalid") {
    return { status: "invalid", revision: null, concepts: [], issues: read.issues };
  }
  const concepts = owner ? read.value.concepts.filter((c) => c.owner === owner) : [...read.value.concepts];
  return { status: "ok", revision: read.value.revision, concepts };
}

export interface UpsertConceptOptions {
  owner: FilehubOwner;
  id: string;
  label: string;
  purpose: string;
  segment?: string;
  aliases?: readonly string[];
  parentId?: string | null;
  childAxis?: string | null;
  writer: string;
  expectedRevision?: number;
  initIfMissing?: boolean;
  dryRun?: boolean;
}

export type UpsertConceptResult =
  | {
      ok: true;
      action: "reused" | "created" | "init_and_created" | "would_create" | "would_init_and_create";
      concept: FilehubConcept;
      policy: FilehubPolicy;
    }
  | {
      ok: false;
      code: PolicyCasResult extends { ok: false; code: infer C } ? C : string;
      message: string;
      currentRevision?: number;
    };

function deriveDefaultSegment(label: string, id: string): string {
  const trimmed = label.trim();
  if (
    trimmed.length > 0 &&
    trimmed !== "." &&
    trimmed !== ".." &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !/[<>:"|?*\u0000-\u001f]/.test(trimmed) &&
    !/[. ]$/.test(trimmed)
  ) {
    return trimmed;
  }
  return id.trim();
}

/** Reuse-first V9 concept bootstrap/upsert backed by `.jspace/policy.json` CAS. */
export function upsertFilehubConcept(filehubRoot: string, opts: UpsertConceptOptions): UpsertConceptResult {
  const id = opts.id.trim();
  const label = opts.label.trim();
  const purpose = opts.purpose.trim();
  const parentId = opts.parentId?.trim() ? opts.parentId.trim() : null;
  const childAxis = opts.childAxis?.trim() ? opts.childAxis.trim() : null;
  const segment = opts.segment?.trim() || deriveDefaultSegment(label, id);
  const aliases = [...new Set((opts.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
  const writer = opts.writer.trim();

  if (!writer) {
    return { ok: false, code: "unauthorized_writer", message: "governance_writer (--writer) must be non-empty" };
  }

  const newConcept: FilehubConcept = {
    id,
    owner: opts.owner,
    label,
    aliases,
    purpose,
    parent_id: parentId,
    segment,
    child_axis: childAxis,
    status: "active",
    replacement_id: null,
  };

  const read = readFilehubPolicy(filehubRoot);
  if (read.status === "missing") {
    if (!opts.initIfMissing) {
      return {
        ok: false,
        code: "policy_missing",
        message: "filehub .jspace/policy.json is missing; pass --init-policy to bootstrap it",
      };
    }
    const candidate: FilehubPolicy = {
      schema_version: 1,
      revision: 1,
      scope: "filehub",
      defaults: { governance: "manual", dedupe: "reference" },
      authorization: { governance_writer: writer, allow_new_subcategories: false },
      exceptions: [],
      concepts: [newConcept],
      rules: [],
    };
    const decoded = decodeFilehubPolicy(candidate);
    if (!decoded.ok) {
      return {
        ok: false,
        code: "policy_invalid",
        message: decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
      };
    }
    if (opts.dryRun) {
      return { ok: true, action: "would_init_and_create", concept: newConcept, policy: decoded.value };
    }
    const targetPath = join(filehubRoot, ".jspace", "policy.json");
    writeJsonAtomic(targetPath, decoded.value);
    const verify = readFilehubPolicy(filehubRoot);
    if (verify.status !== "ok" || verify.value.revision !== 1) {
      return {
        ok: false,
        code: "readback_mismatch",
        message: "post-write readback of .jspace/policy.json failed verification",
      };
    }
    return { ok: true, action: "init_and_created", concept: newConcept, policy: verify.value };
  }

  if (read.status === "invalid") {
    return {
      ok: false,
      code: "policy_invalid",
      message: read.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
    };
  }

  const current = read.value;
  // Reuse-first: return an active sibling concept matching id, label, alias, or segment with zero writes.
  const foldedId = foldFilehubName(id);
  const foldedLabel = foldFilehubName(label);
  const foldedSegment = foldFilehubName(segment);
  const existing = current.concepts.find((c) => {
    if (c.owner !== opts.owner || c.parent_id !== parentId || c.status !== "active") return false;
    if (foldFilehubName(c.id) === foldedId) return true;
    if (foldFilehubName(c.segment) === foldedSegment) return true;
    return [c.label, ...c.aliases].some((name) => foldFilehubName(name) === foldedLabel);
  });
  if (existing) {
    return { ok: true, action: "reused", concept: existing, policy: current };
  }

  if (opts.dryRun) {
    if (current.defaults.governance === "paused") {
      return {
        ok: false,
        code: "governance_paused",
        message: "filehub policy governance is paused (defaults.governance = paused)",
        currentRevision: current.revision,
      };
    }
    if (!current.authorization.governance_writer || current.authorization.governance_writer !== writer) {
      return {
        ok: false,
        code: "unauthorized_writer",
        message: `writer '${writer}' is not authorized (policy governance_writer=${JSON.stringify(current.authorization.governance_writer)})`,
        currentRevision: current.revision,
      };
    }
    if (opts.expectedRevision !== undefined && opts.expectedRevision !== current.revision) {
      return {
        ok: false,
        code: "policy_revision_conflict",
        message: `policy revision drift: expected ${opts.expectedRevision}, actual ${current.revision}`,
        currentRevision: current.revision,
      };
    }
    const preview: FilehubPolicy = {
      ...structuredClone(current),
      revision: current.revision + 1,
      concepts: [...structuredClone(current.concepts), newConcept],
    };
    const decoded = decodeFilehubPolicy(preview);
    if (!decoded.ok) {
      return {
        ok: false,
        code: "policy_invalid",
        message: decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        currentRevision: current.revision,
      };
    }
    return { ok: true, action: "would_create", concept: newConcept, policy: decoded.value };
  }

  const res = writeFilehubPolicyCas(filehubRoot, {
    expectedRevision: opts.expectedRevision ?? current.revision,
    writer,
    mutate: (pol) => ({
      ...pol,
      concepts: [...pol.concepts, newConcept],
    }),
  });
  if (!res.ok) return res;
  return { ok: true, action: "created", concept: newConcept, policy: res.policy };
}
