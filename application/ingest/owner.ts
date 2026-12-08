import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readWorkbenchState } from "../../adapters/fs/workbench-state.ts";
import { isId } from "../../core/contracts/ids.ts";
import type { IngestOwnerKind } from "../../core/contracts/ingest.ts";
import { parseMarkdown } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import { confinedWithin } from "../registry/helpers.ts";

export interface AssetOwner { ownerKind: IngestOwnerKind; ownerId: string; ownerRootRel: string; }

export function parseOwnerReference(value: string): { kind?: IngestOwnerKind; id: string } {
  const sep = value.indexOf(":");
  if (sep < 0) return { id: value };
  const kind = value.slice(0, sep), id = value.slice(sep + 1);
  if (kind !== "project" && kind !== "area" && kind !== "resource") fail(`invalid --to owner kind: ${kind}`);
  return { kind, id };
}

function existingDirectory(fh: string, rel: string): boolean {
  const rawAbs = join(fh, rel);
  try {
    const rootStat = lstatSync(join(fh, rel.split("/")[0]!));
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    const stat = lstatSync(rawAbs);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const abs = confinedWithin(rawAbs, fh);
    if (!abs) return false;
    const confinedStat = lstatSync(abs);
    return !confinedStat.isSymbolicLink() && confinedStat.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function checkFoldedCollision(fh: string, id: string): void {
  const folded = id.normalize("NFC").toLowerCase();
  for (const kind of ["areas", "resources"] as const) {
    let names: string[];
    try {
      const rootPath = join(fh, kind), rootStat = lstatSync(rootPath);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      names = readdirSync(rootPath);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (name !== id && name.normalize("NFC").toLowerCase() === folded) {
        fail(`asset owner id "${id}" conflicts with ${kind}/${name} after Unicode/case normalization`);
      }
    }
  }
}

/** Resolve the FileHub asset owner without consulting the workbench resource registry. */
export function resolveAssetOwner(root: string, fh: string, reference: string): AssetOwner {
  const { kind, id } = parseOwnerReference(reference);
  if (!id || id !== id.trim() || id === "." || id === ".." || /[\\/]/.test(id) || id.includes(":")) {
    fail(`asset owner id must be one non-empty path segment: ${id}`);
  }
  const reads = readWorkbenchState(root);
  if (reads.hub.status !== "ok") fail(`cannot read hub.json for workbench ${root}`);
  checkFoldedCollision(fh, id);
  const project = reads.hub.value.projects.find((p) => p.id === id);
  const candidates: AssetOwner[] = [];
  if (project) candidates.push({ ownerKind: "project", ownerId: id, ownerRootRel: project.asset_rel_path });
  if (existingDirectory(fh, `areas/${id}`)) candidates.push({ ownerKind: "area", ownerId: id, ownerRootRel: `areas/${id}` });
  if (existingDirectory(fh, `resources/${id}`)) candidates.push({ ownerKind: "resource", ownerId: id, ownerRootRel: `resources/${id}` });
  if (candidates.length > 1) fail(`asset owner id "${id}" exists in multiple kinds (${candidates.map((c) => c.ownerKind).join(", ")}); assets/${id}/ slugs cannot distinguish them`);
  const owner = candidates[0];
  if (!owner || (kind && owner.ownerKind !== kind)) {
    if (kind === "project") fail(`no registered project: ${id}; run "jspace project add ${id}" first`);
    if (kind === "area") fail(`no existing area: areas/${id}`);
    if (kind === "resource") fail(`no existing resource owner: resources/${id}`);
    fail(`unknown asset owner "${reference}"; register a project or create an indexed areas/<id> or resources/<id> owner`);
  }
  if (owner.ownerKind === "project" && project?.status !== "active") fail(`project ${id} is ${project?.status}; choose an active owner`);
  if (owner.ownerKind === "resource" && !isId(id)) fail(`resource owner id must use lowercase letters, digits and hyphens: ${id}`);
  if (owner.ownerKind === "resource") {
    const indexPath = join(fh, owner.ownerRootRel, "index.md");
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(indexPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") fail(`resource owner index missing: ${owner.ownerRootRel}/index.md`);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) fail(`invalid resource owner index: ${owner.ownerRootRel}/index.md`);
    const { fields } = parseMarkdown(readFileSync(indexPath, "utf-8"));
    if (fields.type && fields.type.trim() !== "resource-index") fail(`resource index type must be "resource-index" or omitted`);
    const declaredOwner = (fields.owner ?? fields.resource ?? "").trim();
    if (declaredOwner && declaredOwner !== id) fail(`resource index owner must be ${id}`);
  }
  return owner;
}
