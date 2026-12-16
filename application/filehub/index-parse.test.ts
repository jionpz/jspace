import { describe, expect, test } from "bun:test";
import {
  ASSET_HISTORY_END,
  ASSET_HISTORY_START,
  ASSET_NAV_END,
  ASSET_NAV_START,
  ASSET_REFERENCES_END,
  ASSET_REFERENCES_START,
  ensureCurrentIndexRow,
  ensureReferenceIndexRow,
  ensureSupportPathInIndex,
  isCurrentOwnershipLine,
  isSupportPath,
  moveCurrentRowToHistory,
  ownerRootFromIndexPath,
  ownershipRowMatchIssue,
  parseCurrentOwnershipLine,
  parseOwnerIndex,
  replaceCurrentIndexRow,
  resolveOwnerIndexPath,
  rewriteReferenceTarget,
} from "./index-parse.ts";

const CURRENT = "| [[report.md]] | document | 2026-10-18 | assets/acme/report |";

function withHistory(lines: string): string {
  return `# Acme\n${ASSET_HISTORY_START}\n${lines}\n${ASSET_HISTORY_END}\n`;
}

function withReferences(lines: string): string {
  return `# Acme\n${ASSET_REFERENCES_START}\n${lines}\n${ASSET_REFERENCES_END}\n`;
}

describe("current ownership rows", () => {
  test("parses a four-column row", () => {
    const parsed = parseOwnerIndex(`# Acme\n${CURRENT}\n`);
    expect(parsed.current).toEqual([
      { path: "report.md", type: "document", date: "2026-10-18", slug: "assets/acme/report", line: 2 },
    ]);
    expect(parsed.issues).toEqual([]);
  });

  test("skips rows inside fences, block quotes and HTML comments", () => {
    const raw = [
      "# Acme",
      "```md",
      "| fenced.md | document | 2026-10-18 | assets/acme/fenced |",
      "```",
      "> | quoted.md | document | 2026-10-18 | assets/acme/quoted |",
      "<!--",
      "| commented.md | document | 2026-10-18 | assets/acme/commented |",
      "-->",
      "~~~",
      "| tilde.md | document | 2026-10-18 | assets/acme/tilde |",
      "~~~",
      CURRENT,
    ].join("\n");
    const parsed = parseOwnerIndex(raw);
    expect(parsed.current.map((row) => row.slug)).toEqual(["assets/acme/report"]);
  });

  test("a same-line HTML comment is skipped whole", () => {
    const parsed = parseOwnerIndex(
      `# Acme\n<!-- | commented.md | document | 2026-10-18 | assets/acme/commented | -->\n`,
    );
    expect(parsed.current).toEqual([]);
    expect(parsed.unmarkedLinks).toBe(0);
  });

  test("a three-column row is not a current ownership row", () => {
    const parsed = parseOwnerIndex("# Acme\n| 2026-10-18 | doc.txt | assets/acme/doc |\n");
    expect(parsed.current).toEqual([]);
  });
});

describe("history rows", () => {
  test("requires one local link and a backticked strict slug", () => {
    const parsed = parseOwnerIndex(
      withHistory("- [old.md](old.md) — `assets/acme/old`\n- [no-slug.md](no-slug.md)\nplain text"),
    );
    expect(parsed.history).toEqual([
      { path: "old.md", slug: "assets/acme/old", label: "old.md", line: 3 },
    ]);
    expect(parsed.issues.map((issue) => issue.code)).toEqual([
      "history_unregistered",
      "history_entry_invalid",
    ]);
  });

  test("a slug-shaped number of segments is required", () => {
    const parsed = parseOwnerIndex(withHistory("- [deep.md](deep.md) — `assets/acme/deep/v2`\n"));
    expect(parsed.history).toEqual([]);
    expect(parsed.issues[0]?.code).toBe("history_unregistered");
  });

  test("history never enters current ownership", () => {
    const parsed = parseOwnerIndex(withHistory(`- [report.md](report.md) — \`assets/acme/report\``));
    expect(parsed.current).toEqual([]);
    expect(parsed.history).toHaveLength(1);
  });
});

describe("reference rows", () => {
  test("keeps ownership out and parses local, anchor and external targets", () => {
    const parsed = parseOwnerIndex(
      withReferences(
        [
          "- [bundle](../other/doc.pdf)",
          "- [section](#overview)",
          "- [site](https://example.com/doc) `assets/acme/site`",
        ].join("\n"),
      ),
    );
    expect(parsed.references).toEqual([
      { target: "../other/doc.pdf", kind: "relative", line: 3 },
      { target: "#overview", kind: "anchor", line: 4 },
      {
        target: "https://example.com/doc",
        kind: "external",
        slug: "assets/acme/site",
        line: 5,
      },
    ]);
    expect(parsed.current).toEqual([]);
    expect(parsed.issues).toEqual([]);
  });

  test("parses sha256 and bundle digests only with a slug", () => {
    const hex = "a".repeat(64);
    const parsed = parseOwnerIndex(
      withReferences(
        [
          `- [locked](../other/doc.pdf) \`assets/acme/doc\` \`sha256:${hex}\``,
          `- [bundle](../other/kit.zip) \`assets/acme/kit\` \`bundle-sha256:${hex}\``,
          `- [unlocked](../other/other.pdf) \`sha256:${hex}\``,
        ].join("\n"),
      ),
    );
    expect(parsed.references[0]?.digest).toEqual({ algorithm: "sha256", value: hex });
    expect(parsed.references[1]?.digest).toEqual({ algorithm: "bundle-sha256", value: hex });
    expect(parsed.references[2]?.digest).toBeUndefined();
    expect(parsed.issues.map((issue) => issue.code)).toEqual(["reference_digest_without_slug"]);
  });

  test("rejects a malformed digest value", () => {
    const parsed = parseOwnerIndex(
      withReferences("- [doc](../doc.pdf) `assets/acme/doc` `sha256:ABC`\n"),
    );
    expect(parsed.references[0]?.digest).toBeUndefined();
    expect(parsed.issues[0]?.code).toBe("reference_digest_invalid");
  });

  test("a malformed bullet is an issue, not a reference", () => {
    const parsed = parseOwnerIndex(withReferences("not a link\n"));
    expect(parsed.references).toEqual([]);
    expect(parsed.issues[0]?.code).toBe("reference_entry_invalid");
  });
});

describe("markers", () => {
  test("accepts one closed pair per section", () => {
    const parsed = parseOwnerIndex(`${withHistory("- [a.md](a.md) — \`assets/acme/a\`")}${withReferences("- [b](../b)")}`);
    expect(parsed.issues).toEqual([]);
  });

  test("reports duplicate, nested and reverse markers", () => {
    expect(parseOwnerIndex(`${withHistory("")}${ASSET_HISTORY_START}\n${ASSET_HISTORY_END}\n`).issues.map((i) => i.code)).toContain(
      "marker_duplicate",
    );
    expect(
      parseOwnerIndex(`${ASSET_HISTORY_START}\n${ASSET_REFERENCES_START}\n`).issues.map((i) => i.code),
    ).toContain("marker_nested");
    expect(parseOwnerIndex(`${ASSET_HISTORY_END}\n`).issues.map((i) => i.code)).toContain("marker_reverse");
  });

  test("reports mismatched and unclosed markers", () => {
    expect(
      parseOwnerIndex(`${ASSET_HISTORY_START}\n${ASSET_REFERENCES_END}\n`).issues.map((i) => i.code),
    ).toContain("marker_mismatched");
    expect(parseOwnerIndex(`${ASSET_REFERENCES_START}\n- [x](../x)\n`).issues.map((i) => i.code)).toContain(
      "marker_unclosed",
    );
  });

  test("marker lines inside a fence are examples, not structure", () => {
    const parsed = parseOwnerIndex(`\`\`\`md\n${ASSET_HISTORY_START}\n\`\`\`\n- [plain.md](plain.md)\n`);
    expect(parsed.issues).toEqual([]);
    expect(parsed.history).toEqual([]);
    expect(parsed.unmarkedLinks).toBe(1);
  });
});

describe("unmarked links", () => {
  test("stay readable but are counted as unverified navigation", () => {
    const parsed = parseOwnerIndex("# Acme\n- [report.md](report.md)\n- [plain](plain)\n");
    expect(parsed.unmarkedLinks).toBe(2);
    expect(parsed.references).toEqual([]);
  });
});

describe("isCurrentOwnershipLine", () => {
  test("accepts the exact current row and rejects identical text elsewhere", () => {
    const content = [
      "# Acme",
      "```md",
      CURRENT,
      "```",
      ASSET_HISTORY_START,
      `- [report.md](report.md) — \`assets/acme/report\``,
      ASSET_HISTORY_END,
      CURRENT,
    ].join("\n");
    expect(isCurrentOwnershipLine(content, CURRENT)).toBe(true);
  });

  test("a line that only appears in a fence is not ownership", () => {
    const content = `# Acme\n\`\`\`md\n${CURRENT}\n\`\`\`\n`;
    expect(isCurrentOwnershipLine(content, CURRENT)).toBe(false);
  });

  test("an identical line with an unsupported slug is not ownership", () => {
    const line = "| report.md | document | 2026-10-18 | assets/acme/report/v2 |";
    expect(isCurrentOwnershipLine(`# Acme\n${line}\n`, line)).toBe(false);
  });

  test("validates expected owner path and slug when supplied", () => {
    const expected = {
      ownerRoot: "projects/acme",
      relPath: "projects/acme/2026-10-18-report.md",
      slug: "assets/acme/report",
    };
    const relOwnerLine = "| [[2026-10-18-report.md]] | document | 2026-10-18 | assets/acme/report |";
    const dotRelLine = "| ./2026-10-18-report.md | document | 2026-10-18 | assets/acme/report |";
    const fullPathLine = "| projects/acme/2026-10-18-report.md | document | 2026-10-18 | assets/acme/report |";
    const wrongPathLine = "| older.txt | document | 2026-10-18 | assets/acme/report |";
    const traversalLine = "| ../other/2026-10-18-report.md | document | 2026-10-18 | assets/acme/report |";
    const wrongSlugLine = "| [[2026-10-18-report.md]] | document | 2026-10-18 | assets/acme/other |";

    expect(isCurrentOwnershipLine(`# Acme\n${relOwnerLine}\n`, relOwnerLine, expected)).toBe(true);
    expect(isCurrentOwnershipLine(`# Acme\n${dotRelLine}\n`, dotRelLine, expected)).toBe(true);
    expect(isCurrentOwnershipLine(`# Acme\n${fullPathLine}\n`, fullPathLine, expected)).toBe(true);
    expect(isCurrentOwnershipLine(`# Acme\n${wrongPathLine}\n`, wrongPathLine, expected)).toBe(false);
    expect(isCurrentOwnershipLine(`# Acme\n${traversalLine}\n`, traversalLine, expected)).toBe(false);
    expect(isCurrentOwnershipLine(`# Acme\n${wrongSlugLine}\n`, wrongSlugLine, expected)).toBe(false);

    expect(ownerRootFromIndexPath("projects/acme/index.md")).toBe("projects/acme");
    expect(resolveOwnerIndexPath("projects/acme", "bundle/README.md")).toBe("projects/acme/bundle/README.md");
    expect(resolveOwnerIndexPath("projects/acme", "resources/guide.md")).toBe("projects/acme/resources/guide.md");
    expect(resolveOwnerIndexPath("areas/research", "resources/guide.md")).toBe("areas/research/resources/guide.md");
    expect(resolveOwnerIndexPath("resources/manuals", "resources/manuals/guide.md")).toBe("resources/manuals/guide.md");
    const parsedBundle = parseCurrentOwnershipLine("| [[bundle/README.md]] | bundle | 2026-10-24 | assets/acme/bundle |");
    expect(parsedBundle).not.toBeNull();
    expect(
      ownershipRowMatchIssue(parsedBundle!, {
        ownerRoot: "projects/acme",
        relPath: "projects/acme/bundle/README.md",
        slug: "assets/acme/bundle",
      }),
    ).toBeNull();
  });
});

describe("ensureCurrentIndexRow", () => {
  const expected = {
    ownerRoot: "projects/acme",
    relPath: "projects/acme/2026-10-18-report.md",
    slug: "assets/acme/report",
  };
  const rowLine = "| projects/acme/2026-10-18-report.md | document | 2026-10-18 | assets/acme/report |";

  test("appends after the last existing current row and is idempotent", () => {
    const existing = [
      "# Acme",
      "",
      "| Path | Type | Date | Asset Slug |",
      "| --- | --- | --- | --- |",
      "| projects/acme/2026-10-01-kickoff.pdf | document | 2026-10-01 | assets/acme/kickoff |",
      "",
      ASSET_HISTORY_START,
      `- [old.pdf](old.pdf) — \`assets/acme/old\``,
      ASSET_HISTORY_END,
      "",
    ].join("\n");

    const added = ensureCurrentIndexRow(existing, rowLine, expected);
    expect(added.changed).toBe(true);
    expect(isCurrentOwnershipLine(added.content, rowLine, expected)).toBe(true);
    const parsed = parseOwnerIndex(added.content);
    expect(parsed.current.map((r) => r.slug)).toEqual(["assets/acme/kickoff", "assets/acme/report"]);
    expect(parsed.history).toHaveLength(1);

    const repeat = ensureCurrentIndexRow(added.content, rowLine, expected);
    expect(repeat.changed).toBe(false);
    expect(repeat.content).toBe(added.content);
  });

  test("inserts after an empty 4-column table separator and ignores fenced example tables", () => {
    const doc = [
      "# Acme",
      "",
      "```md",
      "| Path | Type | Date | Asset Slug |",
      "| --- | --- | --- | --- |",
      "```",
      "",
      "| Path | Type | Date | Asset Slug |",
      "| :--- | :--- | :--- | :--- |",
      "",
    ].join("\n");

    const updated = ensureCurrentIndexRow(doc, rowLine, expected);
    expect(updated.changed).toBe(true);
    expect(isCurrentOwnershipLine(updated.content, rowLine, expected)).toBe(true);
    expect(updated.content.indexOf(rowLine)).toBeGreaterThan(updated.content.indexOf("| :--- |"));
  });

  test("creates a new table before history/references markers or at EOF, preserving CRLF", () => {
    const bare = "# Index\r\n";
    const bareRes = ensureCurrentIndexRow(bare, rowLine, expected);
    expect(bareRes.changed).toBe(true);
    expect(bareRes.content).toContain("\r\n");
    expect(isCurrentOwnershipLine(bareRes.content, rowLine, expected)).toBe(true);

    const withMarkers = [
      "# Acme",
      ASSET_REFERENCES_START,
      `- [other.pdf](../other/other.pdf) — \`assets/other/doc\``,
      ASSET_REFERENCES_END,
      "",
    ].join("\n");
    const markerRes = ensureCurrentIndexRow(withMarkers, rowLine, expected);
    expect(markerRes.changed).toBe(true);
    expect(markerRes.content.indexOf(rowLine)).toBeLessThan(markerRes.content.indexOf(ASSET_REFERENCES_START));
    expect(isCurrentOwnershipLine(markerRes.content, rowLine, expected)).toBe(true);
  });

  test("rejects conflicting current rows, history collisions, and structural issues", () => {
    const conflictingSlug = [
      "| Path | Type | Date | Asset Slug |",
      "| --- | --- | --- | --- |",
      "| projects/acme/other.md | document | 2026-10-01 | assets/acme/report |",
    ].join("\n");
    expect(() => ensureCurrentIndexRow(conflictingSlug, rowLine, expected)).toThrow(/conflicting current ownership/);

    const historyCollision = [
      "# Acme",
      ASSET_HISTORY_START,
      `- [2026-10-18-report.md](2026-10-18-report.md) — \`assets/acme/report\``,
      ASSET_HISTORY_END,
    ].join("\n");
    expect(() => ensureCurrentIndexRow(historyCollision, rowLine, expected)).toThrow(/history block/);

    const damaged = `# Acme\n${ASSET_HISTORY_START}\n`;
    expect(() => ensureCurrentIndexRow(damaged, rowLine, expected)).toThrow(/structural issue/);
  });
});

describe("ensureReferenceIndexRow", () => {
  const hex = "b".repeat(64);
  const expected = {
    target: "../../resources/handbooks/guide.pdf",
    slug: "assets/handbooks/guide",
    digest: { algorithm: "sha256" as const, value: hex },
  };
  const refLine = `- [guide.pdf](${expected.target}) \`${expected.slug}\` \`sha256:${hex}\``;

  test("appends references section when absent and inserts idempotently when present", () => {
    const initial = "# Beta\n\n| 文件 | 类型 | 日期 | gbrain slug |\n| --- | --- | --- | --- |\n";
    const first = ensureReferenceIndexRow(initial, refLine, expected);
    expect(first.changed).toBe(true);
    const parsed = parseOwnerIndex(first.content);
    expect(parsed.issues).toEqual([]);
    expect(parsed.references).toHaveLength(1);
    expect(parsed.references[0]?.slug).toBe(expected.slug);

    const repeat = ensureReferenceIndexRow(first.content, refLine, expected);
    expect(repeat.changed).toBe(false);
    expect(repeat.content).toBe(first.content);
  });

  test("preserves CRLF and rejects mismatched digest or structural corruption", () => {
    const crlf = `# Beta\r\n${ASSET_REFERENCES_START}\r\n${ASSET_REFERENCES_END}\r\n`;
    const added = ensureReferenceIndexRow(crlf, refLine, expected);
    expect(added.changed).toBe(true);
    expect(added.content).toContain("\r\n");

    expect(() =>
      ensureReferenceIndexRow(crlf, `- [guide.pdf](${expected.target}) \`${expected.slug}\` \`sha256:${"c".repeat(64)}\``, expected),
    ).toThrow(/does not match/);
    expect(() => ensureReferenceIndexRow(`# Beta\n${ASSET_REFERENCES_START}\n`, refLine, expected)).toThrow(/structural issue/);
  });
});

describe("relocation index helpers", () => {
  test("replaceCurrentIndexRow updates path while preserving slug and idempotency", () => {
    const initial = "# Research\n| 调研/notes.md | document | 2026-12-14 | `assets/research/notes` |\n";
    const newRow = "| 研究/notes.md | document | 2026-12-14 | `assets/research/notes` |";
    const expected = { ownerRoot: "areas/research", relPath: "areas/research/研究/notes.md", slug: "assets/research/notes" };
    const updated = replaceCurrentIndexRow(initial, "assets/research/notes", newRow, expected);
    expect(updated.changed).toBe(true);
    expect(isCurrentOwnershipLine(updated.content, newRow, expected)).toBe(true);
    expect(replaceCurrentIndexRow(updated.content, "assets/research/notes", newRow, expected).changed).toBe(false);
  });

  test("moveCurrentRowToHistory and rewriteReferenceTarget keep index valid and idempotent", () => {
    const initial = [
      "# Alpha",
      "| old.pdf | document | 2026-12-14 | `assets/alpha/old` |",
      ASSET_REFERENCES_START,
      `- [guide.pdf](../../areas/research/调研/guide.pdf) \`assets/research/guide\` \`sha256:${"a".repeat(64)}\``,
      ASSET_REFERENCES_END,
      "",
    ].join("\n");
    const moved = moveCurrentRowToHistory(initial, "assets/alpha/old", "- [old.pdf](old.pdf) — `assets/alpha/old`");
    expect(moved.changed).toBe(true);
    expect(parseOwnerIndex(moved.content).current).toHaveLength(0);
    expect(parseOwnerIndex(moved.content).history).toHaveLength(1);
    expect(moveCurrentRowToHistory(moved.content, "assets/alpha/old", "- [old.pdf](old.pdf) — `assets/alpha/old`").changed).toBe(false);

    const rewritten = rewriteReferenceTarget(
      moved.content,
      { oldTarget: "../../areas/research/调研/guide.pdf", oldSlug: "assets/research/guide" },
      { newTarget: "../../areas/research/研究/guide.pdf", newSlug: "assets/research/guide" },
    );
    expect(rewritten.changed).toBe(true);
    expect(parseOwnerIndex(rewritten.content).references[0]?.target).toBe("../../areas/research/研究/guide.pdf");
    expect(
      rewriteReferenceTarget(
        rewritten.content,
        { oldTarget: "../../areas/research/调研/guide.pdf", oldSlug: "assets/research/guide" },
        { newTarget: "../../areas/research/研究/guide.pdf", newSlug: "assets/research/guide" },
      ).changed,
    ).toBe(false);
  });
});

describe("ASSET-NAV derived block coexistence", () => {
  test("ignores links inside ASSET-NAV without inflating unmarkedLinks or corrupting 4-col rows", () => {
    const content = [
      "# Alpha",
      "",
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "| quotes/2026-10-01-quote.pdf | document | 2026-10-01 | `assets/alpha/quote` |",
      "",
      ASSET_NAV_START,
      "> derived owner navigation",
      "### 报价与商务",
      "- [客户首轮报价单](quotes/2026-10-01-quote.pdf) — 正式硬件报价",
      ASSET_NAV_END,
      "",
    ].join("\n");

    const parsed = parseOwnerIndex(content);
    expect(parsed.issues).toEqual([]);
    expect(parsed.unmarkedLinks).toBe(0);
    expect(parsed.current).toHaveLength(1);
    expect(parsed.current[0]?.slug).toBe("assets/alpha/quote");
    expect(parsed.history).toHaveLength(0);
    expect(parsed.references).toHaveLength(0);
  });

  test("inserts new 4-col ownership row above ASSET-NAV and reports malformed ASSET-NAV markers", () => {
    const navOnly = [
      "# Alpha",
      "",
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "",
      ASSET_NAV_START,
      "- [old](old.pdf)",
      ASSET_NAV_END,
      "",
    ].join("\n");
    const row = "| quotes/2026-10-01-quote.pdf | document | 2026-10-01 | `assets/alpha/quote` |";
    const expected = { ownerRoot: "projects/alpha", relPath: "projects/alpha/quotes/2026-10-01-quote.pdf", slug: "assets/alpha/quote" };
    const updated = ensureCurrentIndexRow(navOnly, row, expected);
    expect(updated.changed).toBe(true);
    expect(updated.content.indexOf(row)).toBeLessThan(updated.content.indexOf(ASSET_NAV_START));
    expect(parseOwnerIndex(updated.content).issues).toEqual([]);

    const unclosed = `# Alpha\n${ASSET_NAV_START}\n- [x](x.pdf)\n`;
    expect(parseOwnerIndex(unclosed).issues.map((i) => i.code)).toContain("marker_unclosed");
  });
});

describe("support_paths frontmatter helpers", () => {
  test("parses supportPaths, checks membership, and updates frontmatter idempotently preserving nav/body", () => {
    const initial = [
      "# Alpha",
      "",
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "| quote.pdf | document | 2026-10-01 | `assets/alpha/quote` |",
      "",
      ASSET_NAV_START,
      "- [Quote](quote.pdf)",
      ASSET_NAV_END,
      "",
    ].join("\n");

    const first = ensureSupportPathInIndex(initial, "scripts/build.sh");
    expect(first.changed).toBe(true);
    const second = ensureSupportPathInIndex(first.content, "scripts");
    expect(second.changed).toBe(true);
    const repeat = ensureSupportPathInIndex(second.content, "scripts");
    expect(repeat.changed).toBe(false);

    const parsed = parseOwnerIndex(second.content);
    expect(parsed.issues).toEqual([]);
    expect(parsed.supportPaths).toEqual(["scripts", "scripts/build.sh"]);
    expect(parsed.current).toHaveLength(1);
    expect(second.content).toContain(ASSET_NAV_START);

    expect(isSupportPath("projects/alpha", "projects/alpha/scripts/helper/run.ts", parsed.supportPaths)).toBe(true);
    expect(isSupportPath("projects/alpha", "projects/alpha/quotes/q.pdf", parsed.supportPaths)).toBe(false);

    const invalidParsed = parseOwnerIndex("---\nsupport_paths: [../escape]\n---\n# Alpha\n");
    expect(invalidParsed.issues.map((i) => i.code)).toContain("support_path_invalid");
  });
});
