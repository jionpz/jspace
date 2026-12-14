import { describe, expect, test } from "bun:test";
import { decodeFilehubGovernancePlan } from "./filehub-plan.ts";

const validPlan = () => ({
  schema_version: 1,
  planId: "plan-0123456789abcdef",
  generatedAt: "2026-12-14T10-00-00",
  scope: "all",
  policyRevision: 3,
  status: "attention",
  coverage: {
    files: { state: "complete", scanned_objects: 10, asset_files: 3, indexes: 1, verified_bundles: 0 },
    registry: { state: "complete" },
    memory: { state: "complete", scanned_rows: 5, active_asset_pages: 3 },
  },
  items: [
    {
      id: "item-abcdef012345",
      action: "merge_synonym_dir",
      owner: "area:research",
      findingCode: "filehub.structure.synonym_dir",
      confidence: "candidate",
      risk: "medium",
      sourcePath: "areas/research/调研",
      targetPath: "areas/research/研究",
      conceptId: "research",
      evidence: ['directory areas/research/调研 matches alias/label of concept "research"'],
      preconditions: {
        policyRevision: 3,
        indexPath: "areas/research/index.md",
        indexSha256: "a".repeat(64),
      },
      knownReferences: ["projects/alpha/index.md:12"],
      unverifiedBoundaries: ["non-markdown external references (CAD, Office, OS links) are not verified"],
    },
  ],
});

describe("decodeFilehubGovernancePlan", () => {
  test("accepts valid governance plan v1", () => {
    const res = decodeFilehubGovernancePlan(validPlan());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.planId).toBe("plan-0123456789abcdef");
      expect(res.value.items[0]?.action).toBe("merge_synonym_dir");
    }
  });

  test("rejects unknown version, invalid action, bad sha256, and unknown fields", () => {
    const bad = validPlan();
    const res = decodeFilehubGovernancePlan({
      ...bad,
      schema_version: 2,
      extra: true,
      items: [
        {
          ...bad.items[0],
          action: "delete_everything",
          preconditions: { policyRevision: 0, indexSha256: "not-hex" },
        },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const codes = res.issues.map((i) => i.code);
      expect(codes).toContain("filehub.plan.version.unsupported");
      expect(codes).toContain("filehub.plan.unknown-field");
      expect(codes).toContain("filehub.plan.item.action.invalid");
      expect(codes).toContain("filehub.plan.revision.invalid");
      expect(codes).toContain("filehub.plan.sha256.invalid");
    }
  });
});
