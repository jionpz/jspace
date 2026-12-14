import { constants as fsConstants, fstatSync, lstatSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { decodeFilehubPolicy, type FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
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
