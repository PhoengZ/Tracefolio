import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AnalysisLedgerSchema,
  PortfolioSnapshotSchema,
  ProjectRecordSchema,
  RouteRegistrySchema,
  StateStore,
  TracefolioError,
  WorkRecordSchema,
  Workspace,
  canonicalJson,
  computeLedgerCoverage,
  makeEvidence,
  projectFingerprint,
  sourceFingerprint,
  type AnalysisLedger,
  type ResolvedConfig,
} from "../src/index.js";
import {
  briefPortfolio,
  exportPortfolio,
  projectActivityWindow,
  summarizePortfolio,
} from "../src/portfolio.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function setupWorkspace(
  tmp: string,
  projects: Array<Record<string, unknown>>,
): { ws: Workspace; cfg: ResolvedConfig; store: StateStore } {
  const home = path.join(tmp, "tf-home");
  const ws = Workspace.open(home);
  const registry = RouteRegistrySchema.parse({
    state_dir_env: null,
    projects,
  });
  ws.save(registry);
  const cfg = ws.resolveConfig();
  const store = StateStore.open(cfg);
  return { ws, cfg, store };
}

function publishProject(
  store: StateStore,
  cfg: ResolvedConfig,
  projectId: string,
  options: {
    includeDefaultMode?: boolean;
    reviewStatus?: "unreviewed" | "user_reviewed";
    analysisStatus?: "ready" | "partial" | "pending";
    workId?: string;
    invalidatedWorkIds?: string[];
    pendingAnalysis?: string[];
    sourceErrors?: string[];
    firstActivityAt?: string | null;
    lastActivityAt?: string | null;
    activitySource?: "git_commit_dates" | "github_repo_and_head_dates" | "filesystem_mtime" | null;
    limitations?: string[];
    withMetrics?: boolean;
    metricPeriodStart?: string | null;
    metricPeriodEnd?: string | null;
  } = {},
) {
  const route = cfg.registry.projects.find((p) => p.project_id === projectId);
  assert.ok(route, `Project route ${projectId} not found`);
  const source = route.sources[0];
  const req = store.sourceRequest(projectId, source.source_id);
  const ev = makeEvidence(req, "rev-1", "docs/benchmark.md", "p99 latency 12.5 ms");
  store.putEvidence(ev);

  const includeDefaultMode = options.includeDefaultMode ?? true;
  const workId = options.workId ?? "core-work";
  const sf = sourceFingerprint(cfg, route, source, { includeDefaultMode });
  const pf = projectFingerprint(cfg, route, { includeDefaultMode });

  const ledger: AnalysisLedger = AnalysisLedgerSchema.parse({
    collection_revision: 1,
    route_fingerprint: pf,
    sources: {
      [source.source_id]: {
        cursor: {
          first_activity_at: options.firstActivityAt ?? null,
          last_activity_at: options.lastActivityAt ?? null,
          activity_source: options.activitySource ?? null,
        },
        coverage: {
          state: "complete",
          sources: [
            {
              source_id: source.source_id,
              revision: "rev-1",
              collection_state: "complete",
              analysis_state: "complete",
              limitations: options.limitations ?? [],
            },
          ],
        },
        fingerprint: sf,
        errors: options.sourceErrors ?? [],
      },
    },
    evidence_ids: [ev.evidence_id],
    pending_analysis: options.pendingAnalysis ?? [],
    invalidated_work_ids: options.invalidatedWorkIds ?? [],
  });

  store.saveState(projectId, ledger);

  const claims: Array<Record<string, unknown>> = [
    {
      claim_id: "c-impl",
      statement: "Implemented core pipeline",
      status: "observed",
      evidence_refs: [ev.evidence_id],
    },
  ];
  if (options.withMetrics) {
    claims.push({
      claim_id: "c-latency",
      statement: "Measured p99 latency of 12.5 ms",
      status: "observed",
      evidence_refs: [ev.evidence_id],
      metric: {
        value: "12.5",
        unit: "ms",
        scope: "synthetic benchmark",
        period_start: options.metricPeriodStart ?? null,
        period_end: options.metricPeriodEnd ?? null,
        evidence_refs: [ev.evidence_id],
      },
    });
  }

  const work = WorkRecordSchema.parse({
    project_id: projectId,
    work_id: workId,
    record_revision: 1,
    title: "Core Pipeline",
    problem: "Needed low-latency processing",
    actions: ["Built streaming parser", "Benchmarked hot path"],
    skills: [
      { name: "TypeScript", evidence_refs: [ev.evidence_id] },
      { name: "Node.js", evidence_refs: [ev.evidence_id] },
    ],
    claims,
    contribution: "self_authored",
    implementation_status: "implemented",
    analysis_status: options.analysisStatus ?? "ready",
    review_status: options.reviewStatus ?? "user_reviewed",
    unknowns: [],
    provenance: {
      source_ids: [source.source_id],
      evidence_refs: [ev.evidence_id],
      collection_ids: ["col-1"],
      packet_ids: ["packet-1"],
    },
  });

  const projectRec = ProjectRecordSchema.parse({
    project_id: projectId,
    record_revision: 1,
    title: route.title,
    summary: "Project summary text",
    review_status: options.reviewStatus ?? "user_reviewed",
    source_ids: [source.source_id],
    work_ids: [workId],
    evidence_ids: [ev.evidence_id],
    coverage: computeLedgerCoverage(ledger),
  });

  const freshLedger = store.readState(projectId);
  return store.publish(projectId, null, projectRec, [work], freshLedger);
}

test("summarizePortfolio handles pending, disabled, and broken projects with safe errors", () => {
  const tmp = makeTempDir("tf-port-states-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "pending-proj",
        title: "Pending Project",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/pending" }],
      },
      {
        project_id: "disabled-proj",
        title: "Disabled Project",
        context: "Context",
        enabled: false,
        sources: [{ source_id: "main", kind: "github", repository: "octocat/disabled" }],
      },
      {
        project_id: "broken-proj",
        title: "Broken Project",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/broken" }],
      },
    ]);

    store.atomicJson(store.safePath("projects", "broken-proj", "CURRENT"), {
      revision_id: "missing-rev",
    });

    const snapshot = summarizePortfolio(store, cfg.registry);
    PortfolioSnapshotSchema.parse(snapshot);
    assert.equal(snapshot.configured_project_count, 3);
    assert.equal(snapshot.entries.length, 3);
    assert.deepEqual(
      snapshot.entries.map((e) => e.status),
      ["pending", "disabled", "error"],
    );

    const disabledEntry = snapshot.entries[1];
    assert.equal(disabledEntry.coverage, null);
    assert.equal(disabledEntry.project, null);
    assert.equal(disabledEntry.generation_id, null);
    assert.deepEqual(disabledEntry.works, []);
    assert.deepEqual(disabledEntry.errors, []);

    const brokenEntry = snapshot.entries[2];
    assert.deepEqual(brokenEntry.errors, [{ code: "state_read_failed" }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio isolates unexpected non-TracefolioError as state_integrity without leaking internals", () => {
  const tmp = makeTempDir("tf-port-unexpected-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "missing-locator-proj",
        title: "Missing Locator",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/missing" }],
      },
    ]);

    // Remove locator to force an unexpected plain Error inside validProjectFingerprints
    const brokenCfg: ResolvedConfig = {
      ...cfg,
      locators: new Map(),
    };
    const brokenStore = new StateStore(brokenCfg);

    const snapshot = summarizePortfolio(brokenStore, brokenCfg.registry);
    assert.equal(snapshot.entries.length, 1);
    assert.equal(snapshot.entries[0].status, "error");
    assert.deepEqual(snapshot.entries[0].errors, [{ code: "state_integrity" }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio reads CURRENT once per project and reuses ledger for current()", () => {
  const tmp = makeTempDir("tf-port-single-read-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Demo context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/demo" }],
      },
    ]);
    publishProject(store, cfg, "demo");

    let readStateCalls = 0;
    let currentReceivedLedger = false;
    const origReadState = store.readState.bind(store);
    const origCurrent = store.current.bind(store);

    let lastLedger: AnalysisLedger | undefined;
    store.readState = (projectId: string) => {
      readStateCalls += 1;
      lastLedger = origReadState(projectId);
      return lastLedger;
    };
    store.current = (projectId: string, ledger?: AnalysisLedger | null) => {
      currentReceivedLedger = ledger !== undefined && ledger === lastLedger;
      return origCurrent(projectId, ledger);
    };

    const snapshot = summarizePortfolio(store, cfg.registry);
    assert.equal(snapshot.entries[0].status, "ready");
    assert.equal(readStateCalls, 1);
    assert.equal(currentReceivedLedger, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio preserves verified user_reviewed works for both valid project fingerprints", () => {
  const tmp = makeTempDir("tf-port-verified-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "proj-default",
        title: "Default Mode FP",
        context: "Context A",
        sources: [
          {
            source_id: "main",
            kind: "github",
            collection_mode: "commits",
            repository: "octocat/a",
          },
        ],
      },
      {
        project_id: "proj-legacy-fp",
        title: "Legacy Mode FP",
        context: "Context B",
        sources: [
          {
            source_id: "main",
            kind: "github",
            collection_mode: "commits",
            repository: "octocat/b",
          },
        ],
      },
    ]);

    publishProject(store, cfg, "proj-default", {
      includeDefaultMode: true,
      reviewStatus: "user_reviewed",
    });
    publishProject(store, cfg, "proj-legacy-fp", {
      includeDefaultMode: false,
      reviewStatus: "user_reviewed",
    });

    const snapshot = summarizePortfolio(store, cfg.registry);
    for (const entry of snapshot.entries) {
      assert.equal(entry.status, "ready");
      assert.deepEqual(entry.errors, []);
      assert.equal(entry.coverage?.state, "complete");
      assert.equal(entry.works[0].review_status, "user_reviewed");
      assert.equal(entry.works[0].analysis_status, "ready");
      assert.equal(entry.works[0].claims[0].status, "observed");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio downgrades works on route_changed without mutating stored generation", () => {
  const tmp = makeTempDir("tf-port-route-changed-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Original context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/demo" }],
      },
    ]);

    publishProject(store, cfg, "demo", { reviewStatus: "user_reviewed" });
    const storedBefore = canonicalJson(store.current("demo")!.works[0]);

    // Mutate route context so validProjectFingerprints no longer matches ledger.route_fingerprint
    cfg.registry.projects[0].context = "Changed context";

    const snapshot = summarizePortfolio(store, cfg.registry);
    const entry = snapshot.entries[0];
    assert.equal(entry.status, "partial");
    assert.ok(entry.project !== null);
    assert.equal(entry.coverage?.state, "partial");
    assert.equal(entry.project?.coverage.state, "partial");
    assert.ok(entry.errors.some((e) => e.code === "route_changed"));
    assert.equal(entry.works[0].analysis_status, "partial");
    assert.equal(entry.works[0].review_status, "unreviewed");
    assert.equal(entry.works[0].claims[0].status, "needs_review");

    // Stored generation on disk remains strictly immutable
    assert.equal(canonicalJson(store.current("demo")!.works[0]), storedBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio exposes missing configured work_units as pending and marks partial", () => {
  const tmp = makeTempDir("tf-port-work-units-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Context",
        sources: [
          {
            source_id: "main",
            kind: "github",
            repository: "octocat/demo",
            work_units: [
              {
                work_id: "unread-work",
                context: "Investigate retry behavior.",
                include_paths: ["retry.py"],
              },
            ],
          },
        ],
      },
    ]);

    const pendingSnap = summarizePortfolio(store, cfg.registry);
    const pendingEntry = pendingSnap.entries[0];
    assert.equal(pendingEntry.status, "pending");
    assert.equal(pendingEntry.works.length, 1);
    assert.equal(pendingEntry.works[0].work_id, "unread-work");
    assert.equal(pendingEntry.works[0].title, "unread-work");
    assert.equal(pendingEntry.works[0].analysis_status, "pending");
    assert.equal(pendingEntry.works[0].contribution, "unverified");
    assert.deepEqual(pendingEntry.works[0].unknowns, [
      "This configured work item has not been analyzed.",
    ]);
    assert.deepEqual(pendingEntry.works[0].claims, []);

    // Even if another work is published, missing configured work_unit keeps project partial
    publishProject(store, cfg, "demo", { workId: "other-work" });
    const partialSnap = summarizePortfolio(store, cfg.registry);
    assert.equal(partialSnap.entries[0].status, "partial");
    assert.deepEqual(
      partialSnap.entries[0].works.map((w) => w.work_id),
      ["other-work", "unread-work"],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio returns error status when no generation exists but ledger.sources has errors", () => {
  const tmp = makeTempDir("tf-port-src-error-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/demo" }],
      },
    ]);
    const route = cfg.registry.projects[0];
    const pf = projectFingerprint(cfg, route);
    store.saveState(
      "demo",
      AnalysisLedgerSchema.parse({
        collection_revision: 1,
        route_fingerprint: pf,
        sources: {
          main: {
            cursor: {},
            coverage: { state: "partial", sources: [{ source_id: "main" }] },
            fingerprint: "fp",
            errors: ["rate_limited"],
          },
        },
      }),
    );

    const snap = summarizePortfolio(store, cfg.registry);
    assert.equal(snap.entries[0].status, "error");
    assert.deepEqual(snap.entries[0].errors, [{ code: "rate_limited" }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("projectActivityWindow computes min/max bounds and sorted unique sources", () => {
  const empty = AnalysisLedgerSchema.parse({});
  assert.equal(projectActivityWindow(empty), null);

  const ledger = AnalysisLedgerSchema.parse({
    sources: {
      git: {
        cursor: {
          first_activity_at: "2025-02-01T00:00:00Z",
          last_activity_at: "2025-11-15T12:00:00Z",
          activity_source: "git_commit_dates",
        },
        coverage: { state: "complete", sources: [] },
        fingerprint: "fp1",
      },
      fs: {
        cursor: {
          first_activity_at: "2024-12-01T08:30:00Z",
          last_activity_at: "2025-12-20T18:45:00Z",
          activity_source: "filesystem_mtime",
        },
        coverage: { state: "complete", sources: [] },
        fingerprint: "fp2",
      },
      gh: {
        cursor: {
          first_activity_at: null,
          last_activity_at: "2026-01-05T00:00:00Z",
          activity_source: "filesystem_mtime",
        },
        coverage: { state: "complete", sources: [] },
        fingerprint: "fp3",
      },
    },
  });

  const win = projectActivityWindow(ledger);
  assert.deepEqual(win, {
    first_activity_at: "2024-12-01T08:30:00Z",
    last_activity_at: "2026-01-05T00:00:00Z",
    sources: ["filesystem_mtime", "git_commit_dates"],
  });

  // Partial bounds: only first_activity_at present
  const firstOnly = AnalysisLedgerSchema.parse({
    sources: {
      s1: {
        cursor: {
          first_activity_at: "2025-05-01T00:00:00Z",
          last_activity_at: null,
          activity_source: "git_commit_dates",
        },
        coverage: { state: "complete", sources: [] },
        fingerprint: "fp",
      },
    },
  });
  assert.deepEqual(projectActivityWindow(firstOnly), {
    first_activity_at: "2025-05-01T00:00:00Z",
    last_activity_at: null,
    sources: ["git_commit_dates"],
  });
});

test("briefPortfolio projects compact skills, metrics, coverage, activity_window without provenance", () => {
  const tmp = makeTempDir("tf-port-brief-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo Service",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/demo" }],
      },
      {
        project_id: "disabled",
        title: "Disabled",
        context: "Context",
        enabled: false,
        sources: [{ source_id: "main", kind: "github", repository: "octocat/disabled" }],
      },
    ]);

    publishProject(store, cfg, "demo", {
      withMetrics: true,
      metricPeriodStart: "2025-01-01T00:00:00Z",
      metricPeriodEnd: "2025-06-01T00:00:00Z",
      firstActivityAt: "2025-01-10T00:00:00Z",
      lastActivityAt: "2025-06-15T12:00:00Z",
      activitySource: "github_repo_and_head_dates",
      limitations: ["zeta_lim", "alpha_lim", "zeta_lim"],
    });

    const snapshot = summarizePortfolio(store, cfg.registry);
    const brief = briefPortfolio(snapshot);
    const serialized = JSON.stringify(brief);

    for (const forbidden of [
      "evidence_refs",
      "evidence_ids",
      "packet_ids",
      "collection_ids",
      "payload",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Found forbidden key: ${forbidden}`);
    }

    assert.equal(brief.configured_project_count, 2);
    const entry = brief.entries[0];
    assert.equal(entry.project_id, "demo");
    assert.equal(entry.status, "ready");
    assert.equal(entry.title, "Demo Service");
    assert.equal(entry.summary, "Project summary text");
    assert.deepEqual(entry.skills, ["Node.js", "TypeScript"]);
    assert.deepEqual(entry.activity_window, {
      first_activity_at: "2025-01-10T00:00:00Z",
      last_activity_at: "2025-06-15T12:00:00Z",
      sources: ["github_repo_and_head_dates"],
    });
    assert.deepEqual(entry.coverage, {
      state: "complete",
      pending_evidence_count: 0,
      limitations: ["alpha_lim", "zeta_lim"],
    });
    assert.deepEqual(entry.errors, []);

    const workBrief = entry.works[0];
    assert.deepEqual(workBrief.skills, ["Node.js", "TypeScript"]);
    assert.deepEqual(workBrief.actions, ["Built streaming parser", "Benchmarked hot path"]);
    assert.deepEqual(workBrief.metrics, [
      {
        claim_id: "c-latency",
        value: "12.5",
        unit: "ms",
        scope: "synthetic benchmark",
        period_start: "2025-01-01T00:00:00Z",
        period_end: "2025-06-01T00:00:00Z",
        status: "observed",
      },
    ]);

    const disabledBrief = brief.entries[1];
    assert.equal(disabledBrief.status, "disabled");
    assert.equal(disabledBrief.title, null);
    assert.equal(disabledBrief.summary, null);
    assert.equal(disabledBrief.coverage, null);
    assert.equal(disabledBrief.activity_window, null);
    assert.deepEqual(disabledBrief.works, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exportPortfolio writes inside <state_root>/exports under lock and rejects unsafe targets", () => {
  const tmp = makeTempDir("tf-port-export-");
  try {
    const localSrc = path.join(tmp, "local-src");
    fs.mkdirSync(localSrc, { recursive: true });
    fs.writeFileSync(path.join(localSrc, "app.py"), "x = 1\n", "utf8");

    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Context",
        sources: [
          {
            source_id: "code",
            kind: "local_directory",
            root_path: localSrc,
            include_paths: ["**"],
          },
        ],
      },
    ]);
    publishProject(store, cfg, "demo");
    const snapshot = summarizePortfolio(store, cfg.registry);

    // Valid target inside <state_root>/exports/
    const validTarget = path.join(cfg.state_root, "exports", "nested", "portfolio.json");
    exportPortfolio(store, snapshot, validTarget);
    assert.equal(fs.readFileSync(validTarget, "utf8"), `${canonicalJson(snapshot)}\n`);

    // Lock contention uses "export-writer"
    store.withLock("export-writer", () => {
      assert.throws(
        () => exportPortfolio(store, snapshot, path.join(cfg.state_root, "exports", "locked.json")),
        (err: unknown) =>
          err instanceof TracefolioError && err.code === "project_locked" && err.exitCode === 3,
      );
    });

    // Unsafe targets outside <state_root>/exports/ must throw unsafe_export
    const unsafeExportTargets = [
      path.join(cfg.state_root, "exports"),
      path.join(cfg.state_root, "policy.json"),
      path.join(cfg.state_root, "projects", "demo", "CURRENT"),
      path.join(cfg.state_root, "evidence", "fake.json"),
      path.join(cfg.state_root, "..", "escape.json"),
      path.join(localSrc, "export.json"),
      path.join(tmp, "outside.json"),
    ];
    for (const target of unsafeExportTargets) {
      assert.throws(
        () => exportPortfolio(store, snapshot, target),
        (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_export",
        `Expected unsafe_export for ${target}`,
      );
    }

    // Relative paths rejected
    assert.throws(
      () => exportPortfolio(store, snapshot, "exports/relative.json"),
      (err: unknown) =>
        err instanceof TracefolioError &&
        (err.code === "unsafe_export" || err.code === "unsafe_root"),
    );

    // Symlink / junction escape inside exports/ rejected by rejectLinks
    const outsideDir = path.join(tmp, "outside-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    const linkInsideExports = path.join(cfg.state_root, "exports", "escape-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outsideDir, linkInsideExports, linkType);

    assert.throws(
      () => exportPortfolio(store, snapshot, path.join(linkInsideExports, "out.json")),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );

    // Un-normalized traversal through symlink/junction inside exports/ also rejected
    const traversalViaLink = `${linkInsideExports}${path.sep}..${path.sep}safe.json`;
    assert.throws(
      () => exportPortfolio(store, snapshot, traversalViaLink),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizePortfolio marks partial on pending_analysis and invalidated_work_ids without mutating disk", () => {
  const tmp = makeTempDir("tf-port-partial-");
  try {
    const { cfg, store } = setupWorkspace(tmp, [
      {
        project_id: "demo",
        title: "Demo",
        context: "Context",
        sources: [{ source_id: "main", kind: "github", repository: "octocat/demo" }],
      },
    ]);

    publishProject(store, cfg, "demo", {
      reviewStatus: "user_reviewed",
      invalidatedWorkIds: ["core-work"],
      pendingAnalysis: ["ev-pending-1"],
    });
    const storedBefore = canonicalJson(store.current("demo")!.works[0]);

    const snap = summarizePortfolio(store, cfg.registry);
    const entry = snap.entries[0];
    assert.equal(entry.status, "partial");
    assert.equal(entry.coverage?.state, "partial");
    assert.equal(entry.coverage?.pending_evidence_count, 1);
    assert.equal(entry.works[0].analysis_status, "partial");
    assert.equal(entry.works[0].review_status, "unreviewed");
    assert.equal(entry.works[0].claims[0].status, "needs_review");
    assert.equal(canonicalJson(store.current("demo")!.works[0]), storedBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
