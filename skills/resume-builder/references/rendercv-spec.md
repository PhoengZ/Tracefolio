# RenderCV v2.8 Harvard 1-Page ATS Specification

Use this baseline when generating `rendercv_yaml` for `resume_render(action="render")`.

## Mandatory Layout & Typography Baseline
- **Theme:** Single-column classic serif ATS layout (`design.theme: harvard`, font `XCharter`)
- **Page:**
  - `size: us-letter` (or `a4` if requested)
  - Symmetric vertical margins: `top_margin == bottom_margin`, starting at `0.38in` (tunable symmetrically within `0.38in`–`0.55in` to balance top vs bottom whitespace)
  - `left_margin: 0.45in`, `right_margin: 0.45in`
  - `show_footer: false`, `show_top_note: false`
- **Typography:**
  - `body: 9pt` (tunable within `8.8pt`–`9.4pt`; never below `8.8pt`)
  - `name: 19pt`, `connections: 8.3pt`, `section_titles: 1.12em`
  - `line_spacing: 0.48em` (tunable within `0.46em`–`0.54em`)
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
    top_margin: 0.42in
    bottom_margin: 0.42in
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

## Layout Gate Thresholds (`check_resume_layout`)
- Exactly 1 PNG page (`png_count == 1`)
- `top_in >= 0.32in` and `bottom_in >= 0.32in`
- `bottom_to_top_ratio <= 1.45` and `|bottom_in - top_in| <= 0.22in`
- `bottom_in` not tighter than `top_in` by more than `0.12in`
