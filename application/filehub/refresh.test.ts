import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import { filehubRefresh, filehubRefreshAll, refreshOwnerAssetNav } from "./refresh.ts";
import { ASSET_NAV_END, ASSET_NAV_START, NAV_BLOCK_START, NAV_PROJECTS_BLOCK_START } from "./navigation.ts";
import { parseOwnerIndex } from "./index-parse.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import type { GbrainDeps, GbrainPage } from "../../core/contracts/gbrain.ts";

let wb: string;
let root: string;

interface RefreshData {
  root: string;
  changed: boolean;
  dryRun?: boolean;
  partial?: boolean;
  files: { path: string; action: string; error?: string }[];
}

function run(dryRun = false, json = true) {
  return filehubRefresh({ wbRoot: wb }, dryRun, json);
}

function data(result: ReturnType<typeof run>): RefreshData {
  return result.data as RefreshData;
}

beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "jspace-filehub-refresh-"));
  root = join(wb, "filehub");
  mkdirSync(join(root, "projects", "acme"), { recursive: true });
  mkdirSync(join(root, "projects", "old"), { recursive: true });
  mkdirSync(join(root, "projects", "stray"), { recursive: true });
  mkdirSync(join(root, "areas", "research"), { recursive: true });
  mkdirSync(join(root, "resources", "manuals"), { recursive: true });
  writeFileSync(join(root, "projects", "acme", "index.md"), "# Acme\n");
  writeFileSync(join(root, "projects", "old", "index.md"), "# Old\n");
  writeFileSync(join(root, "areas", "research", "index.md"), "# Research\n");
  writeFileSync(join(root, "resources", "manuals", "index.md"), "# Manuals\n");
  mkdirSync(join(wb, ".jspace"), { recursive: true });
  writeFileSync(
    join(wb, ".jspace", "hub.json"),
    JSON.stringify({
      schema_version: 1,
      domains: [{ id: "files", path: "workspace/files" }],
      resources: [
        {
          id: "filehub",
          type: "filehub",
          domain: "files",
          entrypoints: [{ id: "path", kind: "path", binding: "filehub-path", primary: true }],
        },
      ],
      projects: [
        { id: "acme", domain: "files", asset_rel_path: "projects/acme", status: "active" },
        { id: "old", domain: "files", asset_rel_path: "projects/old", status: "archived" },
        { id: "gap", domain: "files", asset_rel_path: "projects/gap", status: "active" },
      ],
    }),
  );
  writeFileSync(
    join(wb, ".jspace", "local.json"),
    JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: { "filehub-path": root } }),
  );
});

afterEach(() => {
  rmSync(wb, { recursive: true, force: true });
});

describe("filehubRefresh", () => {
  test("creates both navigation blocks and then reports a no-op", () => {
    const first = run();
    expect(first.exitCode).toBeUndefined();
    expect(existsSync(join(root, "README.md"))).toBe(true);
    expect(existsSync(join(root, "projects", "README.md"))).toBe(true);
    expect(readFileSync(join(root, "README.md"), "utf-8")).toContain(NAV_BLOCK_START);
    expect(readFileSync(join(root, "projects", "README.md"), "utf-8")).toContain(
      NAV_PROJECTS_BLOCK_START,
    );
    expect(data(first).changed).toBe(true);

    const second = run();
    expect(data(second).changed).toBe(false);
    expect(data(second).files.map((file) => file.action)).toEqual(["no-op", "no-op"]);
  });

  test("shows active, archived and unregistered directories in their own views", () => {
    run();
    const rootReadme = readFileSync(join(root, "README.md"), "utf-8");
    expect(rootReadme).toContain("projects/acme/index.md");
    expect(rootReadme).not.toContain("projects/old");
    expect(rootReadme).toContain("areas/research/index.md");
    expect(rootReadme).toContain("resources/manuals/index.md");

    const projectsReadme = readFileSync(join(root, "projects", "README.md"), "utf-8");
    expect(projectsReadme).toContain("[acme](acme/index.md)");
    expect(projectsReadme).toContain("[old](old/index.md)");
    expect(projectsReadme).toContain("projects/stray");
    expect(projectsReadme).toContain("- gap — 待补 `projects/gap/index.md`");
  });

  test("dry-run writes nothing but reports the same plan", () => {
    const result = run(true);
    expect(existsSync(join(root, "README.md"))).toBe(false);
    expect(existsSync(join(root, "projects", "README.md"))).toBe(false);
    expect(data(result).dryRun).toBe(true);
    expect(data(result).changed).toBe(true);
    expect(data(result).files.map((file) => file.action)).toEqual(["create", "create"]);
  });

  test("preserves user text outside the block on update", () => {
    writeFileSync(join(root, "README.md"), "# My filehub\n\nkeep me\n");
    writeFileSync(join(root, "projects", "README.md"), "# My projects\n");
    run();

    // User text lives outside the markers and must survive a registry change.
    writeFileSync(
      join(root, "README.md"),
      `${readFileSync(join(root, "README.md"), "utf-8")}\nextra note\n`,
    );
    writeFileSync(
      join(root, "projects", "README.md"),
      `${readFileSync(join(root, "projects", "README.md"), "utf-8")}tail note\n`,
    );
    const hubPath = join(wb, ".jspace", "hub.json");
    const hub = JSON.parse(readFileSync(hubPath, "utf-8"));
    hub.projects[1].status = "active";
    writeFileSync(hubPath, JSON.stringify(hub));

    const updated = run();
    expect(data(updated).files.map((file) => file.action)).toContain("update");
    expect(readFileSync(join(root, "README.md"), "utf-8")).toContain("extra note");
    expect(readFileSync(join(root, "projects", "README.md"), "utf-8")).toContain("tail note");
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "an unreadable owner index is a gap, not a link",
    () => {
      chmodSync(join(root, "projects", "acme", "index.md"), 0o000);
      run();
      const rootReadme = readFileSync(join(root, "README.md"), "utf-8");
      expect(rootReadme).toContain("- acme — 待补 `projects/acme/index.md`");
      expect(rootReadme).not.toContain("(projects/acme/index.md)");
    },
  );

  test("a malformed block in either file blocks both writes", () => {
    writeFileSync(join(root, "projects", "README.md"), `${NAV_PROJECTS_BLOCK_START}\n`);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(data(result).changed).toBe(false);
    expect(data(result).files.map((file) => file.action)).toContain("conflict");
    expect(existsSync(join(root, "README.md"))).toBe(false);
  });

  test("refuses a symlinked README instead of following it", () => {
    const target = join(wb, "outside.md");
    writeFileSync(target, "# outside\n");
    symlinkSync(target, join(root, "README.md"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(root, "projects", "README.md"))).toBe(false);
    expect(readFileSync(target, "utf-8")).toBe("# outside\n");
  });

  test("a failed second write reports partial and a re-run converges", () => {
    const writes: string[] = [];
    const failing = filehubRefresh(
      {
        wbRoot: wb,
        write: (path, content) => {
          writes.push(path);
          if (path.endsWith(join("filehub", "README.md"))) throw new Error("disk full");
          writeFileSync(path, content);
        },
      },
      false,
      true,
    );
    expect(failing.exitCode).toBe(1);
    expect(data(failing).partial).toBe(true);
    expect(writes.at(-1)).toBe(join(root, "README.md"));
    expect(existsSync(join(root, "projects", "README.md"))).toBe(true);
    expect(existsSync(join(root, "README.md"))).toBe(false);

    const retry = run();
    expect(retry.exitCode).toBeUndefined();
    expect(existsSync(join(root, "README.md"))).toBe(true);
    expect(data(retry).files.map((file) => file.action)).toEqual(["no-op", "create"]);
  });

  test("an unregistered workbench fails without touching anything", () => {
    writeFileSync(
      join(wb, ".jspace", "local.json"),
      JSON.stringify({ schema_version: 1, installation_id: "inst", bindings: {} }),
    );
    expect(() => run()).toThrow(/no registered filehub/);
    expect(existsSync(join(root, "README.md"))).toBe(false);
  });
});

test.skipIf(process.platform === "win32")("refresh skips a symlinked resources root", () => {
  const outside = join(wb, "outside-resources");
  mkdirSync(outside);
  mkdirSync(join(outside, "manuals"));
  writeFileSync(join(outside, "manuals", "index.md"), "# External\n");
  rmSync(join(root, "resources"), { recursive: true, force: true });
  symlinkSync(outside, join(root, "resources"));
  const result = run();
  expect(result.exitCode ?? 0).toBe(0);
  const readme = readFileSync(join(root, "README.md"), "utf-8");
  expect(readme).not.toContain("resources/manuals/index.md");
});

function fakeGbrainPages(pages: Record<string, { content: string; tags?: string[] }>, unavailable = false): GbrainDeps {
  return {
    async getPage(slug) {
      if (unavailable) return { ok: false, code: "timeout", message: "gbrain offline" };
      const entry = pages[slug];
      if (!entry) return { ok: false, code: "not_found", message: "missing" };
      const p: GbrainPage = {
        slug,
        title: slug,
        content: entry.content,
        contentHash: "h",
        tags: entry.tags ?? ["asset", "source:session"],
        revision: "rev-1",
      };
      return { ok: true, page: p };
    },
    async listPages() {
      return { ok: true, rows: [] };
    },
    async putPage() {
      return { ok: false, code: "unknown", message: "unused" };
    },
    async getWriteRequest() {
      return { ok: false, code: "not_found", message: "unused" };
    },
    async getBacklinks() {
      return { ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } };
    },
  };
}

describe("refreshOwnerAssetNav and filehubRefreshAll", () => {
  test("renders derived owner nav from both structured and legacy curated GBrain pages, idempotently", async () => {
    mkdirSync(join(root, ".jspace"), { recursive: true });
    writeFileSync(
      join(root, ".jspace", "policy.json"),
      JSON.stringify({
        schema_version: 1,
        revision: 1,
        scope: "filehub",
        defaults: { governance: "manual", dedupe: "reference" },
        authorization: { governance_writer: "jionpz", allow_new_subcategories: false },
        exceptions: [],
        concepts: [
          {
            id: "quotes",
            owner: "project:acme",
            label: "报价与商务",
            aliases: ["报价"],
            purpose: "商务报价",
            parent_id: null,
            segment: "报价",
            child_axis: "topic",
            status: "active",
            replacement_id: null,
          },
        ],
        rules: [],
      }),
    );
    writeFileSync(
      join(root, "projects", "acme", "index.md"),
      [
        "# Acme",
        "",
        "| 文件 | 类型 | 日期 | gbrain slug |",
        "| --- | --- | --- | --- |",
        "| 报价/2026-10-05-正式报价.pdf | document | 2026-12-16 | `assets/acme/quote-v2` |",
        "| 2026-10-01-arch.md | document | 2026-10-01 | `assets/acme/arch` |",
        "",
      ].join("\n"),
    );

    const gbrain = fakeGbrainPages({
      "assets/acme/quote-v2": {
        content: [
          "---",
          "type: asset",
          "project: acme",
          "owner_kind: project",
          "rel_path: projects/acme/报价/2026-10-05-正式报价.pdf",
          "asset_title: 正式报价 v2",
          "purpose: 客户二轮确认总价 42 万",
          "workstream: 报价与商务",
          "concept_id: quotes",
          "produced_at: 2026-10-05",
          "ingested_at: 2026-12-16",
          "evidence_source: 邮件确认",
          "evidence_status: user_stated",
          "tags: [asset, source:session]",
          "---",
          "# 正式报价 v2",
          "",
          "客户二轮确认总价 42 万",
        ].join("\n"),
      },
      "assets/acme/arch": {
        content: [
          "---",
          "type: asset",
          "project: acme",
          "rel_path: projects/acme/2026-10-01-arch.md",
          "tags: [asset, source:session]",
          "---",
          "# 历史架构说明",
          "",
          "- **Pointer**: `projects/acme/2026-10-01-arch.md`",
          "- **核心要点**：说明四层依赖契约。",
        ].join("\n"),
      },
    });

    const res = await filehubRefreshAll({ wbRoot: wb, gbrain }, false, true);
    expect(res.exitCode).toBeUndefined();
    const indexText = readFileSync(join(root, "projects", "acme", "index.md"), "utf-8");
    expect(indexText).toContain(ASSET_NAV_START);
    expect(indexText).toContain(ASSET_NAV_END);
    expect(indexText).toContain("### 报价与商务 (quotes)");
    expect(indexText).toContain("### 未归类 / 根目录");
    expect(indexText).toContain("客户二轮确认总价 42 万");
    expect(indexText).toContain("说明四层依赖契约。");
    // 4-column table stays intact and parseOwnerIndex reports zero issues.
    const parsed = parseOwnerIndex(indexText);
    expect(parsed.issues).toEqual([]);
    expect(parsed.current).toHaveLength(2);
    expect(parsed.unmarkedLinks).toBe(0);

    // Repeat run is a strict no-op.
    const repeat = await filehubRefreshAll({ wbRoot: wb, gbrain }, false, true);
    expect((repeat.data as { changed: boolean }).changed).toBe(false);
  });

  test("offline GBrain preserves existing ASSET-NAV block untouched and reports degraded", async () => {
    const existingNav = [
      "# Acme",
      "",
      "| 文件 | 类型 | 日期 | gbrain slug |",
      "| --- | --- | --- | --- |",
      "| 2026-10-01-arch.md | document | 2026-10-01 | `assets/acme/arch` |",
      "",
      ASSET_NAV_START,
      "> preserved offline snapshot",
      "- [历史架构说明](2026-10-01-arch.md) — 说明四层依赖契约。",
      ASSET_NAV_END,
      "",
    ].join("\n");
    writeFileSync(join(root, "projects", "acme", "index.md"), existingNav);

    const res = await filehubRefreshAll({ wbRoot: wb, gbrain: fakeGbrainPages({}, true), scope: "project:acme" }, false, true);
    expect(res.exitCode).toBeUndefined();
    const dataObj = res.data as { degraded: boolean; owners: Array<{ status: string; preservedExisting?: boolean }> };
    expect(dataObj.degraded).toBe(true);
    expect(dataObj.owners[0]?.status).toBe("degraded");
    expect(dataObj.owners[0]?.preservedExisting).toBe(true);
    expect(readFileSync(join(root, "projects", "acme", "index.md"), "utf-8")).toBe(existingNav);
  });

  test("owner navigation refresh does not read an excluded indexed page or replace the previous projection", async () => {
    const snapshot = [
      "# Acme",
      "| included.md | document | 2026-10-01 | `assets/acme/included` |",
      "| partial/excluded.md | document | 2026-10-01 | `assets/acme/excluded` |",
      "",
      ASSET_NAV_START,
      "> previously reviewed snapshot",
      ASSET_NAV_END,
      "",
    ].join("\n");
    const index = join(root, "projects", "acme", "index.md");
    writeFileSync(index, snapshot);
    const reads: string[] = [];
    const gbrain = fakeGbrainPages({});
    const deps = { ...gbrain, getPage: async (slug: string) => {
      reads.push(slug);
      return gbrain.getPage(slug);
    } };
    const opts = {
      gbrain: deps,
      policy: {
        schema_version: 1 as const,
        revision: 1,
        scope: "filehub" as const,
        defaults: { governance: "manual" as const, dedupe: "reference" as const },
        authorization: { governance_writer: "test", allow_new_subcategories: false, owner_visibility: {} },
        excluded_paths: [{ path: "projects/acme/partial", reason: "fixture boundary", sensitive: true }],
        concepts: [],
        exceptions: [],
      },
    };
    for (const dryRun of [true, false]) {
      const res = await refreshOwnerAssetNav(root, "projects/acme", { ...opts, dryRun });
      expect(res).toMatchObject({ status: "degraded", reason: "read_boundary", preservedExisting: true, changed: false });
      expect(reads).toEqual([]);
      expect(readFileSync(index, "utf-8")).toBe(snapshot);
    }
  });

  test.skipIf(process.platform === "win32")("owner navigation refuses a linked index before reading excluded content", async () => {
    const linkedTarget = join(root, "projects", "acme", "excluded-index.md");
    const raw = "| hidden.md | document | 2026-10-01 | `assets/acme/hidden` |\n";
    writeFileSync(linkedTarget, raw);
    const index = join(root, "projects", "acme", "index.md");
    if (existsSync(index)) rmSync(index);
    symlinkSync(linkedTarget, index, "file");
    const reads: string[] = [];
    const gbrain = fakeGbrainPages({});
    const res = await refreshOwnerAssetNav(root, "projects/acme", {
      gbrain: { ...gbrain, getPage: async (slug) => { reads.push(slug); return gbrain.getPage(slug); } },
      dryRun: true,
    });
    expect(res.status).toBe("conflict");
    expect(reads).toEqual([]);
    expect(readFileSync(linkedTarget, "utf-8")).toBe(raw);
  });

  test("refuses malformed ASSET-NAV markers without modifying file", async () => {
    const damaged = `# Acme\n| a.md | document | 2026-10-01 | \`assets/acme/a\` |\n${ASSET_NAV_START}\n`;
    writeFileSync(join(root, "projects", "acme", "index.md"), damaged);
    const out = await refreshOwnerAssetNav(root, "projects/acme", { gbrain: fakeGbrainPages({}) });
    expect(out.status).toBe("conflict");
    expect(readFileSync(join(root, "projects", "acme", "index.md"), "utf-8")).toBe(damaged);
  });

  test("preserves YAML frontmatter at line 0 (including support_paths) when inserting ASSET-NAV", async () => {
    const idxPath = join(root, "resources", "manuals", "index.md");
    writeFileSync(
      idxPath,
      [
        "---",
        "type: resource-index",
        "owner: manuals",
        "support_paths:",
        "  - scripts/helper.sh",
        "---",
        "# Manuals",
        "",
        "| 文件 | 类型 | 日期 | gbrain slug |",
        "| --- | --- | --- | --- |",
        "| 2026-10-01-guide.pdf | document | 2026-10-01 | `assets/manuals/guide` |",
        "",
      ].join("\n"),
    );
    const gbrain = fakeGbrainPages({
      "assets/manuals/guide": {
        content: [
          "---",
          "type: asset",
          "project: manuals",
          "owner_kind: resource",
          "rel_path: resources/manuals/2026-10-01-guide.pdf",
          "asset_title: 操作手册",
          "purpose: 设备操作规范",
          "produced_at: 2026-10-01",
          "evidence_status: recorded_evidence",
          "tags: [asset, source:session]",
          "---",
          "# 操作手册",
          "",
          "设备操作规范",
        ].join("\n"),
      },
    });
    const res = await refreshOwnerAssetNav(root, "resources/manuals", { gbrain });
    expect(res.status).toBe("inserted");
    const updated = readFileSync(idxPath, "utf-8");
    expect(updated.startsWith("---\n")).toBe(true);
    const md = parseMarkdown(updated);
    expect(md.hasFrontmatter).toBe(true);
    expect(md.fields.type).toBe("resource-index");
    expect(md.fields.owner).toBe("manuals");
    expect(md.lists.support_paths).toEqual(["scripts/helper.sh"]);
    expect(updated).toContain(ASSET_NAV_START);
    expect(parseOwnerIndex(updated).issues).toEqual([]);
  });
});
