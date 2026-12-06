# Dynamic In-Repo Measurement Discovery Rubric

Consult this rubric before emitting any `Claim.metric` in an `AnalysisProposal` or `evidence_edit(action="amend_work")`.

## 1. Qualifying vs Non-Qualifying Artifacts
- **Qualifying (`evidence_type: "measurement"` or `"user_note"`):**
  - Experiment/benchmark Markdown/text reports (`docs/experiment*.md`, `docs/benchmark*.md`, `evals/**/report*.md`, `.txt`, `.rst`, `.log`)
  - PDF/LaTeX evaluation reports (`normalization: "pdf-text-v1"`, `sections/*eval*.tex`, `sections/*result*.tex`)
  - Structured evaluation & load-test outputs (`evals/**/summary.json`, `benchmarks/**/*.csv`, `load-tests/**/*summary*.json`)
  - Paths matched by `measurement_paths` on a source route
  - Owner-verified `user_note` / `measurement` evidence added via `evidence_edit(action="add_evidence")`
- **Non-qualifying (NEVER emit `Claim.metric` from these):**
  - Evaluator/judge source code (`evaluation.py`, `metrics.ts`)
  - Test fixtures, golden dataset inputs, hyperparameter configs, saved notebook outputs, or unexecuted scripts
  - External dashboards outside repo scope (report the gap honestly in `unknowns` so the user can supply verified outcomes via `evidence_edit`)

## 2. Two-Stage Intent Classification Gate
Classify every candidate passage BEFORE extracting a number:

- **`EXECUTED_RESULT` (eligible):** Unambiguously reports an **already executed** evaluation with subject, dataset/sample size, evaluation method, and observed value (e.g., `"Recorded 2026-10-12. Evaluated on golden_v2 (100 questions, LLM-judged). Answerable pass rate: 82.0% (64/78)."`).
- **`NON_QUALIFYING` (MUST ABSTAIN — set `metric: null`):**
  - **Targets / SLAs / Requirements:** `"aims for >= 90%"`, `"target p95 <= 1200ms"`, `"acceptance threshold >= 0.85"`.
  - **Incomplete / Unjudged Runs:** `"LLM judging not done"`, `"run cancelled"`, `"preliminary code-only check"`.
  - **Unit-Test Counts / Fixture Sizes:** `"320 unit tests passed"` is test-suite status, not a system evaluation metric.

## 3. Grounding Checklist
1. At least one referenced evidence ID has `evidence_type` in `{"measurement", "user_note"}`.
2. The passage unambiguously describes an **executed** run.
3. `metric.scope` states dataset/sample size, slice, evaluation method, and context/date when present; caveats go in `work.unknowns`.
4. When uncertain, abstain (`metric: null`) and document the gap in `unknowns`.
