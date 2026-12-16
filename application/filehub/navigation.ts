// application/filehub/navigation.ts — derived filehub navigation blocks.
//
// Navigation is a VIEW of registry + owner entries, never a second source of
// truth: active/archived come only from hub `projects[].status`, areas and
// resources from their direct owner directories, and nothing reads project plans or writes
// gbrain. The two blocks live in their own managed markers so the static
// `filehub upgrade` contract block can never overwrite them.

import { posix } from "node:path";
import {
  isIsoDate,
  sanitizeSingleLineField,
  type AssetEvidenceStatus,
  type AssetVersionStatus,
} from "../../core/contracts/asset-context.ts";
import { ASSET_NAV_END, ASSET_NAV_START } from "./index-parse.ts";

export { ASSET_NAV_END, ASSET_NAV_START };
export const NAV_BLOCK_START = "<!-- JSPACE:FILEHUB:NAV:START -->";
export const NAV_BLOCK_END = "<!-- JSPACE:FILEHUB:NAV:END -->";
export const NAV_PROJECTS_BLOCK_START = "<!-- JSPACE:FILEHUB:NAV:PROJECTS:START -->";
export const NAV_PROJECTS_BLOCK_END = "<!-- JSPACE:FILEHUB:NAV:PROJECTS:END -->";

export const NAV_VERSION = 1;
export const OWNER_NAV_VERSION = 1;

export interface NavProject {
  id: string;
  status: string;
  /** Filehub-relative owner root, e.g. `projects/acme`. */
  assetRelPath: string;
  /** Whether `<owner root>/index.md` exists as a readable regular file. */
  hasIndex: boolean;
}

export interface NavArea {
  id: string;
  hasIndex: boolean;
}

export interface NavInput {
  projects: readonly NavProject[];
  areas: readonly NavArea[];
  resources?: readonly NavArea[];
  /** Direct `projects/*` directories that no registered project owns. */
  unregistered: readonly string[];
  /** `archive/` exists as a real directory (a physical entry, not a status). */
  hasArchive?: boolean;
  /** `archive/README.md` is a readable regular file, so linking it is honest. */
  hasArchiveIndex?: boolean;
}

function cmpBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Escape a name for Markdown link text. */
function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/[[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

/** Percent-encode a relative target so spaces, parentheses and angle brackets
 *  can never end the link early or inject markup. Keeps `/` and `:` intact. */
function encodeTarget(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[()<>"'`]/g, (char) =>
      `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    ))
    .join("/");
}

function entryLink(target: string, text: string): string {
  return `- [${escapeText(text)}](${encodeTarget(target)})`;
}

/** Root README view: active projects + areas + resources + the full-directory entry.
 *  Archived projects stay out of the daily entry; one link reaches all of them. */
export function renderRootNavBlock(input: NavInput): string {
  const active = [...input.projects]
    .filter((project) => project.status === "active")
    .sort((a, b) => cmpBytes(a.assetRelPath, b.assetRelPath));
  const areas = [...input.areas].sort((a, b) => cmpBytes(a.id, b.id));
  const resources = [...(input.resources ?? [])].sort((a, b) => cmpBytes(a.id, b.id));

  const lines = [NAV_BLOCK_START, `> filehub-nav-version: ${NAV_VERSION}`, "", "## 活跃项目"];
  if (active.length === 0) {
    lines.push("- （无）");
  } else {
    for (const project of active) {
      const indexPath = `${project.assetRelPath}/index.md`;
      lines.push(
        project.hasIndex
          ? `${entryLink(indexPath, project.id)} — \`project:${project.id}\``
          : `- ${escapeText(project.id)} — 待补 \`${indexPath}\``,
      );
    }
  }

  lines.push("", "## 长期主题");
  if (areas.length === 0) {
    lines.push("- （无）");
  } else {
    for (const area of areas) {
      const indexPath = `areas/${area.id}/index.md`;
      lines.push(
        area.hasIndex
          ? `${entryLink(indexPath, area.id)} — \`area:${area.id}\``
          : `- ${escapeText(area.id)} — 待补 \`${indexPath}\``,
      );
    }
  }

  lines.push("", "## 可复用资源");
  if (resources.length === 0) {
    lines.push("- （无）");
  } else {
    for (const resource of resources) {
      const indexPath = `resources/${resource.id}/index.md`;
      lines.push(
        resource.hasIndex
          ? `${entryLink(indexPath, resource.id)} — \`resource:${resource.id}\``
          : `- ${escapeText(resource.id)} — 待补 \`${indexPath}\``,
      );
    }
  }

  lines.push("", "## 完整项目目录", entryLink("projects/README.md", "全部项目（活跃 / 已结束）"));
  if (input.hasArchive === true) {
    lines.push(
      input.hasArchiveIndex === true
        ? entryLink("archive/README.md", "归档（已结束 / 冷资料）")
        : "- `archive/` — 物理目录（尚无 README 入口）",
    );
  }
  lines.push(NAV_BLOCK_END);
  return lines.join("\n");
}

/** `projects/README.md` view: every registered project, split by status, plus
 *  physical directories nobody registered (a gap, never a guessed status). */
export function renderProjectsNavBlock(input: NavInput): string {
  const sorted = [...input.projects].sort((a, b) => cmpBytes(a.assetRelPath, b.assetRelPath));
  const section = (title: string, projects: readonly NavProject[]): string[] => {
    const out = ["", `## ${title}`];
    if (projects.length === 0) {
      out.push("- （无）");
      return out;
    }
    for (const project of projects) {
      const indexPath = `${project.assetRelPath}/index.md`;
      const target = posix.relative("projects", indexPath);
      out.push(
        project.hasIndex
          ? `${entryLink(target, project.id)} — \`project:${project.id}\``
          : `- ${escapeText(project.id)} — 待补 \`${indexPath}\``,
      );
    }
    return out;
  };

  const lines = [
    NAV_PROJECTS_BLOCK_START,
    `> filehub-nav-projects-version: ${NAV_VERSION}`,
    ...section(
      "活跃项目",
      sorted.filter((project) => project.status === "active"),
    ),
    ...section(
      "已结束项目",
      sorted.filter((project) => project.status !== "active"),
    ),
  ];
  if (input.unregistered.length > 0) {
    lines.push("", "## 待补归属");
    for (const rel of [...input.unregistered].sort(cmpBytes)) {
      lines.push(`- \`${escapeText(rel)}/\` — 未登记为项目`);
    }
  }
  lines.push(NAV_PROJECTS_BLOCK_END);
  return lines.join("\n");
}

export interface OwnerAssetNavEntry {
  relFromOwner: string;
  slug: string;
  title: string;
  purpose?: string;
  placeholderSummary?: boolean;
  matterKey: string;
  matterLabel: string;
  producedAt: string;
  ingestedAt?: string;
  evidenceSource?: string;
  evidenceStatus: AssetEvidenceStatus;
  docRef?: string;
  supersedes?: string;
  versionStatus: AssetVersionStatus;
  isBundle?: boolean;
}

export interface OwnerAssetNavHistoryEntry {
  relFromOwner: string;
  slug: string;
  label: string;
  producedAt?: string;
  versionStatus?: AssetVersionStatus;
}

export interface OwnerAssetNavInput {
  ownerLabel: string;
  current: readonly OwnerAssetNavEntry[];
  history: readonly OwnerAssetNavHistoryEntry[];
}

function cmpDateDesc(a: string | undefined, b: string | undefined): number {
  const aValid = Boolean(a && isIsoDate(a));
  const bValid = Boolean(b && isIsoDate(b));
  if (aValid && bValid) return b!.localeCompare(a!);
  if (aValid) return -1;
  if (bValid) return 1;
  return 0;
}

function sanitizeNavText(value: string, maxLen = 240): string {
  return sanitizeSingleLineField(value, maxLen).replace(/`/g, "'");
}

function formatNavEntryLine(entry: OwnerAssetNavEntry): string {
  const title = escapeText(sanitizeNavText(entry.title, 120) || entry.relFromOwner);
  const link = `[${title}](${encodeTarget(entry.relFromOwner)})`;
  const bundleBadge = entry.isBundle ? " `(bundle)`" : "";
  const purpose = entry.placeholderSummary || !entry.purpose?.trim()
    ? "待补业务用途（占位摘要）"
    : sanitizeNavText(entry.purpose, 200);

  const meta: string[] = [`产出：${sanitizeNavText(entry.producedAt || "unknown", 24)}`];
  if (entry.ingestedAt) meta.push(`入库：${sanitizeNavText(entry.ingestedAt, 24)}`);
  if (entry.evidenceSource) {
    meta.push(`来源：${sanitizeNavText(entry.evidenceSource, 80)}（${entry.evidenceStatus}）`);
  } else {
    meta.push(`状态：${entry.evidenceStatus}`);
  }
  if (entry.versionStatus !== "current") {
    meta.push(`版本：${entry.versionStatus}`);
  }
  if (entry.supersedes) {
    meta.push(`替代：\`${sanitizeNavText(entry.supersedes, 120)}\``);
  }
  if (entry.docRef) {
    meta.push(`文档：\`${sanitizeNavText(entry.docRef, 120)}\``);
  }
  return `- ${link}${bundleBadge} — ${purpose}（${meta.join(" · ")}）`;
}

/** Deterministic, read-only derived navigation block inside `<owner>/index.md`.
 *  Groups current assets by business matter (concept/workstream) with clickable
 *  relative links, keeping the authoritative 4-column table untouched. */
export function renderOwnerAssetNavBlock(input: OwnerAssetNavInput): string {
  const lines: string[] = [
    ASSET_NAV_START,
    `> filehub-owner-nav-version: ${OWNER_NAV_VERSION} · 只读派生导航（权威语义在 GBrain；可离线直接浏览）`,
    "",
    "## 按事项与成果浏览",
  ];

  if (input.current.length === 0) {
    lines.push("- （暂无已登记现行资产）");
  } else {
    const groups = new Map<string, { label: string; items: OwnerAssetNavEntry[] }>();
    for (const item of input.current) {
      const existing = groups.get(item.matterKey);
      if (existing) existing.items.push(item);
      else groups.set(item.matterKey, { label: item.matterLabel, items: [item] });
    }
    const sortedKeys = [...groups.keys()].sort((a, b) => {
      if (a === "__root__" && b !== "__root__") return 1;
      if (b === "__root__" && a !== "__root__") return -1;
      return cmpBytes(groups.get(a)!.label, groups.get(b)!.label) || cmpBytes(a, b);
    });

    for (const key of sortedKeys) {
      const group = groups.get(key)!;
      lines.push("", `### ${sanitizeNavText(group.label, 120)}`);
      const sortedItems = [...group.items].sort(
        (a, b) =>
          cmpDateDesc(a.producedAt, b.producedAt) ||
          cmpDateDesc(a.ingestedAt, b.ingestedAt) ||
          cmpBytes(a.relFromOwner, b.relFromOwner),
      );
      for (const item of sortedItems) {
        lines.push(formatNavEntryLine(item));
      }
    }
  }

  if (input.history.length > 0) {
    lines.push("", "## 历史版本（已退场）");
    const sortedHistory = [...input.history].sort(
      (a, b) =>
        cmpDateDesc(a.producedAt, b.producedAt) ||
        cmpBytes(a.relFromOwner, b.relFromOwner),
    );
    for (const h of sortedHistory) {
      const label = escapeText(sanitizeNavText(h.label || h.relFromOwner, 120));
      const meta: string[] = [];
      if (h.producedAt) meta.push(`产出：${sanitizeNavText(h.producedAt, 24)}`);
      if (h.versionStatus) meta.push(`状态：${h.versionStatus}`);
      meta.push(`\`${sanitizeNavText(h.slug, 120)}\``);
      lines.push(`- [${label}](${encodeTarget(h.relFromOwner)})（${meta.join(" · ")}）`);
    }
  }

  lines.push(ASSET_NAV_END);
  return lines.join("\n");
}
