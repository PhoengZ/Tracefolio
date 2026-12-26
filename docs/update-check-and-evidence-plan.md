# Update checks and incremental evidence

The sync command answers three questions in order. What changed upstream? Which
evidence should we collect? Which claims need analysis? A request to check for
updates stops after the first question. A request to summarize saved work uses
the saved portfolio directly.

## Delivery plan

1. Establish a shared completed Git revision, saved snapshot directory choices
   and full content collection. Retain the existing privacy and ownership rules.
2. Extend `portfolio_status` with an opt-in read-only check for each enabled
   connected source. Keep upstream freshness separate from pending analysis.
3. Collect incremental snapshots from the net change list. For commit history,
   send a single net diff per changed path and preserve the intervening messages,
   authorship and available PR descriptions. Let the agent request a pinned
   revision for extra context. Preserve existing historical evidence.
4. Route check-only requests to `check-updates`. Route sync through the check,
   source collection and evidence analysis. Add a commit-reading reference
   for deciding when to request more context.
5. Run the regression suite, lint and whitespace checks, publish the feature
   branch and open a pull request targeting `main`.

## Acceptance criteria

| ID | Task | Test | Expected outcome |
| --- | --- | --- | --- |
| AC1 | 1 | Switch at the same SHA and after another commit | Preserve reviews, pending evidence and directory choices. Process only the new range. |
| AC2 | 1 | Retry a large commit with the previous byte limits | Reach the new head. Repeat sync produces no new evidence. |
| AC3 | 2 | Compare saved state with local Git, a folder and mocked GitHub | Report changed, unchanged, first sync and unavailable sources without writing state. Keep pending analysis visible independently. |
| AC4 | 3 | Edit one file twice, revert a second, delete or rename a third | Read the final snapshot once per changed path. Preserve relevant intermediate messages and deletion provenance in history mode. |
| AC5 | 3 | Repeat a PR across commits and simulate missing metadata | Include each available PR body once, sanitize text, keep attribution conservative and surface incomplete context. |
| AC6 | 4 | Check plugin packaging, routing and MCP calls | A check alone stops before collection. Sync skips unchanged projects with no pending work. |
| AC7 | 5 | Run Ruff, pytest and `git diff --check`, then inspect the PR | Tests pass and the PR targets `main`. |

Use synthetic repositories, mocked network responses and temporary state.
Record verification results in the PR.
