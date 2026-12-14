// Resolve only explicitly registered attention files, never other project resources.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { ATTENTION_RESOURCE_TYPE } from "../../core/contracts/hub.ts";
import { MAX_ATTENTION_DOCUMENT_BYTES } from "../../core/contracts/attention.ts";
import { readAttentionRegistry } from "./workbench-state.ts";

export interface AttentionSourceRow {
  projectId: string;
  state: "ready" | "unconfigured" | "unbound" | "unavailable" | "invalid";
  sourcePath?: string;
  markdown?: string;
  reason?: string;
}

export interface AttentionSourceRead {
  rows: AttentionSourceRow[];
  registryIssue?: string;
}

// The portable registry accepts paths from other machines, including UNC.
// Reject foreign roots, device paths and control characters *before* probing.
function isLocalMarkdown(path: string): boolean {
  if (!/\.(?:md|markdown)$/i.test(path) || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\ufeff]/u.test(path)) return false;
  if (process.platform !== "win32") return path.startsWith("/") && !path.startsWith("//");
  return /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(":") &&
    !/(?:^|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.\\/]|$)/i.test(path);
}

function sameFile(before: Stats, now: Stats): boolean {
  return now.isFile() && !now.isSymbolicLink() && before.dev === now.dev && before.ino === now.ino &&
    before.size === now.size && before.mtimeMs === now.mtimeMs && before.ctimeMs === now.ctimeMs;
}

function readSource(projectId: string, sourcePath: string): AttentionSourceRow {
  const invalid = (reason: string): AttentionSourceRow => ({ projectId, state: "invalid", reason });
  const changed: AttentionSourceRow = { projectId, state: "unavailable", reason: "attention file changed during read" };
  if (!isLocalMarkdown(sourcePath)) return invalid("expected a local absolute .md or .markdown path");
  try {
    const before = lstatSync(sourcePath);
    if (!before.isFile() || before.isSymbolicLink()) return invalid("expected a regular file, not a symlink or special file");
    if (before.size > MAX_ATTENTION_DOCUMENT_BYTES) return invalid(`attention file exceeds ${MAX_ATTENTION_DOCUMENT_BYTES} bytes`);

    // Never block on a substituted FIFO. Read at most the original size + a
    // one-byte growth probe, then verify both the descriptor and the path.
    const posix = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(sourcePath, constants.O_RDONLY | posix);
    try {
      if (!sameFile(before, fstatSync(fd))) return changed;
      const bytes = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, count);
        if (n === 0) break;
        count += n;
      }
      if (count !== before.size || !sameFile(before, fstatSync(fd)) || !sameFile(before, lstatSync(sourcePath))) return changed;
      let markdown: string;
      try { markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)); }
      catch { return invalid("attention file is not valid UTF-8"); }
      if (markdown.includes("\0")) return invalid("attention file contains binary data");
      return { projectId, state: "ready", sourcePath, markdown };
    } finally { closeSync(fd); }
  } catch {
    // System errors can contain private paths or other uncontrolled text.
    return { projectId, state: "unavailable", reason: "attention file is missing or unreadable" };
  }
}

export function readAttentionSources(root: string): AttentionSourceRead {
  const { hub, local } = readAttentionRegistry(root);
  if (hub.status !== "ok") return { rows: [], registryIssue: `.jspace/hub.json is ${hub.status}` };
  const registryIssue = local.status === "invalid" ? ".jspace/local.json is invalid" : undefined;
  const resources = new Map(hub.value.resources.map((r) => [r.id, r]));
  const rows = hub.value.projects
    .filter((p) => p.status === "active")
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ id: projectId, domain }): AttentionSourceRow => {
      const resource = resources.get(`attention-${projectId}`);
      if (!resource) return { projectId, state: "unconfigured", reason: "no attention resource registered" };
      const [entry] = resource.entrypoints;
      if (resource.type !== ATTENTION_RESOURCE_TYPE || resource.domain !== domain || resource.entrypoints.length !== 1 ||
          entry.kind !== "path" || !entry.primary) {
        return { projectId, state: "invalid", reason: "expected an attention resource in the project domain with one primary path only" };
      }
      if (registryIssue) return { projectId, state: "invalid", reason: registryIssue };
      const path = local.status === "ok" ? local.value.bindings[entry.binding] : undefined;
      if (typeof path !== "string") return { projectId, state: "unbound", reason: "attention path is not bound on this machine" };
      return readSource(projectId, path);
    });
  return registryIssue ? { rows, registryIssue } : { rows };
}
