---
name: jspace-jstack
description: "Work inside a registered software Git repository using its project-scoped JStack workflow. Do not run full JStack in the JSpace workbench root."
---

# JSpace ↔ JStack — optional engineering bridge

This reference describes a handoff, not an installer or an eighth default skill. The actual plugins and gates are owned by the target Git repository's JStack project installation.

## When to use

Use for implementation, refactoring, repository CI repair, code reviews and other software engineering tasks in a Git repository registered as a JSpace resource. Do not invoke JStack for unrelated research, inbox processing, reports, or asset filing.

## Routing and safety

1. Resolve the domain and resource in the workbench `.jspace/hub.json`; resolve its machine-local primary path using `.jspace/local.json`. Read the domain's README and the target repository's `AGENTS.md` before editing.
2. Check for an actual project-scoped JStack installation and read its repository instructions. Never install or run the engineering workflow in the workbench root.
3. If the project has no working installation, report the missing prerequisite and use its documented setup path only when authorized. Do not fetch or install a fallback globally.
4. In the repository, follow the **actual installed** JStack `route` skill and its prescribed spec / pstack / flow stages. Use repository tracker and tests as sources of truth; report gate evidence, failures and review status. A skill being installed is not proof that runtime hooks enforced every gate.
5. Return concrete artifacts (changes, test commands/results, branch, PR and CI evidence) to the workbench context. Do not merge or deploy unless the user explicitly authorized it.
6. For lasting memory, use JSpace's `memory-writeback` as the **sole authoritative gbrain writer**. JStack's archive/review may propose facts and pointers; do not write a second independent set of memory pages.
