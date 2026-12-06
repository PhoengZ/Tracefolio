---
description: Add/update/retract user evidence or amend/confirm/reopen/remove saved works (including confirmed works).
---

Follow the Round 2+ Editing workflow in `skills/evidence-analysis/SKILL.md` for the user's requested edit ($ARGUMENTS):

1. Inspect the current saved work via `portfolio_summarize(view="full")` so you have exact `work_id`, `evidence_id`, and `record_revision`.
2. For new or updated external measurements/notes/architectural decisions, call `evidence_edit(action="add_evidence" | "update_evidence" | "retract_evidence", ...)`.
3. To update, confirm, reopen, or remove an existing work (even one already `user_reviewed`), call `evidence_edit(action="amend_work" | "review_work" | "reopen_work" | "remove_work", ...)` with a clear `reason`.
4. Report the new immutable `generation_id`, incremented `record_revision`, and updated `review_status`.
