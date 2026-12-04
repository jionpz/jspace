// application/pending/use-cases.test.ts — pending command use cases. Pending
// state is workbench-owned and must work even when no filehub is registered.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";
import { pendingMutationLockPath } from "../lock.ts";
import { readEnvelope, readEnvelopes, stageEnvelope, writeEnvelope } from "./envelope.ts";
import { pendingAck, pendingApply, pendingList, pendingStage } from "./use-cases.ts";

let wb: string;
beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-pending-uc-"));
});
afterEach(() => rmSync(wb, { recursive: true, force: true }));

function contentFile(body = "page content"): string {
  const p = join(wb, "content.md");
  writeFileSync(p, body, "utf-8");
  return p;
}

function id(): string {
  return readEnvelopes(wb).records[0]!.id;
}

function stub(): GbrainDeps {
  const pages = new Map<string, GbrainPage>();
  return {
    getPage: async (slug) => {
      const p = pages.get(slug);
      return p ? { ok: true, page: p } : { ok: false, code: "not_found", message: "not found" };
    },
    listPages: async () => ({ ok: true, rows: [] }),
    putPage: async (input) => {
      const existing = pages.get(input.slug);
      const revision =
        existing === undefined
          ? "revision-1"
          : `revision-${Number(existing.revision.replace(/^revision-/, "")) + 1}`;
      pages.set(input.slug, {
        slug: input.slug,
        revision,
        contentHash: `hash-${revision}`,
        content: input.content,
        tags: [],
      });
      return { ok: true, requestId: input.requestId, state: "committed", revision };
    },
    getWriteRequest: async () => ({ ok: false, code: "not_found", message: "unknown request" }),
    getBacklinks: async () => ({
      ok: true,
      rows: [],
      total: 0,
      truncated: false,
      coverage: { state: "complete", degraded: false },
    }),
  };
}

test("stage writes an envelope without requiring a filehub; list reports it", () => {
  pendingStage(wb, {
    slug: "assets/foo/doc",
    contentFile: contentFile(),
    producer: "asset-ingest",
    intent: "create",
    contentOrigin: "tool_output",
  });
  expect(readEnvelopes(wb).records).toHaveLength(1);
  expect(existsSync(join(wb, ".jspace", "state", "pending"))).toBe(true);
  const res = pendingList(wb, true);
  expect((res.data as { envelopes: unknown[] }).envelopes).toHaveLength(1);
});

test("list surfaces damaged envelopes as warnings, never fake empty-ok", () => {
  mkdirSync(join(wb, ".jspace", "state", "pending"), { recursive: true });
  writeFileSync(join(wb, ".jspace", "state", "pending", "dead.APPLY.json"), "{not-json", "utf-8");
  const res = pendingList(wb, false);
  expect(res.lines[0]).not.toContain("ok: no pending envelopes");
  expect(res.warnings?.some((w) => w.includes("damaged"))).toBe(true);
  const json = pendingList(wb, true);
  expect((json.data as { envelopes: unknown[]; issues: unknown[] }).envelopes).toHaveLength(0);
  expect((json.data as { envelopes: unknown[]; issues: unknown[] }).issues.length).toBeGreaterThan(0);
});

test("apply with a stub gbrain puts once and marks applied", async () => {
  pendingStage(wb, {
    slug: "assets/foo/doc",
    contentFile: contentFile(),
    producer: "asset-ingest",
    intent: "create",
    contentOrigin: "tool_output",
  });
  const res = await pendingApply(wb, undefined, stub());
  expect(res.lines[0]).toContain("applied 1");
  expect(res.exitCode).toBeUndefined();
  expect(readEnvelopes(wb).records[0]!.status).toBe("applied");
});

test("apply forwards damaged envelope issues as warnings", async () => {
  mkdirSync(join(wb, ".jspace", "state", "pending"), { recursive: true });
  writeFileSync(join(wb, ".jspace", "state", "pending", "dead.APPLY.json"), "{not-json", "utf-8");
  const res = await pendingApply(wb, undefined, stub());
  expect(res.warnings?.some((w) => w.includes("damaged"))).toBe(true);
  expect(res.exitCode).toBe(1);
});

test("terminal apply returns a non-zero result instead of looking successful", async () => {
  pendingStage(wb, {
    slug: "project/acme/state",
    contentFile: contentFile("replacement"),
    producer: "memory-writeback",
    intent: "replace",
    contentOrigin: "user_said",
    expectedRevision: "revision-1",
  });
  const deps = stub();
  deps.putPage = async () => ({ ok: false, code: "revision_conflict", message: "newer revision exists" });
  const res = await pendingApply(wb, undefined, deps);
  expect(res.exitCode).toBe(1);
  expect(readEnvelopes(wb).records[0]!.status).toBe("terminal_failed");
});

test("ack only accepts terminal_failed and stops alerting", () => {
  pendingStage(wb, {
    slug: "assets/foo/doc",
    contentFile: contentFile(),
    producer: "asset-ingest",
    intent: "create",
    contentOrigin: "tool_output",
  });
  const envId = id();
  expect(() => pendingAck(wb, envId)).toThrow(/only terminal_failed can be acked/);
  const env = readEnvelopes(wb).records[0]!;
  writeEnvelope(wb, { ...env, status: "terminal_failed", error: "x" });
  const ack = pendingAck(wb, envId);
  expect(ack.lines[0]).toContain("acknowledged");
  expect(readEnvelopes(wb).records[0]!.status).toBe("acked");
});

test("stage requires an existing content file", () => {
  expect(() =>
    pendingStage(wb, {
      slug: "assets/foo/doc",
      contentFile: join(wb, "nope.md"),
      producer: "asset-ingest",
      intent: "create",
      contentOrigin: "tool_output",
    }),
  ).toThrow(/content file not found/);
});

test("stage rejects replace without a captured revision", () => {
  expect(() =>
    pendingStage(wb, {
      slug: "project/acme/state",
      contentFile: contentFile(),
      producer: "memory-writeback",
      intent: "replace",
      contentOrigin: "user_said",
    }),
  ).toThrow(/expectedRevision/);
});

test("ack fails fast while another process holds the pending lock; status unchanged", () => {
  pendingStage(wb, {
    slug: "assets/foo/doc",
    contentFile: contentFile(),
    producer: "asset-ingest",
    intent: "create",
    contentOrigin: "tool_output",
  });
  const envId = id();
  writeEnvelope(wb, { ...readEnvelopes(wb).records[0]!, status: "terminal_failed", error: "x" });

  const lockPath = pendingMutationLockPath(wb);
  mkdirSync(join(wb, ".jspace", "state", "locks"), { recursive: true });
  writeFileSync(lockPath, "other-process");

  expect(() => pendingAck(wb, envId)).toThrow(/modifying this workbench pending state/);
  expect(readEnvelopes(wb).records[0]!.status).toBe("terminal_failed");
});

test("pendingApply skips historical envelopes, applies staged ones, and keeps damaged warnings", async () => {
  for (let i = 0; i < 19; i++) {
    const env = stageEnvelope(wb, {
      producer: "asset-ingest",
      slug: `assets/foo/old-${i}`,
      content: `old-${i}`,
      intent: "create",
      contentOrigin: "tool_output",
    });
    writeEnvelope(wb, { ...env, status: "applied", committedRevision: "revision-1" });
  }
  const staged = stageEnvelope(wb, {
    producer: "asset-ingest",
    slug: "assets/foo/fresh",
    content: "fresh",
    intent: "create",
    contentOrigin: "tool_output",
  });
  writeFileSync(join(wb, ".jspace", "state", "pending", "dead.APPLY.json"), "{broken", "utf-8");

  const res = await pendingApply(wb, undefined, stub());
  expect(res.lines[0]).toContain("applied 1, recovered 0, failed(retryable) 0, terminal 0, skipped 19");
  expect(res.warnings?.some((w) => w.includes("damaged"))).toBe(true);
  expect(res.exitCode).toBe(1);
  expect(readEnvelope(wb, staged.id).status).toBe("applied");
});

test("stageEnvelope preserves caller-supplied requestId for receipt recovery", () => {
  const fixedId = "11111111-2222-4333-8444-555555555555";
  const env = stageEnvelope(wb, {
    requestId: fixedId,
    producer: "asset-ingest",
    slug: "assets/foo/recovered",
    content: "recovered",
    intent: "create",
    contentOrigin: "inferred",
  });
  expect(env.id).toBe(fixedId);
  expect(env.requestId).toBe(fixedId);
  expect(readEnvelope(wb, fixedId).requestId).toBe(fixedId);
  expect(() =>
    stageEnvelope(wb, {
      requestId: "../bad",
      producer: "asset-ingest",
      slug: "assets/foo/bad",
      content: "bad",
      intent: "create",
      contentOrigin: "inferred",
    }),
  ).toThrow(/invalid pending requestId/);
});

test("pendingList marks staged retryable=true and terminal_failed retryable=false with manual-repair guidance", () => {
  const staged = stageEnvelope(wb, {
    producer: "asset-ingest",
    slug: "assets/foo/staged",
    content: "staged",
    intent: "create",
    contentOrigin: "tool_output",
  });
  const term = stageEnvelope(wb, {
    producer: "memory-writeback",
    slug: "project/acme/state",
    content: "term",
    intent: "replace",
    contentOrigin: "user_said",
    expectedRevision: "rev-1",
  });
  writeEnvelope(wb, { ...term, status: "terminal_failed", error: "revision_conflict" });

  const human = pendingList(wb, false);
  expect(human.lines.some((l) => l.includes(staged.id) && l.includes("retryable=true"))).toBe(true);
  const termLine = human.lines.find((l) => l.includes(term.id)) ?? "";
  expect(termLine).toContain("retryable=false");
  expect(termLine).toContain("需人工修复而非重试");
  expect(termLine).toContain(`jspace pending ack ${term.id}`);

  const json = pendingList(wb, true);
  const actionable = (
    json.data as {
      actionable: Array<{ id: string; retryable: boolean; action: string }>;
    }
  ).actionable;
  expect(actionable).toHaveLength(2);
  expect(actionable.find((a) => a.id === staged.id)?.retryable).toBe(true);
  const termAction = actionable.find((a) => a.id === term.id);
  expect(termAction?.retryable).toBe(false);
  expect(termAction?.action).toContain(`jspace pending ack ${term.id}`);
});
