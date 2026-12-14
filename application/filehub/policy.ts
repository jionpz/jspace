import { constants as fsConstants, fstatSync, lstatSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../../adapters/fs/workbench-state.ts";
import { decodeFilehubPolicy, type FilehubClassificationRule, type FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import type { FileRead } from "../../core/contracts/diagnostics.ts";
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
