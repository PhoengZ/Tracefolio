---
description: Incrementally collect new evidence from saved cursors and analyze only changed or pending projects.
---

Follow `skills/evidence-analysis/SKILL.md` to update the requested scope ($ARGUMENTS or all enabled projects):

1. Follow `skills/check-updates/SKILL.md` via `portfolio_status(project_ids=..., check_updates=True)`. Separate source changes from pending analysis. For check-only requests, report the result and stop. When syncing, reuse unchanged, settled projects and analyze existing backlog directly.
2. For snapshot updates, follow `skills/snapshot-reading/SKILL.md`. Inspect the preview paths and `scope_drift` flags; reuse the saved scope when it still fits, or run `evidence_collect(project_ids=[...], scan_only=True, include_out_of_scope=True)` and update `include_paths` via `source_manage` / `exclude_dirs` before collecting when drift or a major refactor appears. For commit history, collect the pinned range and follow `skills/evidence-analysis/references/commit-reading.md`. Leave `mode` unset unless the user requests a switch.
3. **Skip unchanged projects:** Check `needs_analysis` / `fast_path_hit` per project in the `evidence_collect` result. Do NOT call `investigation_packet` or `proposal_apply` for projects where `needs_analysis` is `False`.
4. Only for projects with `needs_analysis: True`, run `investigation_packet(action="create")`, analyze the delta packet against `prior_works` (applying the Authorship Verification Gate and `references/measurement-rubric.md`), and publish via `proposal_apply`.
5. Return a concise brief summary via `portfolio_summarize(view="brief")` distinguishing updated projects from already up-to-date (skipped) projects, noting coverage, unknowns, and review status.
