/**
 * Read-only scheduling decisions, independent of portfolio completeness labels.
 * Exact TypeScript port of src/tracefolio/status.py.
 */

import { compareCodePoints } from "./canonical.js";
import type { Coverage } from "./contracts/common.js";
import {
  SourceCursorSchema,
  type SnapshotScope,
} from "./contracts/evidence.js";
import type { ProjectRoute, SourceKind, SourceRoute } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { sourceFingerprint, validProjectFingerprints } from "./fingerprints.js";
import { createLogger } from "./logger.js";
import type { SourceProvider } from "./sources/base.js";
import {
  computeLedgerCoverage,
  sourceIsSettled,
  type SourceState,
  type StateStore,
} from "./state.js";

const logger = createLogger("status");

export type AnalysisAction = "disabled" | "missing" | "reuse" | "analyze" | "blocked";

export interface SourceUpdate {
  status: string;
  error?: string;
  resume_required?: boolean;
  scope_drift?: boolean;
  out_of_scope_dirs?: string[];
  out_of_scope_path_count?: number;
  [key: string]: unknown;
}

export interface SourceStatusSummary {
  source_id: string;
  kind: SourceKind;
  include_paths: string[];
  exclude_paths: string[];
  snapshot_scope: SnapshotScope | Record<string, never>;
  collection_mode: "commits" | "snapshot";
  head: string | null;
  inventory_count: number;
  pending_count: number;
  skipped_count: number;
  authorship_cached: boolean;
  settled: boolean;
  last_observed_at: string | null;
  update?: SourceUpdate;
}

export interface ProjectStatus {
  project_id: string;
  generation_id: string | null;
  coverage_state: Coverage["state"] | null;
  pending_evidence_count: number;
  invalidated_work_ids: string[];
  reconciliation_source_ids: string[];
  missing_work_ids: string[];
  limitations: string[];
  sources: SourceStatusSummary[];
  analysis_action: AnalysisAction;
  reasons: string[];
  has_updates?: boolean | null;
  resume_required?: boolean;
}

export interface InspectProjectOptions {
  checkUpdates?: boolean;
  providers?: Partial<Record<string, SourceProvider>> | null;
}

async function checkSourceUpdate(
  store: StateStore,
  route: ProjectRoute,
  source: SourceRoute,
  state: SourceState | undefined,
  providers: Partial<Record<string, SourceProvider>> | null | undefined,
): Promise<SourceUpdate> {
  const cursor = state ? state.cursor : SourceCursorSchema.parse({});
  if (state && state.fingerprint !== sourceFingerprint(store.config, route, source)) {
    return { status: "configuration_changed" };
  }
  try {
    const req = store.sourceRequest(route.project_id, source.source_id);
    req.snapshot_scope = cursor.snapshot_scope;
    req.source = {
      ...source,
      collection_mode: cursor.collection_mode ?? source.collection_mode,
    };
    const provider =
      providers && Object.hasOwn(providers, source.kind) ? providers[source.kind] : undefined;
    if (!provider) {
      throw new Error("provider_unavailable");
    }
    const rawUpdate = await provider.checkUpdates(req, cursor);
    if (
      typeof rawUpdate !== "object" ||
      rawUpdate === null ||
      Array.isArray(rawUpdate) ||
      typeof rawUpdate.status !== "string"
    ) {
      throw new Error("invalid_provider_update");
    }
    const update: SourceUpdate = { ...rawUpdate, status: rawUpdate.status };
    if (state && !sourceIsSettled(state)) {
      update.resume_required = true;
    }
    return update;
  } catch (err) {
    if (err instanceof TracefolioError) {
      logger.warn("source_update_failed", err.code);
      return { status: "unknown", error: err.code };
    }
    logger.warn("source_update_failed", "source_failed");
    return { status: "unknown", error: "source_failed" };
  }
}

export async function inspectProject(
  store: StateStore,
  route: ProjectRoute,
  options: InspectProjectOptions = {},
): Promise<ProjectStatus> {
  const checkUpdates = options.checkUpdates ?? false;
  const providers = options.providers ?? null;

  const result: ProjectStatus = {
    project_id: route.project_id,
    generation_id: null,
    coverage_state: null,
    pending_evidence_count: 0,
    invalidated_work_ids: [],
    reconciliation_source_ids: [],
    missing_work_ids: [],
    limitations: [],
    sources: [],
    analysis_action: route.enabled ? "missing" : "disabled",
    reasons: [],
  };

  if (!route.enabled) {
    return result;
  }

  try {
    const ledger = store.readState(route.project_id);
    const generation = store.current(route.project_id, ledger);
    const coverage = computeLedgerCoverage(ledger);
    const works = generation ? generation.works : [];

    const configured = new Set<string>();
    for (const s of route.sources) {
      for (const w of s.work_units) {
        configured.add(w.work_id);
      }
    }
    const existingWorkIds = new Set(works.map((w) => w.work_id));
    const missing = [...configured]
      .filter((workId) => !existingWorkIds.has(workId))
      .sort(compareCodePoints);

    const ledgerSources = Object.values(ledger.sources);
    const incomplete = ledgerSources.some((s) => !sourceIsSettled(s));

    const limitationSet = new Set<string>();
    for (const s of ledgerSources) {
      for (const e of s.errors) {
        limitationSet.add(e);
      }
      for (const c of s.coverage.sources) {
        for (const lim of c.limitations) {
          limitationSet.add(lim);
        }
      }
    }
    const limitations = [...limitationSet].sort(compareCodePoints);

    const sourcesSummary: SourceStatusSummary[] = [];
    for (const srcRoute of route.sources) {
      const sState = Object.hasOwn(ledger.sources, srcRoute.source_id)
        ? ledger.sources[srcRoute.source_id]
        : undefined;
      const cursor = sState ? sState.cursor : null;
      const summary: SourceStatusSummary = {
        source_id: srcRoute.source_id,
        kind: srcRoute.kind,
        include_paths: [...srcRoute.include_paths],
        exclude_paths: [...srcRoute.exclude_paths],
        snapshot_scope: cursor
          ? {
              include_dirs: [...cursor.snapshot_scope.include_dirs],
              exclude_dirs: [...cursor.snapshot_scope.exclude_dirs],
            }
          : {},
        collection_mode:
          cursor && cursor.collection_mode ? cursor.collection_mode : srcRoute.collection_mode,
        head: cursor ? cursor.head : null,
        inventory_count: cursor ? Object.keys(cursor.inventory).length : 0,
        pending_count: cursor ? cursor.pending.length : 0,
        skipped_count: cursor ? Object.keys(cursor.skipped).length : 0,
        authorship_cached: Boolean(cursor && cursor.authorship_head),
        settled: sState ? sourceIsSettled(sState) : false,
        last_observed_at: cursor ? cursor.observed_at : null,
      };
      if (checkUpdates) {
        summary.update = await checkSourceUpdate(store, route, srcRoute, sState, providers);
      }
      sourcesSummary.push(summary);
    }

    if (checkUpdates) {
      const updates = sourcesSummary.map((s) => s.update!);
      const statuses = new Set(updates.map((item) => item.status));
      const hasActionableStatus = updates.some(
        (item) =>
          (item.status !== "unchanged" && item.status !== "unknown") ||
          Boolean(item.scope_drift),
      );
      result.has_updates = hasActionableStatus
        ? true
        : statuses.has("unknown") || updates.length === 0
          ? null
          : false;
      result.resume_required = updates.some((item) => Boolean(item.resume_required));
    }

    result.generation_id = generation ? generation.generation_id : null;
    result.coverage_state = coverage.state;
    result.pending_evidence_count = ledger.pending_analysis.length;
    result.invalidated_work_ids = [...ledger.invalidated_work_ids];
    result.reconciliation_source_ids = [...ledger.reconciliation_sources];
    result.missing_work_ids = missing;
    result.limitations = limitations;
    result.sources = sourcesSummary;

    const decisions: Array<[AnalysisAction, string]> = [];
    if (
      ledger.route_fingerprint &&
      !validProjectFingerprints(store.config, route).has(ledger.route_fingerprint)
    ) {
      decisions.push(["blocked", "collection_required"]);
    }
    if (ledger.pending_analysis.length > 0) {
      decisions.push(["analyze", "pending_evidence"]);
    }
    if (ledger.invalidated_work_ids.length > 0 || ledger.reconciliation_sources.length > 0) {
      const affected = new Set<string>(ledger.reconciliation_sources);
      const invalidatedSet = new Set<string>(ledger.invalidated_work_ids);
      for (const work of works) {
        if (invalidatedSet.has(work.work_id)) {
          for (const srcId of work.provenance.source_ids) {
            affected.add(srcId);
          }
        }
      }
      const blocked = [...affected].some(
        (sourceId) =>
          !Object.hasOwn(ledger.sources, sourceId) || !sourceIsSettled(ledger.sources[sourceId]),
      );
      decisions.push(blocked ? ["blocked", "source_incomplete"] : ["analyze", "review_required"]);
    } else if (incomplete) {
      decisions.push(["blocked", "source_incomplete"]);
    }
    if (!generation) {
      decisions.push(["missing", "no_generation"]);
    }
    if (missing.length > 0) {
      decisions.push(["missing", "configured_work_missing"]);
    }
    if (
      works.some(
        (w) => w.analysis_status !== "ready" || w.claims.some((c) => c.status === "needs_review"),
      )
    ) {
      decisions.push(["blocked", "explicit_review_required"]);
    }

    result.analysis_action = decisions.length > 0 ? decisions[0][0] : "reuse";
    result.reasons = [...new Set(decisions.map(([, reason]) => reason))];
  } catch (err) {
    if (err instanceof TracefolioError) {
      logger.warn("inspect_project_failed", err.code);
      result.analysis_action = "blocked";
      result.reasons = [err.code];
    } else {
      logger.error("inspect_project_failed", "state_integrity");
      result.analysis_action = "blocked";
      result.reasons = ["state_integrity"];
    }
  }

  return result;
}
