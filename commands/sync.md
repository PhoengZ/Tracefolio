---
description: Incrementally collect new evidence and analyze pending projects or works.
---

Follow `skills/evidence-analysis/SKILL.md` to update the requested scope ($ARGUMENTS or all enabled projects):

1. Check read-only status first via `portfolio_status`.
2. Collect changed sources via `evidence_collect` (prefer `snapshot` mode for whole-project understanding).
3. For projects with actionable pending evidence or invalidated works, run `investigation_packet(action="create")`, analyze the packet (applying the Authorship Verification Gate and `references/measurement-rubric.md`), and publish via `proposal_apply`.
4. Return a concise brief summary via `portfolio_summarize(view="brief")` noting coverage, unknowns, and review status.
