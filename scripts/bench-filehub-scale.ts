// scripts/bench-filehub-scale.ts — reproducible seeded synthetic FileHub scale
// benchmark (1k, 10k, 100k local files). Run: bun run scripts/bench-filehub-scale.ts
// Note: 100k local filesystem objects does NOT claim 100k live GBrain pages
// or multi-device sync throughput; GBrain deps here are local in-memory stubs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, arch, totalmem, tmpdir } from "node:os";
import { join } from "node:path";
import { auditFilehubStore } from "../application/diagnostics/deep-audit.ts";
import { filehubInit } from "../application/registry/filehub.ts";
import { initWorkbench } from "../application/workspace/init.ts";
import { devRoot, expandTilde, filehubReadme, isCompiled, materializeTree } from "../cli/embed.ts";
import { BUNDLE_MANIFEST } from "../cli/manifest.generated.ts";
import { resolvePath } from "../cli/paths.ts";
import type { GbrainDeps } from "../core/contracts/gbrain.ts";

const stubGbrain: GbrainDeps = {
  async getPage(slug) {
    return { ok: false, code: "not_found", message: `missing ${slug}` };
  },
  async listPages() {
    return { ok: true, rows: [] };
  },
  async putPage(args) {
    return { ok: true, requestId: args.requestId, state: "committed", revision: "stub-1" };
  },
  async getWriteRequest() {
    return { ok: false, code: "not_found", message: "missing" };
  },
  async getBacklinks() {
    return { ok: true, rows: [], total: 0, truncated: false, coverage: { state: "complete", degraded: false } };
  },
};

interface ScaleResult {
  files: number;
  mode: "full" | "bounded";
  seedMs: number;
  auditMs: number;
  scannedObjects: number;
  coverageState: string;
  truncated: boolean;
  rssMb: number;
}

async function runCase(totalFiles: number, maxScanObjects?: number): Promise<ScaleResult> {
  const root = mkdtempSync(join(tmpdir(), `jspace-bench-${totalFiles}-`));
  try {
    const wb = join(root, "wb");
    const fh = join(root, "fh");
    initWorkbench(wb, false, { resolvePath, expandTilde, isCompiled, devRoot, materialize: materializeTree, manifest: BUNDLE_MANIFEST });
    filehubInit(fh, true, "files", { resolvePath, expandTilde, filehubReadme, devRoot, wbRoot: wb }, false);

    const tSeed0 = performance.now();
    const shards = 20;
    for (let s = 0; s < shards; s++) {
      mkdirSync(join(fh, "projects", `proj-${s}`, "assets"), { recursive: true });
    }
    for (let i = 0; i < totalFiles; i++) {
      const s = i % shards;
      writeFileSync(join(fh, "projects", `proj-${s}`, "assets", `f-${i}.txt`), `asset-${i}\n`);
    }
    const seedMs = Math.round(performance.now() - tSeed0);

    const tAudit0 = performance.now();
    const rep = await auditFilehubStore(
      stubGbrain,
      { root: fh, projects: [] },
      maxScanObjects !== undefined ? { maxScanObjects } : {},
    );
    const auditMs = Math.round(performance.now() - tAudit0);
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

    return {
      files: totalFiles,
      mode: maxScanObjects !== undefined ? "bounded" : "full",
      seedMs,
      auditMs,
      scannedObjects: rep.coverage.files.scanned_objects,
      coverageState: rep.coverage.files.state,
      truncated: Boolean(rep.coverage.files.truncated),
      rssMb,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const results: ScaleResult[] = [
  await runCase(1_000),
  await runCase(10_000),
  await runCase(100_000, 10_000),
  await runCase(100_000, 200_000),
];

const report = {
  host: {
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCores: cpus().length,
    totalRamGb: Number((totalmem() / (1024 * 1024 * 1024)).toFixed(1)),
  },
  disclaimer:
    "Measured locally on synthetic filesystem trees with in-memory GBrain stub; does NOT establish 100k live GBrain page throughput or multi-device sync latency.",
  results,
};

console.log(JSON.stringify(report, null, 2));
