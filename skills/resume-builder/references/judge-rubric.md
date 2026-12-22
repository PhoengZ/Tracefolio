# LLM Judge Rubric for 1-Page ATS Resumes

Consult this rubric during **Step 6 (LLM Judge & Revise Gate)** after generating and rendering `rendercv_yaml`.

> **Anti-Bias Posture:** Evaluate the rendered resume as an **independent engineering hiring manager and technical auditor**, not as the author defending the draft. **Do NOT invent an arbitrary "ATS Score (0–100)".** Judge strictly against the 6 criteria below using `PASS`, `WARN`, or `BLOCKER` verdicts backed by specific line references.

---

## 1. Judge Criteria

### Criterion 1 — Evidence & Metric Truthfulness (`BLOCKER`)
- Every number, percentage, latency, or benchmark in `rendercv_yaml` traces directly to `user_reviewed` evidence, executed `measurement` evidence, or `profile.yaml` `measured_outcomes`.
- No metric is derived from targets/SLAs, incomplete/unjudged runs, or raw unit-test counts.
- No AI-assistant tool names or co-author labels (`Claude`, `Copilot`, `Gemini`, `ChatGPT`, `Codex`) leaked into bullets or attribution (unless explicitly requested by the user as a target skill).
- **FAIL (`BLOCKER`)** if any single fabricated, unverified, or target-derived metric appears.

### Criterion 2 — Authorship & Privacy Honesty (`BLOCKER`)
- Ownership verbs and scope match `authorship_audit` results from Step 3 (partial contributions are never inflated into sole/end-to-end authorship).
- Every Markdown link (`[Name](url)`) points strictly to a confirmed **public** `https://` repository or website; private/local projects remain plain text with zero local paths or secrets exposed.
- **FAIL (`BLOCKER`)** if authorship is inflated or any non-public/local locator is linked.

### Criterion 3 — Wording, Formal Register & De-AI Tone (`BLOCKER` if systemic/egregious or internal jargon leaks, else `WARN`)
- Every bullet follows `**Topic:** <Strong Verb> ...` and adheres to Mode A (XYZ/CAR with verified scope) or Mode B (Evidence-Safe technical scope) from `writing-standards.md`.
- Zero passive job-duty starters (`Responsible for`, `Worked on`, `Helped with`, `Assisted in`), zero first-person pronouns (`I`, `me`, `my`, `we`), and zero AI-slop tells (`Spearheaded`, `Leveraged`, `Orchestrated`, `Synergized`, `Cutting-edge`, `Seamless`, `Robust`, or excessive em-dashes in bullet text).
- **Formal External-Audience Register & Zero Internal Identifiers:** Zero colloquial/informal phrasing (`hitting`, `got`, `spun up`), zero raw internal `snake_case` dataset/script/table identifiers or opaque versioned codenames (`golden_v8`, `golden_v5`, `delete_move_file`, `ews_feature_ref`, internal stage codes), and zero casual prose abbreviations (`PG12`, `JS eval`) where standard technical names belong.
- Verb tense is consistent (past tense for completed roles/projects; present/past used accurately for `Present` roles).
- **FAIL (`BLOCKER`)** if any bullet uses passive duty wording, first-person pronouns, clear AI-slop clichés, informal/colloquial verbs, or raw internal identifiers/dataset codenames.

### Criterion 4 — Target-Role Fit & 6-Second Scan (`BLOCKER` if misaligned, else `WARN`)
- Compare directly against the **Target Role Rubric** synthesized in Step 2:
  - The top bullets under `EXPERIENCE` and `PROJECTS` immediately signal fit for the target role during a 6-second scan.
  - Must-have technical keywords that the candidate genuinely has evidence for appear **in context** inside bullets (*Tech-in-Context*), not only in `TECHNICAL SKILLS`.
  - Off-track details that dilute the target role are trimmed rather than crowding out high-signal systems.
- **FAIL (`BLOCKER`)** if core evidenced role keywords are missing or off-track filler dominates top entries.

### Criterion 5 — Conciseness, Information Density & Structural Hygiene (`BLOCKER` if structural or density violation, else `WARN`)
- Bullets are scannable (1–2 rendered lines; no sub-bullets; no bloated 3+ line paragraphs).
- Page-1 density is **content-first**: primary `PROJECTS` with rich verified evidence are not prematurely collapsed to 1 bullet while whitespace is padded via stretched margins or line spacing.
- `TECHNICAL SKILLS` is compact (**3–4 rows max**).
- `EXPERIENCE` and `PROJECTS` are strictly sorted **reverse-chronologically** (`Present` first, then descending `end_date`).
- No `Summary`/`Objective` padding or `"References available upon request"`.
- **FAIL (`BLOCKER`)** if ordering is wrong, sub-bullets exist, `TECHNICAL SKILLS` exceeds 4 rows, or primary evidenced projects are left at 1 bullet while spacing exceeds `rendercv-spec.md` Hard Ceilings.

### Criterion 6 — Visual, 1-Page Pixel Layout & Anti-Spacing-Inflation (`BLOCKER` — Deterministic)
- Latest `resume_render(action="render")` output has `png_count == 1`, `layout.status == "PASS"` (`0.32in <= top_in <= 0.50in`, `bottom_in >= 0.32in`, `bottom/top <= 1.45`, `|bottom - top| <= 0.22in`), and **`spacing_audit.status == "PASS"`**.
- All vertical spacing knobs stay within `rendercv-spec.md` Hard Ceilings (`top_margin/bottom_margin <= 0.48in`, `line_spacing <= 0.50em`, `space_between_regular_entries <= 0.48em`, `space_between_items <= 0.12em`, `section_titles.space_above <= 0.26cm`).
- **FAIL (`BLOCKER`)** on any non-`PASS` `layout.status`, `png_count != 1`, `layout.recommendation == "REDUCE_MARGINS_AND_ADD_CONTENT"`, or `spacing_audit.status == "WARN"` (reset spacing back to baseline and restore evidenced bullets before re-rendering).

---

## 2. Structured Audit Output Format

Produce a concise audit checklist before deciding whether to revise or deliver:

```markdown
### Resume Judge Audit (Pass #<N>)
- C1 Evidence & Metric Truthfulness: PASS | BLOCKER
- C2 Authorship & Privacy Honesty: PASS | BLOCKER
- C3 Wording, Formal Register & De-AI Tone: PASS | WARN | BLOCKER
- C4 Target-Role Fit & 6-Second Scan: PASS | WARN | BLOCKER
- C5 Conciseness, Density & Structural Hygiene: PASS | WARN | BLOCKER
- C6 Visual, Layout & Anti-Spacing-Inflation: PASS | BLOCKER (png_count=..., top_in=..., bottom_in=..., ratio=..., spacing_audit=...)

Findings (if any):
1. [BLOCKER|WARN] <Section / Entry / Bullet #> — (<Criterion>): <Exact issue> → <Concrete fix>
```

---

## 3. Loop Governance & Stop Conditions

1. **Zero `BLOCKER` findings + `layout.status == "PASS"` + `spacing_audit.status == "PASS"`:** Stop and deliver the rendered PDF/PNG paths, final layout metrics, and a brief Judge summary (noting any non-blocking `WARN` items if relevant).
2. **One or more `BLOCKER` findings:**
   - Apply every `BLOCKER` fix (and quick `WARN` cleanups) directly to `rendercv_yaml`.
   - **Mandatory Re-Render:** Call `resume_render(action="render", ...)` again after editing text so pixel layout symmetry (`png_count == 1`, `layout.status == "PASS"`) and `spacing_audit.status == "PASS"` are re-verified on the revised wording.
   - Re-run this Judge Rubric on the updated output.
3. **Loop Cap (Max 2 Judge-Revise Cycles):** Stop after at most 2 revision passes. If an external gap remains (for example, a project lacks verified metrics that only the user can provide), report it clearly alongside the best passing 1-page render rather than looping indefinitely or fabricating facts.
