---
name: jspace-jstack
description: "Work inside a registered software Git repository using its self-contained AGENTS.md and optional personal JStack plugins. Do not run full JStack in the JSpace workbench root."
---

# JSpace ↔ JStack — optional engineering bridge

This reference describes a handoff, not an installer or an eighth default skill. Each target Git repository owns its self-contained `AGENTS.md`, tracker, and tests; developers may optionally install personal JStack plugins in their own harness.

## When to use

Use for implementation, refactoring, repository CI repair, code reviews and other software engineering tasks in a Git repository registered as a JSpace resource. Do not invoke JStack for unrelated research, inbox processing, reports, or asset filing.

## Routing and safety

1. Resolve the domain and resource in the workbench `.jspace/hub.json`; resolve its machine-local primary path using `.jspace/local.json`. Read the domain's README and the target repository's `AGENTS.md` before editing.
2. Follow the repository's self-contained engineering rules and checks. Never install or run the engineering workflow in the workbench root.
3. If personal JStack plugins (`flow` / `spec` / `pstack`) are installed in the user's harness, follow the `route` skill and its prescribed stages. Otherwise work directly from the repository's `AGENTS.md`, tracker, and tests and stop at `PR-ready` without fetching or installing a fallback globally.
4. Use repository tracker and tests as sources of truth; report gate evidence, failures and review status. A skill being installed is not proof that runtime hooks enforced every gate.
5. Return concrete artifacts (changes, test commands/results, branch, PR and CI evidence) to the workbench context. Do not merge or deploy unless the user explicitly authorized it.
6. For lasting memory, use JSpace's `memory-writeback` as the **sole authoritative gbrain writer**. JStack's archive/review may propose facts and pointers; do not write a second independent set of memory pages.
