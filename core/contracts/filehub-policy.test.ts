import { describe, expect, test } from "bun:test";
import {
  canShareAcrossOwners,
  conceptPathSegments,
  decodeFilehubPolicy,
  isExceptionPath,
  matchExcludedPath,
  ownerVisibility,
  resolveConceptByDirPath,
  resolveConceptChain,
  resolveFilehubConcept,
  type FilehubPolicy,
} from "./filehub-policy.ts";

const concept = (overrides: Record<string, unknown> = {}) => ({
  id: "engineering", owner: "project:alpha", label: "Engineering", aliases: ["Build"], purpose: "Software work", parent_id: null,
  segment: "engineering", child_axis: "teams", status: "active", replacement_id: null, ...overrides,
});
const valid = (concepts: unknown[] = [concept()]) => ({
  schema_version: 1, revision: 4, scope: "filehub", defaults: { governance: "manual" },
  authorization: { governance_writer: "writer-7" }, exceptions: [{ owner: "area:旧中文区域", path: "legacy/docs", reason: "Legacy placement" }], concepts,
});
const codes = (value: unknown): string[] => {
  const result = decodeFilehubPolicy(value);
  return result.ok ? [] : result.issues.map((issue) => issue.code);
};

describe("decodeFilehubPolicy", () => {
  test("accepts a valid policy and preserves user authority fields", () => {
    const result = decodeFilehubPolicy(valid());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.revision).toBe(4);
      expect(result.value.authorization.governance_writer).toBe("writer-7");
      expect(result.value.exceptions[0]?.owner).toBe("area:旧中文区域");
    }
  });

  test("rejects unsupported schema, unsafe revision, and unknown fields", () => {
    expect(codes({ ...valid(), schema_version: 2, revision: Number.MAX_SAFE_INTEGER + 1, surprise: true })).toEqual(expect.arrayContaining([
      "filehub.policy.version.unsupported", "filehub.policy.revision.invalid", "filehub.policy.unknown-field",
    ]));
  });

  test("folds Unicode, case, and whitespace when checking sibling names and segments", () => {
    const result = valid([concept(), concept({ id: "ops", label: " ＢＵＩＬＤ ", aliases: [], segment: "ops" })]);
    expect(codes(result)).toContain("filehub.policy.concept.name.duplicate");
    const segmentConflict = valid([concept(), concept({ id: "ops", label: "Operations", aliases: [], segment: "ENGINEERING" })]);
    expect(codes(segmentConflict)).toContain("filehub.policy.concept.segment.duplicate");
  });
  test("project concepts with the same name are isolated by owner id", () => {
    const result = decodeFilehubPolicy(valid([concept(), concept({ id: "engineering-beta", owner: "project:beta", segment: "engineering" })]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolveFilehubConcept(result.value, "project:beta", null, "Engineering")?.id).toBe("engineering-beta");
  });

  test("checks parent ownership, cycles, active children, and required child axis", () => {
    const parent = concept({ id: "parent", label: "Parent", aliases: [], segment: "parent", child_axis: null });
    const child = concept({ id: "child", label: "Child", aliases: [], segment: "child", parent_id: "parent" });
    expect(codes(valid([parent, child]))).toContain("filehub.policy.concept.parent.axis");
    expect(codes(valid([concept({ id: "a", parent_id: "b" }), concept({ id: "b", parent_id: "a" })]))).toContain("filehub.policy.concept.parent.cycle");
    expect(codes(valid([concept({ id: "parent", status: "deprecated" }), concept({ id: "child", parent_id: "parent" })]))).toContain("filehub.policy.concept.parent.deprecated");
    expect(codes(valid([concept(), concept({ id: "foreign", owner: "resource:docs", parent_id: "engineering" })]))).toContain("filehub.policy.concept.parent.owner");
  });

  test("allows only deprecated concepts to point at same-owner active replacements", () => {
    const retired = concept({ id: "old", label: "Old", aliases: [], segment: "old", status: "deprecated", replacement_id: "new" });
    const current = concept({ id: "new", label: "New", aliases: [], segment: "new" });
    expect(decodeFilehubPolicy(valid([retired, current])).ok).toBe(true);
    expect(codes(valid([concept({ replacement_id: "missing" })]))).toContain("filehub.policy.concept.replacement.status");
    expect(codes(valid([retired, concept({ id: "new", owner: "resource:docs", label: "New", aliases: [], segment: "new" })]))).toContain("filehub.policy.concept.replacement.target");
  });

  test("rejects non-portable directory segments and invalid owner/id forms", () => {
    expect(codes(valid([concept({ segment: "CON.txt" })]))).toContain("filehub.policy.concept.segment.invalid");
    expect(codes(valid([concept({ segment: ".jspace" })]))).toContain("filehub.policy.concept.segment.invalid");
    expect(codes(valid([concept({ segment: "bad/name" })]))).toContain("filehub.policy.concept.segment.invalid");
    expect(codes(valid([concept({ owner: "resource:Not-Portable" })]))).toContain("filehub.policy.owner.invalid");
    expect(codes(valid([concept({ id: "Not-Portable" })]))).toContain("filehub.policy.concept.id.invalid");
    expect(codes({ ...valid([]), exceptions: [{ owner: "area:manuals", path: "legacy\\docs", reason: "Old placement" }] })).toContain("filehub.policy.exception.path.invalid");
    expect(codes({ ...valid([]), exceptions: [{ owner: "area:CON", reason: "Old placement" }] })).toContain("filehub.policy.owner.invalid");
    expect(codes({ ...valid([]), exceptions: [{ owner: "area:资料", reason: "Old placement" }] })).toEqual([]);
  });
});

test("resolveFilehubConcept uses the same folded aliases and preserves deprecation for callers", () => {
  const decoded = decodeFilehubPolicy(valid([concept({ status: "deprecated" })]));
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) return;
  const policy: FilehubPolicy = decoded.value;
  expect(resolveFilehubConcept(policy, "project:alpha", null, "  ｂＵＩＬＤ ")?.status).toBe("deprecated");
  expect(resolveFilehubConcept(policy, "area:旧中文区域", null, "Build")).toBeUndefined();
  expect(resolveFilehubConcept(policy, "project:alpha", "other", "Build")).toBeUndefined();
});

describe("FH-02 policy rules, visibility, and concept chain helpers", () => {
  test("validates rules, defaults.dedupe, allow_new_subcategories, and owner_visibility", () => {
    const raw = {
      ...valid([
        concept({ id: "research", owner: "area:research", label: "研究", aliases: ["调研", "research"], segment: "研究", child_axis: "topic" }),
        concept({ id: "papers", owner: "area:research", parent_id: "research", label: "论文", aliases: ["papers"], segment: "论文", child_axis: null }),
        concept({ id: "old-notes", owner: "area:research", label: "旧笔记", aliases: [], segment: "old-notes", status: "deprecated", replacement_id: "research" }),
      ]),
      defaults: { governance: "manual", dedupe: "reference" },
      authorization: {
        governance_writer: "curator",
        allow_new_subcategories: false,
        owner_visibility: {
          "resource:handbooks": "shared",
          "project:alpha": "shared",
          "project:secret": "private",
        },
      },
      rules: [
        {
          id: "rule-papers",
          owner: "area:research",
          concept_id: "papers",
          priority: 1,
          confirmed: true,
          match: { filename_contains: ["paper", "论文"], extensions: [".pdf"] },
        },
      ],
    };
    const decoded = decodeFilehubPolicy(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value.defaults.dedupe).toBe("reference");
    expect(decoded.value.authorization.allow_new_subcategories).toBe(false);
    expect(decoded.value.rules).toHaveLength(1);

    expect(conceptPathSegments(decoded.value, "papers")).toEqual(["研究", "论文"]);
    const resolvedAlias = resolveConceptChain(decoded.value, "area:research", "调研");
    expect(resolvedAlias.kind).toBe("resolved");
    if (resolvedAlias.kind === "resolved") expect(resolvedAlias.pathSegments).toEqual(["研究"]);

    const resolvedDeprecated = resolveConceptChain(decoded.value, "area:research", "old-notes");
    expect(resolvedDeprecated.kind).toBe("resolved");
    if (resolvedDeprecated.kind === "resolved") {
      expect(resolvedDeprecated.concept.id).toBe("research");
      expect(resolvedDeprecated.replacedFrom).toBe("old-notes");
    }

    const nested = resolveConceptChain(decoded.value, "area:research", "研究/papers");
    expect(nested.kind).toBe("resolved");
    if (nested.kind === "resolved") expect(nested.concept.id).toBe("papers");

    expect(resolveConceptByDirPath(decoded.value, "area:research", "研究/论文")?.id).toBe("papers");
    expect(ownerVisibility(decoded.value, "project:secret")).toBe("private");
    expect(canShareAcrossOwners(decoded.value, "resource:handbooks", "project:alpha")).toBe(true);
    expect(canShareAcrossOwners(decoded.value, "resource:handbooks", "project:secret")).toBe(false);
    expect(isExceptionPath(decoded.value, "area:旧中文区域", "legacy/docs/file.pdf")).toBe(true);
    expect(isExceptionPath(decoded.value, "area:旧中文区域", "other/file.pdf")).toBe(false);
  });

  test("rejects invalid rules, cross-owner concepts, deprecated targets, and bad visibility", () => {
    const basePolicy = valid([
      concept({ id: "active-a", owner: "project:alpha", segment: "a" }),
      concept({ id: "dep-a", owner: "project:alpha", segment: "dep", status: "deprecated", replacement_id: null }),
    ]);
    expect(codes({ ...basePolicy, defaults: { governance: "manual", dedupe: "magic" } })).toContain("filehub.policy.defaults.dedupe.invalid");
    expect(codes({ ...basePolicy, authorization: { governance_writer: null, allow_new_subcategories: "yes", owner_visibility: { "project:alpha": "topsecret" } } }))
      .toEqual(expect.arrayContaining(["filehub.policy.authorization.allow-new.invalid", "filehub.policy.authorization.visibility.invalid"]));
    expect(codes({
      ...basePolicy,
      rules: [
        { id: "r1", owner: "project:alpha", concept_id: "dep-a", priority: 0, confirmed: "yes", match: {} },
        { id: "r1", owner: "project:beta", concept_id: "active-a", priority: 1, confirmed: true, match: { extensions: ["pdf"] } },
      ],
    })).toEqual(expect.arrayContaining([
      "filehub.policy.rule.concept.deprecated",
      "filehub.policy.rule.priority.invalid",
      "filehub.policy.rule.confirmed.invalid",
      "filehub.policy.rule.match.empty",
      "filehub.policy.rule.id.duplicate",
      "filehub.policy.rule.concept.owner",
      "filehub.policy.rule.match.invalid",
    ]));
  });

  test("decodes and matches excluded_paths while rejecting invalid excluded path shapes", () => {
    const withExcl = decodeFilehubPolicy({
      ...valid([concept()]),
      excluded_paths: [
        { path: "PrivateVault", reason: "Personal confidential vault", sensitive: true },
        { path: "projects/alpha/raw-dumps", reason: "High-churn cache", sensitive: false },
      ],
    });
    expect(withExcl.ok).toBe(true);
    if (!withExcl.ok) return;
    expect(matchExcludedPath(withExcl.value, "PrivateVault")?.sensitive).toBe(true);
    expect(matchExcludedPath(withExcl.value, "privatevault/sub/secret.txt")?.reason).toBe("Personal confidential vault");
    expect(matchExcludedPath(withExcl.value, "projects/alpha/quotes/q.pdf")).toBeUndefined();

    const invalidExcl = codes({
      ...valid([concept()]),
      excluded_paths: [
        { path: "/abs/secret", reason: "bad", sensitive: "yes" },
        { path: "a\\b", reason: "   " },
      ],
    });
    expect(invalidExcl).toEqual(
      expect.arrayContaining([
        "filehub.policy.excluded_path.path.invalid",
        "filehub.policy.excluded_path.sensitive.invalid",
        "filehub.policy.excluded_path.reason.invalid",
      ]),
    );
  });
});
