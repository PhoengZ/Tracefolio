import path from "node:path";
import { compareCodePoints } from "./canonical.js";
import type { State } from "./contracts/common.js";
import type { ActivitySource } from "./contracts/evidence.js";
import {
  WorkRecordSchema,
  type Claim,
  type WorkRecord,
} from "./contracts/knowledge.js";
import {
  ActivityWindowSchema,
  PortfolioEntrySchema,
  PortfolioSnapshotSchema,
  SafeErrorSchema,
  type ActivityWindow,
  type PortfolioEntry,
  type PortfolioSnapshot,
  type SafeError,
} from "./contracts/portfolio.js";
import { isGitHubSource, type RouteRegistry } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { locatorKey, validProjectFingerprints } from "./fingerprints.js";
import { createLogger } from "./logger.js";
import { isRelativeTo, rejectLinks, resolvePathPermissive } from "./privacy.js";
import {
  computeLedgerCoverage,
  effectiveWorks,
  type AnalysisLedger,
  type StateStore,
} from "./state.js";
import { validateAbsoluteDir } from "./workspace.js";

const logger = createLogger("portfolio");

export interface BriefMetric {
  readonly claim_id: string;
  readonly value: string;
  readonly unit: string;
  readonly scope: string;
  readonly period_start: string | null;
  readonly period_end: string | null;
  readonly status: Claim["status"];
}

export interface BriefWork {
  readonly work_id: string;
  readonly title: string;
  readonly problem: string | null;
  readonly actions: string[];
  readonly implementation_status: WorkRecord["implementation_status"];
  readonly contribution: WorkRecord["contribution"];
  readonly analysis_status: WorkRecord["analysis_status"];
  readonly review_status: WorkRecord["review_status"];
  readonly unknowns: string[];
  readonly skills: string[];
  readonly metrics: BriefMetric[];
}

export interface BriefCoverage {
  readonly state: State;
  readonly pending_evidence_count: number;
  readonly limitations: string[];
}

export interface BriefPortfolioEntry {
  readonly project_id: string;
  readonly status: PortfolioEntry["status"];
  readonly title: string | null;
  readonly summary: string | null;
  readonly skills: string[];
  readonly activity_window: ActivityWindow | null;
  readonly works: BriefWork[];
  readonly coverage: BriefCoverage | null;
  readonly errors: string[];
}

export interface BriefPortfolio {
  readonly configured_project_count: number;
  readonly entries: BriefPortfolioEntry[];
}

/**
 * Port of Python `_project_activity_window(ledger)`.
 */
export function projectActivityWindow(ledger: AnalysisLedger): ActivityWindow | null {
  const firsts: string[] = [];
  const lasts: string[] = [];
  const sourceSet = new Set<ActivitySource>();

  for (const state of Object.values(ledger.sources)) {
    if (state.cursor.first_activity_at) {
      firsts.push(state.cursor.first_activity_at);
    }
    if (state.cursor.last_activity_at) {
      lasts.push(state.cursor.last_activity_at);
    }
    if (state.cursor.activity_source) {
      sourceSet.add(state.cursor.activity_source);
    }
  }

  if (firsts.length === 0 && lasts.length === 0) {
    return null;
  }

  firsts.sort(compareCodePoints);
  lasts.sort(compareCodePoints);
  const sources = [...sourceSet].sort(compareCodePoints);

  return ActivityWindowSchema.parse({
    first_activity_at: firsts.length > 0 ? firsts[0] : null,
    last_activity_at: lasts.length > 0 ? lasts[lasts.length - 1] : null,
    sources,
  });
}

/**
 * Port of Python `summarize_portfolio(store, registry)`.
 */
export function summarizePortfolio(
  store: StateStore,
  registry: RouteRegistry,
): PortfolioSnapshot {
  const entries: PortfolioEntry[] = [];

  for (const route of registry.projects) {
    if (!route.enabled) {
      entries.push(
        PortfolioEntrySchema.parse({
          project_id: route.project_id,
          status: "disabled",
        }),
      );
      continue;
    }

    try {
      // Read CURRENT once; both generation and analysis overlay use this revision.
      const ledger = store.readState(route.project_id);
      const generation = store.current(route.project_id, ledger);
      const works = effectiveWorks(generation, ledger);
      const coverage = computeLedgerCoverage(ledger);
      const errors: SafeError[] = [];
      for (const state of Object.values(ledger.sources)) {
        for (const code of state.errors) {
          errors.push(SafeErrorSchema.parse({ code }));
        }
      }

      const validFingerprints = validProjectFingerprints(store.config, route);
      if (!validFingerprints.has(ledger.route_fingerprint)) {
        coverage.state = "partial";
        errors.push(SafeErrorSchema.parse({ code: "route_changed" }));
        for (const work of works) {
          work.analysis_status = "partial";
          work.review_status = "unreviewed";
          for (const claim of work.claims) {
            claim.status = "needs_review";
          }
        }
      }

      const known = new Set(works.map((work) => work.work_id));
      for (const source of route.sources) {
        for (const unit of source.work_units) {
          if (!known.has(unit.work_id)) {
            works.push(
              WorkRecordSchema.parse({
                project_id: route.project_id,
                work_id: unit.work_id,
                title: unit.work_id,
                record_revision: 1,
                analysis_status: "pending",
                unknowns: ["This configured work item has not been analyzed."],
              }),
            );
            known.add(unit.work_id);
          }
        }
      }

      const ready =
        generation !== null &&
        works.length > 0 &&
        errors.length === 0 &&
        coverage.state === "complete" &&
        works.every(
          (work) =>
            work.analysis_status === "ready" &&
            !work.claims.some((claim) => claim.status === "needs_review"),
        );

      if (!ready) {
        coverage.state = "partial";
      }

      const project = generation !== null ? structuredClone(generation.project) : null;
      if (project !== null) {
        project.coverage = structuredClone(coverage);
      }

      const hasSources = Object.keys(ledger.sources).length > 0;
      const status: PortfolioEntry["status"] = ready
        ? "ready"
        : generation !== null
          ? "partial"
          : errors.length > 0 && hasSources
            ? "error"
            : "pending";

      entries.push(
        PortfolioEntrySchema.parse({
          project_id: route.project_id,
          status,
          generation_id: generation !== null ? generation.generation_id : null,
          project,
          works,
          activity_window: projectActivityWindow(ledger),
          coverage,
          errors,
        }),
      );
    } catch (err) {
      if (err instanceof TracefolioError) {
        logger.warn("summarize_project_failed", err.code);
        entries.push(
          PortfolioEntrySchema.parse({
            project_id: route.project_id,
            status: "error",
            errors: [{ code: err.code }],
          }),
        );
      } else {
        // Isolate corrupt project without leaking its paths or content.
        logger.error("summarize_project_unexpected_error", "state_integrity");
        entries.push(
          PortfolioEntrySchema.parse({
            project_id: route.project_id,
            status: "error",
            errors: [{ code: "state_integrity" }],
          }),
        );
      }
    }
  }

  return PortfolioSnapshotSchema.parse({
    configured_project_count: registry.projects.length,
    entries,
  });
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Port of Python `export_portfolio(store, snapshot, path)`.
 * Enforces strict confinement inside `<state_root>/exports/` with symlink/junction checks
 * and writes atomically under the `export-writer` directory lock.
 */
export function exportPortfolio(
  store: StateStore,
  snapshot: PortfolioSnapshot,
  targetPath: string,
): void {
  if (!targetPath || targetPath.includes("\0")) {
    throw new TracefolioError(
      "unsafe_export",
      "Export must be inside the private state's exports directory.",
    );
  }

  const resolvedTarget = validateAbsoluteDir(targetPath, { allowMissing: true });
  rejectLinks(store.root);
  const resolvedStateRoot = resolvePathPermissive(store.root);
  const exportRoot = path.join(resolvedStateRoot, "exports");
  rejectLinks(exportRoot);

  if (!isStrictlyInside(resolvedTarget, exportRoot)) {
    throw new TracefolioError(
      "unsafe_export",
      "Export must be inside the private state's exports directory.",
    );
  }

  for (const project of store.config.registry.projects) {
    for (const source of project.sources) {
      if (isGitHubSource(source)) continue;
      const locator = store.config.locators.get(
        locatorKey(project.project_id, source.source_id),
      );
      if (locator && isRelativeTo(resolvedTarget, resolvePathPermissive(locator))) {
        throw new TracefolioError(
          "unsafe_export",
          "Export must be inside the private state's exports directory.",
        );
      }
    }
  }

  const validatedSnapshot = PortfolioSnapshotSchema.parse(snapshot);
  store.withLock("export-writer", () => {
    rejectLinks(targetPath);
    rejectLinks(exportRoot);
    store.atomicJson(resolvedTarget, validatedSnapshot);
  });
}

/**
 * Port of Python `brief_portfolio(snapshot)`.
 * Projects saved knowledge without sending historical provenance to the harness.
 */
export function briefPortfolio(snapshot: PortfolioSnapshot): BriefPortfolio {
  const entries: BriefPortfolioEntry[] = [];

  for (const entry of snapshot.entries) {
    const worksBrief: BriefWork[] = [];
    const projectSkills = new Set<string>();

    for (const work of entry.works) {
      const workSkills = [...new Set(work.skills.map((s) => s.name))].sort(
        compareCodePoints,
      );
      for (const skill of workSkills) {
        projectSkills.add(skill);
      }

      const workMetrics: BriefMetric[] = [];
      for (const claim of work.claims) {
        if (claim.metric !== null) {
          workMetrics.push({
            claim_id: claim.claim_id,
            value: claim.metric.value,
            unit: claim.metric.unit,
            scope: claim.metric.scope,
            period_start: claim.metric.period_start ?? null,
            period_end: claim.metric.period_end ?? null,
            status: claim.status,
          });
        }
      }

      worksBrief.push({
        work_id: work.work_id,
        title: work.title,
        problem: work.problem,
        actions: [...work.actions],
        implementation_status: work.implementation_status,
        contribution: work.contribution,
        analysis_status: work.analysis_status,
        review_status: work.review_status,
        unknowns: [...work.unknowns],
        skills: workSkills,
        metrics: workMetrics,
      });
    }

    entries.push({
      project_id: entry.project_id,
      status: entry.status,
      title: entry.project !== null ? entry.project.title : null,
      summary: entry.project !== null ? entry.project.summary : null,
      skills: [...projectSkills].sort(compareCodePoints),
      activity_window:
        entry.activity_window === null
          ? null
          : {
              first_activity_at: entry.activity_window.first_activity_at,
              last_activity_at: entry.activity_window.last_activity_at,
              sources: [...entry.activity_window.sources],
            },
      works: worksBrief,
      coverage:
        entry.coverage === null
          ? null
          : {
              state: entry.coverage.state,
              pending_evidence_count: entry.coverage.pending_evidence_count,
              limitations: [
                ...new Set(entry.coverage.sources.flatMap((s) => s.limitations)),
              ].sort(compareCodePoints),
            },
      errors: entry.errors.map((e) => e.code),
    });
  }

  return {
    configured_project_count: snapshot.configured_project_count,
    entries,
  };
}
