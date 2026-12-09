// application/commands/command.ts — declarative CommandSpec parser, help, and rendering.
export interface PositionalSpec { name: string; required?: boolean; rest?: boolean; validate?: (value: string) => string | null; help: string; }
export interface OptionSpec { name: string; short?: string; dest?: string; takesValue: boolean; required?: boolean; repeatable?: boolean; singleUse?: boolean; group?: string; validate?: (value: string) => string | null; metavar?: string; help: string; }
export interface OptionGroup { id: string; members: string[]; required: boolean; message: string; }
export interface CommandFeatures { dir?: boolean; json?: boolean; dryRun?: boolean; }
export interface CommandSpec<T = Record<string, unknown>> {
  name: string; summary: string; description?: string; features?: CommandFeatures;
  options?: OptionSpec[]; positionals?: PositionalSpec[]; groups?: OptionGroup[];
  children?: CommandSpec<any>[]; commandArgName?: string; customHelp?: string; section?: string; hidden?: boolean;
  examples?: readonly string[];
  handler?: (ctx: CmdContext, args: T) => CmdResult | Promise<CmdResult>;
}
export interface CmdContext { json: boolean; dryRun: boolean; dir: string | undefined; root: string; cwd: string; }
export interface CmdResult { exitCode?: number; lines: string[]; errors?: string[]; warnings?: string[]; data?: unknown; }
export type ParseOutcome = { kind: "run"; spec: CommandSpec; args: Record<string, unknown>; dir: string | undefined } | { kind: "help"; text: string } | { kind: "version" };

export class ArgError extends Error {
  usage: string; prog: string;
  constructor(usage: string, prog: string, message: string) { super(message); this.usage = usage; this.prog = prog; }
}
const err = (usage: string, prog: string, msg: string): never => { throw new ArgError(usage, prog, msg); };

const HELP_OPT: OptionSpec = { name: "--help", short: "-h", takesValue: false, help: "show this help message and exit" };
const VERSION_OPT: OptionSpec = { name: "--version", takesValue: false, help: "show program's version number and exit" };
const FEAT_OPTS: Record<keyof Required<CommandFeatures>, OptionSpec> = {
  dir: { name: "--dir", dest: "dir", takesValue: true, metavar: "DIR", help: "workbench root directory (default: current directory)" },
  json: { name: "--json", dest: "json", takesValue: false, help: "output JSON" },
  dryRun: { name: "--dry-run", dest: "dryRun", takesValue: false, help: "print the plan without executing" },
};
const allOptions = (s: CommandSpec): OptionSpec[] =>
  [...(["dir", "json", "dryRun"] as const).filter((k) => s.features?.[k]).map((k) => FEAT_OPTS[k]), ...(s.options ?? [])];
const optionToken = (o: OptionSpec): string => {
  const b = o.short ? `${o.short}, ${o.name}` : o.name;
  return o.takesValue ? `${b} ${o.metavar ?? o.name.replace(/^--/, "").replace(/-/g, "_").toUpperCase()}` : b;
};
const lastVal = (l: string[] | true | undefined): string | undefined => (Array.isArray(l) && l.length ? l[l.length - 1] : undefined);
const isHelp = (tok: string): boolean => tok === "-h" || tok === "--help";
const visible = (s: CommandSpec): CommandSpec[] => (s.children ?? []).filter((c) => !c.hidden);
// Optimal string alignment distance: insert/delete/substitute plus adjacent transposition, each cost 1.
function editDistance(a: string, b: string): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, prev2[j - 2]! + 1);
    }
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}
function invalidChoice(usage: string, prog: string, argName: string, tok: string, spec: CommandSpec): never {
  const names = visible(spec).map((c) => c.name);
  // Allow at most 2 edits, and never more than half the typed length, so 1-letter tokens get no guess.
  const limit = Math.min(2, Math.floor(tok.length / 2));
  let best: string | undefined, bestD = limit + 1;
  for (const n of names) { const d = editDistance(tok, n); if (d < bestD) { best = n; bestD = d; } }
  const hint = best ? `; did you mean '${best}'?` : "";
  throw new ArgError(usage, prog, `argument ${argName}: invalid choice: '${tok}' (choose from '${names.join("', '")}')${hint}`);
}

function buildUsage(spec: CommandSpec, prog: string, isRoot: boolean): string {
  const parts: string[] = [`[${HELP_OPT.short}]`];
  if (isRoot) parts.push(`[${optionToken(VERSION_OPT)}]`);
  const opts = allOptions(spec), groups = spec.groups ?? [], inGroup = new Set(groups.flatMap((g) => g.members));
  const grpText = (g: OptionGroup) => `(${g.members.map((m) => optionToken(opts.find((o) => o.name === m)!)).join(" | ")})`;
  const emitted = new Set<string>();
  for (const o of opts) {
    if (inGroup.has(o.name)) {
      for (const g of groups) if (g.members[0] === o.name && !emitted.has(g.id)) { parts.push(grpText(g)); emitted.add(g.id); }
      continue;
    }
    parts.push(o.required ? optionToken(o) : `[${optionToken(o)}]`);
  }
  for (const g of groups) if (!emitted.has(g.id)) parts.push(grpText(g));
  for (const p of spec.positionals ?? []) parts.push(p.rest ? `[${p.name} ...]` : p.required ? p.name : `[${p.name}]`);
  if (visible(spec).length) parts.push(`{${visible(spec).map((c) => c.name).join(",")}}`, "...");
  return `usage: ${prog} ${parts.join(" ")}`.trimEnd();
}

export function buildHelp(spec: CommandSpec, prog: string, isRoot: boolean): string {
  if (spec.customHelp) return spec.customHelp;
  const lines: string[] = [buildUsage(spec, prog, isRoot)];
  if (spec.description) lines.push("", spec.description);
  const children = visible(spec);
  if (children.length) {
    const w = Math.max(...children.map((c) => c.name.length));
    if (children.some((c) => c.section !== undefined)) {
      const grouped = new Map<string, CommandSpec[]>();
      for (const c of children) { const k = c.section ?? "commands"; grouped.set(k, [...(grouped.get(k) ?? []), c]); }
      for (const [k, items] of grouped) { lines.push("", `${k}:`); for (const c of items) lines.push(`    ${c.name.padEnd(w + 2)}${c.summary}`); }
    } else {
      lines.push("", "positional arguments:", `  {${children.map((c) => c.name).join(",")}}`);
      for (const c of children) lines.push(`    ${c.name.padEnd(w + 2)}${c.summary}`);
    }
  } else if (spec.positionals?.length) {
    lines.push("", "positional arguments:");
    const w = Math.max(...spec.positionals.map((p) => p.name.length));
    for (const p of spec.positionals) lines.push(`  ${p.name.padEnd(w + 2)}${p.help}`);
  }
  const opts = allOptions(spec);
  if (opts.length) {
    lines.push("", "options:");
    const rows: [string, string][] = [[`${HELP_OPT.short}, ${HELP_OPT.name}`, HELP_OPT.help], ...(isRoot ? [[optionToken(VERSION_OPT), VERSION_OPT.help] as [string, string]] : []), ...opts.map((o): [string, string] => [optionToken(o), o.help])];
    const w = Math.min(Math.max(...rows.map(([l]) => l.length)), 24);
    for (const [l, d] of rows) lines.push(...(l.length + 2 > w ? [`  ${l}`, `${" ".repeat(w + 2)}${d}`] : [`  ${l.padEnd(w + 2)}${d}`]));
  }
  if (spec.examples?.length) {
    lines.push("", "examples:", ...spec.examples.map((example) => `  ${example}`));
  }
  return lines.join("\n");
}

function collect(argv: string[], usage: string, prog: string, opts: OptionSpec[]) {
  const flags = new Map<string, string[] | true>(), positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (raw.startsWith("-")) {
      const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
      const [name, inlineVal] = eq !== -1 ? [raw.slice(0, eq), raw.slice(eq + 1)] : [raw, null];
      if (isHelp(name)) return { flags, positionals, help: true };
      const opt = opts.find((o) => o.name === name);
      if (!opt) throw new ArgError(usage, prog, `unrecognized arguments: ${raw}`);
      if (opt.singleUse && flags.has(name)) err(usage, prog, `argument ${name}: provide only once`);
      if (opt.takesValue) {
        let val = inlineVal;
        if (val === null) {
          if (i + 1 >= argv.length || (argv[i + 1]!.startsWith("-") && argv[i + 1] !== "-")) err(usage, prog, `argument ${name}: expected one argument`);
          val = argv[++i]!;
        }
        const cur = flags.get(name);
        if (Array.isArray(cur)) cur.push(val); else flags.set(name, [val]);
      } else {
        if (inlineVal !== null) err(usage, prog, `unrecognized arguments: ${raw}`);
        flags.set(name, true);
      }
    } else positionals.push(raw);
  }
  return { flags, positionals, help: false };
}

function buildArgs(spec: CommandSpec, col: ReturnType<typeof collect>, usage: string, prog: string): Record<string, unknown> {
  const args: Record<string, unknown> = {}, opts = allOptions(spec), groups = spec.groups ?? [], inGroup = new Set(groups.flatMap((g) => g.members));
  for (const o of opts) {
    const k = o.dest ?? o.name.replace(/^--/, "").replace(/-/g, "_"), raw = col.flags.get(o.name);
    args[k] = raw === true ? true : Array.isArray(raw) ? (o.repeatable ? raw : lastVal(raw)) : (o.takesValue ? undefined : false);
  }
  const missing: string[] = [], pos = spec.positionals ?? [];
  for (let i = 0; i < pos.length; i++) if (pos[i]!.required && !(pos[i]!.rest ? col.positionals.length > i : col.positionals[i] !== undefined)) missing.push(pos[i]!.name);
  for (const o of opts) if (o.required && !inGroup.has(o.name) && col.flags.get(o.name) === undefined) missing.push(o.name);
  if (missing.length) err(usage, prog, `the following arguments are required: ${missing.join(", ")}`);

  const restIdx = pos.findIndex((p) => p.rest);
  if (!pos.length) {
    if (col.positionals.length) err(usage, prog, `unrecognized arguments: ${col.positionals.join(" ")}`);
  } else if (restIdx === -1) {
    if (col.positionals.length > pos.length) err(usage, prog, `unrecognized arguments: ${col.positionals.slice(pos.length).join(" ")}`);
    for (let i = 0; i < pos.length; i++) {
      const p = pos[i]!, val = col.positionals[i];
      if (val !== undefined) {
        if (args[p.name] !== undefined && args[p.name] !== false) err(usage, prog, `argument ${p.name}: ambiguous (provided as both --${p.name} and positional)`);
        args[p.name] = val;
      }
    }
  } else {
    for (let i = 0; i < restIdx; i++) args[pos[i]!.name] = col.positionals[i];
    args[pos[restIdx]!.name] = col.positionals.slice(restIdx);
  }

  for (const g of groups) {
    const present = g.members.filter((m) => col.flags.get(m) !== undefined);
    if (present.length > 1) err(usage, prog, `argument ${present[present.length - 1]}: not allowed with argument ${present[present.length - 2]}`);
    if (g.required && !present.length) err(usage, prog, g.message);
  }
  for (const o of opts) {
    if (!o.validate) continue;
    const raw = col.flags.get(o.name);
    if (Array.isArray(raw)) for (const v of o.repeatable ? raw : [lastVal(raw) as string]) { const e = o.validate(v); if (e) err(usage, prog, e); }
  }
  for (const p of pos) {
    if (!p.validate) continue;
    for (const v of (p.rest ? (args[p.name] as string[]) : [args[p.name] as string]) ?? []) if (typeof v === "string") { const e = p.validate(v); if (e) err(usage, prog, e); }
  }
  return args;
}

export function parse(argv: string[], root: CommandSpec, env: { prog?: string } = {}): ParseOutcome {
  if (argv[0] === "help") {
    const rest = argv.slice(1), sep = rest.indexOf("--");
    argv = sep === -1 ? [...rest, "--help"] : [...rest.slice(0, sep), "--help", ...rest.slice(sep)];
  }
  const progBase = env.prog ?? "jspace", rootHelp = buildHelp(root, progBase, true), rootUsage = rootHelp.split("\n\n")[0]!;
  if (!argv.length || argv[0]!.startsWith("-") && argv[0] !== "--version" && !isHelp(argv[0]!)) {
    err(rootUsage, progBase, "the following arguments are required: command");
  }
  if (argv[0] === "--version") return { kind: "version" };
  if (isHelp(argv[0]!)) return { kind: "help", text: rootHelp };
  const top = root.children ?? [];
  if (!top.some((c) => c.name === argv[0])) invalidChoice(rootUsage, progBase, "command", argv[0]!, root);

  let cur = root, prog = progBase, rest = argv;
  while (cur.children?.length) {
    const c = cur.children.find((x) => x.name === rest[0]);
    if (!c) {
      const tok = rest[0];
      if (cur !== root && !cur.handler && tok !== undefined && !tok.startsWith("-")) {
        invalidChoice(buildHelp(cur, prog, false).split("\n\n")[0]!, prog, cur.commandArgName ?? "command", tok, cur);
      }
      break;
    }
    prog = `${prog} ${rest[0]}`; cur = c; rest = rest.slice(1);
    if (!c.children?.length) break;
  }
  const helpText = buildHelp(cur, prog, false), usage = helpText.split("\n\n")[0]!;
  const col = collect(rest, usage, prog, allOptions(cur));
  if (col.help) return { kind: "help", text: helpText };
  if (!cur.handler) err(usage, prog, `the following arguments are required: ${cur.commandArgName ?? "command"}`);
  const args = buildArgs(cur, col, usage, prog);
  return { kind: "run", spec: cur, args, dir: typeof args.dir === "string" ? args.dir : undefined };
}

export const render = (ctx: CmdContext, result: CmdResult): string[] =>
  ctx.json && result.data !== undefined ? [JSON.stringify(result.data, null, 2)] : [...result.lines];
