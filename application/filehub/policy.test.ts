import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFilehubConcepts, readFilehubPolicy, upsertFilehubConcept, writeFilehubPolicyCas } from "./policy.ts";

let fh: string;

beforeEach(() => {
  fh = mkdtempSync(join(tmpdir(), "jspace-fh-policy-"));
  mkdirSync(fh, { recursive: true });
});

afterEach(() => {
  rmSync(fh, { recursive: true, force: true });
});

describe("listFilehubConcepts and upsertFilehubConcept", () => {
  test("requires --init-policy when policy.json is missing, then bootstraps and reuses concepts", () => {
    expect(listFilehubConcepts(fh)).toEqual({ status: "missing", revision: null, concepts: [] });

    const blocked = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "quotes",
      label: "报价与商务",
      purpose: "客户报价单",
      writer: "jionpz",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("policy_missing");
    expect(existsSync(join(fh, ".jspace", "policy.json"))).toBe(false);

    const dry = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "quotes",
      label: "报价与商务",
      purpose: "客户报价单",
      writer: "jionpz",
      initIfMissing: true,
      dryRun: true,
    });
    expect(dry.ok).toBe(true);
    if (dry.ok) expect(dry.action).toBe("would_init_and_create");
    expect(existsSync(join(fh, ".jspace", "policy.json"))).toBe(false);

    const init = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "quotes",
      label: "报价与商务",
      aliases: ["报价"],
      purpose: "客户报价单",
      writer: "jionpz",
      initIfMissing: true,
    });
    expect(init.ok).toBe(true);
    if (init.ok) {
      expect(init.action).toBe("init_and_created");
      expect(init.policy.revision).toBe(1);
    }

    // Reuse-first when matching alias/label with zero revision bump
    const reused = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "quotes-alias",
      label: "报价",
      purpose: "重复提案",
      writer: "jionpz",
    });
    expect(reused.ok).toBe(true);
    if (reused.ok) {
      expect(reused.action).toBe("reused");
      expect(reused.concept.id).toBe("quotes");
      expect(reused.policy.revision).toBe(1);
    }

    // Adding a second distinct concept bumps revision via CAS
    const second = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "delivery",
      label: "现场交付",
      purpose: "调试与验收记录",
      writer: "jionpz",
      expectedRevision: 1,
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.action).toBe("created");
      expect(second.policy.revision).toBe(2);
    }

    const listed = listFilehubConcepts(fh, "project:alpha");
    expect(listed.status).toBe("ok");
    expect(listed.revision).toBe(2);
    expect(listed.concepts.map((c) => c.id)).toEqual(["quotes", "delivery"]);
  });

  test("rejects stale expectedRevision, unauthorized writer, and paused governance", () => {
    upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "quotes",
      label: "报价与商务",
      purpose: "客户报价单",
      writer: "jionpz",
      initIfMissing: true,
    });

    const stale = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "contracts",
      label: "合同",
      purpose: "合同文本",
      writer: "jionpz",
      expectedRevision: 99,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("policy_revision_conflict");

    const unauth = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "contracts",
      label: "合同",
      purpose: "合同文本",
      writer: "stranger",
    });
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.code).toBe("unauthorized_writer");

    const pauseRes = writeFilehubPolicyCas(fh, {
      expectedRevision: 1,
      writer: "jionpz",
      mutate: (p) => ({ ...p, defaults: { ...p.defaults, governance: "paused" } }),
    });
    expect(pauseRes.ok).toBe(true);

    const paused = upsertFilehubConcept(fh, {
      owner: "project:alpha",
      id: "contracts",
      label: "合同",
      purpose: "合同文本",
      writer: "jionpz",
    });
    expect(paused.ok).toBe(false);
    if (!paused.ok) expect(paused.code).toBe("governance_paused");
    expect(readFilehubPolicy(fh).status).toBe("ok");
  });
});
