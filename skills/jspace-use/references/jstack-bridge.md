# JSpace ↔ JStack — optional engineering bridge

This reference describes a handoff, not an installer or an eighth default skill. Each target Git repository owns its self-contained `AGENTS.md`, tracker, and tests; developers may optionally install personal JStack v7 plugins in their own harness.

## When to use

Use this repository-level engineering handoff for implementation, refactoring, repository CI repair, code reviews, and PR delivery in a Git repository registered as a JSpace resource. Do not run this Git/PR engineering workflow for inbox processing, routine memory recall/writeback, scheduled weekly outputs, or asset filing; for non-trivial workbench daily tasks outside a target code repository (ambiguous scoping, service/cron troubleshooting, number verification, operational config blast-radius checks, adversarial plan review, prose polishing, or session handoff), use `references/daily-playbook.md` instead.

## Routing and safety

1. Resolve the domain and resource in the workbench `.jspace/hub.json`; resolve its machine-local primary path using `.jspace/local.json`. Read the domain's README and the target repository's `AGENTS.md` before editing.
2. Follow the repository's self-contained engineering rules and checks. Never install or run the engineering workflow in the workbench root.
3. If personal JStack v7 plugins (`jstack` / `pstack` / `matt`) are installed in the user's harness, invoke the target upstream skill directly when known or use `route` (`SKILL.md` → sibling `here.md` for the harness adapter table and `<pstack>` / `<matt>` paths) to locate the matching upstream `SKILL.md` (e.g. `<pstack>/skills/poteto-mode/SKILL.md`), while enforcing the target repository's own `AGENTS.md` and CI gates for verification, review, and delivery. Otherwise work directly from the repository's `AGENTS.md`, tracker, and tests and stop at `PR-ready` without fetching or installing a fallback globally.
4. Use repository tracker and tests as sources of truth; report gate evidence, failures and review status. A skill being installed is not proof that runtime hooks enforced every gate.
5. Return concrete artifacts (changes, test commands/results, verified commit SHA, review verdict, branch, PR and CI evidence) to the workbench context. Do not merge a PR, enable auto-merge, push to the default branch, or deploy unless explicitly authorized in the user's current message (JStack v7 `route` / `here.md` grants no external action or `self_merge` authority); when merging an authorized PR, always pass `--match-head-commit <verified-SHA>`.
6. Keep repository-scoped terms, ADRs, and domain or UI rules that code and tests cannot answer inside the target repository per its workflow; for workbench-wide lasting memory, use JSpace's `memory-writeback` as the **sole authoritative gbrain writer** and do not write a second independent set of memory pages.
