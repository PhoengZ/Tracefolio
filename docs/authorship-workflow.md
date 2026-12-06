# Authorship audit workflow

> Canonical plugin skill: [skills/authorship-audit/SKILL.md](../skills/authorship-audit/SKILL.md).

Repository ownership and committer identity do not establish who authored a project's changes. Tracefolio's read-only two-layer authorship audit runs via `portfolio_summarize(view="brief", include_authorship_audit=True)` without mutating saved semantic generations.

1. **Identity sync via GitHub OAuth:** Completing `github_auth_complete` automatically fetches the user's numeric GitHub account ID (`GET /user`) and verified emails (`GET /user/emails`) into `~/.tracefolio/workspace.json`.
2. **Layer 1 (Component & Path Ground Truth):** Compares GitHub commit `author.id` and linked owner emails against non-merge commit metadata at pinned HEAD revisions per top-level component. Non-Git directories (`local_directory`) report `unverifiable_non_git`.
3. **Layer 2 (Work & Claim Cross-Check):** Maps every saved work and claim's cited evidence against Layer 1 to surface False Positive risks (`other_authored_only`, `minor_touch_only`) and False Negative gaps (`unverified` on owner-authored code).
4. **AI-assistant trailers:** Recognized AI `Co-authored-by` trailers (Claude, Codex, Gemini, Copilot) represent tool usage, not human collaboration, and do not downgrade owner-authored changes to collaborative. Omit AI assistant labels from resume drafts by default.
5. **Follow-up corrections:** To fix misattributed works after reviewing audit results, use `evidence_edit(action="amend_work" | "reopen_work" | "remove_work")` so changes are tracked cleanly in a new immutable generation.
