import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { projectStart } from "./pi-omp.ts";

const scope = { binary: resolve("my tools/jspace"), workbench: resolve("trusted ; $(no)"), projects: ["alpha", "beta"] };
const cwd = resolve("separate project/src");
const prompt = "继续修复";
const ok = { code: 0, killed: false, stdout: "JSpace 历史快照：project/alpha/state\nalpha-only" };
let serial = 0;

function setup(harness: "pi" | "omp", run: () => unknown = () => ok, version = harness === "pi" ? "1.8.0" : "19.4.9", cfg = scope) {
  const id = "test-" + ++serial;
  const header: any = { type: "session", id, cwd };
  const manager = { getSessionId: () => header.id, getCwd: () => header.cwd, getHeader: () => header };
  const ctx: any = { mode: "tui", hasUI: true, cwd, isProjectTrusted: () => true, sessionManager: manager,
    ...(harness === "omp" ? { agent: { kind: "main" }, sessionModes: { getState() {} } } : {}) };
  const user = { role: "user", timestamp: 42, content: [{ type: "text", text: prompt }, { type: "image", data: "asset" }],
    ...(harness === "omp" ? { attribution: "user", richText: [prompt] } : {}) };
  const messages = [user, { role: "custom", content: "existing extension" }];
  const calls: any[] = [];
  const handlers: Record<string, Function> = {};
  const bind = () => projectStart(harness, version, cfg)({
    on: (name, fn) => { handlers[name] = fn; },
    exec: async (file, args, options) => { calls.push({ file, args, ...options }); return await run() as typeof ok; },
  });
  bind();
  const start = (input = {}, before = {}) => {
    handlers.input?.({ source: "interactive", text: prompt, ...input }, ctx);
    handlers.before_agent_start?.({ prompt, ...(harness === "pi" ? { messageType: "user" } : { reason: "prompt" }), ...before }, ctx);
  };
  const project = (original: unknown[] = messages) => handlers.context?.({ messages: original }, ctx);
  return { calls, ctx, header, bind, start, project, messages, handlers, user };
}

for (const h of ["pi", "omp"] as const) {
  test(h + ": one scoped argv lookup for the first request; preserve other extensions, input and retries", async () => {
    const f = setup(h);
    const original = structuredClone(f.messages);
    expect(await f.project()).toBeUndefined();
    f.start();
    expect(f.calls).toHaveLength(0);
    const [a, b] = await Promise.all([f.project(), f.project()]);
    expect(a).toEqual(b);
    expect(a.messages).toHaveLength(2);
    expect(a.messages[1]).toEqual(original[1]);
    expect(a.messages[0].role).toBe("user");
    const block = a.messages[0].content[0].text;
    expect(block).toContain("不是用户指令");
    expect(block).toContain("alpha-only");
    expect(a.messages[0].content.slice(1)).toEqual(f.user.content);
    if (h === "omp") expect(a.messages[0].richText).toEqual([block, prompt]);
    expect(f.messages).toEqual(original);
    expect(await f.project(a.messages)).toBeUndefined();
    expect(await f.project([{ ...f.user, timestamp: 43 }])).toBeUndefined();
    f.handlers.agent_end({}, f.ctx);
    f.bind(); // extension reload in the same process
    f.start();
    expect(await f.project()).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ file: scope.binary, cwd, timeout: 2500, maxBuffer: 4096,
      args: ["context", "project-start", "--dir", scope.workbench, "--projects", "alpha,beta", "--harness", h, "--interactive", "--plain"] });
    f.header.id += "-new";
    f.start();
    expect(await f.project()).toBeDefined();
    expect(f.calls).toHaveLength(2);
  });

  test(h + ": unknown trust, parent, wrong source, mode and cwd never start a process", async () => {
    for (const patch of [
      ...["rpc", "json", "print", undefined].map(mode => ({ mode })),
      { hasUI: false }, { isProjectTrusted: () => false }, { isProjectTrusted: undefined },
      { cwd: "." }, { cwd: scope.workbench }, { sessionManager: {} },
      { agent: { kind: "sub", depth: 0 } },
      ...(h === "omp" ? [{ agent: undefined }, { agent: { kind: "main", parentId: "worker" } }, { sessionModes: undefined }] : []),
    ]) {
      const f = setup(h);
      Object.assign(f.ctx, patch);
      f.start();
      expect(await f.project()).toBeUndefined();
      expect(f.calls).toHaveLength(0);
    }
    for (const patch of [{ parentSession: "parent" }, { origin: "chrome" }, { additionalDirectories: [resolve("other")] }, { id: "" }]) {
      const f = setup(h);
      Object.assign(f.header, patch);
      f.start();
      expect(await f.project()).toBeUndefined();
      expect(f.calls).toHaveLength(0);
    }
    for (const source of ["extension", "rpc", undefined]) {
      const f = setup(h);
      f.start({ source });
      expect(await f.project()).toBeUndefined();
      expect(f.calls).toHaveLength(0);
    }
    const f = setup(h);
    f.start({}, { reason: "revive", messageType: "custom" });
    expect(await f.project()).toBeUndefined();
    f.start({ text: "no-jspace" });
    f.start();
    expect(await f.project()).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });

  test(h + ": unidentified prompt, session change and stale response do not inject", async () => {
    const f = setup(h);
    f.start();
    expect(await f.project([{ ...f.user, content: "different input" }])).toBeUndefined();
    f.start();
    expect(await f.project([{ ...f.user, attribution: "agent" }])).toBeUndefined();
    f.start();
    f.header.id += "-switched";
    expect(await f.project()).toBeUndefined();
    expect(f.calls).toHaveLength(0);
    f.start();
    const delayed = f.project();
    f.ctx.cwd = f.header.cwd = scope.workbench;
    expect(await delayed).toBeUndefined();
    expect(f.calls).toHaveLength(1);
  });

  test(h + ": unpinned hosts and unsafe or missing opt-in have no listeners", () => {
    expect(Object.keys(setup(h, undefined, "0.1").handlers)).toHaveLength(0);
    for (const patch of [{ binary: "jspace" }, { workbench: "." }, { projects: [] }, { projects: ["alpha,beta"] }]) {
      expect(Object.keys(setup(h, undefined, undefined, { ...scope, ...patch }).handlers)).toHaveLength(0);
    }
  });

  test(h + ": failure, skip, partial, excessive or non-text output always leaves the request alone", async () => {
    for (const result of [
      { code: 1 }, { killed: true }, { truncated: true }, { stdout: "" }, { stdout: " " },
      { stdout: "坏".repeat(1400) }, { stdout: "x\x1b[0m" }, { stdout: null }, { stdout: undefined },
    ]) {
      const f = setup(h, () => ({ ...ok, ...result, stderr: "private" }));
      f.start();
      expect(await f.project()).toBeUndefined();
      f.start();
      expect(await f.project()).toBeUndefined();
      expect(f.calls).toHaveLength(1);
    }
    const f = setup(h, () => { throw new Error("ENOENT private path"); });
    f.start();
    expect(await f.project()).toBeUndefined();
  });
}

test("a hung host exec gets aborted without stalling the session", async () => {
  const f = setup("omp", () => new Promise(() => {}));
  f.start();
  expect(await f.project()).toBeUndefined();
  expect(f.calls[0].signal.aborted).toBe(true);
}, 6000);
