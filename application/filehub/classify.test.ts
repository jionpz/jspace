import { describe, expect, test } from "bun:test";
import { decodeFilehubPolicy, type FilehubPolicy } from "../../core/contracts/filehub-policy.ts";
import { classifyIngestTarget, validateTargetAgainstPolicy } from "./classify.ts";

function makePolicy(overrides: Record<string, unknown> = {}): FilehubPolicy {
  const res = decodeFilehubPolicy({
    schema_version: 1,
    revision: 3,
    scope: "filehub",
    defaults: { governance: "manual", dedupe: "reference" },
    authorization: { governance_writer: "curator", allow_new_subcategories: false },
    exceptions: [{ owner: "area:research", path: "legacy-drop", reason: "Legacy handoff" }],
    concepts: [
      {
        id: "research",
        owner: "area:research",
        label: "研究",
        aliases: ["调研", "research"],
        purpose: "研究资料",
        parent_id: null,
        segment: "研究",
        child_axis: "topic",
        status: "active",
        replacement_id: null,
      },
      {
        id: "finance",
        owner: "area:research",
        label: "财务凭证",
        aliases: ["发票", "finance"],
        purpose: "财务与报销",
        parent_id: null,
        segment: "财务",
        child_axis: null,
        status: "active",
        replacement_id: null,
      },
      {
        id: "old-research",
        owner: "area:research",
        label: "旧调研",
        aliases: [],
        purpose: "已合并",
        parent_id: null,
        segment: "old-research",
        child_axis: null,
        status: "deprecated",
        replacement_id: "research",
      },
      {
        id: "retired-dead",
        owner: "area:research",
        label: "废弃目录",
        aliases: [],
        purpose: "无替代",
        parent_id: null,
        segment: "retired",
        child_axis: null,
        status: "deprecated",
        replacement_id: null,
      },
    ],
    rules: [
      {
        id: "rule-finance-topic",
        owner: "area:research",
        concept_id: "finance",
        priority: 1,
        confirmed: true,
        match: { topics: ["invoice"] },
      },
      {
        id: "rule-research-pdf",
        owner: "area:research",
        concept_id: "research",
        priority: 2,
        confirmed: true,
        match: { filename_contains: ["whitepaper"], extensions: [".pdf"] },
      },
      {
        id: "rule-unconfirmed",
        owner: "area:research",
        concept_id: "finance",
        priority: 1,
        confirmed: false,
        match: { extensions: [".txt"] },
      },
    ],
    ...overrides,
  });
  if (!res.ok) throw new Error(res.issues.map((i) => i.message).join("; "));
  return res.value;
}

describe("classifyIngestTarget", () => {
  test("priority order: explicit target/category > confirmed rule > candidate match > owner root", () => {
    const policy = makePolicy();

    // Explicit --category overrides confirmed rule
    const explicit = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/whitepaper.pdf",
      explicitCategory: "财务凭证",
      topics: ["invoice"],
    });
    expect(explicit.kind).toBe("resolved");
    if (explicit.kind === "resolved") {
      expect(explicit.decisionSource).toBe("explicit_category");
      expect(explicit.dirRel).toBe("财务");
    }

    // Confirmed priority-1 topic rule beats misleading filename/extension (priority-2 pdf rule)
    const byRule = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/whitepaper.pdf",
      topics: ["INVOICE"],
      candidates: ["研究"],
    });
    expect(byRule.kind).toBe("resolved");
    if (byRule.kind === "resolved") {
      expect(byRule.decisionSource).toBe("confirmed_rule");
      expect(byRule.dirRel).toBe("财务");
      expect(byRule.ruleIds).toEqual(["rule-finance-topic"]);
    }

    // Unconfirmed rule is ignored; falls back to owner_root when no candidates match
    const unconfirmed = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/plain.txt",
    });
    expect(unconfirmed.kind).toBe("resolved");
    if (unconfirmed.kind === "resolved") {
      expect(unconfirmed.decisionSource).toBe("owner_root");
      expect(unconfirmed.dirRel).toBe("");
    }
  });

  test("multi-harness synonym candidates resolve to the identical canonical path", () => {
    const policy = makePolicy();
    const paths = ["研究", "调研", "  RESEARCH "].map((cand) => {
      const res = classifyIngestTarget({
        policy,
        owner: "area:research",
        ownerRootRel: "areas/research",
        sourcePath: "/tmp/notes.md",
        candidates: [cand],
      });
      expect(res.kind).toBe("resolved");
      return res.kind === "resolved" ? res.dirRel : "";
    });
    expect(paths).toEqual(["研究", "研究", "研究"]);
  });

  test("rejects same-priority rule conflict, ambiguous candidates, and unmatched candidates", () => {
    const policy = makePolicy({
      rules: [
        { id: "r-a", owner: "area:research", concept_id: "research", priority: 1, confirmed: true, match: { filename_contains: ["report"] } },
        { id: "r-b", owner: "area:research", concept_id: "finance", priority: 1, confirmed: true, match: { extensions: [".pdf"] } },
      ],
    });
    const conflict = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/q1-report.pdf",
    });
    expect(conflict.kind).toBe("blocked");
    if (conflict.kind === "blocked") expect(conflict.reason).toBe("rule_conflict");

    const ambig = classifyIngestTarget({
      policy: makePolicy(),
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      candidates: ["研究", "发票"],
    });
    expect(ambig.kind).toBe("blocked");
    if (ambig.kind === "blocked") expect(ambig.reason).toBe("candidate_ambiguous");

    const unmatched = classifyIngestTarget({
      policy: makePolicy(),
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      candidates: ["随机新目录"],
    });
    expect(unmatched.kind).toBe("blocked");
    if (unmatched.kind === "blocked") expect(unmatched.reason).toBe("category_unmatched");
  });

  test("deprecated replacement resolves cleanly while unreplaced deprecated concept and unapproved targets block", () => {
    const policy = makePolicy();
    const replaced = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      explicitCategory: "old-research",
    });
    expect(replaced.kind).toBe("resolved");
    if (replaced.kind === "resolved") {
      expect(replaced.dirRel).toBe("研究");
      expect(replaced.replacedFrom).toBe("old-research");
    }

    const dead = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      explicitCategory: "retired-dead",
    });
    expect(dead.kind).toBe("blocked");
    if (dead.kind === "blocked") expect(dead.reason).toBe("concept_deprecated");

    const unapproved = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      explicitTarget: "adhoc-folder/doc.md",
    });
    expect(unapproved.kind).toBe("blocked");
    if (unapproved.kind === "blocked") expect(unapproved.reason).toBe("target_unapproved");

    const exceptionOk = classifyIngestTarget({
      policy,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/doc.md",
      explicitTarget: "legacy-drop/doc.md",
    });
    expect(exceptionOk.kind).toBe("resolved");
    if (exceptionOk.kind === "resolved") expect(exceptionOk.decisionSource).toBe("explicit_target_exception");

    expect(validateTargetAgainstPolicy(policy, "area:research", "areas/research", "areas/research/adhoc-folder/doc.md")).toContain("not an approved concept");
    expect(validateTargetAgainstPolicy(policy, "area:research", "areas/research", "areas/research/研究/doc.md")).toBeNull();
  });

  test("paused governance blocks automated classification but permits explicit user category/target", () => {
    const paused = makePolicy({ defaults: { governance: "paused", dedupe: "reference" } });
    const blocked = classifyIngestTarget({
      policy: paused,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/whitepaper.pdf",
    });
    expect(blocked.kind).toBe("blocked");
    if (blocked.kind === "blocked") expect(blocked.reason).toBe("governance_paused");

    const manualOk = classifyIngestTarget({
      policy: paused,
      owner: "area:research",
      ownerRootRel: "areas/research",
      sourcePath: "/tmp/whitepaper.pdf",
      explicitCategory: "研究",
    });
    expect(manualOk.kind).toBe("resolved");
  });
});
