import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { CmdResult } from "../commands/command.ts";
import { acquireLock } from "../lock.ts";
import { readStrictWorkbenchState, writeBytesAtomic } from "../../adapters/fs/workbench-state.ts";
import type { LocalKeychain, LocalKeychainAction } from "../../adapters/secret/macos-keychain.ts";
import { isRecord } from "../../core/contracts/diagnostics.ts";
import { HUB_FILE, LOCAL_FILE, MARKER_FILE } from "../../core/contracts/files.ts";
import { isId } from "../../core/contracts/ids.ts";
import { fail } from "../../core/shared/errors.ts";
import { parseJsonWithoutDuplicateKeys } from "../../core/shared/strict-json.ts";

const MAX_REGISTRY_BYTES = 256 * 1024;
const MAX_ENTRIES = 1024;

type Alias = { project: string; alias: string; status: "pending" | "saved" };
export const isLocalSecretId = (input: unknown): input is string =>
  typeof input === "string" && input.length <= 64 && isId(input);

function pathStat(path: string) {
  try { return lstatSync(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function rootForLocal(root: string, project: string, activeOnly = false) {
  if (!isLocalSecretId(project)) fail("invalid project ID");
  const realRoot = realpathSync(root);
  if (pathStat(join(realRoot, ".jspace"))?.isDirectory() !== true) fail("local credentials require a real JSpace workbench");
  if ([HUB_FILE, LOCAL_FILE, MARKER_FILE].some((path) => pathStat(join(realRoot, path))?.isFile() !== true)) {
    fail("local credentials require a plain workbench registry");
  }
  const registry = readStrictWorkbenchState(realRoot);
  if (registry.marker.status !== "ok" || registry.hub.status !== "ok" || registry.local.status !== "ok") {
    fail("local credentials require an initialized workbench and valid local identity");
  }
  if (!registry.hub.value.projects.some((p) => p.id === project && (!activeOnly || p.status === "active"))) {
    fail(activeOnly ? "local credentials require an active registered project" : "local credentials require a registered project");
  }
  const dir = join(realRoot, ".jspace", "secrets");
  const existing = pathStat(dir);
  if (existing && !existing.isDirectory()) fail("invalid local credential metadata directory");
  return { dir, installation: registry.local.value.installation_id };
}

function readAliases(file: string): Alias[] {
  const info = pathStat(file);
  if (!info) return [];
  if (!info.isFile() || info.size > MAX_REGISTRY_BYTES) fail("invalid local credential metadata");
  let decoded: unknown;
  try {
    const raw = readFileSync(file, "utf-8");
    if (Buffer.byteLength(raw) > MAX_REGISTRY_BYTES) fail("invalid local credential metadata");
    decoded = parseJsonWithoutDuplicateKeys(raw);
  } catch { fail("invalid local credential metadata"); }
  if (!isRecord(decoded) || Object.keys(decoded).length !== 2 || decoded.version !== 1 ||
      !Array.isArray(decoded.entries) || decoded.entries.length > MAX_ENTRIES) fail("invalid local credential metadata");
  const entries: Alias[] = [];
  const keys = new Set<string>();
  for (const entry of decoded.entries) {
    if (!isRecord(entry) || Object.keys(entry).length !== 3 || !isLocalSecretId(entry.project) || !isLocalSecretId(entry.alias) ||
        (entry.status !== "pending" && entry.status !== "saved")) fail("invalid local credential metadata");
    const key = `${entry.project}:${entry.alias}`;
    if (keys.has(key)) fail("duplicate local credential metadata");
    keys.add(key);
    entries.push({ project: entry.project, alias: entry.alias, status: entry.status });
  }
  return entries;
}

export function listLocalSecrets(root: string, project: string, keychain: Pick<LocalKeychain, "platformSupported">, json: boolean): CmdResult {
  const { dir } = rootForLocal(root, project);
  const entries = readAliases(join(dir, "index.json"))
    .filter((entry) => entry.project === project)
    .map(({ alias, status }) => ({ alias, status }));
  const data = { backend: "local", native_store: "macos-keychain", supported_on_host: keychain.platformSupported, entries };
  return {
    lines: json ? [] : [
      keychain.platformSupported ? "Local records only; macOS Keychain availability has not been probed." : "Local records only; this platform has no supported native store.",
      ...entries.map(({ alias, status }) => `${alias}: ${status}`),
    ],
    data,
  };
}

export function changeLocalSecret(
  root: string, project: string, alias: string, action: LocalKeychainAction, keychain: LocalKeychain,
): CmdResult {
  if (!isLocalSecretId(alias)) fail("invalid credential alias");
  if (!keychain.platformSupported) fail("local credential management currently requires macOS Keychain; no other backend was used");
  if (!keychain.interactive) fail("open a local interactive terminal yourself to manage credentials; nothing was changed");
  const { dir, installation } = rootForLocal(root, project, action !== "remove");
  mkdirSync(dir, { mode: 0o700, recursive: true });

  // Native prompts may take longer than ordinary workbench mutations. Never
  // reclaim a lock merely because an interactive user took time to respond.
  const lockPath = join(dir, "mutation.lock");
  const existingLock = pathStat(lockPath);
  if (existingLock && !existingLock.isFile()) fail("invalid local credential lock");
  const lock = acquireLock(lockPath, `${process.pid}:${randomUUID()}`, Number.POSITIVE_INFINITY);
  if (!lock) fail("another local credential operation is in progress");

  try {
    const file = join(dir, "index.json");
    const entries = readAliases(file);
    const at = entries.findIndex((entry) => entry.project === project && entry.alias === alias);
    if (action === "add" && at !== -1) fail("alias already registered; use rotate instead");
    if (action !== "add" && at === -1) fail("alias is not registered in this project");
    if (action === "add" && entries.length >= MAX_ENTRIES) fail("local credential metadata limit reached");
    const save = () => writeBytesAtomic(file, JSON.stringify({ version: 1, entries }, null, 2) + "\n", 0o600);
    // Keep a recoverable, value-free alias if the process or system prompt
    // ends before JSpace can confirm the native write.
    const idx = action === "add" ? entries.length : at;
    entries[idx] = { project, alias, status: "pending" };
    save();
    const account = createHash("sha256").update(JSON.stringify([installation, project, alias])).digest("hex");
    const outcome = keychain.apply(action, { account, label: `JSpace: ${project}/${alias}` });
    if (outcome !== "done") fail("macOS did not confirm the operation; alias is pending. Check it in Keychain Access, or use rotate to retry");
    if (action === "remove") entries.splice(idx, 1);
    else entries[idx] = { project, alias, status: "saved" };
    save();
    return { lines: [`Local macOS Keychain operation completed: ${action}.`] };
  } finally { lock.release(); }
}
