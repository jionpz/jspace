// application/diagnostics/status.ts — compact daily dashboard (`jspace status`).
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import type { CmdResult } from "../commands/command.ts";
import { readIncidents } from "../automation/incidents.ts";
import { readJournals } from "../ingest/journal.ts";
import { readEnvelopes } from "../pending/envelope.ts";
import { inboxStatus } from "../registry/inbox.ts";
import { matchProjectFromCwd } from "../registry/project-cwd.ts";
import { doctorWorkbench, type CronHealthDeps } from "./doctor.ts";

export interface StatusData {
  root: string;
  health: { status: "ok" | "attention" | "failed"; errors: number; warnings: number; infos: number };
  inbox: { total: number; actionable: number; blocked: number; stale: number; archived: number };
  pending: { actionable: number; retryable: number; terminal: number; damaged: number };
  cron: {
    openIncidents: Array<{ cronId: string; failureClass: string; openedAt: string }>;
    acknowledgedIncidents: Array<{ cronId: string; failureClass: string; acknowledgedAt?: string }>;
  };
  projects: {
    focusedProject?: string;
    active: string[];
  };
  nextCommand: string;
}

export function statusWorkbench(
  root: string,
  cron: CronHealthDeps,
  cwd: string,
  json: boolean,
): CmdResult {
  const reads = readWorkbenchState(root);
  if (reads.hub.status === "missing" && reads.marker.status === "missing") {
    return {
      exitCode: 1,
      lines: [],
      errors: [`not a jspace workbench: ${root}; run "jspace init" or pass --dir`],
    };
  }

  const doc = doctorWorkbench(root, cron, false);
  const docData = doc.data as { errors: string[]; warnings: string[]; infos: string[] };
  const errCount = docData.errors.length;
  const warnCount = docData.warnings.length;
  const infoCount = docData.infos.length;
  const healthStatus = errCount > 0 ? "failed" : warnCount > 0 ? "attention" : "ok";

  const journals = readJournals(root).records;
  const inboxRes = inboxStatus(root, true, journals).data as
    | {
        count?: number;
        actionableCount?: number;
        blockedCount?: number;
        staleCount?: number;
        archivedCount?: number;
      }
    | undefined;
  const inbox = {
    total: inboxRes?.count ?? 0,
    actionable: inboxRes?.actionableCount ?? inboxRes?.count ?? 0,
    blocked: inboxRes?.blockedCount ?? 0,
    stale: inboxRes?.staleCount ?? 0,
    archived: inboxRes?.archivedCount ?? 0,
  };

  const envRead = readEnvelopes(root);
  const retryable = envRead.records.filter((e) => e.status === "staged").length;
  const terminal = envRead.records.filter((e) => e.status === "terminal_failed").length;
  const pending = {
    actionable: retryable + terminal,
    retryable,
    terminal,
    damaged: envRead.issues.length,
  };

  const allIncidents = readIncidents(root).records;
  const openIncidents = allIncidents
    .filter((i) => i.status === "open")
    .map((i) => ({ cronId: i.cronId, failureClass: i.failureClass, openedAt: i.openedAt }));
  const acknowledgedIncidents = allIncidents
    .filter((i) => i.status === "acknowledged")
    .map((i) => ({ cronId: i.cronId, failureClass: i.failureClass, ...(i.acknowledgedAt ? { acknowledgedAt: i.acknowledgedAt } : {}) }));

  const activeProjects = reads.hub.status === "ok"
    ? reads.hub.value.projects.filter((p) => p.status === "active").map((p) => p.id)
    : [];
  const focused = matchProjectFromCwd(root, cwd)?.projectId;

  const diagCodes = new Set(
    ((docData as { diagnostics?: Array<{ code: string }> }).diagnostics ?? []).map((d) => d.code),
  );
  const hasMechanicalFix =
    pending.retryable > 0 ||
    diagCodes.has("filehub.contract_stale") ||
    diagCodes.has("skills.projection_drift") ||
    diagCodes.has("skills.global_missing");

  let nextCommand = "jspace doctor --deep";
  if (hasMechanicalFix) {
    nextCommand = "jspace doctor --fix";
  } else if (errCount > 0) {
    nextCommand = "jspace doctor --verbose";
  } else if (openIncidents.length > 0) {
    nextCommand = "jspace cron failures";
  } else if (pending.terminal > 0) {
    nextCommand = "jspace workspace pending list";
  } else if (inbox.actionable > 0) {
    nextCommand = "jspace add <path> --to <owner>";
  } else if (focused) {
    nextCommand = `jspace brief ${focused}`;
  } else if (activeProjects.length > 0) {
    nextCommand = `jspace brief ${activeProjects[0]}`;
  }

  const data: StatusData = {
    root,
    health: { status: healthStatus, errors: errCount, warnings: warnCount, infos: infoCount },
    inbox,
    pending,
    cron: { openIncidents, acknowledgedIncidents },
    projects: {
      ...(focused ? { focusedProject: focused } : {}),
      active: activeProjects,
    },
    nextCommand,
  };

  if (json) return { lines: [], data };

  const ackNote =
    acknowledgedIncidents.length > 0
      ? `; ${acknowledgedIncidents.length} acked-unfixed (${acknowledgedIncidents.map((i) => `${i.cronId}[${i.failureClass}]`).join(", ")})`
      : "";
  const cronText =
    openIncidents.length === 0
      ? `0 open failures${ackNote}`
      : `${openIncidents.length} open failure(s): ${openIncidents.map((i) => `${i.cronId}[${i.failureClass}]`).join(", ")}${ackNote}`;

  const lines = [
    `JSpace Status (${root})`,
    `  health:   ${healthStatus} (${errCount} error, ${warnCount} warning, ${infoCount} info)`,
    `  inbox:    ${inbox.actionable} actionable (${inbox.blocked} blocked, ${inbox.stale} stale, ${inbox.archived} archived)`,
    `  pending:  ${pending.retryable} retryable, ${pending.terminal} terminal${pending.damaged > 0 ? `, ${pending.damaged} damaged` : ""}`,
    `  cron:     ${cronText}`,
    `  projects: ${activeProjects.length === 0 ? "(none)" : activeProjects.join(", ")}${focused ? ` [cwd: ${focused}]` : ""}`,
    `  next:     ${nextCommand}`,
  ];
  return { lines, data };
}
