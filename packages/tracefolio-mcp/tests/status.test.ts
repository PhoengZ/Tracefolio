import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AnalysisLedgerSchema,
  ProjectRecordSchema,
  RouteRegistrySchema,
  SourceCursorSchema,
  SourceStateSchema,
  StateStore,
  TracefolioError,
  WorkRecordSchema,
  Workspace,
  computeLedgerCoverage,
  makeEvidence,
  projectFingerprint,
  sourceFingerprint,
  type AnalysisLedger,
  type ProjectRoute,
  type ResolvedConfig,
  type SourceProvider,
  type SourceRequest,
  type SourceCursor,
} from "../src/index.js";
import { inspectProject } from "../src/status.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function setupWorkspace(
  tmp: string,
  overrides: {
    enabled?: boolean;
    context?: string;
    sources?: Array<Record<string, unknown>>;
  } = {},
): { ws: Workspace; cfg: ResolvedConfig; store: StateStore; route: ProjectRoute; repoDir: string } {
  const home = path.join(tmp, "tf-home");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "one.py"), "checkpoint = 1\n", "utf8");

  const ws = Workspace.open(home);
  const sources = overrides.sources ?? [
    {
      source_id: "code",
      kind: "local_directory",
      collection_mode: "snapshot",
      root_path: repoDir,
      include_paths: ["**"],
      work_units: [
        {
          work_id: "work-a",
          context: "Primary work",
          include_paths: ["one.py"],
        },
      ],
    },
  ];

  ws.save(
    RouteRegistrySchema.parse({
      state_dir_env: null,
      owner: { author_emails: ["dev@example.com"] },
      projects: [
        {
          project_id: "demo",
          title: "Demo Project",
          context: overrides.context ?? "Demo context",
          enabled: overrides.enabled ?? true,
          sources,
        },
      ],
    }),
  );

  const cfg = ws.resolveConfig({ requireLocalDirs: false });
  const store = StateStore.open(cfg);
  const route = cfg.registry.projects[0];
  return { ws, cfg, store, route, repoDir };
}

function publishReadyProject(
  store: StateStore,
  cfg: ResolvedConfig,
  route: ProjectRoute,
  options: {
    analysisStatus?: "ready" | "partial" | "pending";
    claimStatus?: "observed" | "inferred" | "user_asserted" | "needs_review";
    ledgerOverrides?: Partial<AnalysisLedger>;
    sourceLimitations?: string[];
    sourceErrors?: string[];
    coverageState?: "complete" | "partial";
    skipped?: Record<string, string>;
    pendingCursor?: string[];
    authorshipHead?: string | null;
    workIds?: string[];
  } = {},
): { generationId: string; evidenceId: string } {
  const srcRoute = route.sources[0];
  const req = store.sourceRequest(route.project_id, srcRoute.source_id);
  const ev = makeEvidence(req, "rev-1", "one.py", "checkpoint = 1\n");
  store.putEvidence(ev);

  const covState = options.coverageState ?? "complete";
  const srcFp = sourceFingerprint(cfg, route, srcRoute);
  const projFp = projectFingerprint(cfg, route);

  const cursor = SourceCursorSchema.parse({
    collection_mode: srcRoute.collection_mode,
    snapshot_scope: { include_dirs: ["src"], exclude_dirs: ["dist"] },
    head: "head-abc123",
    inventory: { "one.py": "hash-1" },
    pending: options.pendingCursor ?? [],
    skipped: options.skipped ?? {},
    authorship_head: options.authorshipHead === undefined ? "head-abc123" : options.authorshipHead,
    observed_at: "2026-05-01T10:00:00Z",
  });

  const sourceState = SourceStateSchema.parse({
    cursor,
    coverage: {
      state: covState,
      sources: [
        {
          source_id: srcRoute.source_id,
          revision: "rev-1",
          collection_state: covState,
          limitations: options.sourceLimitations ?? [],
        },
      ],
    },
    fingerprint: srcFp,
    errors: options.sourceErrors ?? [],
  });

  const baseLedger = AnalysisLedgerSchema.parse({
    collection_revision: 1,
    route_fingerprint: projFp,
    sources: { [srcRoute.source_id]: sourceState },
    evidence_ids: [ev.evidence_id],
    pending_analysis: [],
    ...options.ledgerOverrides,
  });

  store.saveState(route.project_id, baseLedger);

  const workIds = options.workIds ?? ["work-a"];
  const works = workIds.map((workId) =>
    WorkRecordSchema.parse({
      project_id: route.project_id,
      work_id: workId,
      record_revision: 1,
      title: `Title ${workId}`,
      analysis_status: options.analysisStatus ?? "ready",
      review_status: "unreviewed",
      claims: [
        {
          claim_id: "c-1",
          statement: "Implemented checkpoint",
          status: options.claimStatus ?? "observed",
          evidence_refs: [ev.evidence_id],
        },
      ],
      provenance: {
        source_ids: [srcRoute.source_id],
        evidence_refs: [ev.evidence_id],
      },
    }),
  );

  const projectRec = ProjectRecordSchema.parse({
    project_id: route.project_id,
    record_revision: 1,
    title: route.title,
    summary: "Summary",
    source_ids: [srcRoute.source_id],
    work_ids: workIds,
    evidence_ids: [ev.evidence_id],
    coverage: computeLedgerCoverage(baseLedger),
  });

  const pub = store.publish(route.project_id, null, projectRec, works, baseLedger);
  return { generationId: pub.generation_id, evidenceId: ev.evidence_id };
}

function makeMockProvider(
  checkUpdatesImpl: (req: SourceRequest, cursor: SourceCursor) => Promise<Record<string, unknown>> | Record<string, unknown>,
): SourceProvider {
  return {
    checkUpdates: checkUpdatesImpl,
    scanPaths: () => [],
    collectSource: () => {
      throw new Error("not implemented");
    },
    readContext: () => {
      throw new Error("not implemented");
    },
  };
}

test("disabled project returns disabled status without reading state or invoking providers", async () => {
  const tmp = makeTempDir("tf-status-disabled-");
  try {
    const { store, route } = setupWorkspace(tmp, { enabled: false });
    let called = false;
    const provider = makeMockProvider(() => {
      called = true;
      return { status: "changed" };
    });

    const result = await inspectProject(store, route, {
      checkUpdates: true,
      providers: { local_directory: provider },
    });

    assert.equal(called, false);
    assert.deepEqual(result, {
      project_id: "demo",
      generation_id: null,
      coverage_state: null,
      pending_evidence_count: 0,
      invalidated_work_ids: [],
      reconciliation_source_ids: [],
      missing_work_ids: [],
      limitations: [],
      sources: [],
      analysis_action: "disabled",
      reasons: [],
    });
    assert.equal("has_updates" in result, false);
    assert.equal("resume_required" in result, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uncollected project returns missing with no_generation and empty source cursor summary", async () => {
  const tmp = makeTempDir("tf-status-missing-");
  try {
    const { store, route } = setupWorkspace(tmp);
    const result = await inspectProject(store, route);

    assert.equal(result.project_id, "demo");
    assert.equal(result.generation_id, null);
    assert.equal(result.coverage_state, "partial");
    assert.equal(result.analysis_action, "missing");
    assert.deepEqual(result.reasons, ["no_generation", "configured_work_missing"]);
    assert.deepEqual(result.missing_work_ids, ["work-a"]);
    assert.deepEqual(result.sources, [
      {
        source_id: "code",
        kind: "local_directory",
        include_paths: ["**"],
        exclude_paths: [],
        snapshot_scope: {},
        collection_mode: "snapshot",
        head: null,
        inventory_count: 0,
        pending_count: 0,
        skipped_count: 0,
        authorship_cached: false,
        settled: false,
        last_observed_at: null,
      },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("settled ready project returns reuse with full source summary and performs zero writes", async () => {
  const tmp = makeTempDir("tf-status-reuse-");
  try {
    const { cfg, store, route } = setupWorkspace(tmp);
    const { generationId } = publishReadyProject(store, cfg, route);

    const snapshotFiles = (dir: string): Map<string, Buffer> => {
      const out = new Map<string, Buffer>();
      const walk = (d: string): void => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else out.set(path.relative(dir, full), fs.readFileSync(full));
        }
      };
      walk(dir);
      return out;
    };

    const before = snapshotFiles(store.root);
    const result = await inspectProject(store, route);
    const after = snapshotFiles(store.root);

    assert.deepEqual(after, before);
    assert.equal(result.analysis_action, "reuse");
    assert.deepEqual(result.reasons, []);
    assert.equal(result.generation_id, generationId);
    assert.equal(result.coverage_state, "complete");
    assert.equal(result.pending_evidence_count, 0);
    assert.deepEqual(result.sources, [
      {
        source_id: "code",
        kind: "local_directory",
        include_paths: ["**"],
        exclude_paths: [],
        snapshot_scope: { include_dirs: ["src"], exclude_dirs: ["dist"] },
        collection_mode: "snapshot",
        head: "head-abc123",
        inventory_count: 1,
        pending_count: 0,
        skipped_count: 0,
        authorship_cached: true,
        settled: true,
        last_observed_at: "2026-05-01T10:00:00Z",
      },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("permanent content skips stay settled and allow reuse, while transient limitations block with source_incomplete", async () => {
  const tmp = makeTempDir("tf-status-settled-");
  try {
    const { cfg, store, route } = setupWorkspace(tmp);
    publishReadyProject(store, cfg, route, {
      coverageState: "partial",
      sourceLimitations: ["binary_not_supported", "pdf_encrypted"],
      skipped: { "blob.bin": "binary_not_supported" },
    });

    const settledResult = await inspectProject(store, route);
    assert.equal(settledResult.analysis_action, "reuse");
    assert.deepEqual(settledResult.reasons, []);
    assert.equal(settledResult.sources[0].settled, true);
    assert.equal(settledResult.sources[0].skipped_count, 1);
    assert.deepEqual(settledResult.limitations, ["binary_not_supported", "pdf_encrypted"]);

    // Now inject a transient limitation (rate limit) -> unsettled -> blocked/source_incomplete
    const ledger = store.readState("demo");
    ledger.sources.code.coverage.sources[0].limitations = ["github_rate_limited"];
    store.saveState("demo", ledger);

    const blockedResult = await inspectProject(store, route);
    assert.equal(blockedResult.analysis_action, "blocked");
    assert.deepEqual(blockedResult.reasons, ["source_incomplete"]);
    assert.equal(blockedResult.sources[0].settled, false);
    assert.deepEqual(blockedResult.limitations, ["github_rate_limited"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("analysis_action priority ordering covers route drift, pending_evidence, review_required, source_incomplete, missing work, and explicit_review_required", async () => {
  const tmp = makeTempDir("tf-status-priority-");
  try {
    const { cfg, store, route } = setupWorkspace(tmp);
    const { evidenceId } = publishReadyProject(store, cfg, route);

    // 1. pending_evidence -> analyze
    let ledger = store.readState("demo");
    ledger.pending_analysis = [evidenceId];
    store.saveState("demo", ledger);
    let res = await inspectProject(store, route);
    assert.equal(res.analysis_action, "analyze");
    assert.deepEqual(res.reasons, ["pending_evidence"]);
    assert.equal(res.pending_evidence_count, 1);

    // 2. route drift + pending_evidence -> blocked/collection_required takes precedence
    const driftedRoute: ProjectRoute = { ...route, context: "Changed scope." };
    res = await inspectProject(store, driftedRoute);
    assert.equal(res.analysis_action, "blocked");
    assert.deepEqual(res.reasons, ["collection_required", "pending_evidence"]);

    // 3. invalidated_work_ids with settled source -> analyze/review_required
    ledger = store.readState("demo");
    ledger.pending_analysis = [];
    ledger.invalidated_work_ids = ["work-a"];
    store.saveState("demo", ledger);
    res = await inspectProject(store, route);
    assert.equal(res.analysis_action, "analyze");
    assert.deepEqual(res.reasons, ["review_required"]);
    assert.deepEqual(res.invalidated_work_ids, ["work-a"]);

    // 4. invalidated_work_ids with unsettled affected source -> blocked/source_incomplete
    ledger.sources.code.errors = ["transient_read_error"];
    store.saveState("demo", ledger);
    res = await inspectProject(store, route);
    assert.equal(res.analysis_action, "blocked");
    assert.deepEqual(res.reasons, ["source_incomplete"]);
    assert.deepEqual(res.limitations, ["transient_read_error"]);

    // 5. reconciliation_sources with settled source -> analyze/review_required
    ledger.sources.code.errors = [];
    ledger.invalidated_work_ids = [];
    ledger.reconciliation_sources = ["code"];
    store.saveState("demo", ledger);
    res = await inspectProject(store, route);
    assert.equal(res.analysis_action, "analyze");
    assert.deepEqual(res.reasons, ["review_required"]);
    assert.deepEqual(res.reconciliation_source_ids, ["code"]);

    // 6. configured_work_missing -> missing/configured_work_missing
    ledger.reconciliation_sources = [];
    store.saveState("demo", ledger);
    const routeWithMissingWork: ProjectRoute = {
      ...route,
      sources: [
        {
          ...route.sources[0],
          work_units: [
            { work_id: "work-z", context: "Missing Z", include_paths: ["z.py"] },
            { work_id: "work-a", context: "Primary work", include_paths: ["one.py"] },
            { work_id: "work-b", context: "Missing B", include_paths: ["b.py"] },
          ],
        },
      ],
    };
    res = await inspectProject(store, routeWithMissingWork);
    // route_fingerprint will also differ because work_units changed, so verify missing_work_ids and reason ordering
    assert.deepEqual(res.missing_work_ids, ["work-b", "work-z"]);
    assert.deepEqual(res.reasons, ["collection_required", "configured_work_missing"]);

    // If ledger route_fingerprint matches routeWithMissingWork, analysis_action is missing
    ledger.route_fingerprint = projectFingerprint(cfg, routeWithMissingWork);
    store.saveState("demo", ledger);
    res = await inspectProject(store, routeWithMissingWork);
    assert.equal(res.analysis_action, "missing");
    assert.deepEqual(res.reasons, ["configured_work_missing"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("explicit_review_required triggers on non-ready work analysis_status or needs_review claim", async () => {
  const tmp1 = makeTempDir("tf-status-review-work-");
  const tmp2 = makeTempDir("tf-status-review-claim-");
  try {
    const ctx1 = setupWorkspace(tmp1);
    publishReadyProject(ctx1.store, ctx1.cfg, ctx1.route, { analysisStatus: "partial" });
    const res1 = await inspectProject(ctx1.store, ctx1.route);
    assert.equal(res1.analysis_action, "blocked");
    assert.deepEqual(res1.reasons, ["explicit_review_required"]);

    const ctx2 = setupWorkspace(tmp2);
    publishReadyProject(ctx2.store, ctx2.cfg, ctx2.route, {
      analysisStatus: "ready",
      claimStatus: "needs_review",
    });
    const res2 = await inspectProject(ctx2.store, ctx2.route);
    assert.equal(res2.analysis_action, "blocked");
    assert.deepEqual(res2.reasons, ["explicit_review_required"]);
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("checkUpdates handles unchanged, changed, configuration_changed, unknown, tri-state has_updates, and resume_required", async () => {
  const tmp = makeTempDir("tf-status-updates-");
  try {
    const repo2 = path.join(tmp, "repo2");
    fs.mkdirSync(repo2, { recursive: true });
    const { cfg, store, route } = setupWorkspace(tmp, {
      sources: [
        {
          source_id: "code",
          kind: "local_directory",
          collection_mode: "snapshot",
          root_path: path.join(tmp, "repo"),
          include_paths: ["**"],
        },
        {
          source_id: "docs",
          kind: "github",
          collection_mode: "commits",
          repository: "octocat/docs",
          include_paths: ["**"],
        },
      ],
    });
    publishReadyProject(store, cfg, route, { workIds: ["work-a"] });

    // Also populate docs source state so both sources are settled and fingerprinted
    const ledger = store.readState("demo");
    ledger.sources.docs = SourceStateSchema.parse({
      cursor: {
        collection_mode: "snapshot",
        snapshot_scope: { include_dirs: ["docs"], exclude_dirs: [] },
        head: "sha-docs",
        observed_at: "2026-05-01T11:00:00Z",
      },
      coverage: {
        state: "complete",
        sources: [{ source_id: "docs", revision: "sha-docs", collection_state: "complete" }],
      },
      fingerprint: sourceFingerprint(cfg, route, route.sources[1]),
    });
    store.saveState("demo", ledger);

    // 1. Both unchanged -> has_updates: false, resume_required: false; verify req receives cursor overrides
    let capturedDocsReq: SourceRequest | null = null;
    const unchangedRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "unchanged" })),
        github: makeMockProvider(async (req) => {
          capturedDocsReq = req;
          return { status: "unchanged", remote_head: "sha-docs" };
        }),
      },
    });
    assert.equal(unchangedRes.has_updates, false);
    assert.equal(unchangedRes.resume_required, false);
    assert.deepEqual(unchangedRes.sources[0].update, { status: "unchanged" });
    assert.deepEqual(unchangedRes.sources[1].update, {
      status: "unchanged",
      remote_head: "sha-docs",
    });
    assert.ok(capturedDocsReq);
    assert.equal((capturedDocsReq as SourceRequest).source.collection_mode, "snapshot");
    assert.deepEqual((capturedDocsReq as SourceRequest).snapshot_scope, {
      include_dirs: ["docs"],
      exclude_dirs: [],
    });
    // Original route object was not mutated
    assert.equal(route.sources[1].collection_mode, "commits");

    // 2. Changed + unknown -> has_updates: true (changed wins over unknown)
    const changedAndUnknown = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "changed", added: 1 })),
        github: makeMockProvider(() => {
          throw new TracefolioError("github_rate_limited");
        }),
      },
    });
    assert.equal(changedAndUnknown.has_updates, true);
    assert.deepEqual(changedAndUnknown.sources[1].update, {
      status: "unknown",
      error: "github_rate_limited",
    });

    // 3. Unchanged + generic provider failure -> unknown/source_failed and has_updates: null
    const unknownRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "unchanged" })),
        github: makeMockProvider(async () => {
          throw new Error("socket hang up");
        }),
      },
    });
    assert.equal(unknownRes.has_updates, null);
    assert.deepEqual(unknownRes.sources[1].update, {
      status: "unknown",
      error: "source_failed",
    });

    // 4. Missing provider in providers map -> unknown/source_failed and has_updates: null
    const noProviderRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: { local_directory: makeMockProvider(() => ({ status: "unchanged" })) },
    });
    assert.equal(noProviderRes.has_updates, null);
    assert.deepEqual(noProviderRes.sources[1].update, {
      status: "unknown",
      error: "source_failed",
    });

    // 5. configuration_changed short-circuits provider and sets has_updates: true
    const staleLedger = store.readState("demo");
    staleLedger.sources.docs.fingerprint = "stale-fingerprint";
    store.saveState("demo", staleLedger);

    let githubCalled = false;
    const configChangedRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "unchanged" })),
        github: makeMockProvider(() => {
          githubCalled = true;
          return { status: "unchanged" };
        }),
      },
    });
    assert.equal(githubCalled, false);
    assert.equal(configChangedRes.has_updates, true);
    assert.deepEqual(configChangedRes.sources[1].update, { status: "configuration_changed" });

    // 6. Unsettled source sets resume_required: true on both update and project result
    const unsettledLedger = store.readState("demo");
    unsettledLedger.sources.docs.fingerprint = sourceFingerprint(cfg, route, route.sources[1]);
    unsettledLedger.sources.code.cursor.pending = ["two.py"];
    unsettledLedger.sources.code.coverage.state = "partial";
    unsettledLedger.sources.code.coverage.sources[0].collection_state = "partial";
    store.saveState("demo", unsettledLedger);

    const resumeRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "unchanged" })),
        github: makeMockProvider(() => ({ status: "unchanged" })),
      },
    });
    assert.equal(resumeRes.has_updates, false);
    assert.equal(resumeRes.resume_required, true);
    assert.equal(resumeRes.sources[0].update?.resume_required, true);
    assert.equal(resumeRes.sources[1].update?.resume_required, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("corrupt state files and unexpected exceptions are caught safely as blocked without leaking details", async () => {
  const tmp = makeTempDir("tf-status-corrupt-");
  try {
    const { store, route } = setupWorkspace(tmp);

    // Corrupt CURRENT file with invalid JSON -> TracefolioError("state_read_failed")
    const projectDir = path.join(store.root, "projects", "demo");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "CURRENT"), "{not-valid-json", "utf8");

    const corruptJsonRes = await inspectProject(store, route);
    assert.equal(corruptJsonRes.analysis_action, "blocked");
    assert.deepEqual(corruptJsonRes.reasons, ["state_read_failed"]);

    // Corrupt state.json schema -> TracefolioError("state_integrity")
    const revDir = path.join(projectDir, "revisions", "rev-bad");
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "CURRENT"), '{"revision_id":"rev-bad"}', "utf8");
    fs.writeFileSync(path.join(revDir, "state.json"), '{"unexpected_extra_key":true}', "utf8");

    const corruptSchemaRes = await inspectProject(store, route);
    assert.equal(corruptSchemaRes.analysis_action, "blocked");
    assert.deepEqual(corruptSchemaRes.reasons, ["state_integrity"]);

    // Unexpected non-TracefolioError exception -> blocked with ["state_integrity"]
    const throwingStore = Object.create(store) as StateStore;
    throwingStore.readState = () => {
      throw new Error("internal secret path /home/alice/boom");
    };
    const unexpectedRes = await inspectProject(throwingStore, route);
    assert.equal(unexpectedRes.analysis_action, "blocked");
    assert.deepEqual(unexpectedRes.reasons, ["state_integrity"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("edge cases: if/elif incomplete semantics, missing affected source, and initial checkUpdates", async () => {
  const tmp = makeTempDir("tf-status-edge-");
  try {
    const { cfg, store, route } = setupWorkspace(tmp, {
      sources: [
        {
          source_id: "code",
          kind: "local_directory",
          collection_mode: "snapshot",
          root_path: path.join(tmp, "repo"),
          include_paths: ["**"],
          work_units: [{ work_id: "work-a", context: "Primary", include_paths: ["one.py"] }],
        },
        {
          source_id: "extra",
          kind: "github",
          collection_mode: "commits",
          repository: "octocat/extra",
          include_paths: ["**"],
        },
      ],
    });

    // 1. Initial checkUpdates before any collection -> resume_required: false, has_updates: true
    const initialRes = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({ status: "initial" })),
        github: makeMockProvider(() => ({ status: "initial" })),
      },
    });
    assert.equal(initialRes.has_updates, true);
    assert.equal(initialRes.resume_required, false);
    assert.equal(initialRes.sources[0].update?.resume_required, undefined);

    // 2. Publish with settled `code` source and unsettled unrelated `extra` source + invalidated `work-a`
    publishReadyProject(store, cfg, route);
    const ledger = store.readState("demo");
    ledger.invalidated_work_ids = ["work-a"];
    ledger.sources.extra = SourceStateSchema.parse({
      cursor: { pending: ["README.md"] },
      coverage: {
        state: "partial",
        sources: [{ source_id: "extra", collection_state: "partial" }],
      },
      fingerprint: sourceFingerprint(cfg, route, route.sources[1]),
    });
    store.saveState("demo", ledger);

    // Because `work-a` provenance only references settled `code`, Python's `if/elif` emits analyze/review_required
    const resUnrelated = await inspectProject(store, route);
    assert.equal(resUnrelated.analysis_action, "analyze");
    assert.deepEqual(resUnrelated.reasons, ["review_required"]);

    // 3. Reconciliation source missing from ledger.sources -> blocked/source_incomplete
    ledger.invalidated_work_ids = [];
    ledger.reconciliation_sources = ["ghost-source"];
    store.saveState("demo", ledger);
    const resGhost = await inspectProject(store, route);
    assert.equal(resGhost.analysis_action, "blocked");
    assert.deepEqual(resGhost.reasons, ["source_incomplete"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inspectProject marks has_updates=true on scope_drift even when status is unchanged and exposes include/exclude paths", async () => {
  const tmp = makeTempDir("tf-status-drift-");
  try {
    const { cfg, store, route } = setupWorkspace(tmp, {
      sources: [
        {
          source_id: "code",
          kind: "local_directory",
          collection_mode: "snapshot",
          root_path: path.join(tmp, "repo"),
          include_paths: ["src/py/**"],
          exclude_paths: ["dist/**"],
        },
      ],
    });
    publishReadyProject(store, cfg, route);

    const status = await inspectProject(store, route, {
      checkUpdates: true,
      providers: {
        local_directory: makeMockProvider(() => ({
          status: "unchanged",
          scope_drift: true,
          out_of_scope_dirs: ["packages"],
          out_of_scope_path_count: 3,
        })),
      },
    });
    assert.equal(status.has_updates, true);
    assert.deepEqual(status.sources[0].include_paths, ["src/py/**"]);
    assert.deepEqual(status.sources[0].exclude_paths, ["dist/**"]);
    assert.equal(status.sources[0].update?.scope_drift, true);
    assert.deepEqual(status.sources[0].update?.out_of_scope_dirs, ["packages"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
