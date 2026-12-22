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
- Read `references/writing-standards.md` in this skill directory **before** drafting bullets (Dual-Mode XYZ/CAR + Evidence-Safe formula, hard engineering action verbs, ownership calibration, formal external-audience register with zero internal identifiers/codenames, banned weak/AI-slop words, and few-shot examples).
- Allocate page-1 space in order: **`EXPERIENCE` -> `PROJECTS` -> compact `TECHNICAL SKILLS` (3–4 lines max)**.
- Preserve every core system/deliverable in `EXPERIENCE` while reframing honestly toward the Step 2 Rubric and calibrating ownership verbs to `authorship_audit`.
- Aim for **2 concise bullets (1–2 rendered lines each)** on primary `PROJECTS` that have rich verified evidence; collapse a project to 1 bullet only when strictly needed to prevent a 2-page overflow—never pre-trim projects to 1 bullet and then inflate whitespace to fill the page.
- Sort final `EXPERIENCE` and `PROJECTS` **reverse-chronologically** (`Present` first, then descending `end_date`).
- **Measured Outcomes Gate:** Prefer `user_reviewed` metrics and `profile.yaml` `measured_outcomes`. If a shortlisted project has an evaluation suite but zero confirmed numbers, flag the gap in the Content Blueprint and ask if the user wants to supply real verified numbers (which can also be saved via `evidence_edit(action="add_evidence", evidence_type="measurement")`); otherwise draft using Mode B (Evidence-Safe Technical Scope) with zero fabricated numbers.
- Present the concise **Content Blueprint** and wait for confirmation (unless the user asked to render directly).

## Step 5 — Render & Verify 1-Page Whitespace Symmetry (Content-First Ladder)
1. Read `references/rendercv-spec.md` in this skill directory and start strictly at the compact **baseline** margins and spacing (`top_margin == bottom_margin: 0.40in`, `line_spacing: 0.48em`, `space_between_regular_entries: 0.44em`, `space_between_items: 0.10em`). Apply `references/writing-standards.md` to every bullet.
2. Call `resume_render(action="render", role_slug=..., rendercv_yaml=..., page_size=...)`.
   - If RenderCV is not installed (`rendercv_not_installed`), inform the user to install the optional extra (`pip install "tracefolio[resume]"`).
3. Inspect both `layout` (`status`, `png_count`, `top_in`, `bottom_in`, `bottom_to_top_ratio`, `recommendation`) and `spacing_audit` (`status`, `warnings`):
   - **Must be strictly 1 page (`png_count == 1`) with `layout.status == "PASS"` and `spacing_audit.status == "PASS"`**.
   - If `TIGHTEN_TO_1_PAGE` or `REDUCE_BOTTOM_CROWDING`: tighten verbose wording first or reduce vertical spacing slightly within baseline bounds (`body >= 8.8pt`), then re-render.
   - **Stage A — Content-First Fill (MANDATORY FIRST on `ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE` or `REDUCE_MARGINS_AND_ADD_CONTENT`):** Keep margins and spacing at **baseline** (never inflate above baseline yet). First restore a 2nd evidenced bullet to any primary 1-bullet project, enrich under-detailed evidenced bullets, or pull the next role-relevant project from the Priority Queue, then re-render.
   - **Stage B — Micro-Spacing Calibration (ONLY after Stage A is full and `CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING` remains for a small `0.22in`–`0.30in` residual):** Nudge symmetric `top_margin == bottom_margin` and spacing upward slightly **strictly within Hard Ceilings** (`top_margin/bottom_margin <= 0.48in`, `line_spacing <= 0.50em`, `space_between_regular_entries <= 0.48em`, `space_between_items <= 0.12em`, `section_titles.space_above <= 0.26cm`), then re-render until `PASS`.

## Step 6 — LLM Judge & Revise Gate
1. Read `references/judge-rubric.md` in this skill directory and run an **independent audit pass** across all 6 criteria (C1 Evidence & Metric Truthfulness, C2 Authorship & Privacy Honesty, C3 Wording, Formal Register & De-AI Tone, C4 Target-Role Fit & 6-Second Scan, C5 Conciseness & Structural Hygiene, C6 Visual, 1-Page Pixel Layout & Anti-Spacing-Inflation). Do **not** invent an arbitrary 0–100 ATS score.
2. If any `BLOCKER` finding is raised:
   - Revise `rendercv_yaml` to resolve every `BLOCKER` (and quick `WARN` cleanups).
   - **Re-render via `resume_render(action="render", ...)`** so `png_count == 1`, `layout.status == "PASS"`, and `spacing_audit.status == "PASS"` are re-verified after text edits. If trimming orphan lines opens new bottom whitespace, apply **Stage A (Content-First Fill)** before touching spacing, then re-audit.
   - Cap at **2 judge-revise cycles** max; if an external gap remains (e.g., missing verified metrics only the user can supply), report it honestly rather than looping or fabricating facts.
3. Return the saved PDF/PNG paths under `~/.tracefolio/resumes/Resume-<role_slug>/`, final layout metrics, and a concise Judge audit summary.
