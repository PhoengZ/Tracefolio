import { validProjectFingerprints, type RouteRegistry } from "./fingerprints.js";
import type {
  AnalysisLedger,
  Coverage,
  Generation,
  SourceCoverage,
  StateStore,
  WorkRecord,
} from "./state.js";

function computeLedgerCoverage(ledger: AnalysisLedger): Coverage {
  const sources: SourceCoverage[] = [];
  for (const st of Object.values(ledger.sources)) {
    for (const src of st.coverage.sources) {
      sources.push({
        ...src,
        limitations: [...src.limitations],
      });
    }
  }
  const unavailable = Object.values(ledger.analysis_exclusions).includes("unavailable_content");
  for (const source of sources) {
    if (ledger.reconciliation_sources.includes(source.source_id)) {
      source.limitations.push("history_reconciliation_required");
    }
    const isPartial =
      ledger.pending_analysis.length > 0 ||
      unavailable ||
      ledger.invalidated_work_ids.length > 0 ||
      ledger.reconciliation_sources.includes(source.source_id);
    source.analysis_state = isPartial ? "partial" : "complete";
  }
  const complete =
    sources.length > 0 &&
    sources.every((s) => s.collection_state === "complete") &&
    ledger.pending_analysis.length === 0 &&
    ledger.invalidated_work_ids.length === 0 &&
    ledger.reconciliation_sources.length === 0 &&
    !unavailable;

  return {
    state: complete ? "complete" : "partial",
    pending_evidence_count: ledger.pending_analysis.length,
    sources,
  };
}

export function effectiveWorks(generation: Generation | null, ledger: AnalysisLedger): WorkRecord[] {
  if (!generation) return [];
  return generation.works.map((orig) => {
    const work: WorkRecord = structuredClone(orig);
    if (ledger.invalidated_work_ids.includes(work.work_id)) {
      work.review_status = "unreviewed";
      work.analysis_status = "partial";
      const msg =
        "Source or history changed; compare prior evidence with current pinned source revisions.";
      if (!work.unknowns.includes(msg)) {
        work.unknowns.push(msg);
      }
      for (const claim of work.claims) {
        claim.status = "needs_review";
      }
    }
    return work;
  });
}

export function summarizePortfolio(store: StateStore, registry: RouteRegistry) {
  const entries = [];
  for (const route of registry.projects) {
    if (!route.enabled) {
      entries.push({ project_id: route.project_id, status: "disabled", works: [], errors: [] });
      continue;
    }
    const ledger = store.readState(route.project_id);
    const generation = store.current(route.project_id, ledger);
    const works = effectiveWorks(generation, ledger);
    const coverage = computeLedgerCoverage(ledger);
    const errors: Array<{ code: string }> = [];
    for (const st of Object.values(ledger.sources)) {
      for (const code of st.errors) {
        errors.push({ code });
      }
    }
    const validFps = validProjectFingerprints(store.config, route);
    if (!validFps.has(ledger.route_fingerprint)) {
      coverage.state = "partial";
      errors.push({ code: "route_changed" });
      for (const work of works) {
        work.analysis_status = "partial";
        work.review_status = "unreviewed";
        for (const claim of work.claims) {
          claim.status = "needs_review";
        }
      }
    }

    const ready =
      generation !== null &&
      works.length > 0 &&
      errors.length === 0 &&
      coverage.state === "complete" &&
      works.every(
        (w) =>
          w.analysis_status === "ready" &&
          !w.claims.some((c) => c.status === "needs_review")
      );
    if (!ready) {
      coverage.state = "partial";
    }
    const status = ready
      ? "ready"
      : generation
        ? "partial"
        : errors.length > 0 && Object.keys(ledger.sources).length > 0
          ? "error"
          : "pending";
    entries.push({
      project_id: route.project_id,
      status,
      generation_id: generation ? generation.generation_id : null,
      works: works.map((w) => ({
        work_id: w.work_id,
        title: w.title,
        record_revision: w.record_revision,
        review_status: w.review_status,
        analysis_status: w.analysis_status,
        claim_statuses: w.claims.map((c) => ({ claim_id: c.claim_id, status: c.status })),
        evidence_refs: w.provenance.evidence_refs,
      })),
      coverage_state: coverage.state,
      errors,
    });
  }
  return {
    configured_project_count: registry.projects.length,
    entries,
  };
}
