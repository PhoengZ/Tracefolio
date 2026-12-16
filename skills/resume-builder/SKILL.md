---
name: resume-builder
description: Builds a role-tailored, ATS-friendly 1-page PDF resume from verified Tracefolio evidence and profile.yaml using RenderCV. Use only when the user explicitly requests creating or updating a resume.
---

# 1-Page ATS Resume Builder

> **Activation boundary:** Run this workflow **only** when the user explicitly asks to create or update a resume. Never fabricate metrics, roles, employment dates, or authorship.

## Step 1 — Mandatory Target-Role Gate (HARD STOP)
Check whether the user specified a **target role / job track** (e.g., `Software Engineer`, `Backend Engineer`, `AI Engineer`, `Data Engineer`).
- If missing or ambiguous, **STOP and ask the user** before searching or drafting. Confirm optional seniority, JD, `role_slug` (e.g. `AI-Engineer`), and `page_size` (`us-letter` default or `a4`).

## Step 2 — Research Live Target-Role Criteria
Use web search to gather current hiring expectations for that exact role and seniority, synthesizing a concise **Target Role Rubric**:
1. Core technical stack & languages
2. Must-have ATS keywords
3. High-signal system/engineering patterns
4. Off-track details to trim to protect the 1-page budget

## Step 3 — Load Private Inputs (Read-Only)
1. Call `resume_render(action="get_profile")` to read `~/.tracefolio/profile.yaml`. If missing, ask the user for baseline contact, education, and employment details and persist via `resume_render(action="save_profile", profile=...)`.
2. Call `portfolio_summarize(view="brief", include_authorship_audit=True)` read-only (do **not** trigger collection unless explicitly requested). For shortlisted projects, inspect deeper claims with `portfolio_summarize(project_ids=[...], view="full")`.
3. Join `project_id`s with `experiences[].linked_project_ids` and `projects_meta[]`. Only link verified **public** URLs; never link local or private repositories. Omit AI-assistant names/co-author labels from resume drafts by default.

## Step 4 — Evidence Mapping & Content Blueprint Gate
- Read `references/writing-standards.md` in this skill directory **before** drafting bullets (Dual-Mode XYZ/CAR + Evidence-Safe formula, hard engineering action verbs, ownership calibration, banned weak/AI-slop words, and few-shot examples).
- Allocate page-1 space in order: **`EXPERIENCE` -> `PROJECTS` -> compact `TECHNICAL SKILLS` (3–4 lines max)**.
- Preserve every core system/deliverable in `EXPERIENCE` while reframing honestly toward the Step 2 Rubric and calibrating ownership verbs to `authorship_audit`.
- Sort final `EXPERIENCE` and `PROJECTS` **reverse-chronologically** (`Present` first, then descending `end_date`).
- **Measured Outcomes Gate:** Prefer `user_reviewed` metrics and `profile.yaml` `measured_outcomes`. If a shortlisted project has an evaluation suite but zero confirmed numbers, flag the gap in the Content Blueprint and ask if the user wants to supply real verified numbers (which can also be saved via `evidence_edit(action="add_evidence", evidence_type="measurement")`); otherwise draft using Mode B (Evidence-Safe Technical Scope) with zero fabricated numbers.
- Present the concise **Content Blueprint** and wait for confirmation (unless the user asked to render directly).

## Step 5 — Render & Verify 1-Page Whitespace Symmetry
1. Read `references/rendercv-spec.md` in this skill directory for exact Harvard ATS YAML typography and margin baselines, and apply `references/writing-standards.md` to every bullet.
2. Call `resume_render(action="render", role_slug=..., rendercv_yaml=..., page_size=...)`.
   - If RenderCV is not installed (`rendercv_not_installed`), inform the user to install the optional extra (`pip install "tracefolio[resume]"`).
3. Inspect the returned `layout` metrics (`status`, `png_count`, `top_in`, `bottom_in`, `bottom_to_top_ratio`, `recommendation`):
   - **Must be strictly 1 page (`png_count == 1`) with `layout.status == "PASS"`**.
   - If `TIGHTEN_TO_1_PAGE` or `REDUCE_BOTTOM_CROWDING`: tighten bullets or modest vertical spacing levers, then re-render.
   - If `ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE`: expand an evidenced bullet or pull the next role-relevant project from the Priority Queue, or adjust symmetric `top_margin == bottom_margin` (within `0.38in`–`0.55in`), then re-render until `PASS`.

## Step 6 — LLM Judge & Revise Gate
1. Read `references/judge-rubric.md` in this skill directory and run an **independent audit pass** across all 6 criteria (C1 Evidence & Metric Truthfulness, C2 Authorship & Privacy Honesty, C3 Wording/Impact & De-AI Tone, C4 Target-Role Fit & 6-Second Scan, C5 Conciseness & Structural Hygiene, C6 Visual & 1-Page Pixel Layout). Do **not** invent an arbitrary 0–100 ATS score.
2. If any `BLOCKER` finding is raised:
   - Revise `rendercv_yaml` to resolve every `BLOCKER` (and quick `WARN` cleanups).
   - **Re-render via `resume_render(action="render", ...)`** so `png_count == 1` and `layout.status == "PASS"` are re-verified after text edits, then re-audit.
   - Cap at **2 judge-revise cycles** max; if an external gap remains (e.g., missing verified metrics only the user can supply), report it honestly rather than looping or fabricating facts.
3. Return the saved PDF/PNG paths under `~/.tracefolio/resumes/Resume-<role_slug>/`, final layout metrics, and a concise Judge audit summary.
