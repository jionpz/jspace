// application/automation/failure.test.ts — pure failure-reason classifier.
// Run: bun test application/automation/failure.test.ts
import { expect, test } from "bun:test";
import { classifyFailure, type FailureInput } from "./failure.ts";

function input(over: Partial<FailureInput> = {}): FailureInput {
  return { exit: 0, timedOut: false, stalled: false, batchStale: false, output: "done\n", ...over };
}

test("ok run has no reason", () => {
  expect(classifyFailure(input())).toBeUndefined();
});

test("stalled wins over timeout and exit code", () => {
  expect(classifyFailure(input({ stalled: true, timedOut: true, exit: 124 }))).toBe("stalled");
});

test("timeout is the terminal cause when the budget fired", () => {
  expect(classifyFailure(input({ timedOut: true, exit: 124, output: "" }))).toBe("timeout");
});

test("empty output on a zero exit is empty_output", () => {
  expect(classifyFailure(input({ output: "" }))).toBe("empty_output");
});

test("unverifiable inbox batch is batch_stale", () => {
  expect(classifyFailure(input({ batchStale: true }))).toBe("batch_stale");
});

test("spawn error is distinguished from a harness failure", () => {
  expect(classifyFailure(input({ exit: 1, output: "jspace: spawn error: ENOENT\n" }))).toBe("spawn_error");
});

test("auth failure", () => {
  expect(classifyFailure(input({ exit: 1, output: "Not logged in · Please run /login\n" }))).toBe("auth");
});

test("auth wins over a co-occurring API error", () => {
  expect(classifyFailure(input({ exit: 1, output: "Not logged in\nAPI Error: Request timed out\n" }))).toBe("auth");
});

test("a filesystem permission denial is not credentials/auth", () => {
  expect(classifyFailure(input({ exit: 1, output: "EPERM: permission denied, open '/tmp/x'\n" }))).toBe("exit_nonzero");
});

test("API stall / upstream failure", () => {
  expect(classifyFailure(input({ exit: 1, output: "API Error: Request timed out after 1071s\n" }))).toBe("api_stall");
  expect(classifyFailure(input({ exit: 1, output: "read ECONNRESET\n" }))).toBe("api_stall");
});

test.each([
  "API Error: Request rejected (429) · Free usage limit reached",
  "Request refused (429)",
  "API Error: (429)",
  'API Error: 429 {"error":{"type":"rate_limit_error"}}',
  "API Error: 429",
  "HTTP 429",
  "HTTP/2 429",
  "Request failed with status code 429",
  "HTTP/1.1 429 Too Many Requests",
  "http_status: 429",
  "status_code=429",
  '{"status": 429}',
  "insufficient_quota",
  "Error: quota exceeded",
  "You exceeded your current quota",
  "Error: usage limit reached for this plan",
  "The usage limit has been reached",
  "rate limit exceeded",
  "免费额度已用完",
])("provider limit: %s", (output) => {
  expect(classifyFailure(input({ exit: 1, output }))).toBe("quota");
});

test.each([
  "line (429)", "retried (429) times", "items processed (429)",
  "job status: 429 rows", "exit status=429",
  "rejected 3 rows (429)", "rows refused at line (429)", "Connection refused (429)",
  "src/index.ts:429:17", "processed 429 tokens",
  "Request failed with status code 4290",
  "Request failed with status code 503 after 429 ms",
  "EDQUOT: disk quota exceeded while writing cache",
  "Usage limit: 100000. Error writing local cache",
  "读取配置失败。服务商剩余额度充足。",
])("ordinary non-zero exit: %s", (output) => {
  expect(classifyFailure(input({ exit: 1, output }))).toBe("exit_nonzero");
});

test.each([
  "API Error: invalid input at line (429)",
  "API Error: Request timed out after 429s",
  "API Error: Request timed out after 429.5s",
  "API Error: Request timed out after 429 seconds",
  "duration_ms: 429\nread ECONNRESET",
])("API failure mentioning a count or duration: %s", (output) => {
  expect(classifyFailure(input({ exit: 1, output }))).toBe("api_stall");
});

test("quota evidence preserves run outcome and higher-priority failures", () => {
  const output = "API Error: Request rejected (429)";
  expect(classifyFailure(input({ output }))).toBeUndefined();
  expect(classifyFailure(input({ exit: 1, timedOut: true, output }))).toBe("timeout");
  expect(classifyFailure(input({ exit: 1, output: "Not logged in\n" + output }))).toBe("auth");
  expect(classifyFailure(input({ exit: 1, output: "jspace: spawn error: ENOENT\n" + output }))).toBe("spawn_error");
});

test("explicit model errors are model, but the non-fatal claude-code warning is not", () => {
  expect(classifyFailure(input({ exit: 1, output: "model not found: acme/missing\n" }))).toBe("model");
  // This warning appears in successful runs too (query_source: sdk and
  // generate_session_title); it must not become the root cause.
  const noise = '[claude-code:unrecognized_model] {"model":"acme/turbo","query_source":"sdk"}\n';
  expect(classifyFailure(input({ exit: 1, output: noise }))).toBe("exit_nonzero");
});

test("unmatched non-zero exit falls back to exit_nonzero", () => {
  expect(classifyFailure(input({ exit: 1, output: "something broke\n" }))).toBe("exit_nonzero");
});

// --- system_sleep (2026-10-27) ---------------------------------------------
// The host slept mid-run. The harness says so verbatim; before this the same
// symptom was filed as an upstream stall and the fix went to the provider.

test("suspend evidence in the harness output -> system_sleep, not api_stall", () => {
  const suspend = [
    "[claude-code:unrecognized_model] {\"model\":\"opencode-go/deepseek-v4.1-flash\",\"query_source\":\"sdk\"}",
    "Connection error.",
    "Connection lost while your computer was asleep",
    "Stream watchdog detected system suspend; aborting",
  ].join("\n");
  expect(classifyFailure(input({ timedOut: true, exit: 143, output: suspend }))).toBe("system_sleep");
});

test("system_sleep outranks timeout (a sleep failure ALWAYS also times out)", () => {
  const out = "{\"message\":\"Connection error.\",\"connection\":{\"code\":\"StreamSuspended\"}}";
  // Without the precedence rule this would be reported as `timeout`, and the
  // new reason would be unreachable in practice.
  expect(classifyFailure(input({ timedOut: true, exit: 124, output: out }))).toBe("system_sleep");
});

test("stalled still outranks system_sleep (the watchdog fired first)", () => {
  const out = "Connection lost while your computer was asleep";
  expect(classifyFailure(input({ stalled: true, timedOut: true, exit: 124, output: out }))).toBe("stalled");
});

test("a plain timeout with no suspend evidence stays timeout", () => {
  expect(classifyFailure(input({ timedOut: true, exit: 143, output: "API Error: Request timed out after 900s\n" }))).toBe("timeout");
});

test("suspend evidence is read from raw output, not stripped as model noise", () => {
  // The suspend line arrives alongside the non-fatal model warning; stripping
  // that warning must not take the suspend evidence with it.
  const out = "[claude-code:unrecognized_model] {\"model\":\"auto/x\"}\nStreamSuspended\n";
  expect(classifyFailure(input({ timedOut: true, exit: 143, output: out }))).toBe("system_sleep");
});
