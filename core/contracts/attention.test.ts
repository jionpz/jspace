import { expect, test } from "bun:test";
import { parseAttentionDocument, projectAttention, type AttentionItem, type AttentionSource } from "./attention.ts";

const now = new Date("2026-12-14T08:00:00Z");
const later = "2026-12-14T16:00:00.001+08:00";
const ask: AttentionItem = {
  id: "cutover", title: "Switch?", owner: "api", status: "needs_user",
  impact: "Release blocked", recommendation: "Yes", decideBy: now.toISOString(),
};
const wait: AttentionItem = { id: "sync", title: "Check sync", owner: "app", status: "waiting", reviewAt: later };
const fence = (json: string) => "```jspace-attention\n" + json + "\n```";
const block = (...items: unknown[]) => fence(JSON.stringify({ schema_version: 1, items }));
const source = (projectId: string, ...items: AttentionItem[]): AttentionSource => ({
  projectId, sourcePath: projectId + "/tasks.md", document: { schema_version: 1, items },
});

test("an explicit empty block is valid; ordinary Markdown, examples and comments are not declarations", () => {
  const examples = ["---", block(ask), "---", "# notes", "````md", block(ask), "````", "~~~", block(wait), "~~~", "<!--", block(ask), "-->"].join("\n");
  expect(parseAttentionDocument(examples).ok).toBe(false);
  const markdown = ("\ufeff" + examples + "\n" + block() + "\nMore text").replaceAll("\n", "\r\n");
  expect(parseAttentionDocument(markdown)).toEqual({ ok: true, value: { schema_version: 1, items: [] } });
});

test("reject incomplete, repeated, non-JSON and ambiguous declarations instead of reporting all clear", () => {
  for (const md of [
    block().slice(0, -3), block() + "\n" + block(), block().replace("attention", "attention example"),
    fence('{"schema_version":1,"items":[],}'), fence('{"schema_version":1,"items":[1],"it\\u0065ms":[]}'),
    fence(JSON.stringify({ schema_version: 1, items: [ask] }).replace('"status":', '"status":"done","status":')),
    fence('{"schema_version":2,"items":[]}'), fence('{"schema_version":1,"items":[],"extra":true}'),
    fence('{"schema_version":1,"items":{}}'), fence("[]"), block(null), block(ask, ask),
  ]) expect(parseAttentionDocument(md).ok).toBe(false);
});

test("bounded input, strict item schema and status-specific fields", () => {
  expect(parseAttentionDocument("测".repeat(90_000) + "\n" + block()).ok).toBe(false);
  expect(parseAttentionDocument(fence(" ".repeat(65_536) + '{"schema_version":1,"items":[]}')).ok).toBe(false);
  const items = Array.from({ length: 100 }, (_, i) => ({ ...wait, id: "w-" + i }));
  expect(parseAttentionDocument(block(...items)).ok).toBe(true);
  expect(parseAttentionDocument(block(...items, ask)).ok).toBe(false);
  for (const patch of [
    { id: "Needs_User" }, { id: "a".repeat(65) }, { owner: "" }, { owner: "x".repeat(81) }, { title: "x".repeat(181) },
    { evidence: "x".repeat(513) }, { status: "blocked" }, { impact: "  " }, { recommendation: undefined },
    { recommendation: null }, { unknown: "x" }, { status: "waiting" }, { status: "in_progress", reviewAt: false },
  ]) expect(parseAttentionDocument(block(wait, { ...ask, ...patch })).ok).toBe(false);
});

test("evidence is inert single-line text; no diagnostic echoes attacker-controlled keys or values", () => {
  const item = { ...ask, evidence: '本地 👋 { "items": [] } \\" : ``` $(example) https://example.invalid' };
  expect(parseAttentionDocument(block(item))).toEqual({ ok: true, value: { schema_version: 1, items: [item] } });
  for (const char of ["\u001b[31m", "\u009b", "\n", "\r", "\t", "\u2028", "\u202e", "\u2066", "\ud800"]) {
    expect(parseAttentionDocument(block({ ...ask, title: "text" + char })).ok).toBe(false);
  }
  for (const md of [fence("SECRET"), fence('{"schema_version":"SECRET","items":[]}'), block({ ...ask, SECRET: 1 })]) {
    const result = parseAttentionDocument(md);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  }
});

test("timestamps require an unambiguous instant and a real calendar date", () => {
  for (const reviewAt of ["2026-02-29T08:00Z", "2026-02-30T08:00:01+08:00", "2026-12-14", "2026-12-14T08:00:00",
    "2026-12-14T24:00:00Z", "2026-12-14T08:00:00+24:00", "yesterday"]) {
    expect(parseAttentionDocument(block({ ...wait, reviewAt })).ok).toBe(false);
  }
  expect(parseAttentionDocument(block({ ...wait, reviewAt: "2028-02-29T08:00-03:30" })).ok).toBe(true);
});

test("twenty normal tasks stay quiet; the exact review boundary reopens followups, not user decisions", () => {
  const sources = Array.from({ length: 20 }, (_, i) => source("p" + i, { ...wait, id: "w-" + i, status: i % 2 ? "waiting" : "in_progress" }));
  expect(projectAttention(sources, now)).toEqual({ decisions: [], followups: [], conflicts: [] });
  expect(projectAttention(sources, new Date(later)).followups).toHaveLength(20);
  const result = projectAttention([...sources, source("earlier", { ...wait, id: "w-1", reviewAt: now.toISOString() })], now);
  expect(result.decisions).toEqual([]);
  expect(result.followups.map(g => [g.id, g.projectIds])).toEqual([["w-1", ["earlier", "p1"]]]);
});

test("one cross-project ask keeps all owners and evidence, independent of source order or equivalent offsets", () => {
  const sources = [
    source("web", { ...ask, owner: "ui", evidence: "note", decideBy: "2026-12-14T16:00+08:00" }),
    source("api", ask), source("app", { ...ask, owner: "mobile", evidence: "#42" }), source("api", ask),
  ];
  const result = projectAttention(sources, now);
  expect(projectAttention([...sources].reverse(), now)).toEqual(result);
  expect(result.decisions).toHaveLength(1);
  expect(result.decisions[0].projectIds).toEqual(["api", "app", "web"]);
  expect(result.decisions[0].locations.map(l => [l.sourcePath, l.owner, l.evidence])).toEqual([
    ["api/tasks.md", "api", undefined], ["app/tasks.md", "mobile", "#42"], ["web/tasks.md", "ui", "note"],
  ]);
  expect(result.conflicts).toEqual([]);
});

test("no title-based deduplication, invented deadlines or implicit truncation", () => {
  const result = projectAttention([source("api", { ...ask, id: "u", decideBy: undefined },
    { ...ask, id: "b" }, { ...ask, id: "c", decideBy: later }, { ...ask, id: "z", owner: "a" }, { ...ask, id: "a" })], now);
  expect(result.decisions.map(g => g.id)).toEqual(["z", "a", "b", "c", "u"]);
  expect(result.decisions.at(-1)?.decideBy).toBeUndefined();
});

test("inconsistent declarations stay visible as a single conflict, including done vs pending", () => {
  for (const patch of [
    { status: "done" as const }, { recommendation: "No" }, { title: "Wait?" }, { impact: "Minor" },
    { decideBy: undefined }, { decideBy: later }, { ...wait, id: ask.id },
  ]) {
    const sources = [source("c", ask), source("b", { ...ask, ...patch }), source("a", ask)];
    const result = projectAttention(sources, now);
    expect(projectAttention([...sources].reverse(), now)).toEqual(result);
    expect(result.decisions).toEqual([]);
    expect(result.followups).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].projectIds).toEqual(["a", "b", "c"]);
    expect(result.conflicts[0].variants).toHaveLength(2);
    expect(result.conflicts[0].variants.some(g => g.status === "needs_user")).toBe(true);
  }
  expect(projectAttention([source("a", { ...ask, status: "done" })], now)).toEqual({ decisions: [], followups: [], conflicts: [] });
});
