import { describe, expect, test } from "bun:test";
import { decodeFilehubPolicy, resolveFilehubConcept, type FilehubPolicy } from "./filehub-policy.ts";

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
