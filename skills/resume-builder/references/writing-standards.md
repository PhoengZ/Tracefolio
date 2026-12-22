# Engineering Resume Writing Standards

Consult this reference during **Step 4 (Content Blueprint)** and **Step 5 (Drafting `rendercv_yaml`)** before finalizing any `EXPERIENCE`, `PROJECTS`, or `TECHNICAL SKILLS` bullet.

> **Core Principle:** Every bullet must be **active, concrete, formal, evidence-grounded, and free of AI fluff or internal jargon**. Never invent numbers, upgrade team work into sole ownership, leak raw internal codenames, or pad lines with generic corporate buzzwords.

---

## 1. Dual-Mode Bullet Formula

Start every bullet with a bold 1–3 word lead-in topic label (`**Topic:** ...`) followed immediately by a strong engineering action verb.

Choose the mode based on available verified evidence:

### Mode A — Verified Metric Mode (XYZ / CAR)
Use when backed by `user_reviewed` metrics, executed `measurement` evidence, or `profile.yaml` `measured_outcomes`:
> `**Topic:** <Action Verb> <System/Technical Method (Z)>, <Verified Metric + Dataset/Scope (Y)> <Concrete Outcome (X)>.`

- Always attach **scope/context** to numbers (dataset size, slice, sample count, environment, or baseline) when known.
- Never emit metrics from targets, SLAs, unjudged runs, or raw unit-test counts.

### Mode B — Evidence-Safe Technical Scope Mode (No Verified Metric Yet)
Use when a strong system deliverable has no executed benchmark/metric yet:
> `**Topic:** <Action Verb> <Concrete System/Deliverable> using <Specific Tech/Pattern> to solve <Real Engineering Constraint or Capability>.`

- Focus on **architecture, engineering tradeoffs, failure modes handled, protocols, or operational constraints** proven in the repository.
- **Never fabricate percentages, latency drops, user counts, or cost savings** just to satisfy XYZ.

---

## 2. Hard Engineering Action Verbs & Ownership Calibration

Prefer direct, concrete engineering verbs over vague management buzzwords:

- **Build & Architecture:** `Architected`, `Built`, `Designed`, `Engineered`, `Implemented`, `Authored`, `Developed`, `Created`
- **Optimization & Scale:** `Reduced`, `Cut`, `Accelerated`, `Scaled`, `Indexed`, `Cached`, `Parallelized`, `Minimized`
- **Migration, Refactor & Infra:** `Migrated`, `Refactored`, `Automated`, `Containerized`, `Hardened`, `Instrumented`, `Deployed`, `Integrated`
- **AI, Data & Evaluation:** `Evaluated`, `Benchmarked`, `Parsed`, `Extracted`, `Modeled`, `Validated`, `Trained`, `Indexed`

### Ownership Calibration (Match `authorship_audit`)
- **Sole / Primary Author:** May use `Architected`, `Built end-to-end`, `Designed and implemented`.
- **Partial Contributor / Team Repo:** Calibrate verb and scope strictly to what the user authored (e.g., `Implemented the <module>`, `Refactored <component>`, `Extended <service>`). Never claim team-wide ownership as sole work.

---

## 3. Banned Weak Phrases & De-AI Slop List

### Weak / Passive Duty Phrases (AVOID)
- `Responsible for...`, `Worked on...`, `Helped with...`, `Assisted in...`, `Involved in...`, `Tasked with...`, `Participated in...`
- Vague quantifiers: `Various`, `Multiple`, `Numerous`, `Several` (name the concrete components instead)
- First-person pronouns: `I`, `me`, `my`, `we`, `our`

### AI-Slop / ChatGPT Tells (AVOID)
Recruiters and engineering managers flag these as generic AI filler:
- Overused corporate verbs: `Spearheaded`, `Leveraged`, `Orchestrated`, `Synergized`, `Pioneered`, `Revolutionized`, `Catalyzed`, `Empowered`
- Empty adjectives: `Cutting-edge`, `Seamless`, `Robust`, `Dynamic`, `Comprehensive`, `Innovative`, `State-of-the-art`, `World-class`
- Unproven optimization claims: `Streamlined`, `Enhanced`, `Improved`, `Optimized` **without** naming the concrete mechanism or verified result
- Excessive em-dashes (`—`) inside bullet prose (reserve `—` for entry headers as defined in `rendercv-spec.md`; use commas or concise clauses inside bullets)
- AI-assistant tool names/co-author labels (`Claude`, `Copilot`, `Gemini`, `ChatGPT`, `Codex`) unless the user explicitly asks to include them as a target technical skill

### Formal External-Audience Register & No Internal Identifiers (MANDATORY)
Write for external hiring managers and recruiters who have zero context on internal repository naming:
- **No colloquial / informal phrasing:** Replace casual verbs and slang (`hitting`, `got`, `stuff`, `tweak`, `spun up`) with formal engineering prose (`achieving`, `reaching`, `configured`, `provisioned`).
- **Sanitize internal identifiers & versioned codenames:** Never copy raw `snake_case` dataset names, internal script/file/table names, branch labels, or opaque stage codes directly from evidence into resume bullets (e.g., `golden_v8`, `golden_v5`, `delete_move_file`, `ews_feature_ref`, `Stage-6`). Translate them into standard, truthful external terminology without altering scope or numbers (e.g., `100-question golden_v8 runs` → `two 100-question curated evaluation benchmarks`; `delete_move_file` → `automated midnight temporary-file cleanup`).
- **Avoid casual abbreviations in prose:** Prefer standard full technical names where space permits (`PostgreSQL 12` instead of `PG12`, `JavaScript` instead of `JS`, `evaluation` instead of `eval` inside bullet prose; well-known industry acronyms such as `SQL`, `RAG`, `MCP`, `ETL`, `CI/CD`, `OCR`, `OAuth 2.0`, `HTTP 429` remain acceptable).

---

## 4. Scannability, Tech-in-Context, Tense & 1-Page Density

- **6-Second Scan:** Put the most target-role-relevant deliverable first under each experience/project.
- **Tech-in-Context:** Major technologies listed in `TECHNICAL SKILLS` should appear inside real `EXPERIENCE` or `PROJECTS` bullets—not only as a standalone keyword dump.
- **Bullet Length:** Target **1–2 rendered lines** (~15–28 words / ~110–190 characters). Avoid sub-bullets and avoid 1–2 word orphan wrap lines.
- **Tense Discipline:**
  - Completed roles & finished projects: **Past tense** throughout.
  - Current (`Present`) roles: **Present tense** for ongoing ownership, **Past tense** for already-shipped deliverables.
- **1-Page Budget Discipline:**
  - Omit multi-line `Summary`/`Objective` sections and `"References available upon request"`.
  - Keep `TECHNICAL SKILLS` compact at **3–4 rows max**, grouped logically for the target role.
  - Sort `EXPERIENCE` and `PROJECTS` **reverse-chronologically** (`Present` first, then descending `end_date`).

---

## 5. Few-Shot Transformations (Bad → Good)

### Example 1 — Backend / API (Mode A: Verified Metric)
- **Bad:** `**Backend:** Responsible for working on backend APIs and optimizing database performance.`
- **Good:** `**Query Optimization:** Indexed high-cardinality PostgreSQL filters and batched ORM lookups in FastAPI, cutting p95 search latency from 840ms to 190ms in load benchmarks (500 concurrent users).`

### Example 2 — AI / Evaluation Pipeline (Mode A: Executed Eval with Scope)
- **Bad:** `**RAG:** Leveraged cutting-edge LLMs to spearhead a robust RAG system with high accuracy.`
- **Good:** `**RAG Evaluation:** Built a hybrid BM25 and pgvector retrieval pipeline in Python and evaluated it on a 100-question curated evaluation benchmark (LLM-judged), raising the answerable pass rate from 68% to 82%.`

### Example 3 — System Project Without Metrics Yet (Mode B: Evidence-Safe)
- **Bad:** `**MCP Server:** Built an innovative MCP server that improved developer productivity by 50%.` *(fabricated metric)*
- **Good:** `**MCP Server:** Built a stdio-clean Python MCP server with Pydantic v2 contracts, atomic JSONL state writes, and OS Keyring OAuth storage to isolate private evidence from public repositories.`

### Example 4 — De-AI Rewrite
- **Bad:** `**CI/CD:** Orchestrated a seamless cloud migration—leveraging modern containers—to streamline deployments.`
- **Good:** `**CI/CD Pipeline:** Containerized three Python services with Docker and automated lint, pytest, and build checks in GitHub Actions.`

### Example 5 — Ownership Calibration (Team Repo per `authorship_audit`)
- **Bad:** `**Platform:** Architected the entire e-commerce analytics platform from scratch.` *(when user authored only the ingestion worker)*
- **Good:** `**Event Ingestion:** Implemented the Kafka consumer worker and PostgreSQL upsert pipeline in Python, handling schema validation and dead-letter retries.`

### Example 6 — Formal Register & Internal-Identifier Sanitization
- **Bad:** `**SQL MCP:** Architected a 10-tool MCP server, hitting 87.2%–91.5% answerable on two 100-question golden_v8 runs, with a JS eval driver and PG12 DDL checks.` *(informal verb `hitting`, raw internal dataset codename `golden_v8`, casual abbreviations `JS eval` / `PG12`)*
- **Good:** `**SQL MCP Service:** Architected a 10-tool read-only Python MCP server achieving an 87.2%–91.5% answerable pass rate across two 100-question curated evaluation benchmarks, paired with a JavaScript evaluation runner and PostgreSQL 12 DDL compatibility checks.`
