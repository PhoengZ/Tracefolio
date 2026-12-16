---
description: Build a role-tailored, ATS-friendly 1-page PDF resume from saved Tracefolio evidence using RenderCV.
---

Follow `skills/resume-builder/SKILL.md` strictly ($ARGUMENTS):

1. **Mandatory Target-Role Gate:** If the target role/track is missing or ambiguous, stop and ask the user before searching or drafting.
2. Research current hiring criteria for the target role via web search.
3. Read `~/.tracefolio/profile.yaml` (`resume_render(action="get_profile")`) and saved summaries (`portfolio_summarize(view="brief")`) read-only.
4. Read `skills/resume-builder/references/writing-standards.md`, present a concise Content Blueprint (including any missing measured outcomes) for confirmation, then render and verify 1-page whitespace symmetry using `resume_render(action="render")` and `references/rendercv-spec.md`.
5. Run the Step 6 LLM Judge & Revise Gate using `skills/resume-builder/references/judge-rubric.md` (re-rendering after any fix to keep `layout.status == "PASS"`, capped at 2 cycles) before returning final outputs.
