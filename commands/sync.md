---
description: Incrementally collect new evidence from saved cursors and analyze only changed or pending projects.
---

Follow `skills/evidence-analysis/SKILL.md` to update the requested scope ($ARGUMENTS or all enabled projects):

1. Read saved state first via `portfolio_status(project_ids=...)` to inspect each project's `generation_id`, per-source `head` cursor, `collection_mode`, and `analysis_action`.
2. Collect incrementally via `evidence_collect(project_ids=...)` with **`mode` unset (`None`)** so each source continues from its saved cursor and authorship cache (only pass `mode` if the user explicitly asks to switch collection modes).
3. **Skip unchanged projects:** Check `needs_analysis` / `fast_path_hit` per project in the `evidence_collect` result. Do NOT call `investigation_packet` or `proposal_apply` for projects where `needs_analysis` is `False`.
4. Only for projects with `needs_analysis: True`, run `investigation_packet(action="create")`, analyze the delta packet against `prior_works` (applying the Authorship Verification Gate and `references/measurement-rubric.md`), and publish via `proposal_apply`.
5. Return a concise brief summary via `portfolio_summarize(view="brief")` distinguishing updated projects from already up-to-date (skipped) projects, noting coverage, unknowns, and review status.
