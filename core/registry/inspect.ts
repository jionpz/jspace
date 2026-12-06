import { isAbsolute, join, relative } from "node:path";
import { isRecord, SCHEMA_VERSION_REPAIR_HINT, type FileRead, type RegistryDiagnostic } from "../contracts/diagnostics.ts";
import { HUB_FILE, LOCAL_FILE, MARKER_FILE } from "../contracts/files.ts";
import type { HubV1 } from "../contracts/hub.ts";
import type { LocalStateV1 } from "../contracts/local.ts";
import type { WorkbenchMarkerV1 } from "../contracts/workbench.ts";
import { resolveEffectiveRegistry } from "./effective.ts";

export interface InspectEnv {
  root: string; hub: FileRead<HubV1>; marker: FileRead<WorkbenchMarkerV1>; local: FileRead<LocalStateV1>;
  pathExists: (p: string) => boolean; isFile: (p: string) => boolean; readJson: (p: string) => unknown;
}

export const INVALID_JSON = Symbol("jspace.invalid-json");

const isWithin = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const asErrors = (issues: readonly { code: string; path: string; message: string }[]): RegistryDiagnostic[] =>
  issues.map((i) => ({ severity: "error", ...i, ...(i.code.endsWith(".version.unsupported") ? { message: `${i.message} — ${SCHEMA_VERSION_REPAIR_HINT}` } : {}) }));

export function inspectWorkbench(env: InspectEnv): RegistryDiagnostic[] {
  const out: RegistryDiagnostic[] = [];
  const warn = (code: string, path: string, message: string): void => { out.push({ severity: "warning", code, path, message }); };

  if (env.marker.status === "missing") warn("marker.missing", MARKER_FILE, "not an initialized JSpace workbench (missing .jspace/marker.json)");
  else if (env.marker.status === "invalid") out.push(...asErrors(env.marker.issues));

  if (env.hub.status === "missing") { out.push({ severity: "error", code: "hub.missing", path: HUB_FILE, message: `registry not found: ${join(env.root, HUB_FILE)}` }); return out; }
  if (env.hub.status === "invalid") { out.push(...asErrors(env.hub.issues)); return out; }

  let local: LocalStateV1 | null = null;
  if (env.local.status === "missing") warn("local.missing", LOCAL_FILE, "machine-local state missing (.jspace/local.json); path bindings are unbound until it is created");
  else if (env.local.status === "invalid") out.push(...asErrors(env.local.issues));
  else local = env.local.value;

  const effective = resolveEffectiveRegistry(env.hub.value, local, { pathExists: env.pathExists });
  for (const r of effective.resources) {
    for (const ep of r.entrypoints) {
      if (ep.kind !== "path") continue;
      const where = `resources[${r.id}].entrypoints[${ep.id}]`;
      if (ep.resolution === "unbound") warn("binding.unbound", where, `resource ${r.id} entrypoint ${ep.id}: binding "${ep.binding}" is not set in local.json`);
      else if (ep.resolution === "missing") warn("binding.missing", where, `resource ${r.id} entrypoint ${ep.id}: bound path does not exist on this machine: ${ep.resolved_path}`);
    }
  }
  for (const key of effective.unusedBindings) warn("binding.unused", `local.bindings.${key}`, `binding "${key}" is not referenced by any resource`);

  const domainDirById = new Map<string, string>();
  for (const d of env.hub.value.domains) {
    const where = `hub.domains[${d.id}]`, dir = join(env.root, d.path);
    domainDirById.set(d.id, dir);
    if (!env.pathExists(dir)) { warn("domain.missing", where, `domain directory missing: ${d.path}`); continue; }
    if (!env.isFile(join(dir, "README.md"))) warn("domain.context_drift", where, `domain context missing README.md: ${d.path}/README.md`);
    const meta = join(dir, "domain.json");
    if (!env.isFile(meta)) { warn("domain.context_drift", where, `domain metadata missing: ${d.path}/domain.json`); continue; }
    const m = env.readJson(meta);
    if (m === INVALID_JSON) warn("domain.context_drift", where, `${d.path}/domain.json is not valid JSON`);
    else if (!isRecord(m)) warn("domain.context_drift", where, `${d.path}/domain.json must be an object`);
    else {
      if (m.id !== d.id) warn("domain.context_drift", where, `${d.path}/domain.json id must match ${d.id}`);
      if (typeof m.purpose !== "string" || m.purpose.length === 0) warn("domain.context_drift", where, `${d.path}/domain.json purpose must be non-empty`);
    }
  }

  const resolvedFh = effective.resources.find((r) => r.type === "filehub")?.entrypoints.find((ep) => ep.kind === "path" && ep.primary === true && ep.resolution === "resolved");
  for (const p of env.hub.value.projects) {
    const where = `hub.projects[${p.id}]`, domainDir = domainDirById.get(p.domain);
    if (domainDir && !env.pathExists(domainDir)) warn("project.domain_drift", where, `project ${p.id}: domain directory missing: ${p.domain}`);
    if (!resolvedFh || resolvedFh.kind !== "path" || !resolvedFh.resolved_path) {
      warn("project.asset_unverifiable", where, `project ${p.id}: asset cannot be verified while filehub is unbound or missing`);
      continue;
    }
    const fhRoot = resolvedFh.resolved_path, assetDir = join(fhRoot, p.asset_rel_path);
    if (!isWithin(assetDir, fhRoot)) { out.push({ severity: "error", code: "project.asset_drift", path: where, message: `project ${p.id}: asset path escapes filehub root: ${p.asset_rel_path}` }); continue; }
    if (!env.pathExists(assetDir)) warn("project.asset_drift", where, `project ${p.id}: asset directory missing: ${p.asset_rel_path}`);
    else if (!env.isFile(join(assetDir, "index.md"))) warn("project.asset_drift", where, `project ${p.id}: asset index missing: ${p.asset_rel_path}/index.md`);
  }
  return out;
}
