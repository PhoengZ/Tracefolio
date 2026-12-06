---
name: authorship-audit
description: Audits real code authorship across GitHub and local Git repositories using read-only two-layer verification. Use when the user asks what they actually authored, checks ownership on team repositories, or audits false-positive/false-negative attributions.
---

# Two-Layer Authorship Audit

Run read-only authorship verification without mutating saved semantic generations.

## Step 1 — Run Read-Only Audit via MCP
Call `portfolio_summarize(project_ids=..., view="brief", include_authorship_audit=True)`.

The audit executes two layers:
- **Layer 1 (Component / Path Ground Truth):** Compares GitHub `author.id` and linked owner emails against commit metadata per top-level component.
- **Layer 2 (Work & Claim Cross-Check):** Maps every saved work and claim's cited evidence against Layer 1 to surface False Positives (owner claimed work on teammate-owned code) and False Negatives (owner authored code marked `unverified`).

## Step 2 — Interpret Policy Rules Honestly
- **Never** treat repository ownership, committer identity, merge commits (`merge_context`), or snapshots alone as proof of sole authorship.
- **Empty identity ≠ zero contribution:** If `github_authenticated` is false and `configured_email_count == 0`, report `unverified` and suggest completing GitHub OAuth (`/tracefolio:setup`) so GitHub ID and verified emails are synced automatically.
- **AI-assistant trailers:** Recognized AI `Co-authored-by` trailers (Claude, Codex, Gemini, Copilot) count as tool usage, not human collaboration, and do not downgrade an owner-authored commit to collaborative.
- **Non-Git directories (`local_directory`):** Always report `unverifiable_non_git` honestly.

## Step 3 — Report Actionable Findings
Present a clear table grouping:
1. **Verified Personal Components (`self_only`)**
2. **Collaborative / Shared Components (`shared_with_others`)** with commit/line share
3. **Teammate / Unmatched Components (`other_only`, `unmatched_local_only`)** — flag any saved work citing them as a False Positive risk and offer to fix them via `evidence_edit(action="amend_work" | "reopen_work" | "remove_work")` if the user wants.
