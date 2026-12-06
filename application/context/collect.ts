// application/context/collect.ts — collect workbench state for context hooks.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import type { ContractIssue } from "../../core/contracts/diagnostics.ts";
import type { HubV1 } from "../../core/contracts/hub.ts";
import type { PendingWriteEnvelopeV2 } from "../../core/contracts/pending.ts";
import type { IncidentCollection } from "../automation/incidents.ts";
import { readIncidents } from "../automation/incidents.ts";
import { readJournals } from "../ingest/journal.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { resolveFilehubRoot } from "../registry/filehub-lookup.ts";
import { countInbox } from "../registry/inbox.ts";
import { loadHub } from "../workspace/state.ts";
import type { ContextReadSummary, ProfileState, ProjectState, RecentKnowledgeEntry } from "./project-states.ts";

export interface WorkbenchState {
  domains: string[];
  domainsDetail: { id: string; path: string; summary: string }[];
  pendingCount: number;
  pendingTerminalCount?: number;
  pendingProducers: string[];
  pendingDamaged: number;
  ingestDamaged: number;
  cronIncidents: { cronId: string; failureClass: string }[];
  inboxCount: number;
  projects: ProjectState[];
  profiles: ProfileState[];
  recentKnowledge: RecentKnowledgeEntry[];
  memoryRead?: { projects: ContextReadSummary; profiles: ContextReadSummary; recentKnowledge: ContextReadSummary };
  hubBroken: boolean;
  focusedProject?: { id: string; matchedPath: string; what?: string; now?: string; next?: string; assetCount: number; pendingCount: number };
}

export interface CollectDeps {
  readHub: (root: string) => HubV1;
  hubOk: (root: string) => boolean;
  resolveFilehubRoot: (root: string) => string | null;
  readEnvelopes: (root: string) => { records: PendingWriteEnvelopeV2[]; issues: ContractIssue[] };
  readIncidents: (root: string) => IncidentCollection;
  readInboxCount: (root: string) => number;
  readIngestIssues: (root: string) => { issues: ContractIssue[] };
  readDomainSummary: (root: string, path: string) => string | null;
}

const readDomainSummary = (root: string, path: string): string | null => {
  try {
    const doc = JSON.parse(readFileSync(join(root, path, "domain.json"), "utf-8")) as { summary?: unknown };
    return typeof doc.summary === "string" && doc.summary.trim() ? doc.summary.trim() : null;
  } catch { return null; }
};

const realDeps: CollectDeps = {
  readHub: loadHub,
  hubOk: (root) => readWorkbenchState(root).hub.status === "ok",
  resolveFilehubRoot, readEnvelopes, readIncidents,
  readInboxCount: (root) => {
    const fh = resolveFilehubRoot(root);
    if (!fh) return 0;
    const inbox = join(fh, "_inbox");
    return existsSync(inbox) && statSync(inbox).isDirectory() ? countInbox(inbox) : 0;
  },
  readIngestIssues: readJournals, readDomainSummary,
};

export function collectWorkbenchState(root: string, deps: CollectDeps = realDeps): WorkbenchState {
  const s: WorkbenchState = {
    domains: [], domainsDetail: [], pendingCount: 0, pendingTerminalCount: 0, pendingProducers: [],
    pendingDamaged: 0, ingestDamaged: 0, cronIncidents: [], inboxCount: 0, hubBroken: false,
    projects: [], profiles: [], recentKnowledge: [],
  };
  try {
    if (!deps.hubOk(root)) s.hubBroken = true;
    else {
      const hub = deps.readHub(root);
      s.domains = hub.domains.map((d) => d.id);
      s.domainsDetail = hub.domains.map((d) => ({ id: d.id, path: d.path, summary: deps.readDomainSummary(root, d.path) ?? "" }));
    }
  } catch { s.hubBroken = true; }
  try {
    const { records, issues } = deps.readEnvelopes(root);
    const actionable = records.filter((e) => e.status === "staged" || e.status === "terminal_failed");
    s.pendingCount = actionable.length;
    s.pendingTerminalCount = actionable.filter((e) => e.status === "terminal_failed").length;
    s.pendingProducers = [...new Set(actionable.map((e) => e.producer))];
    s.pendingDamaged = issues.length;
  } catch { /* defaults */ }
  try { if (deps.resolveFilehubRoot(root) !== null) s.inboxCount = deps.readInboxCount(root); } catch { /* defaults */ }
  try { s.cronIncidents = deps.readIncidents(root).records.filter((i) => i.status === "open").map((i) => ({ cronId: i.cronId, failureClass: i.failureClass })); } catch { /* defaults */ }
  try { s.ingestDamaged = deps.readIngestIssues(root).issues.length; } catch { /* defaults */ }
  return s;
}
