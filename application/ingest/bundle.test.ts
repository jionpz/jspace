import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginBundleIngest,
  completeBundleIngest,
  prepareBundlePlan,
  recordBundleGbrainCheckpoint,
  recordBundleIndexCheckpoint,
  runCreatedBundleCopy,
} from "./bundle.ts";
import { readJournal } from "./journal.ts";
import type { IngestBundleGbrainEvidence, IngestBundleJournalV3 } from "../../core/contracts/ingest.ts";

let root: string;
let fh: string;
let source: string;

const SLUG = "assets/acme/bundle";
const INDEX_LINE = "| [[bundle/README.md]] | bundle | 2026-10-24 | assets/acme/bundle |";
const INDEX_PATH = "projects/acme/index.md";

function writeSource(path: string, content: string): void {
  mkdirSync(join(source, path, ".."), { recursive: true });
  writeFileSync(join(source, path), content);
}

function prepare() {
  return prepareBundlePlan({
    source,
    target: join(fh, "projects", "acme", "bundle"),
    ownerRootRel: "projects/acme",
    rootRelPath: "projects/acme/bundle",
    entry: "README.md",
    ownerKind: "project",
    ownerId: "acme",
    slug: SLUG,
    indexPath: INDEX_PATH,
    indexEntry: INDEX_LINE,
  });
}

function beginPlan(): IngestBundleJournalV3 {
  const began = beginBundleIngest(root, prepare(), fh);
  if (began.kind !== "created" || began.journal === undefined) {
    throw new Error(`expected created, got ${began.kind}`);
  }
  return began.journal;
}

function gbrainEvidence(journal: {
  slug: string;
  ownerKind: "project" | "area" | "resource";
  ownerId: string;
  relPath: string;
  targetHash?: string;
  manifestRelPath: string;
  aggregateSha256: string;
  manifestSha256: string;
}): IngestBundleGbrainEvidence {
  return {
    verifiedAt: "2026-10-24T120000",
    revision: "revision-1",
    contentHash: "c".repeat(64),
    slug: journal.slug,
    ownerKind: journal.ownerKind,
    ownerId: journal.ownerId,
    relPath: journal.relPath,
    tags: ["asset", "source:session"],
    ...(journal.targetHash !== undefined ? { sourceSha256: journal.targetHash } : {}),
    assetKind: "bundle",
    bundleRoot: "projects/acme/bundle",
    bundleManifest: journal.manifestRelPath,
    bundleSha256: journal.aggregateSha256,
    bundleManifestSha256: journal.manifestSha256,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jspace-bundle-ingest-"));
  fh = join(root, "filehub");
  source = join(fh, "_inbox", "bundle");
  mkdirSync(join(fh, "projects", "acme"), { recursive: true });
  mkdirSync(source, { recursive: true });
  writeSource("README.md", "entry\n");
  writeSource("notes/a.txt", "a\n");
  writeSource("notes/b.txt", "b\n");
  writeFileSync(join(fh, "projects", "acme", "index.md"), "# Index\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("bundle begin and copy", () => {
  test("copies the whole tree, keeps the source and stores the manifest outside the root", () => {
    const journal = beginPlan();
    const copied = runCreatedBundleCopy(root, journal, fh);
    expect(copied.kind).toBe("staged");
    expect(readFileSync(join(fh, "projects", "acme", "bundle", "README.md"), "utf-8")).toBe("entry\n");
    expect(existsSync(join(fh, "projects", "acme", "bundle", "notes", "b.txt"))).toBe(true);
    expect(existsSync(source)).toBe(true);
    expect(existsSync(join(fh, journal.manifestRelPath))).toBe(true);
    const reread = readJournal(root, journal.id);
    expect(reread.schema_version).toBe(3);
    if (reread.schema_version !== 3) return;
    expect(reread.status).toBe("staged");
    expect(reread.sourcePolicy).toBe("retain");
    expect(reread.operation).toBeUndefined();
    expect(reread.targetHash).toBe(reread.sourceHash);
  });

  test("a committed identical bundle is a duplicate; a different plan conflicts", () => {
    const journal = beginPlan();
    const copied = runCreatedBundleCopy(root, journal, fh);
    const staged = copied.journal;
    const evidence = gbrainEvidence(staged);
    recordBundleGbrainCheckpoint(root, staged.id, evidence);
    recordBundleIndexCheckpoint(root, staged.id, {
      verifiedAt: "2026-10-24T120100",
      path: INDEX_PATH,
      contentHash: "d".repeat(64),
      line: INDEX_LINE,
    });
    writeFileSync(
      join(fh, INDEX_PATH),
      `# Index\n\n| 文件 | 类型 | 日期 | gbrain slug |\n|---|---|---|---|\n${INDEX_LINE}\n`,
    );
    const completed = completeBundleIngest(
      root,
      staged.id,
      fh,
      (rel) => readFileSync(join(fh, rel), "utf-8"),
      evidence,
    );
    expect(completed.kind).toBe("committed");
    expect(existsSync(source)).toBe(true);

    const duplicate = beginBundleIngest(root, prepare(), fh);
    expect(duplicate.kind).toBe("duplicate");
  });

  test("preflight refuses a symlink, restricted member or a file positional", () => {
    symlinkSync(join(source, "README.md"), join(source, "link.md"));
    expect(() => prepare()).toThrow(/symlink|refused/);
    rmSync(join(source, "link.md"));
    writeSource("secrets/key.txt", "secret");
    expect(() => prepare()).toThrow(/restricted|refused/);
    expect(() =>
      prepareBundlePlan({
        source: join(source, "README.md"),
        target: join(fh, "projects", "acme", "bundle"),
        ownerRootRel: "projects/acme",
        rootRelPath: "projects/acme/bundle",
        entry: "README.md",
        ownerKind: "project",
        ownerId: "acme",
        slug: SLUG,
        indexPath: INDEX_PATH,
        indexEntry: INDEX_LINE,
      }),
    ).toThrow(/directory/);
  });
});

describe("bundle completion index validation", () => {
  test("blocks completion when indexEntry points to a wrong file path", () => {
    const wrongLine = "| [[other/README.md]] | bundle | 2026-10-24 | assets/acme/bundle |";
    const plan = prepareBundlePlan({
      source,
      target: join(fh, "projects", "acme", "bundle"),
      ownerRootRel: "projects/acme",
      rootRelPath: "projects/acme/bundle",
      entry: "README.md",
      ownerKind: "project",
      ownerId: "acme",
      slug: SLUG,
      indexPath: INDEX_PATH,
      indexEntry: wrongLine,
    });
    const began = beginBundleIngest(root, plan, fh);
    expect(began.kind).toBe("created");
    if (began.kind !== "created" || !began.journal) return;
    const copied = runCreatedBundleCopy(root, began.journal, fh);
    const staged = copied.journal;
    const evidence = gbrainEvidence(staged);
    recordBundleGbrainCheckpoint(root, staged.id, evidence);
    recordBundleIndexCheckpoint(root, staged.id, {
      verifiedAt: "2026-10-24T120100",
      path: INDEX_PATH,
      contentHash: "d".repeat(64),
      line: wrongLine,
    });
    writeFileSync(
      join(fh, INDEX_PATH),
      `# Index\n\n| 文件 | 类型 | 日期 | gbrain slug |\n|---|---|---|---|\n${wrongLine}\n`,
    );
    const completed = completeBundleIngest(
      root,
      staged.id,
      fh,
      (rel) => readFileSync(join(fh, rel), "utf-8"),
      evidence,
    );
    expect(completed.kind).toBe("blocked");
    expect(existsSync(source)).toBe(true);
  });
});
