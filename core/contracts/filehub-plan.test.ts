import { describe, expect, test } from "bun:test";
import {
  computeFilehubPlanDigest,
  createFilehubPlanAuthorization,
  decodeFilehubGovernancePlan,
  validateItemAgainstPlanAuthorization,
  type FilehubGovernancePlanV1,
} from "./filehub-plan.ts";

const validPlan = (): FilehubGovernancePlanV1 => ({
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

  test("decodes extended actions, business context, member pins, and scoped authorization with tamper rejection", () => {
    const base = validPlan();
    const extended: FilehubGovernancePlanV1 = {
      ...base,
      items: [
        ...base.items.map((item) => ({
          ...item,
          preconditions: {
            ...item.preconditions,
            expectedMemberHashes: { "areas/research/调研/notes.md": "b".repeat(64) },
          },
        })),
        {
          id: "item-enrich000001",
          action: "enrich_context",
          owner: "project:alpha",
          findingCode: "asset.context_incomplete",
          confidence: "deterministic",
          risk: "low",
          sourcePath: "projects/alpha/quote.pdf",
          slug: "assets/alpha/quote",
          context: {
            title: "Alpha Quote",
            purpose: "Client pricing",
            workstream: "quotes",
            producedAt: "2026-10-05",
            evidenceStatus: "user_stated",
          },
          evidence: ["derived missing metadata"],
          preconditions: { policyRevision: 3, sourceSha256: "c".repeat(64), pageRevision: "rev-2" },
          knownReferences: [],
          unverifiedBoundaries: ["non-markdown external references (CAD, Office, OS links) are not verified"],
        },
        {
          id: "item-bundle000001",
          action: "register_bundle",
          owner: "project:alpha",
          findingCode: "asset.unindexed",
          confidence: "candidate",
          risk: "low",
          sourcePath: "projects/alpha/kit",
          bundleEntry: "README.md",
          evidence: ["embedded toolkit"],
          preconditions: { policyRevision: 3, sourceSha256: "d".repeat(64) },
          knownReferences: [],
          unverifiedBoundaries: [],
        },
        {
          id: "item-support00001",
          action: "declare_support_path",
          owner: "project:alpha",
          findingCode: "asset.unindexed",
          confidence: "candidate",
          risk: "low",
          sourcePath: "projects/alpha/scripts/run.sh",
          supportPath: "scripts",
          evidence: ["scaffold"],
          preconditions: { policyRevision: 3 },
          knownReferences: [],
          unverifiedBoundaries: [],
        },
        {
          id: "item-except000001",
          action: "declare_exception",
          owner: "project:alpha",
          findingCode: "filehub.structure.depth_hint",
          confidence: "candidate",
          risk: "low",
          sourcePath: "projects/alpha/legacy",
          exceptionReason: "Legacy structure",
          evidence: ["depth > 3"],
          preconditions: { policyRevision: 3 },
          knownReferences: [],
          unverifiedBoundaries: [],
        },
        {
          id: "item-reloc0000001",
          action: "relocate_asset",
          owner: "project:alpha",
          findingCode: "asset.misplaced",
          confidence: "deterministic",
          risk: "medium",
          sourcePath: "projects/alpha/loose.pdf",
          targetPath: "projects/alpha/quotes/loose.pdf",
          targetOwner: "project:alpha",
          evidence: ["move under concept"],
          preconditions: { policyRevision: 3, sourceSha256: "e".repeat(64), pageRevision: "rev-1" },
          knownReferences: [],
          unverifiedBoundaries: [],
        },
      ],
    };

    extended.authorization = createFilehubPlanAuthorization(extended, {
      allowedOwners: ["area:research", "project:alpha"],
      allowedPaths: ["areas/research", "projects/alpha"],
      allowedActions: ["merge_synonym_dir", "enrich_context", "register_bundle", "declare_support_path", "relocate_asset"],
      allowCleanupSource: false,
      allowCrossVisibility: false,
      allowPolicyMutation: false,
      approvedBy: "curator",
      approvedAt: "2026-12-16T10:00:00Z",
    });

    const decoded = decodeFilehubGovernancePlan(extended);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(
      validateItemAgainstPlanAuthorization(decoded.value, decoded.value.items[1]!),
    ).toBeNull();
    expect(
      validateItemAgainstPlanAuthorization(decoded.value, decoded.value.items[1]!, { cleanupSource: true }),
    ).toContain("--cleanup-source");
    expect(
      validateItemAgainstPlanAuthorization(decoded.value, decoded.value.items[4]!),
    ).toContain("action 'declare_exception'");

    // Digest tampering must fail
    const tampered: FilehubGovernancePlanV1 = {
      ...decoded.value,
      authorization: {
        ...decoded.value.authorization!,
        allowedPaths: ["areas/research", "projects/alpha", "projects/beta"],
      },
    };
    expect(computeFilehubPlanDigest(tampered, tampered.authorization!)).not.toBe(tampered.authorization!.planDigest);
    expect(validateItemAgainstPlanAuthorization(tampered, tampered.items[1]!)).toContain("digest mismatch");
  });
});
