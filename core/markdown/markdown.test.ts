import { expect, test } from "bun:test";
import {
  findFrontmatterRange,
  parseMarkdown,
  serializeFrontmatter,
  stripFrontmatter,
} from "./frontmatter.ts";
import { inspectManagedBlock, replaceManagedBlock } from "./managed-block.ts";

test("parseMarkdown handles LF, CRLF, quoted scalars, inline & block lists, and 0-indent lists", () => {
  const raw = [
    "---",
    'name: "jspace-use"',
    "project: 'acme'",
    "tags: [project, 'source:session', project]",
    "triggers:",
    "- first trigger",
    '  - "second trigger"',
    "  # comment inside list",
    "",
    "  - third trigger",
    "---",
    "## Body",
    "Line 1",
  ].join("\r\n");

  const parsed = parseMarkdown(raw);
  expect(parsed.hasFrontmatter).toBe(true);
  expect(parsed.fields).toEqual({ name: "jspace-use", project: "acme" });
  expect(parsed.tags).toEqual(["project", "source:session"]);
  expect(parsed.lists.triggers).toEqual(["first trigger", "second trigger", "third trigger"]);
  expect(parsed.body).toBe("## Body\nLine 1");
});

test("parseMarkdown reads folded GBrain `>-` scalars without consuming later fields", () => {
  const parsed = parseMarkdown(`---\nbundle_manifest: >-\n  resources/handbook/.jspace/bundles/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.json\n  second line\n\nafter_field: kept\n---\nBody\n`);
  expect(parsed.fields.bundle_manifest).toBe("resources/handbook/.jspace/bundles/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.json second line");
  expect(parsed.fields.after_field).toBe("kept");
  expect(parsed.body).toBe("Body\n");
});

test("folded block scalars preserve paragraph breaks and strip the trailing newline", () => {
  const parsed = parseMarkdown(`---\nsummary: >-\n  first line\n  second line\n\n  next paragraph\n---\n`);
  expect(parsed.fields.summary).toBe("first line second line\nnext paragraph");
});

test("folded tags scalars stay fields and deeper indentation remains a line break", () => {
  const parsed = parseMarkdown(`---\ntags: >-\n  asset source:session\npath: >-\n  resources/handbook\n    .jspace/bundles/manifest.json\n---\n`);
  expect(parsed.tags).toEqual([]);
  expect(parsed.fields.tags).toBe("asset source:session");
  expect(parsed.fields.path).toBe("resources/handbook\n  .jspace/bundles/manifest.json");
});

test("parseMarkdown returns hasFrontmatter=false when fences are missing or unclosed", () => {
  expect(parseMarkdown("# Plain\nBody").hasFrontmatter).toBe(false);
  const unclosed = parseMarkdown("---\nname: x\nbody");
  expect(unclosed.hasFrontmatter).toBe(false);
  expect(unclosed.body).toBe("---\nname: x\nbody");
});

test("findFrontmatterRange and stripFrontmatter preserve CRLF offsets and body", () => {
  const crlf = "---\r\nproject: acme\r\n---\r\nHello\r\n";
  const range = findFrontmatterRange(crlf);
  expect(range).not.toBeNull();
  expect(crlf.slice(range!.openLen, range!.closeLineStart)).toBe("project: acme\r\n");
  expect(stripFrontmatter(crlf)).toBe("Hello\r\n");
  expect(stripFrontmatter("no fence")).toBe("no fence");
});

test("serializeFrontmatter round-trips scalars and lists through parseMarkdown", () => {
  const serialized = serializeFrontmatter(
    { project: "acme", source: "claude", note: "a: b # c" },
    { tags: ["project", "source:session"] },
  );
  const parsed = parseMarkdown(`${serialized}Body line`);
  expect(parsed.hasFrontmatter).toBe(true);
  expect(parsed.fields).toEqual({ project: "acme", source: "claude", note: "a: b # c" });
  expect(parsed.tags).toEqual(["project", "source:session"]);
  expect(parsed.body).toBe("Body line");
});

test("managed-block helpers insert, replace, ignore fenced examples, and reject malformed markers", () => {
  const S = "<!-- A:START -->";
  const E = "<!-- A:END -->";
  const block = `${S}\nv2\n${E}`;

  const withFm = "\uFEFF---\ntitle: demo\n---\nUser prose\n";
  expect(replaceManagedBlock(withFm, S, E, block)).toBe(
    `\uFEFF---\ntitle: demo\n---\n${block}\n\nUser prose\n`,
  );

  expect(replaceManagedBlock("User prose\n", S, E, block, { insertAt: "top", blankLineAfterInsert: false })).toBe(
    `${block}\nUser prose\n`,
  );

  const fencedAndLive = [
    "```md",
    S,
    "example only",
    E,
    "```",
    S,
    "v1",
    E,
    "keep",
  ].join("\n");
  expect(inspectManagedBlock(fencedAndLive, S, E)).toEqual({
    kind: "ok",
    block: `${S}\nv1\n${E}`,
  });
  expect(replaceManagedBlock(fencedAndLive, S, E, block)).toBe(
    ["```md", S, "example only", E, "```", S, "v2", E, "keep"].join("\n"),
  );

  expect(inspectManagedBlock(`${S}\nonly start`, S, E).kind).toBe("malformed");
  expect(inspectManagedBlock(`${E}\n${S}`, S, E).kind).toBe("malformed");
  expect(() => replaceManagedBlock(`${S}\n${S}\n${E}`, S, E, block)).toThrow(/malformed/);
});
