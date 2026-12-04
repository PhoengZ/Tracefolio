# Resume generation workflow

This workflow defines how an LLM agent generates a role-tailored, ATS-friendly, 1-page PDF resume using saved work knowledge from `.tracefolio-local`, a private baseline profile, live market criteria from web search, and local **RenderCV** (`rendercv[full]`).

> **Activation boundary:** Only run this workflow when the user **explicitly** asks to create or update a resume. Ordinary Tracefolio work-summary requests follow [docs/harness-workflow.md](harness-workflow.md) and never generate resumes.

## Privacy, truthfulness, and scope guardrails

1. **Zero PII in this public repository:** Never write personal contact details, real baseline resume contents, or private repository URLs into tracked files in `tracfolio`. Keep `docs/Resume.pdf`, `.superpowers/`, `.tracefolio-local/`, `resumes/`, and `rendercv_output/` Git-ignored and untracked.
2. **Read-only Tracefolio access:** Read existing saved summaries via the Tracefolio CLI (`summarize`). Do **not** run `tracefolio collect`, create analysis packets, or apply proposals during resume generation unless the user explicitly asks to refresh portfolio data first.
3. **No fabrication:** Never invent metrics, user counts, latencies, deployment claims, employment titles, dates, or sole-authorship assertions.
   - Distinguish **user-asserted baseline facts** from the user's existing `docs/Resume.pdf` vs. **code-evidenced works** from `.tracefolio-local`.
   - If a Tracefolio work lacks numeric evaluation evidence, describe concrete evidenced architecture, engineering scope, and responsibilities—or ask the user to confirm real measured outcomes.
4. **Authorship & AI-tool policy:** Follow [docs/authorship-workflow.md](authorship-workflow.md). Omit AI assistant names, AI co-author labels, and routine AI-use disclosure from resume drafts by default. Respect human collaboration and `unverified` ownership distinctions.
5. **No automatic pushes:** Never run `git push` on `tracfolio` or on a private resume repository unless explicitly instructed by the user.

---

## Step 1 — Mandatory target-role gate (HARD STOP)

Before performing any web search, reading project details, or drafting content, check whether the user has explicitly specified the **target role / job track** (for example: `Software Engineer`, `Backend Engineer`, `Full-Stack Engineer`, `AI Engineer`, `LLM / Agentic AI Engineer`, `Data Engineer`, `ML Engineer`, or `Data Scientist`).

- **If the target role is missing or ambiguous, STOP immediately and ask the user.** Do not guess a role or generate a generic resume.
- In the same brief prompt, confirm any helpful optional parameters (or state clear defaults):
  - Target seniority / level (e.g., Intern, New Grad, Junior, Mid-level)
  - Optional specific Job Description (JD) if the user wants JD-specific tailoring
  - Output folder slug: `resumes/Resume-<Position>/` (for example, `resumes/Resume-Software-Engineer/`)
  - Page size: `us-letter` (default, matching classic US/ATS style) or `a4`, strictly **1 page**

---

## Step 2 — Research target-role criteria via Web Search (MANDATORY)

Once the user confirms the target role, use the **web search tool** to research current hiring criteria from real internet sources (such as LinkedIn job postings/skills expectations, engineering hiring guides, and role benchmarks) for that exact role and seniority.

Synthesize a concise **Target Role Rubric** before touching project selection:

1. **Core Technical Skills & Expected Stack:** Languages, frameworks, databases, infra, and domain tooling most frequently requested for this role.
2. **Must-Have ATS Keywords:** Standard industry terms recruiters and ATS filters screen for.
3. **High-Signal Project & Experience Patterns:** Concrete architectural/system signals that differentiate strong candidates in this track (e.g., concurrency/distributed systems/CI-CD for SWE; agentic pipelines/RAG/evals/guardrails for AI Engineer; orchestration/data modeling/ETL reliability for Data Engineer).
4. **Low-Signal / Off-Track Details to Trim:** Topics to condense or omit so the 1-page budget goes to highest-relevance evidence.

---

## Step 3 — Load private inputs (read-only)

1. **Primary Career & Identity Config (`resumes/profile.yaml`):** Read the local Git-ignored `resumes/profile.yaml` (modeled on [examples/profile.example.yaml](../examples/profile.example.yaml)) as the canonical source of truth for personal/employment metadata:
   - Candidate header/contact links (`basics`: name, location, phone, email, website/portfolio, GitHub, LinkedIn)
   - Education (`education`: institution, degree, graduation timeline, GPAX)
   - Employment records (`experiences`: company, position, start/end dates, location, `linked_project_ids`, and `manual_highlights` for user-asserted metrics or roles without local repositories)
   - Non-company project metadata (`projects_meta`: Capstone, open-source, or side-project roles, categories, dates, and URLs linked to Tracefolio `project_id`s)
   - Optional structured outcome & trade-off records (`measured_outcomes` for owner-verified evaluation/benchmark numbers with scope, dataset, method, date, and caveats; `architectural_decisions` for major engineering pivots such as evaluated limitations and resulting architecture choices)
   - Baseline skills, languages, and awards
   - **One-time bootstrap fallback:** Only if `resumes/profile.yaml` does not exist yet, read the local Git-ignored `docs/Resume.pdf` (or another user-provided baseline resume) to bootstrap `resumes/profile.yaml` and ask the user to verify extracted fields (especially hidden hyperlinks such as Portfolio URLs) before reusing it.
2. **Saved Tracefolio work knowledge:** Load local bindings and query saved summaries read-only in a single PowerShell invocation:

   ```powershell
   . ./load-config.ps1
   ./.venv/Scripts/python.exe -m tracefolio.cli summarize --all --view brief --format json
   ```

   - **Automatic join, project date resolution, public project URLs, & unmapped-project prompt:** Join each enabled Tracefolio `project_id` with `experiences[].linked_project_ids` and `projects_meta[]` in `resumes/profile.yaml`.
     - If a project in `projects_meta[]` has empty `start_date`/`end_date`, populate defaults from the deterministic `activity_window` (`first_activity_at` → `last_activity_at`, formatted as `YYYY-MM`) returned by `tracefolio summarize`. Note clearly to the user when `activity_window.sources` contains `"filesystem_mtime"` (since non-Git directory modification times can shift after file copies). Always keep **employment** dates in `experiences[]` anchored to `resumes/profile.yaml` (never infer HR employment dates from commits).
     - **Public-only project URLs:** Only link verified **public** repositories (`private == false`) or public websites in `projects_meta[].url`—never link private/local repositories (`local_git`, `local_directory`, or any private GitHub repo). If a `github_public` project in `projects_meta[]` has an empty `url`, you may read its `repository_env` binding from the local Git-ignored `bindings.local.json`, confirm `private == false` via `gh api /repos/<owner>/<repo>`, and persist `https://github.com/<owner>/<repo>` into the private `resumes/profile.yaml` (never into tracked files in `tracfolio`).
     - If `.tracefolio-local` contains any new enabled `project_id` that is not yet mapped in `resumes/profile.yaml`, briefly ask the user once whether it belongs to an employer or is a Capstone/side project (with role and date range) and record that mapping into `resumes/profile.yaml` so future runs stay in sync automatically.
   - For candidate projects shortlisted against the Step 2 Rubric, inspect deeper claim/action details read-only with:

     ```powershell
     . ./load-config.ps1
     ./.venv/Scripts/python.exe -m tracefolio.cli summarize --project <project-id> --view full --format json
     ```

   - If `.tracefolio-local/state/exports/authorship-audit.json` exists, consult it before framing personal ownership on multi-author repositories.
3. **Layout reference:** Inspect the local Git-ignored `.superpowers/Resume ตัวอย่าง.jpg` (if present) as the visual style target.

---

## Step 4 — Map evidence to role criteria & confirmation gate

Match every work experience and Tracefolio project against the Step 2 **Target Role Rubric**:

- **Page-budget allocation priority (`EXPERIENCE` → `PROJECTS` → `TECHNICAL SKILLS`):**
  1. **`EXPERIENCE` first:** Preserve every core system and deliverable from `resumes/profile.yaml` (`manual_highlights`) and `linked_project_ids` with rich, role-reframed evidence.
  2. **`PROJECTS` second:** Prioritize available page-1 space for concrete projects rather than expanding skills lists. If whitespace remains on page 1 and no real experience bullets can be expanded further, pull the next highest-priority role-relevant project from the Priority Queue (and keep `PROJECTS` sorted reverse-chronologically).
  3. **`TECHNICAL SKILLS` as a compact wrap-up:** Keep `TECHNICAL SKILLS` tight and scannable (**3–4 compact lines total, including `Languages`**) so it passes ATS screening without crowding out `EXPERIENCE` and `PROJECTS`.
- **Select & rank (with Priority Queue), then sort reverse-chronologically:**
  - Use the Step 2 **Target Role Rubric** and ownership evidence (`authorship-audit.json`) strictly for **selecting** the primary project set and ranking remaining role-relevant projects in a **Priority Queue** (used by Step 6 if page 1 has spare whitespace).
  - **Mandatory Display Ordering:** Once the final set of projects is selected (including after any Step 6 Priority-Fill addition), **ALWAYS sort `PROJECTS` (and `EXPERIENCE`) in reverse-chronological order — most recent on top**: `end_date: present` first, then descending `end_date` (`YYYY-MM`), breaking ties by descending `start_date` (and Priority score if dates are identical).
- **Experience integrity & reframing (NEVER strip core work concepts):**
  - For every role in `EXPERIENCE`, **preserve all key systems, deliverables, and core engineering concepts** recorded in `resumes/profile.yaml` (`manual_highlights`) and its `linked_project_ids`.
  - **Reframe, do not erase:** Keep the full substantive scope of each work role intact, and adjust terminology, framing, and technical emphasis to match the Step 2 Target Role Criteria using concrete Tracefolio evidence (e.g., for Software Engineer, keep the Multi-Agent/Airflow/MCP/Content systems in scope while foregrounding system architecture, streaming APIs, multi-database routing, contract testing, transactional loading, and fault tolerance rather than deleting core systems).
- **Measured Outcomes & Architectural Trade-offs Gate (MANDATORY before drafting):**
  - Collect all candidate metrics from: (1) `work.metrics` returned by `tracefolio summarize --all --view brief --format json` (distinguishing `user_reviewed` metrics from `unreviewed` candidate metrics that still need owner confirmation), and (2) `measured_outcomes` and `architectural_decisions` in `resumes/profile.yaml`.
  - **Surface missing numbers proactively:** If a shortlisted experience or project includes an evaluation framework, benchmark, or load-test suite in Tracefolio evidence but has **zero confirmed numeric outcomes**, explicitly flag that gap in the Content Blueprint and ask the user whether they want to supply real measured numbers (with dataset/sample size, method, and caveats) before rendering.
  - **Frame architectural pivots clearly:** When `architectural_decisions` documents an evaluated limitation that drove a redesign (for example, evaluating a graph-based RAG pipeline, diagnosing ontology/entity-cardinality scaling and human-verification bottlenecks, and pivoting to a deterministic SQL/MCP architecture), lead with that architectural judgment rather than listing both architectures as disconnected bullets.
  - **Keep every metric scoped and honest:** Always pair numeric results with their dataset/scope (e.g., `on 100-case golden benchmark`, `on 500-case evaluation suite`) and never drop material caveats or invent numbers when none are confirmed.
- **Tailor bullet framing** using `Action Verb + System/Architecture Scope + Technologies + Evidenced Outcome` while aligning vocabulary honestly with ATS keywords from Step 2.
- **Compact `TECHNICAL SKILLS` wrap-up (evidenced pool → concise 3–4 line summary):**
  - Gather the candidate skill pool from the **union** of: (1) concrete tech stack and `skills` reported across `tracefolio summarize --all --view brief` and `--view full` (languages, protocols like `gRPC`/`Protobuf`/`REST`/`SSE`, frameworks, databases, and DevOps/testing tools), (2) `skills_baseline` in `resumes/profile.yaml`, and (3) technologies cited in `EXPERIENCE` and `PROJECTS`.
  - **Wrap up & deduplicate concisely:** Distill the pool into crisp technology names (never copy long prose phrases from `work.skills` verbatim), group related tools together (for example, `gRPC/Protobuf`, `PostgreSQL/pgvector`, `Docker/Kubernetes`), put the target role's Core Stack on line 1, and keep the entire `TECHNICAL SKILLS` section within **3–4 compact lines (including `Languages`)**.
- **Present a concise Content Blueprint** to the user (shortlisted experiences, shortlisted Tracefolio projects with logical `project_id`/`work_id`, proposed skill ordering, and any optional questions if the user wants to supply real measured numbers) and wait for confirmation before rendering—unless the user explicitly asked to render directly.

---

## Step 5 — Layout & RenderCV v2.8 YAML specification

Install the optional local RenderCV toolchain once inside `.venv` if not already installed:

```powershell
./.venv/Scripts/python.exe -m pip install -e ".[dev,resume]"
```

### Style rules (modeled on `.superpowers/Resume ตัวอย่าง.jpg`)

- **Single-column classic serif ATS layout:** Use RenderCV `design.theme: harvard` (serif `XCharter` font, centered name/contact header with `display_urls_instead_of_usernames: true`, centered bold ALL-CAPS section keys `EDUCATION`, `EXPERIENCE`, `PROJECTS`, `TECHNICAL SKILLS` with full-width `0.6pt` horizontal rules, left-aligned titles/roles, right-aligned dates with `locale.present: Present`).
- **Mandatory baseline typography & symmetric 1-page geometry:** Start every resume from these verified font sizes and symmetric margins so output stays consistent across LLM harnesses:
  - **Page:** `size: us-letter`, symmetric vertical margins `top_margin == bottom_margin` starting at `0.38in` (tunable symmetrically within `0.38in`–`0.55in` during Step 6 vertical balancing so top and bottom white bands stay visually equal), `left_margin: 0.45in`, `right_margin: 0.45in`, `show_footer: false`, `show_top_note: false`
  - **Font sizes & spacing:** `body: 9pt` (tunable within `8.8pt`–`9.4pt` for 1-page balance; never go below `8.8pt`), `name: 19pt`, `connections: 8.3pt`, `section_titles: 1.12em`, `line_spacing: 0.48em` (tunable within `0.46em`–`0.54em`; vertical spacing levers `section_titles.space_above/below`, `sections.space_between_regular_entries`, `entries.highlights.space_between_items`, and `header.space_below_*` may be tuned modestly for Top-vs-Bottom symmetry without creating loose gaps)
  - **Templates, links & bullets:** Override `education_entry` with `degree_column: ""` (prevents duplicating degree abbreviations) and `experience_entry` with `**COMPANY** — *POSITION* (LOCATION)`. Use bold lead-in topic labels (`**Topic:** ...`) in highlights.
  - **Clickable public project links (no underline):** Whenever a selected project in `PROJECTS` has a verified public `url` in `resumes/profile.yaml` (`projects_meta[].url`), format its `name` as a Markdown hyperlink **`[Project Name](https://...) — Role (Category)`** so clicking the title in the PDF opens the public repo or site. Set `design.links.underline: false` and `design.links.show_external_link_icon: false` so links stay visually clean while remaining clickable. Leave private/local projects as plain text without URLs.
- **Mandatory exclusion:** **NEVER include citizenship, visa, or work-authorization statements** (specifically omit footer notes like `Not a US Citizen; Approved I-140; Require H1-B transfer` from the reference image).

### Synthetic RenderCV v2.8 YAML template

Replace all synthetic placeholders below with the user's verified data inside the private `resumes/Resume-<Position>/resume.yaml` file (never commit real data to `tracfolio`):

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/rendercv/rendercv/refs/tags/v2.8/schema.json
cv:
  name: Jane Doe
  location: Bangkok, Thailand
  email: jane.doe@example.com
  phone: "+66-80-000-0000"
  website: https://example.com
  social_networks:
    - network: GitHub
      username: janedoe
    - network: LinkedIn
      username: janedoe
  sections:
    EDUCATION:
      - institution: Example University
        area: Computer Engineering
        degree: Bachelor of Engineering
        start_date: 2023-08
        end_date: 2027-05
        location: Bangkok, Thailand
        highlights:
          - "**Expected Graduation:** 2027 | **GPAX:** 3.85"
    EXPERIENCE:
      - company: Example Corp
        position: Software Engineer Intern
        start_date: 2026-06
        end_date: present
        location: Bangkok, Thailand
        highlights:
          - "**Backend Architecture:** Designed event-driven microservices in Go and RabbitMQ with deterministic validation."
    PROJECTS:
      - name: "[Example Project](https://github.com/janedoe/example-project) — Role (Project Category)"
        start_date: 2026-08
        end_date: present
        highlights:
          - "**Core Implementation:** Built modular pipeline with automated CI quality gates."
    TECHNICAL SKILLS:
      - label: Core Stack
        details: Python, Go, TypeScript, PostgreSQL, Docker, GitHub Actions
      - label: Languages
        details: Thai (Native), English (Conversational Proficiency)
design:
  theme: harvard
  page:
    size: us-letter
    top_margin: 0.38in
    bottom_margin: 0.38in
    left_margin: 0.45in
    right_margin: 0.45in
    show_footer: false
    show_top_note: false
  typography:
    line_spacing: 0.48em
    font_size:
      body: 9pt
      name: 19pt
      connections: 8.3pt
      section_titles: 1.12em
  links:
    underline: false
    show_external_link_icon: false
  header:
    space_below_name: 0.18cm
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
      space_between_items: 0.09em
  templates:
    education_entry:
      main_column: |-
        **INSTITUTION** — LOCATION
        *DEGREE_WITH_AREA*
        SUMMARY
        HIGHLIGHTS
      degree_column: ""
      date_and_location_column: DATE
    experience_entry:
      main_column: |-
        **COMPANY** — *POSITION* (LOCATION)
        SUMMARY
        HIGHLIGHTS
      date_and_location_column: DATE
locale:
  language: english
  present: Present
settings:
  render_command:
    dont_generate_markdown: true
    dont_generate_html: true
```

---

## Step 6 — Render PDF & PNG + Top-vs-Bottom whitespace symmetry verification loop

Write the YAML file to the Git-ignored private path `resumes/Resume-<Position>/resume.yaml`, clear stale PNG/PDF files inside `resumes/Resume-<Position>/output/` if regenerating, and render PDF + PNG (note that RenderCV v2.8 resolves `-o` relative to the input YAML file's parent directory):

```powershell
./.venv/Scripts/rendercv.exe render resumes/Resume-<Position>/resume.yaml -o output --dont-generate-markdown --dont-generate-html
./.venv/Scripts/python.exe tools/check_resume_layout.py resumes/Resume-<Position>/output
```

Run all checks before presenting the final PDF to the user:

1. **Schema validation:** Confirm `rendercv render` exits with code `0`. If Pydantic reports a validation error, fix the reported YAML field and re-render.
2. **Exact 1-page & Top-vs-Bottom Whitespace Symmetry Gate (MANDATORY):** Run `tools/check_resume_layout.py resumes/Resume-<Position>/output` and require exit code **`0` (`PASS`)**. The script measures actual rendered ink bounds directly from the PNG (matching human visual perception) and enforces:
   - **Exact 1 page:** `png_count == 1` (`*_1.png` only, no `*_2.png` and no duplicate stale PNGs in `output/`).
   - **No edge crowding:** `top_in >= 0.32in`, `bottom_in >= 0.32in`, and `bottom_in >= top_in - 0.12in`.
   - **Top-vs-Bottom symmetry:** `bottom_in / top_in <= 1.45` (ideal visual target `0.95`–`1.30`) **AND** `|bottom_in - top_in| <= 0.22in` (~`2%` of US-Letter page height).
   - **Remediation ladder when `check_resume_layout.py` returns `FAIL`:**
     - **If `TIGHTEN_TO_1_PAGE` (content spills onto page 2) or `REDUCE_BOTTOM_CROWDING`:** Tighten verbose bullet phrasing or slightly reduce vertical spacing / symmetric margins (never shrink `body` below `8.8pt`) and re-render.
     - **Stage A — Content-First Fill (`ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE`, when `bottom_in - top_in >= 0.55in`):** Prioritize substantive evidence before adjusting margins. If `EXPERIENCE` can be enriched with real saved evidence or a genuinely role-relevant project remains in the Step 4 Priority Queue (verified ownership, matching Step 2 criteria), add it into `PROJECTS` in **reverse-chronological order (most recent on top)** while keeping `TECHNICAL SKILLS` wrapped concisely to 3–4 lines, re-render, and re-run `check_resume_layout.py`. Never pad with off-track projects or fabricated claims solely to fill whitespace.
     - **Stage B — Symmetric Framing & Micro-Spacing Calibration (`CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING`, or after Stage A when remaining content is optimal and adding another entry would overflow page 2):** Adjust `top_margin == bottom_margin` symmetrically within `0.38in`–`0.55in` (increasing both margins by `Δ` preserves horizontal line wraps while closing the `bottom - top` gap by `2Δ`) and fine-tune vertical rhythm within safe typographic bounds (`body: 8.8pt`–`9.4pt`, `line_spacing: 0.46em`–`0.54em`, `section_titles.space_above/below`, `sections.space_between_regular_entries`, `entries.highlights.space_between_items`, `header.space_below_*`), then re-render and re-run `check_resume_layout.py` until `PASS` (`bottom/top <= 1.45` and `|bottom - top| <= 0.22in`).
3. **Visual check:** Read the generated PNG image to verify typography, alignment, balanced top/bottom whitespace, no awkward line wraps or single-word orphan lines, no citizenship/visa footer, and no AI-disclosure text.
4. **Data-leak check:** Run `git status --short` in the `tracfolio` checkout and confirm zero files from `docs/Resume.pdf`, `resumes/`, or `rendercv_output/` appear as tracked or untracked.

---

## Step 7 — Private resume repository & CI/CD auto-build

Because `tracfolio` is a public repository, keep generated resumes in a **separate private Git repository** (which can be cloned directly into the Git-ignored `resumes/` directory inside this workspace, or maintained as a sibling private checkout).

Recommended directory layout inside the private resume repository:

```text
<private-resume-repo>/
├── .github/
│   └── workflows/
│       └── build-resumes.yml
├── Resume-Software-Engineer/
│   └── resume.yaml
├── Resume-AI-Engineer/
│   └── resume.yaml
└── Resume-Data-Engineer/
    └── resume.yaml
```

### GitHub Actions auto-build template (for the private resume repository)

Place the following workflow inside `.github/workflows/build-resumes.yml` in the **private resume repository** so every push to `main` automatically validates and builds PDFs with RenderCV and uploads them as private workflow artifacts (or commits built PDFs back to the private repo if desired):

```yaml
name: Build Resumes (RenderCV)

on:
  push:
    branches: [main]
    paths:
      - "Resume-*/**/*.yaml"
      - ".github/workflows/build-resumes.yml"
  workflow_dispatch:

permissions:
  contents: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"

      - name: Install RenderCV
        run: python -m pip install "rendercv[full]>=2,<3"

      - name: Render all Resume-* YAML files
        run: |
          shopt -s nullglob
          for yaml in Resume-*/resume.yaml; do
            dir="$(dirname "$yaml")"
            echo "Rendering $yaml -> $dir/output"
            rm -f "$dir"/output/*.png
            rendercv render "$yaml" -o output --dont-generate-markdown --dont-generate-html
            png_count=$(find "$dir/output" -maxdepth 1 -name '*.png' | wc -l)
            if [ "$png_count" -ne 1 ]; then
              echo "::error::Expected 1 page for $yaml, found $png_count PNG pages."
              exit 1
            fi
            if [ -f "scripts/check_resume_layout.py" ]; then
              python scripts/check_resume_layout.py "$dir/output"
            fi
          done

      - name: Upload built PDFs as private artifacts
        uses: actions/upload-artifact@v4
        with:
          name: resumes-pdf
          path: Resume-*/output/*.pdf
          if-no-files-found: error
```

> **Optional commit-back:** If you also want rendered `*.pdf` files browsable directly inside the private repository (e.g., from mobile GitHub), add a commit-back step using `git add Resume-*/output/*.pdf` with `[skip ci]` inside the private repository's workflow. Never run `git push` automatically from an LLM agent without explicit user confirmation.
