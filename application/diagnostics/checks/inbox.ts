// application/diagnostics/checks/inbox.ts — filehub, pending, ingest, and domain health checks.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { readWorkbenchState } from "../../../adapters/fs/workbench-state.ts";
import type { RegistryDiagnostic } from "../../../core/contracts/diagnostics.ts";
import type { HubV1 } from "../../../core/contracts/hub.ts";
import { primaryPathForResourceType, resolveEffectiveRegistry } from "../../../core/registry/effective.ts";
import { isCleanupPending, readJournals } from "../../ingest/journal.ts";
import { readEnvelopes } from "../../pending/envelope.ts";
import { FILEHUB_CONTRACT_VERSION, inspectFilehubContractBlock, parseFilehubContractVersion } from "../../registry/filehub-block.ts";
import { countInbox, inboxBlockersPath, locateInbox, readInboxBlockers } from "../../registry/inbox.ts";
import { ACTIVITY_SCAN_BUDGET, DOMAIN_DORMANT_DAYS, lastActivityMs, newActivityScanBudget, PROJECT_STALE_DAYS, pushCapped } from "./shared.ts";
import { readFilehubPolicy } from "../../filehub/policy.ts";

export type WorkbenchReads = ReturnType<typeof readWorkbenchState>;

export function resolveFhRoot(reads: WorkbenchReads): string | null {
  if (reads.hub.status !== "ok") return null;
  const local = reads.local.status === "ok" ? reads.local.value : null;
  return primaryPathForResourceType(resolveEffectiveRegistry(reads.hub.value, local, { pathExists: existsSync }), "filehub");
}

function probeDir(p: string): "dir" | "missing" | "unreadable" | "not-dir" {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(p); }
  catch (e) { const c = (e as NodeJS.ErrnoException).code; return c === "ENOENT" || c === "ENOTDIR" ? "missing" : "unreadable"; }
  if (st.isSymbolicLink()) try { st = statSync(p); } catch { return "unreadable"; }
  return st.isDirectory() ? "dir" : "not-dir";
}

function safeReaddir(p: string): string[] | null {
  try { return readdirSync(p); } catch { return null; }
}

export function checkInbox(reads: WorkbenchReads): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [], fhRoot = resolveFhRoot(reads);
  if (!fhRoot) {
    diags.push({ severity: "info", code: "filehub.unregistered", path: "resources", message: "no filehub resource registered (type=filehub); asset-ingest falls back to degraded staging" });
    return diags;
  }
  if (probeDir(fhRoot) !== "dir") return diags;

  const inboxDir = join(fhRoot, "_inbox"), inbProbe = probeDir(inboxDir);
  if (inbProbe === "dir") {
    try {
      const n = countInbox(inboxDir);
      if (n > 0) diags.push({ severity: "warning", code: "filehub.inbox_unfiled", path: `filehub.${fhRoot}`, message: `filehub: _inbox has ${n} unfiled file(s); run "jspace add <path> --to <project>"` });
    } catch {
      diags.push({ severity: "warning", code: "filehub.inbox_unreadable", path: `filehub.${fhRoot}`, message: `filehub: _inbox is not readable: ${inboxDir}` });
    }
  } else {
    diags.push({
      severity: "warning",
      code: inbProbe === "unreadable" ? "filehub.inbox_unreadable" : "filehub.inbox_missing",
      path: `filehub.${fhRoot}`,
      message: inbProbe === "unreadable" ? `filehub: _inbox is not readable: ${inboxDir}` : `filehub: _inbox missing: ${inboxDir}`,
    });
  }

  const now = Date.now();
  const registered = (reads.hub.status === "ok" ? reads.hub.value.projects ?? [] : []).map((p) => p.asset_rel_path.replace(/\/+$/, ""));
  const isRegisteredDir = (rel: string): boolean => registered.some((rp) => rp === rel || rp.startsWith(`${rel}/`));
  const projectsDir = join(fhRoot, "projects");
  const pNames = probeDir(projectsDir) === "dir" ? safeReaddir(projectsDir) : null;
  if (pNames === null && probeDir(projectsDir) === "dir") {
    diags.push({ severity: "warning", code: "filehub.projects_unreadable", path: `filehub.${fhRoot}`, message: `filehub: projects/ is not readable: ${projectsDir}` });
  }
  if (pNames) {
    const dirs = pNames.filter((n) => !n.startsWith(".")).map((n) => ({ name: n, abs: join(projectsDir, n) })).filter(({ abs }) => probeDir(abs) === "dir");
    pushCapped(
      diags,
      dirs.filter(({ name }) => !isRegisteredDir(`projects/${name}`)).map(({ name }) => name),
      (name) => ({ severity: "info", code: "registry.project_unlinked", path: `filehub.projects.${name}`, message: `filehub project ${name} is not registered in hub.json; register via "jspace project add <id> --asset-rel-path projects/${name}"` }),
      (shown, total) => ({ severity: "info", code: "registry.project_unlinked", path: "filehub.projects", message: `filehub: ${total} project(s) under projects/ unregistered in hub.json (first ${shown} shown)` }),
    );
    const budget = newActivityScanBudget(), stale: { name: string; days: number }[] = [];
    let scanned = 0;
    for (const { name, abs } of dirs) {
      if (budget.truncated) break;
      const last = lastActivityMs(abs, { stopWhenNewerThan: now - PROJECT_STALE_DAYS * 86_400_000, budget });
      scanned++;
      if (budget.truncated || last === 0) continue;
      const days = (now - last) / 86_400_000;
      if (days >= PROJECT_STALE_DAYS) stale.push({ name, days });
    }
    const cov = budget.truncated ? `, of ${scanned}/${dirs.length} checked` : "";
    pushCapped(
      diags, stale,
      ({ name, days }) => ({ severity: "info", code: "filehub.project_stale", path: `filehub.projects.${name}`, message: `filehub project ${name} untouched for ${Math.round(days)}d (>=${PROJECT_STALE_DAYS}d)` }),
      (shown, total) => ({ severity: "info", code: "filehub.project_stale", path: "filehub.projects", message: `filehub: ${total} project(s) untouched for >=${PROJECT_STALE_DAYS}d${cov} (first ${shown} shown)` }),
    );
    if (budget.truncated) diags.push({ severity: "info", code: "filehub.scan_truncated", path: `filehub.${fhRoot}`, message: `filehub: freshness scan hit ${ACTIVITY_SCAN_BUDGET}-entry budget (${scanned}/${dirs.length} checked; remaining were not checked)` });
  }
  return diags;
}

export function checkInboxBlockers(root: string): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [], read = readInboxBlockers(root);
  if (read.state === "missing") return diags;
  if (read.state === "damaged") {
    diags.push({ severity: "warning", code: "filehub.inbox_blockers_damaged", path: "filehub.state.inbox_blockers", message: `inbox blocker snapshot damaged (${read.detail}); inspect ${inboxBlockersPath(root)}; refuse to overwrite it` });
    return diags;
  }
  const inbox = locateInbox(root);
  let canonicalInbox = inbox;
  if (inbox !== null) {
    try { canonicalInbox = realpathSync(inbox); } catch { /* keep unresolved path */ }
  }
  if (canonicalInbox !== null && read.snapshot.inboxRoot !== canonicalInbox && read.snapshot.inboxRoot !== inbox) {
    diags.push({ severity: "info", code: "filehub.inbox_blockers_inbox_mismatch", path: "filehub.state.inbox_blockers", message: `inbox blocker snapshot belongs to ${read.snapshot.inboxRoot}, not ${canonicalInbox}; cached decisions are not applied` });
  }
  return diags;
}

const UPGRADE_HINT = "jspace project filehub upgrade";

export function checkFilehubContract(reads: WorkbenchReads): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [], fhRoot = resolveFhRoot(reads);
  if (!fhRoot || probeDir(fhRoot) !== "dir") return diags;
  const readme = join(fhRoot, "README.md");
  let text: string | null = null, missing = false, unreadable = false;
  try { text = readFileSync(readme, "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") missing = true; else unreadable = true; }
  let isLink = false;
  try { isLink = lstatSync(readme).isSymbolicLink(); } catch { isLink = false; }

  const warn = (msg: string) => diags.push({ severity: "warning", code: "filehub.contract_stale", path: `filehub.${fhRoot}`, message: msg });
  const policy = readFilehubPolicy(fhRoot);
  if (policy.status === "invalid") diags.push({ severity: "error", code: "filehub.policy.invalid", path: `filehub.${fhRoot}/.jspace/policy.json`, message: `filehub policy invalid (${policy.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}); repair policy.json before adding assets` });
  if (missing) warn(`filehub README missing: ${readme}; run "${UPGRADE_HINT} ${fhRoot} --dry-run"`);
  else if (unreadable || text === null) warn(`filehub README unreadable: ${readme}`);
  else if (isLink) warn(`filehub README is a symlink: ${readme}; replace with regular file before "${UPGRADE_HINT}"`);
  else {
    let state: ReturnType<typeof inspectFilehubContractBlock>;
    try { state = inspectFilehubContractBlock(text); } catch { state = { kind: "malformed", reason: "README unreadable" }; }
    if (state.kind === "malformed") warn(`filehub README contract block damaged (${state.reason}): ${readme}; fix markers then run "${UPGRADE_HINT} ${fhRoot} --dry-run"`);
    else if (state.kind === "none") warn(`filehub README has no JSPACE:FILEHUB contract block: ${readme}; run "${UPGRADE_HINT} ${fhRoot} --dry-run"`);
    else {
      const v = parseFilehubContractVersion(state.block);
      if (v === null) warn(`filehub README block missing filehub-contract-version: ${readme}; run "${UPGRADE_HINT} ${fhRoot} --dry-run"`);
      else if (v < FILEHUB_CONTRACT_VERSION) warn(`filehub README contract v${v} < v${FILEHUB_CONTRACT_VERSION}: ${readme}; run "${UPGRADE_HINT} ${fhRoot} --dry-run"`);
    }
  }
  return diags;
}

export function checkPending(root: string): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [], envRead = readEnvelopes(root);
  for (const iss of envRead.issues) diags.push({ severity: "warning", code: "pending.decode", path: `pending.${iss.path}`, message: `pending envelope unreadable: ${iss.message}` });
  const staged = envRead.records.filter((e) => e.status === "staged").length;
  const terminal = envRead.records.filter((e) => e.status === "terminal_failed").length;
  if (staged > 0) diags.push({ severity: "warning", code: "pending.applies", path: join(root, ".jspace", "state", "pending"), message: `workbench: ${staged} retryable pending gbrain write(s); run "jspace doctor --deep --fix"` });
  if (terminal > 0) diags.push({ severity: "warning", code: "pending.terminal", path: join(root, ".jspace", "state", "pending"), message: `workbench: ${terminal} terminal_failed pending write(s) requiring manual repair; run "jspace workspace pending list"` });
  return diags;
}

export function checkIngest(root: string): RegistryDiagnostic[] {
  const { records, issues } = readJournals(root);
  const diags: RegistryDiagnostic[] = issues.map((iss) => ({
    severity: "warning",
    code: "ingest.journal_decode",
    path: `ingest.${iss.path}`,
    message: `ingest journal unreadable: ${iss.message}`,
  }));
  for (const j of records) {
    if (j.status === "committed") continue;
    if (j.status === "failed" && j.failureReason === "rolled back" && !isCleanupPending(j)) continue;
    diags.push({
      severity: "warning",
      code: "ingest.journal_stuck",
      path: `ingest.${j.id}`,
      message: `ingest journal ${j.id} (${j.slug}) is ${j.status}${j.failedStep ? `:${j.failedStep}` : ""}${j.failureReason ? ` — ${j.failureReason}` : ""}; re-run "jspace add" or "jspace doctor --fix"`,
    });
  }
  return diags;
}

export function checkDomains(root: string, hub: HubV1 | null): RegistryDiagnostic[] {
  const diags: RegistryDiagnostic[] = [], now = Date.now(), registered = new Set((hub?.domains ?? []).map((d) => d.path));
  for (const d of hub?.domains ?? []) {
    const p = join(root, d.path);
    if (probeDir(p) !== "dir") continue;
    const last = lastActivityMs(p, { stopWhenNewerThan: now - DOMAIN_DORMANT_DAYS * 86_400_000 });
    if (last && (now - last) / 86_400_000 >= DOMAIN_DORMANT_DAYS) {
      diags.push({ severity: "info", code: "domain.dormant", path: `domain.${d.id}`, message: `domain ${d.path} untouched in ${Math.round((now - last) / 86_400_000)}d (>=${DOMAIN_DORMANT_DAYS}d)` });
    }
  }
  const ws = join(root, "workspace");
  if (probeDir(ws) === "dir") {
    for (const n of safeReaddir(ws) ?? []) {
      if (n.startsWith(".")) continue;
      const p = join(ws, n);
      if (probeDir(p) !== "dir") continue;
      const rel = `workspace/${n}`;
      if (![...registered].some((rp) => rp === rel || rp.startsWith(`${rel}/`))) {
        diags.push({ severity: "warning", code: "domain.unregistered", path: `domain.${n}`, message: `${rel} is not registered in hub.json; run "jspace project domain add" or remove stale dir` });
      }
    }
  }
  return diags;
}
