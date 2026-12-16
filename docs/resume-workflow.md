# Resume generation workflow

> Canonical plugin skill: [skills/resume-builder/SKILL.md](../skills/resume-builder/SKILL.md), [references/writing-standards.md](../skills/resume-builder/references/writing-standards.md), [references/rendercv-spec.md](../skills/resume-builder/references/rendercv-spec.md), and [references/judge-rubric.md](../skills/resume-builder/references/judge-rubric.md).

Resume generation runs **only when the user explicitly asks** to create or update a resume (or invokes `/tracefolio:resume`). All personal profile data (`~/.tracefolio/profile.yaml`) and rendered PDF/PNG files (`~/.tracefolio/resumes/Resume-<Role>/`) remain strictly outside this public repository.

## Workflow summary
1. **Mandatory Target-Role Gate:** Confirm target role/track, seniority, optional JD, `role_slug`, and `page_size` (`us-letter` or `a4`) before searching or drafting.
2. **Live Target-Role Research:** Use web search to build a current Target Role Rubric (core stack, ATS keywords, high-signal patterns, off-track details to trim).
3. **Read-Only Inputs:** Call `resume_render(action="get_profile")` and `portfolio_summarize(view="brief", include_authorship_audit=True)`. Link only confirmed **public** repository URLs; omit AI-assistant labels by default.
4. **Content Blueprint & Writing Standards Gate:** Read [writing-standards.md](../skills/resume-builder/references/writing-standards.md) before drafting (Dual-Mode XYZ/CAR + Evidence-Safe formula, hard engineering action verbs, authorship calibration, and De-AI rules). Prioritize `EXPERIENCE` -> `PROJECTS` -> compact 3–4 line `TECHNICAL SKILLS`, sorted reverse-chronologically. Surface any missing verified metrics before rendering (owners can persist real measured outcomes via `evidence_edit(action="add_evidence", evidence_type="measurement")`).
5. **Render & Pixel Layout Verification:** Install optional RenderCV support (`pip install "tracefolio[resume]"`), call `resume_render(action="render", role_slug=..., rendercv_yaml=..., page_size=...)`, and iterate typography/margins per [rendercv-spec.md](../skills/resume-builder/references/rendercv-spec.md) until `png_count == 1` and `layout.status == "PASS"`.
6. **LLM Judge & Revise Gate:** Audit the rendered draft against [judge-rubric.md](../skills/resume-builder/references/judge-rubric.md) (evidence truthfulness, authorship/privacy honesty, De-AI wording, target-role 6-second scan, structural hygiene, and 1-page pixel layout). Resolve any `BLOCKER` findings and re-render to re-verify `layout.status == "PASS"` (capped at 2 cycles) before delivery.
