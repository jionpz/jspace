import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ContractIssue, DecodeResult, FileRead } from "../../core/contracts/diagnostics.ts";
import { HUB_FILE, LOCAL_FILE, MARKER_FILE } from "../../core/contracts/files.ts";
import { decodeHub, type HubV1 } from "../../core/contracts/hub.ts";
import { decodeLocal, type LocalStateV1 } from "../../core/contracts/local.ts";
import { decodeMarker, type WorkbenchMarkerV1 } from "../../core/contracts/workbench.ts";
import { parseJsonWithoutDuplicateKeys } from "../../core/shared/strict-json.ts";
import { isFile } from "../../core/shared/fs.ts";

const MAX_STRICT_REGISTRY_BYTES = 2 * 1024 * 1024;

function parseJsonFile(file: string, code: string, pathLabel: string, strict = false): { data: unknown } | { issue: ContractIssue } {
  try {
    if (strict && statSync(file).size > MAX_STRICT_REGISTRY_BYTES) throw new Error("registry exceeds size limit");
    const content = readFileSync(file, "utf-8");
    if (strict && Buffer.byteLength(content) > MAX_STRICT_REGISTRY_BYTES) throw new Error("registry exceeds size limit");
    return { data: strict ? parseJsonWithoutDuplicateKeys(content) : JSON.parse(content) };
  } catch (e) {
    const detail = strict ? "unreadable, oversized, malformed or repeated JSON keys" : (e as Error).message;
    return { issue: { code, path: pathLabel, message: `${basename(file)} is not valid JSON: ${detail}` } };
  }
}

function readContract<T>(root: string, file: string, code: string, pathLabel: string, decode: (v: unknown) => DecodeResult<T>, strict = false): FileRead<T> {
  const p = join(root, file);
  if (!isFile(p)) return { status: "missing" };
  const parsed = parseJsonFile(p, code, pathLabel, strict);
  if ("issue" in parsed) return { status: "invalid", issues: [parsed.issue] };
  const decoded = decode(parsed.data);
  return decoded.ok ? { status: "ok", value: decoded.value } : { status: "invalid", issues: decoded.issues };
}

export const readMarker = (root: string): FileRead<WorkbenchMarkerV1> => readContract(root, MARKER_FILE, "marker.json.parse", "marker", decodeMarker);

export interface WorkbenchStateReads { root: string; hub: FileRead<HubV1>; marker: FileRead<WorkbenchMarkerV1>; local: FileRead<LocalStateV1>; }

export function readWorkbenchState(root: string): WorkbenchStateReads {
  return {
    root,
    hub: readContract(root, HUB_FILE, "hub.json.parse", "hub", decodeHub),
    marker: readMarker(root),
    local: readContract(root, LOCAL_FILE, "local.json.parse", "local", decodeLocal),
  };
}

/** Attention must never interpret ambiguous registry keys as an empty set of obligations. */
export function readAttentionRegistry(root: string): Pick<WorkbenchStateReads, "hub" | "local"> {
  return {
    hub: readContract(root, HUB_FILE, "hub.json.parse", "hub", decodeHub, true),
    local: readContract(root, LOCAL_FILE, "local.json.parse", "local", decodeLocal, true),
  };
}

/** External hooks require an unambiguous marker in addition to the strict registry. */
export function readStrictWorkbenchState(root: string): WorkbenchStateReads {
  return {
    root, ...readAttentionRegistry(root),
    marker: readContract(root, MARKER_FILE, "marker.json.parse", "marker", decodeMarker, true),
  };
}

export const formatJson = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

let tmpCounter = 0;
const tmpSibling = (p: string): string => join(dirname(p), `.${basename(p)}.tmp.${process.pid}.${++tmpCounter}`);

function cleanupTemps(paths: string[]): void {
  for (const p of paths) try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
}

export function writeBytesAtomic(p: string, content: string, mode?: number): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = tmpSibling(p);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w");
    writeFileSync(fd, content, "utf-8");
    if (mode !== undefined) fchmodSync(fd, mode & 0o777);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, p);
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export const writeJsonAtomic = (p: string, value: unknown): void => writeBytesAtomic(p, formatJson(value));
export const writeHubAtomic = (root: string, hub: HubV1): void => writeJsonAtomic(join(root, HUB_FILE), hub);
export const writeLocalAtomic = (root: string, local: LocalStateV1): void => writeJsonAtomic(join(root, LOCAL_FILE), local);
export const writeMarkerAtomic = (root: string, marker: WorkbenchMarkerV1): void => writeJsonAtomic(join(root, MARKER_FILE), marker);

export class PairedWriteError extends Error {}

function restoreFromOriginal(p: string, original: string | null): Error | null {
  try {
    if (original === null) { if (existsSync(p)) unlinkSync(p); }
    else writeBytesAtomic(p, original);
    return null;
  } catch (e) { return e as Error; }
}

function writeTmpWithFsync(tmp: string, content: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w");
    writeFileSync(fd, content, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function writeHubAndLocal(root: string, hub: HubV1, local: LocalStateV1): void {
  const hubPath = join(root, HUB_FILE), localPath = join(root, LOCAL_FILE);
  const hubContent = formatJson(hub), localContent = formatJson(local);
  if (!decodeHub(JSON.parse(hubContent)).ok || !decodeLocal(JSON.parse(localContent)).ok) {
    throw new PairedWriteError("internal invariant violation: encoded hub/local state does not decode");
  }
  mkdirSync(dirname(hubPath), { recursive: true });
  const hubOriginal = isFile(hubPath) ? readFileSync(hubPath, "utf-8") : null;
  const hubTmp = tmpSibling(hubPath), localTmp = tmpSibling(localPath);
  try {
    writeTmpWithFsync(hubTmp, hubContent);
    writeTmpWithFsync(localTmp, localContent);
  } catch (e) {
    cleanupTemps([hubTmp, localTmp]);
    throw e;
  }
  try { renameSync(hubTmp, hubPath); }
  catch (e) { cleanupTemps([hubTmp, localTmp]); throw e; }
  try { renameSync(localTmp, localPath); }
  catch (e) {
    cleanupTemps([localTmp]);
    const restoreError = restoreFromOriginal(hubPath, hubOriginal);
    throw new PairedWriteError(
      restoreError
        ? `hub/local paired write failed and hub restore failed: ${(e as Error).message}; ${restoreError.message}`
        : `hub/local paired write failed; hub restored to previous state: ${(e as Error).message}`,
    );
  }
}
