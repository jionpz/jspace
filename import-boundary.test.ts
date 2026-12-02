// import-boundary.test.ts — automated layer-direction gate (PRD R3).
// Production code must respect the dependency order; a forbidden edge fails
// this test so a layer ring can never reappear silently. Enforced inside the
// normal `bun test` run (the repo's primary verify gate).
// Run: bun test import-boundary.test.ts
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir);
const LAYERS = ["core", "adapters", "application", "cli"] as const;
type Layer = (typeof LAYERS)[number];

/** Split a `node:path` relative() result on EITHER separator. Windows returns
 *  `core\\contracts\\hub.ts`; POSIX returns `core/contracts/hub.ts`. Using
 *  `split("/")` here silently disabled both gates on Windows (every lookup
 *  missed, so the file passed while gating nothing) — the regression cases at
 *  the bottom feed the Windows shape on every platform. */
export function splitRelPath(rel: string): string[] {
  return rel.split(/[\\/]+/).filter((part) => part.length > 0);
}

/** Layer of a repo-relative path, or null when it is not under a gated layer. */
export function layerFromRelPath(rel: string): Layer | null {
  const head = splitRelPath(rel)[0];
  return (LAYERS as readonly string[]).includes(head) ? (head as Layer) : null;
}

/** The single forbidden-edge predicate used by the scan, so the portability
 *  regression can prove the comparison fires for Windows-shaped paths. */
export function isForbiddenEdge(imp: Layer | null, target: Layer | null): boolean {
  return FORBIDDEN.some(([from, to]) => imp === from && target === to);
}

/** All production .ts files under a layer (tests + generated excluded). */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      out.push(...sourceFiles(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".generated.ts")) {
      out.push(p);
    }
  }
  return out;
}

/** Static import specifiers: `from "..."` (covers re-exports), bare side-effect
 *  `import "..."` / `export "..."`, and dynamic `import("...")`. */
function importSpecifiers(file: string): string[] {
  const src = readFileSync(file, "utf-8");
  const out: string[] = [];
  const collect = (re: RegExp): void => {
    for (let m = re.exec(src); m !== null; m = re.exec(src)) out.push(m[1]);
  };
  collect(/\bfrom\s+["']([^"']+)["']/g);
  collect(/\b(?:import|export)\s+["']([^"']+)["']/g);
  collect(/\bimport\s*\(\s*["']([^"']+)["']/g);
  return out;
}

function layerOf(p: string): Layer | null {
  return layerFromRelPath(relative(ROOT, p));
}

/** Forbidden edges: importer layer must not import the target layer. */
const FORBIDDEN: Array<[Layer, Layer]> = [
  ["adapters", "application"],
  ["adapters", "cli"],
  ["application", "cli"],
  ["core", "application"],
  ["core", "adapters"],
  ["core", "cli"],
];

test("production imports respect the layer direction (no forbidden edges)", () => {
  const violations: string[] = [];
  for (const layer of LAYERS) {
    for (const file of sourceFiles(join(ROOT, layer))) {
      const imp = layerOf(file);
      if (imp === null) {
        // A file discovered under a gated layer MUST map back to that layer.
        // A silent skip here is exactly how the separator bug hid on Windows.
        violations.push(`${relative(ROOT, file)} -> (unmapped gated source path)`);
        continue;
      }
      for (const spec of importSpecifiers(file)) {
        if (!spec.startsWith(".")) continue; // node:/package/bare imports never cross layers
        const target = layerOf(resolve(dirname(file), spec));
        if (target === null) continue; // scripts/, templates/, etc. are not gated
        if (isForbiddenEdge(imp, target)) {
          violations.push(`${relative(ROOT, file)} -> ${relative(ROOT, resolve(dirname(file), spec))}`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
});

/** application business submodules (registry-driven state + use cases).
 *  Aggregator context/ reads across business submodules and is included in
 *  the cycle guard so business submodules can never import it back (enforced
 *  both by Tarjan SCC and the explicit direction check below). diagnostics/
 *  currently exposes diffDirs (diagnostics/checks/shared.ts) to workspace/. */
const BUSINESS_SUBMODULES = ["automation", "workspace", "pending", "ingest", "registry", "skills", "gbrain"] as const;
const CYCLE_GUARD_SUBMODULES = [...BUSINESS_SUBMODULES, "context"] as const;

test("application business submodules and context/ form no import cycles (intra-layer ring guard)", () => {
  const graph = new Map<string, Set<string>>();
  for (const s of CYCLE_GUARD_SUBMODULES) graph.set(s, new Set());
  for (const file of sourceFiles(join(ROOT, "application"))) {
    const parts = splitRelPath(relative(ROOT, file));
    if (parts.length < 3) continue; // application/x.ts shared files are not a submodule
    const imp = parts[1];
    if (!(CYCLE_GUARD_SUBMODULES as readonly string[]).includes(imp)) continue;
    for (const spec of importSpecifiers(file)) {
      if (!spec.startsWith(".")) continue;
      const tparts = splitRelPath(relative(ROOT, resolve(dirname(file), spec)));
      if (tparts.length < 3 || tparts[0] !== "application") continue;
      const tgt = tparts[1];
      if (tgt !== imp && (CYCLE_GUARD_SUBMODULES as readonly string[]).includes(tgt)) graph.get(imp)!.add(tgt);
    }
  }
  // Tarjan SCC: any strongly connected component with >1 vertex is a cycle.
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let counter = 0;
  const cycles: string[] = [];
  const strongconnect = (v: string): void => {
    idx.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v)!) {
      if (!idx.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) cycles.push(comp.join(" <-> "));
    }
  };
  for (const s of CYCLE_GUARD_SUBMODULES) if (!idx.has(s)) strongconnect(s);
  expect(cycles).toEqual([]);
});

test("application business submodules never import aggregator context/", () => {
  const violations: string[] = [];
  for (const file of sourceFiles(join(ROOT, "application"))) {
    const parts = splitRelPath(relative(ROOT, file));
    if (parts.length < 3) continue;
    const imp = parts[1];
    if (!(BUSINESS_SUBMODULES as readonly string[]).includes(imp)) continue;
    for (const spec of importSpecifiers(file)) {
      if (!spec.startsWith(".")) continue;
      const tparts = splitRelPath(relative(ROOT, resolve(dirname(file), spec)));
      if (tparts.length >= 3 && tparts[0] === "application" && tparts[1] === "context") {
        violations.push(`${relative(ROOT, file)} -> ${relative(ROOT, resolve(dirname(file), spec))}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

/** Portability regression (issue: Windows gate was silently vacuous).
 *  `relative()` yields backslashes on Windows, so these cases exercise the
 *  exact shape that used to bypass startsWith("core/") / split("/"). They run
 *  on every platform, which is what keeps the gate honest between Windows CI
 *  runs. */
test("path portability: backslash paths resolve to the same layer/submodule", () => {
  expect(layerFromRelPath("core\\contracts\\hub.ts")).toBe("core");
  expect(layerFromRelPath("application\\registry\\resource.ts")).toBe("application");
  expect(splitRelPath("application\\registry\\resource.ts")[1]).toBe("registry");
  expect(splitRelPath("application\\x.ts").length).toBe(2); // shared top-level module, not a submodule
  expect(layerFromRelPath("scripts\\gen-assets.ts")).toBeNull();
});

test("path portability: a Windows-shaped adapter -> application edge is detected as forbidden", () => {
  const imp = layerFromRelPath("adapters\\process\\spawn.ts");
  const target = layerFromRelPath("application\\automation\\execute.ts");
  expect(imp).toBe("adapters");
  expect(target).toBe("application");
  expect(isForbiddenEdge(imp, target)).toBe(true);
  expect(isForbiddenEdge("application", "core")).toBe(false);
  expect(isForbiddenEdge(null, "application")).toBe(false);
});
