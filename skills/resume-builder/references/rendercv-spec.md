# RenderCV v2.8 Harvard 1-Page ATS Specification

Use this baseline when generating `rendercv_yaml` for `resume_render(action="render")`.

## Mandatory Layout & Typography Baseline (with Hard Ceilings)
Start every resume at the compact **baseline** values below so page-1 space is spent on concrete engineering bullets first, not inflated whitespace. Only tune upward toward the **hard ceiling** during Stage B micro-calibration *after* Stage A content fill is complete.

- **Theme:** Single-column classic serif ATS layout (`design.theme: harvard`, font `XCharter`)
- **Page:**
  - `size: us-letter` (or `a4` if requested)
  - Symmetric vertical margins: `top_margin == bottom_margin`, **baseline `0.40in`** (tunable symmetrically within `0.38in`–`0.48in`; **hard ceiling `<= 0.48in`**)
  - `left_margin: 0.45in`, `right_margin: 0.45in`
  - `show_footer: false`, `show_top_note: false`
- **Typography:**
  - `body: 9pt` (tunable within `8.8pt`–`9.2pt`; never below `8.8pt`)
  - `name: 19pt`, `connections: 8.3pt`, `section_titles: 1.12em`
  - `line_spacing`: **baseline `0.48em`** (tunable within `0.46em`–`0.50em`; **hard ceiling `<= 0.50em`**)
- **Vertical Sub-Spacing Levers (Hard Ceilings):**
  - `header.space_below_name`: baseline `0.20cm` (range `0.18cm`–`0.22cm`)
  - `header.space_below_connections`: baseline `0.22cm` (range `0.20cm`–`0.24cm`)
  - `section_titles.space_above`: baseline `0.24cm` (range `0.20cm`–`0.26cm`; **hard ceiling `<= 0.26cm`**)
  - `section_titles.space_below`: baseline `0.11cm` (range `0.10cm`–`0.13cm`)
  - `sections.space_between_regular_entries`: baseline `0.44em` (range `0.40em`–`0.48em`; **hard ceiling `<= 0.48em`**)
  - `sections.space_between_text_based_entries`: baseline `0.16em` (range `0.14em`–`0.18em`)
  - `entries.highlights.space_above`: baseline `0.04cm` (range `0.03cm`–`0.05cm`)
  - `entries.highlights.space_between_items`: baseline `0.10em` (range `0.08em`–`0.12em`; **hard ceiling `<= 0.12em`**)
- **Links & Section Style:**
  - `design.links.underline: false`, `design.links.show_external_link_icon: false`
  - Centered bold ALL-CAPS section headers: `EDUCATION`, `EXPERIENCE`, `PROJECTS`, `TECHNICAL SKILLS`
  - Clickable Markdown links `[Project Name](https://github.com/...)` **only** for confirmed public repositories/websites; leave private/local projects plain text.
  - Use bold lead-in topic labels (`**Topic:** ...`) in bullet highlights.

## Skeleton YAML Template

```yaml
cv:
  name: Candidate Name
  location: City, Country
  email: candidate@example.com
  website: https://example.com
  social_networks:
    - network: GitHub
      username: handle
    - network: LinkedIn
      username: handle
  sections:
    EDUCATION:
      - institution: University Name
        area: Computer Science
        degree: B.S.
        start_date: 2021-08
        end_date: 2025-05
        highlights:
          - "GPA: 3.85/4.00"
    EXPERIENCE:
      - company: Company Name
        position: Software Engineer
        location: City
        start_date: 2025-06
        end_date: present
        highlights:
          - "**Architecture:** Action Verb + System Scope + Technologies + Evidenced Outcome."
    PROJECTS:
      - name: "[Project Name](https://github.com/owner/public-repo) — Role (Open Source)"
        start_date: 2026-01
        end_date: 2026-05
        highlights:
          - "**System Design:** Concrete evidenced deliverable and verified metric with scope."
          - "**Reliability & Verification:** Secondary concrete subsystem or evaluation result."
    TECHNICAL SKILLS:
      - label: Languages & Core
        details: Python, TypeScript, SQL, Go
      - label: Frameworks & AI
        details: FastAPI, Pydantic, MCP, LangGraph, PyTorch
      - label: Data & Infra
        details: PostgreSQL/pgvector, Docker, GitHub Actions

design:
  theme: harvard
  page:
    size: us-letter
    top_margin: 0.40in
    bottom_margin: 0.40in
    left_margin: 0.45in
    right_margin: 0.45in
    show_footer: false
    show_top_note: false
  typography:
    font_size:
      body: 9pt
      name: 19pt
      connections: 8.3pt
      section_titles: 1.12em
    line_spacing: 0.48em
    alignment: left
  header:
    space_below_name: 0.20cm
    space_below_connections: 0.22cm
    connections:
      display_urls_instead_of_usernames: true
      space_between_connections: 0.25cm
  section_titles:
    type: centered_with_full_line
    line_thickness: 0.6pt
    space_above: 0.24cm
    space_below: 0.11cm
  sections:
    space_between_regular_entries: 0.44em
    space_between_text_based_entries: 0.16em
  entries:
    highlights:
      space_left: 0.14cm
      space_above: 0.04cm
      space_between_items: 0.10em
  links:
    underline: false
    show_external_link_icon: false
  templates:
    education_entry:
      degree_column: ""
    experience_entry:
      main_column: "**COMPANY** — *POSITION* (LOCATION)\nSUMMARY\nHIGHLIGHTS"

locale:
  language: english
  present: Present
```

## Layout & Spacing Gate Thresholds (`check_resume_layout` + `audit_design_spacing`)
- Exactly 1 PNG page (`png_count == 1`)
- `0.32in <= top_in <= 0.50in` and `bottom_in >= 0.32in` (`top_in > 0.50in` fails with `REDUCE_MARGINS_AND_ADD_CONTENT`)
- `bottom_to_top_ratio <= 1.45` and `|bottom_in - top_in| <= 0.22in`
- `bottom_in` not tighter than `top_in` by more than `0.12in`
- Bottom excess `bottom_in - top_in >= 0.30in` triggers `ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE` (Stage A Content-First Fill); only small residuals (`0.22in < delta < 0.30in`) trigger `CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING` (Stage B)
- `spacing_audit.status == "PASS"`: all YAML spacing values stay at or below the Hard Ceilings (`top_margin/bottom_margin <= 0.48in`, `line_spacing <= 0.50em`, `space_between_regular_entries <= 0.48em`, `space_between_items <= 0.12em`, `section_titles.space_above <= 0.26cm`)
