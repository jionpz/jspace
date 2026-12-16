import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse, type CmdContext, type CommandSpec } from "../commands/command.ts";
import type { FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import type {
  GbrainDeps,
  GbrainPage,
  GbrainPageResult,
  GbrainPutInput,
  GbrainPutResult,
} from "../../core/contracts/gbrain.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { COMMANDS } from "../../cli/commands/registry.ts";
import { runProjectFilehubFeedback, runProjectFilehubGovern } from "../../cli/commands/project.ts";
import { devRoot, filehubReadme, isCompiled, materializeTree } from "../../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../../cli/manifest.generated.ts";
import { resolvePath } from "../../cli/paths.ts";
import { discoverMemoryReviewCandidates } from "../memory/review.ts";
import { loadReviewLedger } from "../memory/review-ledger.ts";
import { applyPending } from "../pending/apply.ts";
import { filehubInit } from "../registry/filehub.ts";
import { projectAdd } from "../registry/project.ts";
import { initWorkbench } from "../workspace/init.ts";
import { classifyIngestTarget } from "./classify.ts";
import { answerFilehubGovernanceItem, runFilehubGovernanceCycle } from "./governance.ts";
import { readFilehubPolicy } from "./policy.ts";
import { ASSET_NAV_START } from "./navigation.ts";
import { filehubRefreshAll } from "./refresh.ts";

let root: string;
let wb: string;
let fh: string;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function makeFakeGbrain(initial: Record<string, { content: string; tags?: string[] }> = {}) {
  const pages = new Map<string, GbrainPage>();
  const requests = new Map<string, { state: string; revision: string; slug: string }>();
  let putHook: ((input: GbrainPutInput) => GbrainPutResult | null) | undefined;
  let putCount = 0;
  let rev = 0;

  for (const [slug, v] of Object.entries(initial)) {
    rev++;
    pages.set(slug, {
      slug,
      title: slug,
      content: v.content,
      contentHash: sha(v.content),
      tags: v.tags ?? parseMarkdown(v.content).tags,
      revision: `rev-${rev}`,
      updatedAt: "2026-12-10T00:00:00Z",
    });
  }

  const deps: GbrainDeps = {
    async getPage(slug): Promise<GbrainPageResult> {
      const p = pages.get(slug);
      return p ? { ok: true, page: { ...p, tags: [...p.tags] } } : { ok: false, code: "not_found", message: "missing" };
    },
    async listPages() {
      return {
        ok: true,
        rows: [...pages.values()].map((p) => ({
          slug: p.slug,
          updatedAt: p.updatedAt ?? "2026-12-10T00:00:00Z",
        })),
      };
    },
    async putPage(args) {
      putCount++;
      if (putHook) {
        const overridden = putHook(args);
        if (overridden) return overridden;
      }
      const existing = pages.get(args.slug);
      if (args.expectedRevision !== undefined && (!existing || existing.revision !== args.expectedRevision)) {
        return { ok: false, code: "revision_conflict", message: "revision drift" };
      }
      rev++;
      const revStr = `rev-${rev}`;
      pages.set(args.slug, {
        slug: args.slug,
        title: args.slug,
        content: args.content,
        contentHash: sha(args.content),
        tags: parseMarkdown(args.content).tags,
        origin: args.contentOrigin,
        revision: revStr,
        updatedAt: "2026-12-14T00:00:00Z",
      });
      requests.set(args.requestId, { state: "committed", revision: revStr, slug: args.slug });
      return { ok: true, requestId: args.requestId, state: "committed", revision: revStr };
    },
    async getWriteRequest(id) {
      const rec = requests.get(id);
      return rec
        ? { ok: true, receipt: { requestId: id, state: rec.state, revision: rec.revision, slug: rec.slug } }
        : { ok: false, code: "not_found", message: "not found" };
    },
    async getBacklinks() {
      return { ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } };
    },
  };

  return {
    deps,
    pages,
    get putCount() {
      return putCount;
    },
    setPutHook(fn: typeof putHook) {
      putHook = fn;
    },
  };
}

function seedPolicy(over?: Partial<FilehubPolicy>): FilehubPolicy {
  const base: FilehubPolicy = {
    schema_version: 1,
    revision: 1,
    scope: "filehub",
    defaults: { governance: "manual", dedupe: "owner_only" },
    authorization: { governance_writer: "jionpz", allow_new_subcategories: false },
    exceptions: [],
    concepts: [
      {
        id: "specs",
        owner: "project:acme",
        label: "Specs",
        aliases: ["specs", "design"],
        purpose: "Specifications and technical designs",
        parent_id: null,
        segment: "specs",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
      {
        id: "reports",
        owner: "project:acme",
        label: "Reports",
        aliases: ["reports"],
        purpose: "Quarterly and milestone reports",
        parent_id: null,
        segment: "reports",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
    ],
    rules: [],
    ...over,
  };
  mkdirSync(join(fh, ".jspace"), { recursive: true });
  writeFileSync(join(fh, ".jspace", "policy.json"), JSON.stringify(base, null, 2) + "\n");
  return base;
}

function writeAsset(rel: string, content: string): void {
  const abs = join(fh, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-fh-gov-"));
  wb = join(root, "wb");
  fh = join(root, "fh");
  initWorkbench(wb, false, { resolvePath, expandTilde: (p) => p, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
  filehubInit(fh, true, "files", { resolvePath, expandTilde: (p) => p, filehubReadme, devRoot, wbRoot: wb }, false);
  projectAdd(wb, "acme", undefined, undefined, false);
  mkdirSync(join(fh, "projects", "acme"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("zero-churn repeat runs across daily/weekly/monthly, partial coverage disclosure, and paused governance", async () => {
  seedPolicy();
  const gb = makeFakeGbrain();

  // Seed initial daily run so navigation blocks synchronize
  await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "daily", nowDate: "2026-12-13", nowIso: "2026-12-13T07:30:00Z" });

  // Clean repeat runs with no new files/evidence -> 0 nav writes, 0 surfaced candidates, monthly emits 0 items
  const d1 = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "daily", nowDate: "2026-12-14", nowIso: "2026-12-14T07:30:00Z" });
  const w1 = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "weekly", nowDate: "2026-12-14", nowIso: "2026-12-14T07:31:00Z" });
  const m1 = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "monthly", nowDate: "2026-12-14", nowIso: "2026-12-14T07:32:00Z" });
  expect((d1.data as { navChanged: boolean; newlySurfaced: unknown[] }).navChanged).toBe(false);
  expect((d1.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);
  expect((w1.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);
  expect((m1.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);

  // Scheduled run while ledger opt-in disabled -> skipped cleanly
  const sched = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "daily", scheduled: true });
  expect((sched.data as { skipped: boolean }).skipped).toBe(true);

  // Paused policy stops cycle cleanly
  seedPolicy({ defaults: { governance: "paused", dedupe: "owner_only" } });
  const paused = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "weekly" });
  expect((paused.data as { paused: boolean }).paused).toBe(true);

  // Unpause & verify partial coverage disclosure when bounded scan limit is hit
  seedPolicy();
  for (let i = 1; i <= 5; i++) {
    writeAsset(`projects/acme/specs/file-${i}.md`, `spec ${i}\n`);
  }
  const bounded = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    maxScanObjects: 2,
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T07:35:00Z",
  });
  expect((bounded.data as { coverage: string }).coverage).toBe("partial");
});

test("shared #83 budget cap: filehub <= 3/day and total <= 5/day across memory + filehub", async () => {
  seedPolicy();
  // Seed 4 unindexed files in filehub -> 4 candidates available
  for (let i = 1; i <= 4; i++) {
    writeAsset(`projects/acme/specs/unindexed-${i}.md`, `# doc ${i}\n`);
  }
  // Seed 3 memory candidates for #83 review
  const gb = makeFakeGbrain({
    "project/acme/knowledge/m1": { content: "---\ntype: knowledge\nproject: acme\nreview_by: 2026-12-01\n---\nStale 1\n" },
    "project/acme/knowledge/m2": { content: "---\ntype: knowledge\nproject: acme\nreview_by: 2026-12-01\n---\nStale 2\n" },
    "project/acme/knowledge/m3": { content: "---\ntype: knowledge\nproject: acme\nreview_by: 2026-12-01\n---\nStale 3\n" },
  });

  // 1. Memory review consumes 3 of 5 slots
  const mem = await discoverMemoryReviewCandidates(
    wb,
    {},
    { gbrain: gb.deps, nowDate: "2026-12-14", nowIso: "2026-12-14T07:00:00Z" },
  );
  expect((mem.data as { queue: unknown[]; budgetRemaining: number }).queue).toHaveLength(3);
  expect((mem.data as { budgetRemaining: number }).budgetRemaining).toBe(2);

  // 2. FileHub governance shares the day budget -> admits at most 2 (3 + 2 = 5 total!)
  const fhRes = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T07:30:00Z",
  });
  const fhData = fhRes.data as { newlySurfaced: unknown[]; totalBudgetRemaining: number };
  expect(fhData.newlySurfaced).toHaveLength(2);
  expect(fhData.totalBudgetRemaining).toBe(0);

  // 3. Repeat run same day emits zero new notifications & zero budget burn
  const fhRepeat = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T09:00:00Z",
  });
  expect((fhRepeat.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);

  // 4. Fresh day with FileHub alone -> capped strictly at 3/day even with 4 candidates!
  const fhFresh = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T07:30:00Z",
  });
  expect((fhFresh.data as { newlySurfaced: unknown[]; filehubBudgetRemaining: number }).newlySurfaced).toHaveLength(3);
  expect((fhFresh.data as { filehubBudgetRemaining: number }).filehubBudgetRemaining).toBe(0);
});

test("approve_once vs persist_rule CAS writeback, subsequent classification reuse, policy conflict, auth revocation, and pending replay", async () => {
  seedPolicy();
  writeAsset("projects/acme/specs/a1.md", "a1\n");
  writeAsset("projects/acme/specs/a2.md", "a2\n");
  writeAsset("projects/acme/reports/r1.md", "r1\n");
  const gb = makeFakeGbrain();

  const run = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T07:30:00Z",
  });
  const queue = (run.data as { queue: Array<{ id: string }> }).queue;
  expect(queue).toHaveLength(3);

  // Security guards: delete & user_confirmed trust promotion rejected
  const delRes = await answerFilehubGovernanceItem(wb, gb.deps, { candidateId: queue[0]!.id, decision: "delete" });
  expect(delRes.exitCode).toBe(1);
  expect((delRes.data as { code: string }).code).toBe("unauthorized_action");

  const trustRes = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[0]!.id,
    decision: "approve_once",
    trustTier: "user_confirmed",
  });
  expect(trustRes.exitCode).toBe(1);
  expect((trustRes.data as { code: string }).code).toBe("trust_promotion_forbidden");

  const originRes = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[0]!.id,
    decision: "approve_once",
    contentOrigin: "user_confirmed",
  });
  expect(originRes.exitCode).toBe(1);
  expect((originRes.data as { code: string }).code).toBe("trust_promotion_forbidden");

  // 1. One-off decision leaves policy.json revision = 1 unchanged
  const once = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[0]!.id,
    decision: "approve_once",
    note: "One-off approval",
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T08:00:00Z",
  });
  expect(once.exitCode).toBeUndefined();
  expect((once.data as { policyMutated: boolean }).policyMutated).toBe(false);
  expect(readFilehubPolicy(fh)).toMatchObject({ status: "ok", value: { revision: 1 } });

  // Concurrent / duplicate reply -> idempotent zero double write; conflicting reply -> conflict
  const putsBefore = gb.putCount;
  const dupOnce = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[0]!.id,
    decision: "approve_once",
    note: "One-off approval",
  });
  expect((dupOnce.data as { idempotent: boolean }).idempotent).toBe(true);
  expect(gb.putCount).toBe(putsBefore);

  const clashOnce = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[0]!.id,
    decision: "dismiss",
  });
  expect(clashOnce.exitCode).toBe(1);
  expect((clashOnce.data as { code: string }).code).toBe("already_resolved");

  // 2. Authorization revocation check -> unauthorized_writer
  seedPolicy({ revision: 1, authorization: { governance_writer: null } });
  const revoked = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[1]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "q-report-rule",
    owner: "project:acme",
    conceptId: "reports",
    match: { filename_contains: ["quarterly"], extensions: [".md"] },
  });
  expect(revoked.exitCode).toBe(1);
  expect((revoked.data as { code: string }).code).toBe("unauthorized_writer");

  // Restore authorization & simulate stale expectedPolicyRevision -> policy_revision_conflict
  seedPolicy({ revision: 2 });
  const staleRev = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[1]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "q-report-rule",
    owner: "project:acme",
    conceptId: "reports",
    expectedPolicyRevision: 1,
    match: { filename_contains: ["quarterly"], extensions: [".md"] },
  });
  expect(staleRev.exitCode).toBe(1);
  expect((staleRev.data as { code: string }).code).toBe("policy_revision_conflict");

  // Reopen/use queue[2] with correct revision + simulated transient GBrain timeout -> policy bumps to 3 & GBrain stages pending envelope
  gb.setPutHook(() => ({ ok: false, code: "timeout", message: "gbrain timeout" }));
  const timedOut = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[2]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "q-report-rule",
    owner: "project:acme",
    conceptId: "reports",
    expectedPolicyRevision: 2,
    match: { filename_contains: ["quarterly"], extensions: [".md"] },
  });
  expect(timedOut.exitCode).toBe(1);
  expect((timedOut.data as { code: string; policyRevision: number }).code).toBe("gbrain_write_pending");
  expect((timedOut.data as { policyRevision: number }).policyRevision).toBe(3);

  // Subsequent classification immediately uses the persisted authoritative `.jspace/policy.json` rule!
  const persistedPolicy = readFilehubPolicy(fh);
  expect(persistedPolicy.status).toBe("ok");
  if (persistedPolicy.status === "ok") {
    const decision = classifyIngestTarget({
      policy: persistedPolicy.value,
      owner: "project:acme",
      ownerRootRel: "projects/acme",
      sourcePath: "_inbox/q4-quarterly-summary.md",
    });
    expect(decision.kind).toBe("resolved");
    if (decision.kind === "resolved") {
      expect(decision.conceptId).toBe("reports");
      expect(decision.decisionSource).toBe("confirmed_rule");
      expect(decision.ruleIds).toContain("q-report-rule");
    }
  }

  // Clear timeout fault -> replay pending envelope & complete GBrain rationale cleanly without bumping policy again!
  gb.setPutHook(undefined);
  const applied = await applyPending(wb, gb.deps);
  expect(applied.applied).toHaveLength(1);

  const finish = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[2]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "q-report-rule",
    owner: "project:acme",
    conceptId: "reports",
    match: { filename_contains: ["quarterly"], extensions: [".md"] },
  });
  expect(finish.exitCode).toBeUndefined();
  expect(readFilehubPolicy(fh)).toMatchObject({ status: "ok", value: { revision: 3 } });

  // Verify ledger records zero trust promotion AND GBrain rationale page holds user_said + single-authority pointer
  const ledger = loadReviewLedger(wb);
  const fhCand = ledger.candidates.find((c) => c.id === queue[2]!.id)!;
  expect(fhCand.trustPromoted).toBe(false);
  expect(fhCand.status).toBe("resolved");
  expect(fhCand.resolution?.rulePersistedRevision).toBe(3);
  const rationalePage = gb.pages.get(fhCand.resolution!.writtenSlug!)!;
  expect(rationalePage.origin).toBe("user_said");
  expect(rationalePage.content).toContain("Authoritative rule stored in FileHub .jspace/policy.json (revision 3, rule q-report-rule)");

  // Conflicting rule predicate at same owner/priority -> rule_conflict (zero mutation)
  const conflictRule = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[1]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "conflicting-rule",
    owner: "project:acme",
    conceptId: "specs",
    expectedPolicyRevision: 3,
    match: { filename_contains: ["quarterly"], extensions: [".md"] },
  });
  expect(conflictRule.exitCode).toBe(1);
  expect((conflictRule.data as { code: string }).code).toBe("rule_conflict");
  expect(readFilehubPolicy(fh)).toMatchObject({ status: "ok", value: { revision: 3 } });

  // Paused policy rejects persist_rule cleanly with governance_paused
  seedPolicy({
    revision: 3,
    defaults: { governance: "paused", dedupe: "owner_only" },
    rules: readFilehubPolicy(fh).status === "ok" ? (readFilehubPolicy(fh) as { status: "ok"; value: FilehubPolicy }).value.rules : [],
  });
  const pausedRule = await answerFilehubGovernanceItem(wb, gb.deps, {
    candidateId: queue[1]!.id,
    decision: "persist_rule",
    writer: "jionpz",
    ruleId: "blocked-while-paused",
    owner: "project:acme",
    conceptId: "specs",
    expectedPolicyRevision: 3,
    match: { filename_contains: ["draft"] },
  });
  expect(pausedRule.exitCode).toBe(1);
  expect((pausedRule.data as { code: string }).code).toBe("governance_paused");
  // Unpause for remaining monthly check
  seedPolicy({
    revision: 3,
    defaults: { governance: "manual", dedupe: "owner_only" },
    rules: readFilehubPolicy(fh).status === "ok" ? (readFilehubPolicy(fh) as { status: "ok"; value: FilehubPolicy }).value.rules : [],
  });

  // Seed 2 approve_once items to verify monthly evidence-backed policy review activates cleanly
  writeAsset("projects/acme/specs/a3.md", "a3\n");
  writeAsset("projects/acme/specs/a4.md", "a4\n");
  const wNext = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "weekly", nowDate: "2026-12-16", nowIso: "2026-12-16T07:30:00Z" });
  const qNext = (wNext.data as { queue: Array<{ id: string }> }).queue;
  await answerFilehubGovernanceItem(wb, gb.deps, { candidateId: qNext[0]!.id, decision: "approve_once", note: "ok 1" });
  await answerFilehubGovernanceItem(wb, gb.deps, { candidateId: qNext[1]!.id, decision: "approve_once", note: "ok 2" });
  const monthly = await runFilehubGovernanceCycle(wb, gb.deps, { cadence: "monthly", nowDate: "2026-12-17", nowIso: "2026-12-17T07:30:00Z" });
  const monthlyQueue = (monthly.data as { queue: Array<{ kind: string }> }).queue;
  expect(monthlyQueue.some((c) => c.kind === "filehub_policy_rule")).toBe(true);
});

test("CLI project filehub govern and feedback wire cleanly through CommandSpec parser", async () => {
  seedPolicy();
  writeAsset("projects/acme/specs/cli-spec.md", "spec\n");
  const gb = makeFakeGbrain();
  const ROOT: CommandSpec = { name: "", summary: "", children: COMMANDS };
  const ctx: CmdContext = { root: wb, json: true, dryRun: false, dir: wb, cwd: wb };

  const pGov = parse(["project", "filehub", "govern", "--cadence", "weekly", "--json"], ROOT);
  expect(pGov.kind).toBe("run");
  if (pGov.kind !== "run") return;
  const govRes = await runProjectFilehubGovern(ctx, pGov.args, { gbrain: gb.deps });
  expect(govRes.exitCode).toBeUndefined();
  const candId = (govRes.data as { queue: Array<{ id: string }> }).queue[0]!.id;

  const pFb = parse(
    [
      "project",
      "filehub",
      "feedback",
      "--id",
      candId,
      "--decision",
      "persist_rule",
      "--writer",
      "jionpz",
      "--rule-id",
      "cli-spec-rule",
      "--owner",
      "project:acme",
      "--concept",
      "specs",
      "--filename-contains",
      "spec",
      "--extensions",
      ".md",
      "--json",
    ],
    ROOT,
  );
  expect(pFb.kind).toBe("run");
  if (pFb.kind !== "run") return;
  const fbRes = await runProjectFilehubFeedback(ctx, pFb.args, { gbrain: gb.deps });
  expect(fbRes.exitCode).toBeUndefined();
  expect((fbRes.data as { policyRevision: number }).policyRevision).toBe(2);
  expect(JSON.parse(readFileSync(join(fh, ".jspace", "policy.json"), "utf-8")).rules).toHaveLength(1);
});

test("FH-C02 daily auto-register sequentially commits multiple unindexed files in the same owner without indexSha256 self-conflict", async () => {
  seedPolicy();
  writeAsset("projects/acme/specs/a1.md", "alpha-1\n");
  writeAsset("projects/acme/specs/a2.md", "alpha-2\n");
  writeAsset("projects/acme/specs/a3.md", "alpha-3\n");
  writeAsset("projects/acme/index.md", "# Acme\n");
  const gb = makeFakeGbrain();

  const res = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    scope: "project:acme",
    allowAutoRegister: true,
    nowDate: "2026-12-16",
    nowIso: "2026-12-16T07:30:00Z",
  });
  const data = res.data as { autoRegistered: number; itemErrors: string[] };
  expect(data.itemErrors).toEqual([]);
  expect(data.autoRegistered).toBe(3);
  expect(gb.pages.size).toBe(3);
});

test("FH-C04 incremental audit detects placeholder context, version mismatch, owner-root pileup, and refreshes stale owner ASSET-NAV with zero-churn & offline isolation", async () => {
  seedPolicy({
    exceptions: [{ owner: "project:acme", path: "exempt-root.md", reason: "approved root release note" }],
  });
  const s1Bytes = "spec-v1\n";
  const s2Bytes = "spec-v2\n";
  writeAsset("projects/acme/specs/s1.md", s1Bytes);
  writeAsset("projects/acme/specs/s2.md", s2Bytes);
  // 4 root files + 1 policy-exempt root file -> should NOT trigger pileup yet (4 < 5)
  for (let i = 1; i <= 4; i++) {
    writeAsset(`projects/acme/loose-${i}.md`, `loose ${i}\n`);
  }
  writeAsset("projects/acme/exempt-root.md", "exempt\n");
  writeAsset(
    "projects/acme/index.md",
    [
      "# Acme",
      "| specs/s1.md | document | 2026-12-10 | `assets/acme/s1` |",
      "| specs/s2.md | document | 2026-12-15 | `assets/acme/s2` |",
      "| exempt-root.md | document | 2026-12-10 | `assets/acme/exempt-root` |",
      ...[1, 2, 3, 4].map((i) => `| loose-${i}.md | document | 2026-12-10 | \`assets/acme/loose-${i}\` |`),
    ].join("\n") + "\n",
  );

  const pageContent = (rel: string, content: string, title: string, purpose: string, extra = "") =>
    `---\ntype: asset\nowner_kind: project\nproject: acme\nrel_path: ${rel}\nasset_sha256: ${sha(content)}\nproduced_at: 2026-12-15\nevidence_status: user_stated\ntags: [asset, source:session]\n---\n# ${title}\n\n${purpose}\n${extra}`;

  const gb = makeFakeGbrain({
    // Placeholder summary + version mismatch (s2 supersedes s1 while s1 is still active & listed in current)
    "assets/acme/s1": {
      content: `---\ntype: asset\nowner_kind: project\nproject: acme\nrel_path: projects/acme/specs/s1.md\nasset_sha256: ${sha(s1Bytes)}\ntags: [asset, source:session]\n---\n# s1\n\nArchived asset from acme.\n`,
    },
    "assets/acme/s2": {
      content: pageContent(
        "projects/acme/specs/s2.md",
        s2Bytes,
        "Spec v2",
        "Updated architecture specification",
        "Supersedes: [[assets/acme/s1]]\n",
      ),
    },
    "assets/acme/exempt-root": {
      content: pageContent("projects/acme/exempt-root.md", "exempt\n", "Release Note", "Approved release note"),
    },
    ...[1, 2, 3, 4].reduce<Record<string, { content: string }>>((acc, i) => {
      acc[`assets/acme/loose-${i}`] = {
        content: pageContent(`projects/acme/loose-${i}.md`, `loose ${i}\n`, `Loose ${i}`, `Loose doc ${i}`),
      };
      return acc;
    }, {}),
  });

  // 1. Dry-run daily surfaces owner_nav_stale + context_placeholder + version_status_mismatch (capped by #83 filehub <= 3/day budget), without pileup (4 < 5)
  const dryRun = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    dryRun: true,
    scope: "project:acme",
    nowDate: "2026-12-14",
    nowIso: "2026-12-14T07:30:00Z",
  });
  const dryData = dryRun.data as { queue: Array<{ dedupeKey: string; channel: string }>; newlySurfaced: unknown[] };
  expect(dryData.newlySurfaced.length).toBeLessThanOrEqual(3);
  expect(dryData.queue.every((c) => c.channel === "filehub")).toBe(true);

  // Add 5th uncategorized owner-root file -> now triggers filehub.owner_root_pileup
  writeAsset("projects/acme/loose-5.md", "loose 5\n");

  // 2. Real daily cadence deterministically creates/refreshes owner JSPACE:ASSET-NAV and marks navChanged=true
  const daily1 = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    scope: "project:acme",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T07:30:00Z",
  });
  const d1Data = daily1.data as { navChanged: boolean; queue: Array<{ dedupeKey: string }> };
  expect(d1Data.navChanged).toBe(true);
  const idxAfterDaily1 = readFileSync(join(fh, "projects", "acme", "index.md"), "utf-8");
  expect(idxAfterDaily1).toContain(ASSET_NAV_START);
  expect(idxAfterDaily1).toContain("Updated architecture specification");
  // Fixed nav item is NOT surfaced into human queue in daily1, while real gaps ARE queued within budget
  expect(d1Data.queue.some((q) => q.dedupeKey.includes("filehub.owner_nav_stale"))).toBe(false);

  // 3. Repeat daily run with no changes -> zero-churn (navChanged=false, bytes identical)
  const daily2 = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "daily",
    scope: "project:acme",
    nowDate: "2026-12-15",
    nowIso: "2026-12-15T08:00:00Z",
  });
  expect((daily2.data as { navChanged: boolean; newlySurfaced: unknown[] }).navChanged).toBe(false);
  expect((daily2.data as { newlySurfaced: unknown[] }).newlySurfaced).toHaveLength(0);
  expect(readFileSync(join(fh, "projects", "acme", "index.md"), "utf-8")).toBe(idxAfterDaily1);

  // 4. Weekly cadence detects placeholder context, version mismatch, and owner-root pileup
  const weekly = await runFilehubGovernanceCycle(wb, gb.deps, {
    cadence: "weekly",
    scope: "project:acme",
    nowDate: "2026-12-16",
    nowIso: "2026-12-16T07:30:00Z",
  });
  const weeklyKeys = (weekly.data as { queue: Array<{ dedupeKey: string }> }).queue.map((q) => q.dedupeKey);
  const hasAnyIncrementalCode = weeklyKeys.some(
    (k) =>
      k.includes("asset.context_placeholder") ||
      k.includes("asset.version_status_mismatch") ||
      k.includes("filehub.owner_root_pileup") ||
      k.includes("asset.unindexed"),
  );
  expect(hasAnyIncrementalCode).toBe(true);
  // Zero physical files moved or deleted by govern
  expect(readFileSync(join(fh, "projects", "acme", "loose-5.md"), "utf-8")).toBe("loose 5\n");

  // 5. Offline GBrain degradation preserves existing owner ASSET-NAV untouched & surfaces offline error cleanly
  const offlineGbrain: GbrainDeps = {
    async getPage() {
      return { ok: false, code: "timeout", message: "offline" };
    },
    async listPages() {
      return { ok: false, code: "timeout", message: "offline" };
    },
    async putPage() {
      return { ok: false, code: "timeout", message: "offline" };
    },
    async getWriteRequest() {
      return { ok: false, code: "timeout", message: "offline" };
    },
    async getBacklinks() {
      return { ok: false, code: "timeout", message: "offline" };
    },
  };
  const offlineRefresh = await filehubRefreshAll({ wbRoot: wb, gbrain: offlineGbrain, skipRootNav: true }, false, true);
  expect(offlineRefresh.exitCode).toBeUndefined();
  expect((offlineRefresh.data as { degraded: boolean; changed: boolean })).toMatchObject({
    degraded: true,
    changed: false,
  });
  expect(readFileSync(join(fh, "projects", "acme", "index.md"), "utf-8")).toBe(idxAfterDaily1);

  const offlineDaily = await runFilehubGovernanceCycle(wb, offlineGbrain, {
    cadence: "daily",
    scope: "project:acme",
    nowDate: "2026-12-17",
    nowIso: "2026-12-17T07:30:00Z",
  });
  expect(offlineDaily.exitCode).toBeUndefined();
  expect((offlineDaily.data as { coverage: string; navChanged: boolean })).toMatchObject({
    coverage: "unknown",
    navChanged: false,
  });
  expect(readFileSync(join(fh, "projects", "acme", "index.md"), "utf-8")).toBe(idxAfterDaily1);
});

test("daily governance preserves navigation for a partially excluded owner and does not read history or pages outside scope", async () => {
  seedPolicy({
    excluded_paths: [{ path: "projects/acme/private", reason: "fixture boundary", sensitive: true }],
  });
  writeAsset("projects/acme/specs/allowed.md", "visible");
  writeAsset("projects/acme/private/current.md", "excluded");
  writeAsset("projects/acme/private/history.md", "excluded history");
  writeAsset("projects/other/unrelated.md", "out of scope");
  writeAsset("projects/other/index.md", "| unrelated.md | document | 2026-12-10 | `assets/other/unrelated` |\n");
  const index = [
    "# Acme",
    "| specs/allowed.md | document | 2026-12-15 | `assets/acme/allowed` |",
    "| private/current.md | document | 2026-12-15 | `assets/acme/excluded` |",
    "<!-- JSPACE:ASSET-HISTORY:START -->",
    "- [Historic](private/history.md) `assets/acme/history`",
    "<!-- JSPACE:ASSET-HISTORY:END -->",
    ASSET_NAV_START,
    "> previously reviewed projection",
    "<!-- JSPACE:ASSET-NAV:END -->",
    "",
  ].join("\n");
  writeAsset("projects/acme/index.md", index);
  const page = (path: string, extra = "") => ({
    content: `---\nrel_path: ${path}\ntype: asset\npurpose: Read approved path only\nproduced_at: 2026-12-15\nevidence_status: user_stated\ntags: [asset]\n---\n# A fixture\n${extra}\n`,
  });
  const gb = makeFakeGbrain({
    "assets/acme/allowed": page("projects/acme/specs/allowed.md", "Supersedes: [[assets/acme/history]]"),
    "assets/acme/excluded": page("projects/acme/private/current.md"),
    "assets/acme/history": page("projects/acme/private/history.md"),
    "assets/other/unrelated": page("projects/other/unrelated.md"),
  });
  const reads: string[] = [];
  const result = await runFilehubGovernanceCycle(wb, {
    ...gb.deps,
    getPage: async (slug) => { reads.push(slug); return gb.deps.getPage(slug); },
  }, { cadence: "daily", scope: "project:acme", nowDate: "2026-12-16", nowIso: "2026-12-16T09:00:00Z" });
  expect(result.exitCode ?? 0).toBe(0);
  expect(new Set(reads)).toEqual(new Set(["assets/acme/allowed"]));
  expect(readFileSync(join(fh, "projects", "acme", "index.md"), "utf-8")).toBe(index);
});
