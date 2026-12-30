/**
 * Evidence collection orchestrator and read-only snapshot scanner.
 * Exact async TypeScript port of src/tracefolio/collection.py.
 */

import { canonicalJson, compareCodePoints } from "./canonical.js";
import { CoverageSchema, SourceCoverageSchema } from "./contracts/common.js";
import {
  CollectionManifestSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  snapshotScopeAllows,
  type IntOrBigInt,
  type SnapshotScope,
  type SourceCursor,
} from "./contracts/evidence.js";
import type { ProjectRoute, SourceKind } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import {
  projectFingerprint,
  sourceFingerprint,
  validProjectFingerprints,
  type ResolvedConfig,
} from "./fingerprints.js";
import { createLogger } from "./logger.js";
import { pathAllowed, safeRelative, sanitizeText, type PrivacyPolicy } from "./privacy.js";
import {
  makeEvidence,
  snapshotPathAllowed,
  type SourceProvider,
  type SourceRequest,
} from "./sources/base.js";
import {
  GitHubApiProvider,
  type GitHubHttpClient,
  type GitHubTransport,
} from "./sources/github_api.js";
import { LocalDirectoryProvider } from "./sources/local_directory.js";
import { LocalGitProvider } from "./sources/local_git.js";
import {
  SourceStateSchema,
  StateStore,
  computeLedgerCoverage,
  sourceIsSettled,
  workEvidenceRefs,
  type AnalysisLedger,
} from "./state.js";

const logger = createLogger("collection");

const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

export interface ProviderOptions {
  readonly githubClient?: GitHubHttpClient | GitHubTransport | null;
}

export interface BuildProvidersOptions extends ProviderOptions {
  readonly overrides?: Partial<Record<string, SourceProvider>> | null;
}

export function providerFor(
  kind: SourceKind,
  options: ProviderOptions = {},
): SourceProvider {
  switch (kind) {
    case "local_git":
      return new LocalGitProvider();
    case "local_directory":
      return new LocalDirectoryProvider();
    case "github":
    case "github_public":
      return new GitHubApiProvider(options.githubClient ?? undefined);
    default:
      throw new TracefolioError("unsupported_source");
  }
}

export function buildProviders(
  options: BuildProvidersOptions = {},
): Record<SourceKind, SourceProvider> {
  const githubProvider = new GitHubApiProvider(options.githubClient ?? undefined);
  const providers: Record<SourceKind, SourceProvider> = {
    local_git: new LocalGitProvider(),
    local_directory: new LocalDirectoryProvider(),
    github: githubProvider,
    github_public: githubProvider,
  };
  if (options.overrides) {
    for (const kind of ["local_git", "local_directory", "github", "github_public"] as const) {
      const override = Object.hasOwn(options.overrides, kind)
        ? options.overrides[kind]
        : undefined;
      if (override) {
        providers[kind] = override;
      }
    }
  }
  return providers;
}

export class CollectionReport {
  readonly projects: Array<Record<string, unknown>>;

  constructor(projects: Array<Record<string, unknown>>) {
    this.projects = projects;
  }

  get partial(): boolean {
    return this.projects.some(
      (p) => p.status === "partial" || p.status === "error",
    );
  }

  asDict(): { projects: Array<Record<string, unknown>>; partial: boolean } {
    return {
      projects: this.projects,
      partial: this.partial,
    };
  }
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function getOwn<T>(target: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(target, key) ? target[key] : undefined;
}

function snapshotScopeEqual(a: SnapshotScope, b: SnapshotScope): boolean {
  return (
    a.include_dirs.length === b.include_dirs.length &&
    a.exclude_dirs.length === b.exclude_dirs.length &&
    a.include_dirs.every((v, i) => v === b.include_dirs[i]) &&
    a.exclude_dirs.every((v, i) => v === b.exclude_dirs[i])
  );
}

/**
 * Deterministic representation of AnalysisLedger ignoring volatile cursor.observed_at.
 * Uses canonicalJson so 64-bit BigInt values in cursor.file_stats serialize losslessly.
 */
function meaningful(ledger: AnalysisLedger): string {
  const sources: Record<string, unknown> = {};
  for (const [sourceId, sourceState] of Object.entries(ledger.sources)) {
    const cursorCopy: Record<string, unknown> = { ...sourceState.cursor };
    delete cursorCopy.observed_at;
    setOwn(sources, sourceId, {
      ...sourceState,
      cursor: cursorCopy,
    });
  }
  return canonicalJson({
    ...ledger,
    sources,
  });
}

export interface ScanSnapshotOptions {
  readonly providers?: Partial<Record<string, SourceProvider>> | null;
  readonly offset?: number;
  readonly includeOutOfScope?: boolean;
}

export interface ScanSnapshotResult {
  readonly project_id: string;
  readonly paths: Record<string, string[]>;
  readonly out_of_scope_paths?: Record<string, string[]>;
  readonly file_count: number;
  readonly next_offset: number | null;
}

/**
 * List eligible relative names only. Never open blobs or advance collection state.
 */
export async function scanSnapshot(
  config: ResolvedConfig,
  projectIds: readonly string[],
  options: ScanSnapshotOptions = {},
): Promise<ScanSnapshotResult> {
  const offset = options.offset ?? 0;
  const includeOutOfScope = options.includeOutOfScope ?? false;
  if (projectIds.length !== 1 || offset < 0) {
    throw new TracefolioError("invalid_scan_scope");
  }
  const store = StateStore.open(config, { readOnly: true });
  const projectId = projectIds[0];
  const route = config.registry.projects.find(
    (p) => p.project_id === projectId && p.enabled,
  );
  if (!route) {
    throw new TracefolioError("unknown_project");
  }

  let savedLedger: AnalysisLedger | null = null;
  if (includeOutOfScope) {
    try {
      savedLedger = store.readState(projectId);
    } catch {
      savedLedger = null;
    }
  }

  const entries: Array<[string, string, boolean]> = [];
  for (const source of route.sources) {
    const req = store.sourceRequest(projectId, source.source_id);
    req.source = { ...source, collection_mode: "snapshot" };
    const effectiveReq: SourceRequest = {
      ...req,
      snapshot_scope:
        savedLedger && getOwn(savedLedger.sources, source.source_id)
          ? getOwn(savedLedger.sources, source.source_id)!.cursor.snapshot_scope
          : req.snapshot_scope,
    };
    const provider =
      (options.providers && getOwn(options.providers, source.kind)) ||
      providerFor(source.kind);
    const scanned = await provider.scanPaths(
      req,
      includeOutOfScope ? { includeOutOfScope: true } : undefined,
    );
    for (const relPath of scanned) {
      const isOutOfScope = includeOutOfScope && !snapshotPathAllowed(effectiveReq, relPath);
      entries.push([source.source_id, relPath, isOutOfScope]);
    }
  }

  const page = entries.slice(offset, offset + 500);
  const paths: Record<string, string[]> = {};
  const outOfScopePaths: Record<string, string[]> = {};
  for (const [sourceId, relPath, isOutOfScope] of page) {
    let bucket = getOwn(paths, sourceId);
    if (!bucket) {
      bucket = [];
      setOwn(paths, sourceId, bucket);
    }
    bucket.push(relPath);
    if (isOutOfScope) {
      let oosBucket = getOwn(outOfScopePaths, sourceId);
      if (!oosBucket) {
        oosBucket = [];
        setOwn(outOfScopePaths, sourceId, oosBucket);
      }
      oosBucket.push(relPath);
    }
  }
  const end = offset + page.length;
  const result: ScanSnapshotResult = includeOutOfScope
    ? {
        project_id: projectId,
        paths,
        out_of_scope_paths: outOfScopePaths,
        file_count: entries.length,
        next_offset: end < entries.length ? end : null,
      }
    : {
        project_id: projectId,
        paths,
        file_count: entries.length,
        next_offset: end < entries.length ? end : null,
      };
  return result;
}

function validateDirectories(
  values: readonly string[],
  policy: PrivacyPolicy,
): string[] {
  if (!Array.isArray(values)) {
    throw new TracefolioError("invalid_snapshot_directory");
  }
  const paths = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") {
      throw new TracefolioError("invalid_snapshot_directory");
    }
    const dir = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    if (
      safeRelative(dir) !== dir ||
      /[*?[\]]/.test(dir) ||
      NON_PRINTABLE_RE.test(dir) ||
      sanitizeText(dir, policy).text !== dir
    ) {
      throw new TracefolioError("invalid_snapshot_directory");
    }
    paths.add(dir);
  }
  return [...paths].sort(compareCodePoints);
}

function resolveSnapshotScopes(
  config: ResolvedConfig,
  projectIds: readonly string[],
  includeDirs?: Readonly<Record<string, readonly string[]>> | null,
  excludeDirs?: Readonly<Record<string, readonly string[]>> | null,
): Record<string, SnapshotScope> {
  if (includeDirs == null && excludeDirs == null) {
    return {};
  }
  if (projectIds.length !== 1) {
    throw new TracefolioError("snapshot_scope_requires_one_project");
  }
  const project = config.registry.projects.find(
    (p) => p.project_id === projectIds[0],
  );
  if (!project) {
    throw new TracefolioError("unknown_project");
  }
  const sourceIds = new Set<string>([
    ...Object.keys(includeDirs ?? {}),
    ...Object.keys(excludeDirs ?? {}),
  ]);
  const scopes: Record<string, SnapshotScope> = {};
  for (const sourceId of sourceIds) {
    if (!project.sources.some((s) => s.source_id === sourceId)) {
      throw new TracefolioError("unknown_source");
    }
    setOwn(
      scopes,
      sourceId,
      SnapshotScopeSchema.parse({
        include_dirs: validateDirectories(
          (includeDirs && getOwn(includeDirs, sourceId)) ?? [],
          config.policy,
        ),
        exclude_dirs: validateDirectories(
          (excludeDirs && getOwn(excludeDirs, sourceId)) ?? [],
          config.policy,
        ),
      }),
    );
  }
  return scopes;
}

/**
 * Recognize a change to configured Git modes without masking other route edits.
 */
function priorRouteFor(
  config: ResolvedConfig,
  project: ProjectRoute,
  ledger: AnalysisLedger,
): ProjectRoute {
  const sources = project.sources.map((source) => {
    const state = getOwn(ledger.sources, source.source_id);
    if (state && state.fingerprint !== sourceFingerprint(config, project, source)) {
      const other = source.collection_mode === "commits" ? "snapshot" : "commits";
      const candidate = { ...source, collection_mode: other } as const;
      if (state.fingerprint === sourceFingerprint(config, project, candidate)) {
        return candidate;
      }
    }
    return source;
  });
  return { ...project, sources };
}

function filterSnapshotPending(
  store: StateStore,
  ids: readonly string[],
  req: SourceRequest,
): string[] {
  const kept: string[] = [];
  for (const eid of ids) {
    const record = store.readEvidence(eid);
    if (
      record.source_id === req.source.source_id &&
      record.origin === "snapshot" &&
      record.source_relative_path &&
      !snapshotScopeAllows(req.snapshot_scope, record.source_relative_path)
    ) {
      continue;
    }
    kept.push(eid);
  }
  return kept;
}

function rescopeCursor(cursor: SourceCursor, scope: SnapshotScope): SourceCursor {
  // A narrower scan is not a file deletion. Keep hashes only for overlapping paths.
  const sourceInventory = cursor.target ? cursor.baseline : cursor.inventory;
  const inventory: Record<string, string> = {};
  for (const [p, sha] of Object.entries(sourceInventory)) {
    if (snapshotScopeAllows(scope, p)) {
      setOwn(inventory, p, sha);
    }
  }
  const skipped: Record<string, string> = {};
  for (const [p, reason] of Object.entries(cursor.skipped)) {
    if (snapshotScopeAllows(scope, p)) {
      setOwn(skipped, p, reason);
    }
  }
  const fileStats: Record<string, IntOrBigInt[]> = {};
  for (const [p, pair] of Object.entries(cursor.file_stats)) {
    if (snapshotScopeAllows(scope, p)) {
      setOwn(fileStats, p, pair);
    }
  }
  return SourceCursorSchema.parse({
    fingerprint: cursor.fingerprint,
    collection_mode: "snapshot",
    snapshot_scope: scope,
    inventory,
    skipped,
    file_stats: fileStats,
  });
}

function pathKey(sourceId: string, relPath: string | null): string {
  return `${sourceId}\0${relPath === null ? "\u0001NULL" : relPath}`;
}

export interface CollectProjectsOptions {
  readonly providers?: Partial<Record<string, SourceProvider>> | null;
  readonly mode?: "commits" | "snapshot" | null;
  readonly includeDirs?: Readonly<Record<string, readonly string[]>> | null;
  readonly excludeDirs?: Readonly<Record<string, readonly string[]>> | null;
}

export async function collectProjects(
  config: ResolvedConfig,
  projectIds: readonly string[],
  options: CollectProjectsOptions = {},
): Promise<CollectionReport> {
  const lookup = new Map<string, ProjectRoute>(
    config.registry.projects.map((p) => [p.project_id, p]),
  );
  if (projectIds.some((pid) => !lookup.has(pid))) {
    throw new TracefolioError("unknown_project");
  }
  const mode = options.mode ?? null;
  const scopes = resolveSnapshotScopes(
    config,
    projectIds,
    options.includeDirs,
    options.excludeDirs,
  );
  if (Object.keys(scopes).length > 0 && mode === "commits") {
    throw new TracefolioError("snapshot_scope_requires_snapshot");
  }

  const store = StateStore.open(config);
  const reports: Array<Record<string, unknown>> = [];

  for (const projectId of projectIds) {
    const project = lookup.get(projectId)!;
    if (!project.enabled) {
      reports.push({
        project_id: projectId,
        status: "disabled",
        new_evidence: 0,
      });
      continue;
    }

    try {
      const release = store.acquireLock(projectId);
      try {
        const ledger = store.readState(projectId);
        const pendingBefore = ledger.pending_analysis.length;
        const before = meaningful(ledger);
        const generation = store.current(projectId, ledger);
        const invalidated = new Set<string>(ledger.invalidated_work_ids);
        const changedPathKeys = new Set<string>();
        const changedPathPairs: Array<[string, string | null]> = [];
        const addChangedPath = (sourceId: string, relPath: string | null): void => {
          const key = pathKey(sourceId, relPath);
          if (!changedPathKeys.has(key)) {
            changedPathKeys.add(key);
            changedPathPairs.push([sourceId, relPath]);
          }
        };
        const changedSources = new Set<string>();
        let count = 0;
        let revisitedCount = 0;
        const sourceReports: Array<Record<string, unknown>> = [];
        let allFastPath = project.sources.length > 0;
        const priorRoute = priorRouteFor(config, project, ledger);

        for (let idx = 0; idx < project.sources.length; idx++) {
          const source = project.sources[idx];
          const priorSource = priorRoute.sources[idx];
          const req = store.sourceRequest(projectId, source.source_id);
          const fingerprint = sourceFingerprint(config, project, source);
          const old = getOwn(ledger.sources, source.source_id);
          const defaultChanged = priorSource.collection_mode !== source.collection_mode;

          let previous: SourceCursor | null =
            old && (old.fingerprint === fingerprint || defaultChanged)
              ? old.cursor
              : null;

          const remembered: "commits" | "snapshot" | null = previous
            ? previous.collection_mode ||
              (Object.keys(previous.inventory).length > 0 ||
              Object.keys(previous.baseline).length > 0
                ? "snapshot"
                : null)
            : null;

          let effectiveMode: "commits" | "snapshot" =
            mode ||
            (defaultChanged
              ? source.collection_mode
              : remembered || source.collection_mode);

          if (source.kind === "local_directory") {
            effectiveMode = "snapshot";
          }
          req.source = { ...req.source, collection_mode: effectiveMode };

          if (
            previous &&
            remembered !== effectiveMode &&
            (previous.pending.length > 0 ||
              previous.target !== null ||
              Object.keys(previous.baseline).length > 0)
          ) {
            // Snapshot retries contain paths, history retries contain SHAs.
            // Only the completed HEAD is safe to carry across an interrupted run.
            previous = SourceCursorSchema.parse({
              head: previous.head,
              fingerprint: previous.fingerprint,
              snapshot_scope: previous.snapshot_scope,
              collection_mode: effectiveMode,
            });
          }

          if (old && previous === null) {
            changedSources.add(source.source_id);
          }
          if (previous) {
            req.snapshot_scope = previous.snapshot_scope;
          }
          const droppedInventory: Record<string, string> = {};
          if (effectiveMode === "snapshot") {
            const explicitScope = getOwn(scopes, source.source_id);
            if (explicitScope) {
              req.snapshot_scope = explicitScope;
            }
            if (
              previous &&
              !snapshotScopeEqual(previous.snapshot_scope, req.snapshot_scope) &&
              (Object.keys(previous.inventory).length > 0 ||
                !previous.head ||
                source.kind === "local_directory")
            ) {
              const priorInv = previous.target ? previous.baseline : previous.inventory;
              for (const [p, sha] of Object.entries(priorInv)) {
                if (
                  !snapshotScopeAllows(req.snapshot_scope, p) &&
                  !Object.hasOwn(previous.skipped, p)
                ) {
                  setOwn(droppedInventory, p, sha);
                }
              }
              previous = rescopeCursor(previous, req.snapshot_scope);
            }
          } else if (Object.hasOwn(scopes, source.source_id)) {
            throw new TracefolioError("snapshot_scope_requires_snapshot");
          }

          try {
            const provider =
              (options.providers && getOwn(options.providers, source.kind)) ||
              providerFor(source.kind);
            const result = await provider.collectSource(req, previous);
            if (
              effectiveMode === "snapshot" &&
              result.cursor.pending.length === 0 &&
              Object.keys(droppedInventory).length > 0 &&
              typeof provider.scanPaths === "function"
            ) {
              const currentAllPaths = new Set(
                await provider.scanPaths(req, { includeOutOfScope: true }),
              );
              const existingEvPaths = new Set(
                result.evidence
                  .map((rec) => rec.source_relative_path)
                  .filter((p): p is string => Boolean(p)),
              );
              for (const droppedPath of Object.keys(droppedInventory).sort(compareCodePoints)) {
                if (!currentAllPaths.has(droppedPath) && !existingEvPaths.has(droppedPath)) {
                  const delRev = result.cursor.head ?? `deleted-${droppedInventory[droppedPath]}`;
                  result.evidence.push(
                    makeEvidence(req, delRev, droppedPath, "File deleted from source snapshot.", {
                      origin: "snapshot",
                    }),
                  );
                  if (!result.invalidated_paths.includes(droppedPath)) {
                    result.invalidated_paths.push(droppedPath);
                  }
                }
              }
            }
            if (!result.fast_path) {
              allFastPath = false;
            }
            if (
              effectiveMode === "snapshot" &&
              old &&
              !snapshotScopeEqual(old.cursor.snapshot_scope, req.snapshot_scope)
            ) {
              ledger.pending_analysis = filterSnapshotPending(
                store,
                ledger.pending_analysis,
                req,
              );
            }
            result.cursor.snapshot_scope = req.snapshot_scope;
            result.cursor.fingerprint = fingerprint;
            result.cursor.collection_mode = effectiveMode;

            setOwn(
              ledger.sources,
              source.source_id,
              SourceStateSchema.parse({
                cursor: result.cursor,
                coverage: result.coverage,
                fingerprint,
                errors: [],
              }),
            );

            sourceReports.push({
              warnings: [...new Set(result.warnings)].sort(compareCodePoints),
              source_id: source.source_id,
              collection_mode: effectiveMode,
              head: result.cursor.head,
              fast_path: result.fast_path,
              pending_count: result.cursor.pending.length,
              skipped_count: Object.keys(result.cursor.skipped).length,
            });

            for (const invPath of result.invalidated_paths) {
              addChangedPath(source.source_id, invPath);
            }

            if (result.warnings.includes("history_reconciled")) {
              changedSources.add(source.source_id);
              if (!ledger.reconciliation_sources.includes(source.source_id)) {
                ledger.reconciliation_sources.push(source.source_id);
              }
            }

            for (const record of result.evidence) {
              store.putEvidence(record);
              const isNew = !ledger.evidence_ids.includes(record.evidence_id);
              const rel = record.source_relative_path;
              const revisited =
                changedSources.has(source.source_id) ||
                (record.origin === "snapshot" &&
                  old !== undefined &&
                  rel !== null &&
                  getOwn(old.cursor.inventory, rel) !==
                    getOwn(result.cursor.inventory, rel));
              if (isNew) {
                ledger.evidence_ids.push(record.evidence_id);
                count += 1;
              } else if (revisited) {
                revisitedCount += 1;
              }
              if (isNew || revisited) {
                if (!ledger.pending_analysis.includes(record.evidence_id)) {
                  ledger.pending_analysis.push(record.evidence_id);
                }
                addChangedPath(source.source_id, record.source_relative_path);
              }
            }
          } catch (error) {
            allFastPath = false;
            const code =
              error instanceof TracefolioError ? error.code : "source_failed";
            logger.warn("source_collect_failed", code);
            const failedCursor =
              previous ??
              SourceCursorSchema.parse({
                collection_mode: effectiveMode,
                snapshot_scope: req.snapshot_scope,
              });
            setOwn(
              ledger.sources,
              source.source_id,
              SourceStateSchema.parse({
                cursor: failedCursor,
                fingerprint,
                errors: [code],
                coverage: CoverageSchema.parse({
                  state: "unavailable",
                  sources: [
                    SourceCoverageSchema.parse({
                      source_id: source.source_id,
                      collection_state: "unavailable",
                      limitations: [code],
                    }),
                  ],
                }),
              }),
            );
            sourceReports.push({
              source_id: source.source_id,
              collection_mode: effectiveMode,
              head: previous ? previous.head : null,
              fast_path: false,
              error: code,
            });
          }
        }

        const activeSources = new Set(project.sources.map((s) => s.source_id));
        const nextSources: typeof ledger.sources = {};
        for (const [k, v] of Object.entries(ledger.sources)) {
          if (activeSources.has(k)) {
            setOwn(nextSources, k, v);
          } else {
            changedSources.add(k);
          }
        }
        ledger.sources = nextSources;
        ledger.reconciliation_sources = ledger.reconciliation_sources.filter((s) =>
          activeSources.has(s),
        );

        if (generation) {
          if (
            !validProjectFingerprints(config, priorRoute).has(ledger.route_fingerprint)
          ) {
            for (const w of generation.works) {
              invalidated.add(w.work_id);
            }
          }
          for (const work of generation.works) {
            const relevant = new Set<string>();
            for (const ref of workEvidenceRefs(work)) {
              const oldRecord = store.readEvidence(ref);
              const rk = pathKey(oldRecord.source_id, oldRecord.source_relative_path);
              relevant.add(rk);
              if (
                changedSources.has(oldRecord.source_id) ||
                changedPathKeys.has(rk)
              ) {
                invalidated.add(work.work_id);
              }
            }
            for (const [srcId, relPath] of changedPathPairs) {
              if (
                relPath !== null &&
                project.sources.some(
                  (src) =>
                    src.source_id === srcId &&
                    src.work_units.some(
                      (unit) =>
                        unit.work_id === work.work_id &&
                        pathAllowed(relPath, unit.include_paths, []),
                    ),
                )
              ) {
                relevant.add(pathKey(srcId, relPath));
                invalidated.add(work.work_id);
              }
            }
            if (invalidated.has(work.work_id)) {
              let refs = getOwn(ledger.review_evidence_by_work, work.work_id);
              if (!refs) {
                refs = [];
                setOwn(ledger.review_evidence_by_work, work.work_id, refs);
              }
              for (const eid of ledger.pending_analysis) {
                const rec = store.readEvidence(eid);
                if (
                  relevant.has(pathKey(rec.source_id, rec.source_relative_path)) &&
                  !refs.includes(eid)
                ) {
                  refs.push(eid);
                }
              }
            }
          }
        }

        ledger.invalidated_work_ids = [...invalidated].sort(compareCodePoints);
        ledger.route_fingerprint = projectFingerprint(config, project);

        if (meaningful(ledger) !== before) {
          ledger.collection_revision += 1;
          const manifest = CollectionManifestSchema.parse({
            collection_id: `collection-${projectId}-${ledger.collection_revision}`,
            project_id: projectId,
            collection_revision: ledger.collection_revision,
            evidence_ids: ledger.evidence_ids,
            coverage: computeLedgerCoverage(ledger),
          });
          store.atomicJson(
            store.safePath("collections", `${manifest.collection_id}.json`),
            manifest,
          );
          store.saveState(projectId, ledger);
        }

        const ledgerSourceValues = Object.values(ledger.sources);
        const collectionComplete = ledgerSourceValues.every(
          (s) => s.coverage.state === "complete",
        );
        const settled =
          ledgerSourceValues.length > 0 &&
          ledgerSourceValues.every((s) => sourceIsSettled(s));
        const changed = Boolean(count || revisitedCount || changedPathKeys.size);
        const needsAnalysis = Boolean(
          ledger.pending_analysis.length > 0 ||
            ledger.invalidated_work_ids.length > 0 ||
            ledger.reconciliation_sources.length > 0 ||
            generation === null,
        );
        const skippedCount = ledgerSourceValues.reduce(
          (acc, s) => acc + Object.keys(s.cursor.skipped).length,
          0,
        );
        const limitationSet = new Set<string>();
        for (const s of ledgerSourceValues) {
          for (const e of s.errors) {
            limitationSet.add(e);
          }
          for (const c of s.coverage.sources) {
            for (const lim of c.limitations) {
              limitationSet.add(lim);
            }
          }
        }

        reports.push({
          project_id: projectId,
          status: collectionComplete ? "complete" : "partial",
          settled,
          changed,
          fast_path_hit: allFastPath && !changed,
          needs_analysis: needsAnalysis,
          skipped_count: skippedCount,
          new_evidence: count,
          revisited_evidence: revisitedCount,
          pending_before: pendingBefore,
          pending_after: ledger.pending_analysis.length,
          invalidated_work_ids: ledger.invalidated_work_ids,
          reconciliation_source_ids: ledger.reconciliation_sources,
          sources: sourceReports,
          limitations: [...limitationSet].sort(compareCodePoints),
        });
      } finally {
        release();
      }
    } catch (error) {
      if (error instanceof TracefolioError) {
        logger.warn("project_collect_failed", error.code);
        reports.push({
          project_id: projectId,
          status: "error",
          code: error.code,
          new_evidence: 0,
        });
      } else {
        throw error;
      }
    }
  }

  const report = new CollectionReport(reports);
  logger.info(
    `collect_projects_completed:projects=${reports.length},partial=${report.partial}`,
  );
  return report;
}
