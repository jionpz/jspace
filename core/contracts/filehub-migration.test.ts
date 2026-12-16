import { describe, expect, test } from "bun:test";
import { decodeFilehubMigrationRecord } from "./filehub-migration.ts";

const validRecord = () => ({
  schema_version: 1,
  id: "11111111-1111-4111-8111-111111111111",
  planId: "plan-0123456789abcdef",
  itemId: "item-abcdef012345",
  kind: "relocate_same_owner",
  status: "committed",
  sourceOwner: "area:research",
  targetOwner: "area:research",
  sourceRelPath: "areas/research/调研/notes.md",
  targetRelPath: "areas/research/研究/notes.md",
  sourceSlug: "assets/research/notes",
  targetSlug: "assets/research/notes",
  sourceSha256: "a".repeat(64),
  isBundle: false,
  policyRevision: 2,
  expectedPageRevision: "rev-1",
  newPageRevision: "rev-2",
  knownReferences: ["projects/alpha/index.md:10"],
  updatedReferences: ["projects/alpha/index.md:10"],
  unverifiedBoundaries: ["non-markdown external references (CAD, Office, OS links) are not verified"],
  retainSource: true,
  cleanupCompleted: false,
  createdAt: "2026-12-14T10-00-00",
  updatedAt: "2026-12-14T10-00-01",
});

describe("decodeFilehubMigrationRecord", () => {
  test("accepts valid migration record v1", () => {
    const res = decodeFilehubMigrationRecord(validRecord());
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.kind).toBe("relocate_same_owner");
  });

  test("rejects unknown fields, invalid status/kind, bad sha256, and invalid uuid", () => {
    const res = decodeFilehubMigrationRecord({
      ...validRecord(),
      id: "not-a-uuid",
      kind: "drop_all",
      status: "donezo",
      sourceSha256: "bad",
      extra: 1,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const codes = res.issues.map((i) => i.code);
      expect(codes).toContain("filehub.migration.id.invalid");
      expect(codes).toContain("filehub.migration.kind.invalid");
      expect(codes).toContain("filehub.migration.status.invalid");
      expect(codes).toContain("filehub.migration.sourceSha256.invalid");
      expect(codes).toContain("filehub.migration.unknown-field");
    }
  });

  test("accepts extended migration kinds, updatedIndexShas, and backupRef; rejects invalid digests", () => {
    for (const kind of ["enrich_context", "register_bundle", "declare_support_path"] as const) {
      const ok = decodeFilehubMigrationRecord({
        ...validRecord(),
        kind,
        updatedIndexShas: { "projects/alpha/index.md": "b".repeat(64) },
        backupRef: "/backups/2026-12-16",
      });
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.value.updatedIndexShas?.["projects/alpha/index.md"]).toBe("b".repeat(64));
        expect(ok.value.backupRef).toBe("/backups/2026-12-16");
      }
    }

    const bad = decodeFilehubMigrationRecord({
      ...validRecord(),
      updatedIndexShas: { "projects/alpha/index.md": "bad-sha" },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.map((i) => i.code)).toContain("filehub.migration.updatedIndexShas.invalid");
    }
  });
});
