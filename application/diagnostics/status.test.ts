// application/diagnostics/status.test.ts — tests for `jspace status`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initWorkbench } from "../workspace/init.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { devRoot, expandTilde, isCompiled, materializeTree } from "../../cli/embed.ts";
import { resolvePath } from "../../cli/paths.ts";
import { ackIncidents, openOrUpdate } from "../automation/incidents.ts";
import { stageEnvelope, writeEnvelope } from "../pending/envelope.ts";
import type { CronHealthDeps } from "./deps.ts";
import { statusWorkbench } from "./status.ts";
import { FILEHUB_CONTRACT_VERSION } from "../registry/filehub-block.ts";
import { HUB_FILE } from "../../core/contracts/files.ts";

const initDeps = { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST };
let wb: string;
let fh: string;
let repoDir: string;

const stubCron: CronHealthDeps = {
  loadCrons: () => ({ crons: [{ id: "weekly", schedule: "0 9 * * 1", enabled: true, harness: "claude" }] }),
  installedCronIds: () => ["weekly"],
  linuxCronHealth: () => ({ crontab: "ok", service: "ok" }),
  officialSkillNames: () => [],
};

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-status-"));
  fh = join(wb, "fh");
  repoDir = join(wb, "repos", "alpha");
  initWorkbench(wb, false, initDeps);
  mkdirSync(join(fh, "_inbox"), { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [
        { id: "filehub", type: "filehub", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }] },
        { id: "alpha", type: "repo", domain: "files", entrypoints: [{ id: "path", kind: "path", binding: "alpha-path", primary: true }] },
      ],
      projects: [{ id: "alpha", domain: "files", asset_rel_path: "projects/alpha", status: "active" }],
    }),
  );
  mkdirSync(join(wb, "workspace", "files"), { recursive: true });
  writeFileSync(join(wb, "workspace", "files", "README.md"), "# Files\n");
  writeFileSync(
    join(wb, ".jspace", "local.json"),
    JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: { "filehub-path": fh, "alpha-path": repoDir } }),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

test("status rejects an ordinary directory with an actionable error in either mode", () => {
  for (const json of [false, true]) {
    expect(statusWorkbench(repoDir, stubCron, repoDir, json)).toEqual({
      exitCode: 1,
      lines: [],
      errors: [`not a jspace workbench: ${repoDir}; run "jspace init" or pass --dir`],
    });
  }
});

test("status reports failed health successfully when an existing workbench lost its hub", () => {
  unlinkSync(join(wb, HUB_FILE));
  const result = statusWorkbench(wb, stubCron, wb, true);
  expect(result.exitCode ?? 0).toBe(0);
  expect(result.data).toMatchObject({ health: { status: "failed" } });
});

test("status reports active projects, cwd focus, and clean next command", () => {
  const res = statusWorkbench(wb, stubCron, repoDir, true);
  const data = res.data as {
    projects: { focusedProject?: string; active: string[] };
    nextCommand: string;
  };
  expect(data.projects.active).toEqual(["alpha"]);
  expect(data.projects.focusedProject).toBe("alpha");
  expect(data.nextCommand).toBe("jspace doctor --fix"); // missing filehub README nav triggers mechanical fix hint
});

test("status prioritizes cron failures and pending/inbox actionable counts", () => {
  writeFileSync(join(fh, "README.md"), `<!-- JSPACE:FILEHUB:START -->\n> filehub-contract-version: ${FILEHUB_CONTRACT_VERSION}\n<!-- JSPACE:FILEHUB:END -->\n`);
  writeFileSync(join(fh, "_inbox", "report.pdf"), "pdf");
  const afterInbox = statusWorkbench(wb, stubCron, wb, true).data as { inbox: { actionable: number }; nextCommand: string };
  expect(afterInbox.inbox.actionable).toBe(1);
  expect(afterInbox.nextCommand).toContain("jspace add");

  openOrUpdate(wb, "weekly", "failed", "11111111-1111-4111-8111-111111111111");
  const afterIncident = statusWorkbench(wb, stubCron, wb, false);
  expect(afterIncident.lines.join("\n")).toContain("next:     jspace cron failures");

  stageEnvelope(wb, {
    producer: "test",
    slug: "project/alpha/state",
    content: "test",
    intent: "create",
    contentOrigin: "inferred",
  });
  const afterPending = statusWorkbench(wb, stubCron, wb, true).data as { pending: { retryable: number }; nextCommand: string };
  expect(afterPending.pending.retryable).toBe(1);
  expect(afterPending.nextCommand).toBe("jspace doctor --fix");
});

test("status surfaces acknowledged cron incidents distinctly and points terminal pending to workspace pending list", () => {
  writeFileSync(join(fh, "README.md"), `<!-- JSPACE:FILEHUB:START -->\n> filehub-contract-version: ${FILEHUB_CONTRACT_VERSION}\n<!-- JSPACE:FILEHUB:END -->\n`);
  openOrUpdate(wb, "weekly", "failed", "11111111-1111-4111-8111-111111111111");
  ackIncidents(wb, "weekly");
  const env = stageEnvelope(wb, {
    producer: "test",
    slug: "project/alpha/state",
    content: "test",
    intent: "create",
    contentOrigin: "inferred",
  });
  writeEnvelope(wb, { ...env, status: "terminal_failed", error: "revision_conflict" });

  const human = statusWorkbench(wb, stubCron, wb, false);
  const text = human.lines.join("\n");
  expect(text).toContain("1 acked-unfixed");
  expect(text).toContain("next:     jspace workspace pending list");
});
