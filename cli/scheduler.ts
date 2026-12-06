import { closeSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fail } from "../core/shared/errors.ts";
import { readMarker } from "../adapters/fs/workbench-state.ts";
import { resolveHarnessBin } from "../adapters/harness/bin.ts";
import { cronHarnessNames } from "../adapters/harness/registry.ts";
import { schedulerAdapter, workbenchTag, type SchedulerEnv } from "../adapters/scheduler/index.ts";
import { jspaceBinary } from "./cron.ts";

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const SCHEDULED_BY_NAME = ["gbrain", ...cronHarnessNames(), "jspace"];
const MAX_CLOSURE_NODES = 16;

function readFirstLine(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, 128, 0);
    return buf.subarray(0, n).toString("utf-8").split("\n")[0] ?? "";
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

type ClosureNode = { kind: "name"; name: string } | { kind: "abs"; path: string };

function shebangInterpreterNode(line: string): ClosureNode | null {
  const m = line.match(/^#!\s*(\S+)(?:\s+(\S+))?/);
  if (!m) return null;
  const [, first, second] = m;
  if (first.endsWith("/env") && second !== undefined) return { kind: "name", name: second };
  return first.startsWith("/") ? { kind: "abs", path: first } : { kind: "name", name: first };
}

function closureDirs(names: string[], resolveBin: (name: string) => string, read: (p: string) => string): string[] {
  const dirs = new Set<string>(), visited = new Set<string>(), queue: ClosureNode[] = names.map((name) => ({ kind: "name", name }));
  for (let steps = 0; queue.length > 0 && steps < MAX_CLOSURE_NODES; steps++) {
    const node = queue.shift()!;
    const resolved = node.kind === "abs" ? node.path : (() => { const l = resolveBin(node.name); return l === node.name ? null : l; })();
    if (resolved === null || visited.has(resolved)) continue;
    visited.add(resolved);
    dirs.add(dirname(resolved));
    const target = shebangInterpreterNode(read(resolved));
    if (target !== null) queue.push(target);
  }
  return [...dirs];
}

export function schedulerPath(resolveBin: (name: string) => string, names: string[] = SCHEDULED_BY_NAME, read: (p: string) => string = readFirstLine): string {
  return [...new Set([...closureDirs(names, resolveBin, read), ...DEFAULT_PATH.split(":")])].join(":");
}

export function schedulerEnv(deps: { resolveBin?: (name: string) => string } = {}): SchedulerEnv {
  const resolveBin = deps.resolveBin ?? ((name: string) => resolveHarnessBin(name, process.platform));
  return { jspaceBinary: jspaceBinary(), home: homedir(), path: schedulerPath(resolveBin) };
}

export function workbenchTagFor(root: string): string {
  const marker = readMarker(root);
  if (marker.status !== "ok") fail(`missing .jspace/marker.json in ${root}; re-init or repair before cron scheduling`);
  return workbenchTag(marker.value.workbench_id);
}

export function installedCronIdsForRoot(root: string): string[] {
  const marker = readMarker(root);
  if (marker.status !== "ok") return [];
  const adapter = schedulerAdapter(process.platform);
  if (!adapter) return [];
  return adapter.inspect(workbenchTag(marker.value.workbench_id), schedulerEnv()).map((t) => t.cronId);
}

export function cronIsInstalledForRoot(root: string, cronId: string): boolean {
  return installedCronIdsForRoot(root).includes(cronId);
}
