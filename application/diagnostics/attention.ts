import { readAttentionSources } from "../../adapters/fs/attention-sources.ts";
import { parseAttentionDocument, projectAttention, type AttentionSource } from "../../core/contracts/attention.ts";
import type { CmdResult } from "../commands/command.ts";

const DISPLAY_LIMIT = 5;
const text = (value: string): string => value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").trim();
const ref = (loc: { projectId: string; sourcePath: string }): string => `${text(loc.projectId)}: ${text(loc.sourcePath)}`;

/** Build a read-only decision view; do not invoke status's doctor/network/harness paths. */
export function attentionWorkbench(root: string, json: boolean, now = new Date()): CmdResult {
  const scanned = readAttentionSources(root);
  const sources: AttentionSource[] = [];
  const projectCoverage = scanned.rows.map(({ projectId, state, reason, sourcePath, markdown }) => {
    const base = { projectId, ...(sourcePath !== undefined ? { sourcePath: text(sourcePath) } : {}) };
    if (state !== "ready" || sourcePath === undefined || markdown === undefined) {
      return { ...base, state: state === "ready" ? "invalid" as const : state, ...(reason ? { reason: text(reason) } : {}) };
    }
    const parsed = parseAttentionDocument(markdown);
    if (!parsed.ok) {
      const issue = parsed.issues[0];
      return { ...base, state: "invalid" as const, reason: issue ? text(`${issue.path}: ${issue.message}`) : "attention source invalid" };
    }
    sources.push({ projectId, sourcePath: text(sourcePath), document: parsed.value });
    return { ...base, state: "ready" as const };
  });
  const unknown = projectCoverage.filter((p) => p.state !== "ready");
  const { decisions, followups, conflicts } = projectAttention(sources, now);
  const coverage = {
    status: scanned.registryIssue ? "unknown" : unknown.length || conflicts.length ? "partial" : "complete",
    ...(scanned.registryIssue ? { registryIssue: text(scanned.registryIssue) } : {}),
    projects: projectCoverage,
    inspected: sources.length,
    total: projectCoverage.length,
  };
  const data = { schema_version: 1, asOf: now.toISOString(), coverage, decisions, followups, conflicts };
  const result = scanned.registryIssue ? { exitCode: 1 } : {};
  if (json) return { ...result, lines: [], data };

  const lines = [`JSpace Attention · 检查 ${sources.length}/${projectCoverage.length} 个活跃项目 · ${coverage.status}`];
  if (coverage.registryIssue) lines.push(`未核实工作台登记：${coverage.registryIssue}`);
  else if (!projectCoverage.length) lines.push("没有活跃项目。");
  if (decisions.length) {
    lines.push(`等你决定 (${decisions.length})`);
    for (const item of decisions.slice(0, DISPLAY_LIMIT)) {
      lines.push(`- ${text(item.title)} [${item.locations.map((l) => text(l.projectId)).join(", ")}] · 最晚 ${item.decideBy ?? "未注明"}`);
      if (item.impact) lines.push(`  影响：${text(item.impact)}`);
      if (item.recommendation) lines.push(`  建议：${text(item.recommendation)}`);
      lines.push(`  负责人：${text(item.owner)} · 原件：${ref(item.locations[0]!)}`);
      if (item.evidence) lines.push(`  依据：${text(item.evidence)}`);
    }
    if (decisions.length > DISPLAY_LIMIT) lines.push(`另有 ${decisions.length - DISPLAY_LIMIT} 项；用 --json 查看全部。`);
  } else if (!scanned.registryIssue && projectCoverage.length) {
    lines.push(coverage.status === "complete" ? "已核对的来源没有声明需要你决定的事项。" : "已读来源没有可列出的决定；覆盖不全，不代表无事。");
  }
  if (followups.length) {
    lines.push(`到点复查 (${followups.length}，不等于需要你拍板)`);
    for (const item of followups.slice(0, DISPLAY_LIMIT)) lines.push(`- ${text(item.title)} · ${text(item.owner)} · ${item.reviewAt} · ${ref(item.locations[0]!)}`);
    if (followups.length > DISPLAY_LIMIT) lines.push(`另有 ${followups.length - DISPLAY_LIMIT} 项复查；用 --json 查看全部。`);
  }
  if (conflicts.length) {
    lines.push(`来源冲突 (${conflicts.length}，未合并为决定)`);
    for (const item of conflicts.slice(0, DISPLAY_LIMIT)) lines.push(`- ${text(item.id)} · ${item.locations.map(ref).join(" | ")}`);
    if (conflicts.length > DISPLAY_LIMIT) lines.push(`另有 ${conflicts.length - DISPLAY_LIMIT} 个冲突；用 --json 查看全部。`);
  }
  if (unknown.length) {
    lines.push(`未核实项目 (${unknown.length})`);
    for (const item of unknown.slice(0, DISPLAY_LIMIT)) lines.push(`- ${item.projectId}：${item.state}${item.reason ? ` (${item.reason})` : ""}`);
    if (unknown.length > DISPLAY_LIMIT) lines.push(`另有 ${unknown.length - DISPLAY_LIMIT} 个未核实项目；用 --json 查看全部。`);
  }
  return { ...result, lines };
}
