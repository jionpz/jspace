import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ATTENTION_DOCUMENT_BYTES } from "../../core/contracts/attention.ts";
import { HUB_FILE, LOCAL_FILE } from "../../core/contracts/files.ts";
import type { HubV1, Project, Resource } from "../../core/contracts/hub.ts";
import { readAttentionSources } from "./attention-sources.ts";
import { writeJsonAtomic } from "./workbench-state.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "jspace-attention-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function project(id: string, status: Project["status"] = "active"): Project {
  return { id, domain: "engineering", asset_rel_path: `projects/${id}`, status };
}

function attention(id: string): Resource {
  return {
    id: `attention-${id}`, type: "attention", domain: "engineering",
    entrypoints: [{ id: "path", kind: "path", primary: true, binding: `attention-${id}-path` }],
  };
}

function registry(resources = [attention("alpha")], projects = [project("alpha")]): void {
  writeJsonAtomic(join(root, HUB_FILE), {
    schema_version: 1, resources, projects,
    domains: [{ id: "engineering", path: "workspace/engineering" }, { id: "ops", path: "workspace/ops" }],
  } satisfies HubV1);
}

function bind(path: string): void {
  writeJsonAtomic(join(root, LOCAL_FILE), { schema_version: 1, installation_id: "test", bindings: { "attention-alpha-path": path } });
}

test("one row per active project; no guessing from a nearby file, another project or a different resource", () => {
  const sourcePath = join(root, "项目 task.MD"), markdown = "# 现有任务\r\n";
  writeFileSync(sourcePath, markdown);
  writeFileSync(join(root, "beta.md"), "do not discover");
  registry(
    [attention("gone"), attention("orphan"), attention("alpha"), { ...attention("alpha"), id: "beta", type: "project" }],
    [project("beta"), project("gone", "archived"), project("alpha")],
  );
  bind(sourcePath);
  const paths = [join(root, HUB_FILE), join(root, LOCAL_FILE), sourcePath];
  const snapshot = () => paths.map((path) => readFileSync(path, "utf8"));
  const before = snapshot();
  const result = readAttentionSources(root);
  expect(result.registryIssue).toBeUndefined();
  expect(result.rows).toEqual([
    { projectId: "alpha", state: "ready", sourcePath, markdown },
    { projectId: "beta", state: "unconfigured", reason: expect.any(String) },
  ]);
  expect(snapshot()).toEqual(before);
});

test("missing or damaged registry is not an empty project list; parser errors never echo file text", () => {
  expect(readAttentionSources(root).registryIssue).toContain("hub.json");
  registry([], []);
  expect(readAttentionSources(root)).toEqual({ rows: [] });
  writeFileSync(join(root, HUB_FILE), "private content");
  expect(readAttentionSources(root).registryIssue).toContain("invalid");
  expect(JSON.stringify(readAttentionSources(root))).not.toContain("private");
  registry([attention("alpha"), attention("alpha")]);
  expect(readAttentionSources(root).registryIssue).toContain("invalid");
});

test("an absent local binding is distinct from a broken registry and a missing file", () => {
  registry();
  expect(readAttentionSources(root).rows[0].state).toBe("unbound");
  writeJsonAtomic(join(root, LOCAL_FILE), { schema_version: 1, installation_id: "test", bindings: {} });
  expect(readAttentionSources(root).rows[0].state).toBe("unbound");
  bind("relative.md");
  expect(readAttentionSources(root).registryIssue).toContain("local.json");
  expect(readAttentionSources(root).rows[0].state).toBe("invalid");
  bind(join(root, "private.missing.md"));
  expect(readAttentionSources(root).rows[0].state).toBe("unavailable");
  expect(JSON.stringify(readAttentionSources(root))).not.toContain("private");
});

test("wrong type, wrong domain, URL or multiple entrypoints cannot authorize reading the file", () => {
  const source = join(root, "task.md"), resource = attention("alpha");
  writeFileSync(source, "private content");
  bind(source);
  const url = { id: "link", kind: "url", value: "https://example.invalid/private" } as const;
  for (const override of [
    { type: "project" }, { domain: "ops" }, { entrypoints: [url] }, { entrypoints: [...resource.entrypoints, url] },
    { entrypoints: [...resource.entrypoints, { id: "second", kind: "path", binding: "other" } as const] },
  ]) {
    registry([{ ...resource, ...override }]);
    expect(readAttentionSources(root).rows[0].state).toBe("invalid");
    expect(JSON.stringify(readAttentionSources(root))).not.toContain("private");
  }
});

test("foreign, network, control-character, directory and non-Markdown paths are invalid", () => {
  registry();
  const dir = join(root, "folder.md");
  mkdirSync(dir);
  const foreign = process.platform === "win32" ? "/foreign/task.md" : "C:\\foreign\\task.md";
  for (const path of [dir, foreign, "//host/share/task.md", "\\\\host\\share\\task.md", join(root, "line\nbreak.md"), join(root, "task.txt")]) {
    bind(path);
    expect(readAttentionSources(root).rows[0].state).toBe("invalid");
  }
});

test.skipIf(process.platform === "win32")("a symlink to an otherwise readable Markdown file is rejected", () => {
  registry();
  const source = join(root, "task.md"), alias = join(root, "link.md");
  writeFileSync(source, "private content");
  symlinkSync(source, alias);
  bind(alias);
  expect(readAttentionSources(root).rows[0].state).toBe("invalid");
  expect(JSON.stringify(readAttentionSources(root))).not.toContain("private");
});

test("strict UTF-8 Markdown with a byte limit; no truncation or binary fallback", () => {
  registry();
  const source = join(root, "task.markdown");
  bind(source);
  const atLimit = "é".repeat(MAX_ATTENTION_DOCUMENT_BYTES / 2);
  writeFileSync(source, atLimit);
  expect(readAttentionSources(root).rows[0].markdown).toBe(atLimit);
  for (const bad of [atLimit + "a", Buffer.from([0xc3, 0x28]), "hidden\0text"]) {
    writeFileSync(source, bad);
    const [row] = readAttentionSources(root).rows;
    expect(row.state).toBe("invalid");
    expect(row.markdown).toBeUndefined();
  }
});
