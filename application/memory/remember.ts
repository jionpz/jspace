// application/memory/remember.ts — mechanized gbrain writeback via `jspace remember`.
// Derives canonical slug, injects required frontmatter + routing/provenance tags,
// validates 4-section state cards, performs CAS pre-read, and falls back to pending
// on transient gbrain lock/timeout failures.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import type { CmdResult } from "../commands/command.ts";
import type { GbrainContentOrigin, GbrainDeps, GbrainErrorCode } from "../../core/contracts/gbrain.ts";
import { parseMarkdown, serializeFrontmatter } from "../../core/markdown/frontmatter.ts";
import { fail } from "../../core/shared/errors.ts";
import { withPendingMutationLock } from "../lock.ts";
import { stageEnvelope } from "../pending/envelope.ts";
import { matchProjectFromCwd } from "../registry/project-cwd.ts";
import { localDate } from "../time.ts";

export const REMEMBER_KINDS = ["state", "decision", "lesson", "knowledge", "profile"] as const;
export type RememberKind = (typeof REMEMBER_KINDS)[number];

export const REMEMBER_STATE_HEADINGS = [
  "## 这个项目是什么·解决什么",
  "## 现在到哪了",
  "## 下一步",
  "## 执行层",
] as const;

export interface RememberArgs {
  kind: RememberKind;
  project?: string;
  slug?: string;
  body: string;
  supersedes?: string;
  cron?: boolean;
  origin?: GbrainContentOrigin;
  json?: boolean;
}

export interface RememberDeps {
  gbrain?: GbrainDeps;
  cwd?: string;
  nowDate?: string;
  sleepMs?: (ms: number) => Promise<void>;
}

const TRANSIENT_CODES = new Set<GbrainErrorCode>([
  "lock",
  "timeout",
  "process_error",
  "unknown",
  "write_pending",
]);
const RETRY_DELAYS_MS = [150, 350, 750] as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function resolveBodyInput(raw: string, cwd: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("@")) {
    const ref = trimmed.slice(1).trim();
    if (!ref) fail("--body @<file> requires a file path");
    const abs = isAbsolute(ref) ? ref : resolve(cwd, ref);
    if (!existsSync(abs)) fail(`body file not found: ${ref}`);
    return readFileSync(abs, "utf-8");
  }
  return raw;
}

function sanitizeLeaf(text: string): string {
  const firstHeadingOrLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "note";
  const cleaned = firstHeadingOrLine
    .replace(/^#+\s*/, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-zA-Z0-9\-\u4e00-\u9fff]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .slice(0, 48);
  return cleaned || "entry";
}

function resolveSlugAndTags(
  kind: RememberKind,
  projectId: string | undefined,
  explicitSlug: string | undefined,
  bodyText: string,
  dateStr: string,
): { slug: string; routingTag: string; pageType: string; frontmatterProject?: string } {
  const leaf = sanitizeLeaf(bodyText);
  switch (kind) {
    case "state": {
      if (!projectId) {
        fail("remember state requires --project <id> (or run inside a bound project directory)");
      }
      const slug = explicitSlug?.trim() || `project/${projectId}/state`;
      if (!/^project\/[^/]+\/state$/.test(slug)) {
        fail(`state slug must match project/<id>/state: ${slug}`);
      }
      return { slug, routingTag: "project", pageType: "project-state", frontmatterProject: projectId };
    }
    case "decision": {
      if (!projectId && !explicitSlug) {
        fail("remember decision requires --project <id> or explicit --slug");
      }
      const slug = explicitSlug?.trim() || `project/${projectId}/decisions/${dateStr}-${leaf}`;
      if (!/^project\/[^/]+\/decisions\/[^/]+$/.test(slug)) {
        fail(`decision slug must match project/<id>/decisions/<leaf>: ${slug}`);
      }
      const slugOwner = slug.split("/")[1]!;
      return {
        slug,
        routingTag: "knowledge",
        pageType: "decision",
        frontmatterProject: projectId ?? slugOwner,
      };
    }
    case "lesson": {
      const slug =
        explicitSlug?.trim() ||
        (projectId ? `project/${projectId}/lessons/${dateStr}-${leaf}` : `knowledge/lessons/${dateStr}-${leaf}`);
      const isProjectLesson = /^project\/[^/]+\/lessons\/[^/]+$/.test(slug);
      const isKnowledgeLesson = /^knowledge\/[^/]+\/[^/]+$/.test(slug);
      if (!isProjectLesson && !isKnowledgeLesson) {
        fail(`lesson slug must match project/<id>/lessons/<leaf> or knowledge/<domain>/<leaf>: ${slug}`);
      }
      const ownerFromSlug = isProjectLesson ? slug.split("/")[1] : undefined;
      return {
        slug,
        routingTag: "knowledge",
        pageType: "lesson",
        ...(projectId ?? ownerFromSlug ? { frontmatterProject: projectId ?? ownerFromSlug } : {}),
      };
    }
    case "knowledge": {
      const domainSeg = projectId || "general";
      const slug = explicitSlug?.trim() || `knowledge/${domainSeg}/${dateStr}-${leaf}`;
      if (!/^knowledge\/[^/]+\/[^/]+$/.test(slug)) {
        fail(`knowledge slug must match knowledge/<domain>/<leaf>: ${slug}`);
      }
      return {
        slug,
        routingTag: "knowledge",
        pageType: "knowledge",
        ...(projectId ? { frontmatterProject: projectId } : {}),
      };
    }
    case "profile": {
      const slug = explicitSlug?.trim() || `profile/${leaf}`;
      if (!/^profile\/[^/]+$/.test(slug)) {
        fail(`profile slug must match profile/<leaf>: ${slug}`);
      }
      return {
        slug,
        routingTag: "profile",
        pageType: "profile",
        frontmatterProject: projectId || "workbench",
      };
    }
  }
}

function validateStateSkeleton(bodyText: string): void {
  const lines = bodyText.split("\n").map((l) => l.trim());
  const missing = REMEMBER_STATE_HEADINGS.filter((h) => !lines.includes(h));
  if (missing.length > 0) {
    fail(`remember state requires 4-section skeleton; missing: ${missing.join(", ")}`);
  }
}

function injectSupersedesLine(bodyText: string, oldSlug: string): string {
  const marker = `Supersedes: [[${oldSlug}]]`;
  if (bodyText.includes(marker)) return bodyText;
  const trimmed = bodyText.trimStart();
  const lines = trimmed.split("\n");
  if (lines[0]?.startsWith("# ")) {
    return `${lines[0]}\n\n${marker}\n\n${lines.slice(1).join("\n").trimStart()}`;
  }
  return `${marker}\n\n${trimmed}`;
}

export async function rememberMemory(
  root: string,
  args: RememberArgs,
  deps: RememberDeps = {},
): Promise<CmdResult> {
  const gbrain = deps.gbrain ?? realGbrain();
  const cwd = deps.cwd ?? root;
  const dateStr = deps.nowDate ?? localDate();
  const sleepMs = deps.sleepMs ?? defaultSleep;
  const json = args.json === true;

  const rawBody = resolveBodyInput(args.body, cwd);
  const parsed = parseMarkdown(rawBody);
  let bodyText = parsed.body.trim();
  if (!bodyText) fail("--body content cannot be empty");

  const inferredProject = args.project?.trim() || matchProjectFromCwd(root, cwd)?.projectId;
  const resolved = resolveSlugAndTags(args.kind, inferredProject, args.slug, bodyText, dateStr);

  if (args.kind === "state") {
    validateStateSkeleton(bodyText);
  }
  if (args.supersedes !== undefined) {
    const oldSlug = args.supersedes.trim();
    if (!oldSlug) fail("--supersedes requires a non-empty slug");
    bodyText = injectSupersedesLine(bodyText, oldSlug);
  }

  const provenanceTag = args.cron ? "source:cron" : "source:session";
  const fields: Record<string, string> = {
    type: resolved.pageType,
    source: "jspace-cli",
    ...(resolved.frontmatterProject ? { project: resolved.frontmatterProject } : {}),
    ...(args.supersedes ? { supersedes: args.supersedes.trim() } : {}),
  };
  const frontmatter = serializeFrontmatter(fields, {
    tags: [resolved.routingTag, provenanceTag],
  });
  const content = `${frontmatter}${bodyText.endsWith("\n") ? bodyText : `${bodyText}\n`}`;

  const existing = await gbrain.getPage(resolved.slug);
  let expectedRevision: string | undefined;
  let intent: "create" | "replace" = "create";
  if (existing.ok) {
    expectedRevision = existing.page.revision;
    intent = "replace";
  } else if (existing.code !== "not_found") {
    if (!TRANSIENT_CODES.has(existing.code)) {
      fail(`cannot pre-read ${resolved.slug}: [${existing.code}] ${existing.message}`);
    }
  }

  const origin: GbrainContentOrigin = args.origin ?? "user_said";
  const requestId = crypto.randomUUID();
  let lastCode: GbrainErrorCode = "unknown";
  let lastError = "";

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const res = await gbrain.putPage({
      slug: resolved.slug,
      content,
      requestId,
      contentOrigin: origin,
      sourceId: requestId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    });
    if (res.ok) {
      const data = {
        outcome: "committed",
        kind: args.kind,
        slug: resolved.slug,
        intent,
        revision: res.revision,
        tags: [resolved.routingTag, provenanceTag],
        ...(resolved.frontmatterProject ? { project: resolved.frontmatterProject } : {}),
      };
      return {
        lines: json
          ? []
          : [
              `jspace: ok: remembered ${args.kind} -> ${resolved.slug} (${intent}, rev=${res.revision})`,
              `  tags=${resolved.routingTag},${provenanceTag}${resolved.frontmatterProject ? ` project=${resolved.frontmatterProject}` : ""}`,
            ],
        ...(json ? { data } : {}),
      };
    }
    lastCode = res.code;
    lastError = res.message;
    if (!TRANSIENT_CODES.has(res.code) || attempt === RETRY_DELAYS_MS.length) break;
    await sleepMs(RETRY_DELAYS_MS[attempt]!);
  }

  if (TRANSIENT_CODES.has(lastCode) && (intent === "create" || expectedRevision !== undefined)) {
    const env = withPendingMutationLock(root, () =>
      stageEnvelope(root, {
        requestId,
        producer: "remember",
        slug: resolved.slug,
        content,
        intent,
        contentOrigin: origin,
        ...(intent === "replace" && expectedRevision !== undefined ? { expectedRevision } : {}),
      }),
    );
    const data = {
      outcome: "staged_pending",
      envelopeId: env.id,
      slug: resolved.slug,
      reason: lastError,
    };
    return {
      exitCode: 1,
      errors: [`gbrain busy (${lastCode}); staged to pending: ${env.id}`],
      lines: json
        ? []
        : [
            `jspace: remember staged to pending (envelope ${env.id}) for ${resolved.slug}`,
            `  reason: ${lastError}`,
          ],
      ...(json ? { data } : {}),
    };
  }

  return {
    exitCode: 1,
    errors: [`remember failed [${lastCode}]: ${lastError}`],
    lines: json ? [] : [`jspace: error: remember ${resolved.slug} failed [${lastCode}]: ${lastError}`],
    ...(json ? { data: { outcome: "failed", code: lastCode, reason: lastError, slug: resolved.slug } } : {}),
  };
}
