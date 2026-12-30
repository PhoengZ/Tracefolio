import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AnalysisLedgerSchema,
  CoverageSchema,
  RouteRegistrySchema,
  StateStore,
  TracefolioError,
  Workspace,
  canonicalJson,
  createPrivacyPolicy,
  makeEvidence,
  projectFingerprint,
  sourceFingerprint,
  type AnalysisLedger,
  type ResolvedConfig,
  type SourceProvider,
} from "../src/index.js";
import {
  createPacket,
  extendPacket,
  packetHash,
  validatePacket,
} from "../src/investigation.js";
import { applyProposalData } from "../src/proposals.js";
import {
  buildSemanticMap,
  detectFileKind,
  extractSemanticSymbols,
  semanticOutlinePayload,
} from "../src/semantic.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

interface WorkspaceFixture {
  tmp: string;
  srcDir: string;
  ws: Workspace;
  cfg: ResolvedConfig;
  store: StateStore;
}

function setupFixture(
  options: {
    ownerEmails?: string[];
    githubUserId?: number | null;
    redactValues?: string[];
    workUnits?: Array<{ work_id: string; context: string; include_paths: string[] }>;
    maxPacketBytes?: number;
    collectionMode?: "commits" | "snapshot";
    kind?: "local_directory" | "local_git";
    measurementPaths?: string[];
  } = {},
): WorkspaceFixture {
  const tmp = makeTempDir("tf-prop-test-");
  const home = path.join(tmp, "tf-home");
  const srcDir = path.join(tmp, "src-repo");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, "one.py"), "checkpoint = 1\n", "utf8");

  const ws = Workspace.open(home);
  const registry = RouteRegistrySchema.parse({
    state_dir_env: null,
    owner: {
      author_emails: options.ownerEmails ?? [],
      github_user_id: options.githubUserId ?? null,
    },
    privacy: {
      redact_values: options.redactValues ?? [],
    },
    limits: options.maxPacketBytes ? { max_packet_bytes: options.maxPacketBytes } : {},
    projects: [
      {
        project_id: "demo",
        title: "Demo Project",
        context: "Synthetic checkpoint service.",
        enabled: true,
        sources: [
          {
            source_id: "code",
            kind: options.kind ?? "local_directory",
            collection_mode: options.collectionMode ?? "snapshot",
            root_path: srcDir,
            include_paths: ["**"],
            measurement_paths: options.measurementPaths ?? [],
            work_units: options.workUnits ?? [],
          },
        ],
      },
    ],
  });
  ws.save(registry);
  const cfg = ws.resolveConfig();
  const store = StateStore.open(cfg);
  return { tmp, srcDir, ws, cfg, store };
}

function seedEvidenceAndLedger(
  store: StateStore,
  cfg: ResolvedConfig,
  files: Array<{
    path: string;
    payload: string;
    revision?: string;
    origin?: "snapshot" | "git_commit" | "context" | "user_note";
    attribution?: "self" | "shared" | "other" | "unverified";
    evidence_type?: "code" | "measurement" | "deployment" | "user_note";
  }>,
  options: {
    collectionRevision?: number;
    pendingOnly?: string[];
    includeDefaultMode?: boolean;
    inventory?: Record<string, string>;
    snapshotExcludeDirs?: string[];
    invalidatedWorkIds?: string[];
    reviewEvidenceByWork?: Record<string, string[]>;
    reconciliationSources?: string[];
    retractedEvidence?: Record<string, string>;
    sourceErrors?: string[];
    sourceCollectionState?: "complete" | "partial";
  } = {},
) {
  const project = cfg.registry.projects[0];
  const source = project.sources[0];
  const req = store.sourceRequest("demo", "code");
  const records = files.map((f) => {
    const rec = makeEvidence(req, f.revision ?? "rev-1", f.path, f.payload, {
      origin: f.origin ?? "snapshot",
      attribution: f.attribution ?? "unverified",
      evidence_type: f.evidence_type ?? null,
    });
    store.putEvidence(rec);
    return rec;
  });

  const includeDefaultMode = options.includeDefaultMode ?? true;
  const sf = sourceFingerprint(cfg, project, source, { includeDefaultMode });
  const pf = projectFingerprint(cfg, project, { includeDefaultMode });
  const existing = store.readState("demo");
  const allIds = [...new Set([...existing.evidence_ids, ...records.map((r) => r.evidence_id)])];
  const pendingIds =
    options.pendingOnly !== undefined
      ? options.pendingOnly
      : [...new Set([...existing.pending_analysis, ...records.map((r) => r.evidence_id)])];

  const inv: Record<string, string> = options.inventory ?? {};
  for (const f of files) {
    if (!Object.hasOwn(inv, f.path)) {
      inv[f.path] = "a".repeat(64);
    }
  }

  const colState = options.sourceCollectionState ?? "complete";
  const ledger: AnalysisLedger = AnalysisLedgerSchema.parse({
    ...existing,
    collection_revision: options.collectionRevision ?? existing.collection_revision + 1,
    route_fingerprint: pf,
    sources: {
      code: {
        cursor: {
          collection_mode: source.collection_mode,
          fingerprint: sf,
          inventory: inv,
          snapshot_scope: {
            include_dirs: [],
            exclude_dirs: options.snapshotExcludeDirs ?? [],
          },
        },
        coverage: {
          state: colState,
          sources: [
            {
              source_id: "code",
              revision: files[0]?.revision ?? "rev-1",
              collection_state: colState,
              analysis_state: pendingIds.length > 0 ? "partial" : "complete",
              limitations: [],
            },
          ],
        },
        fingerprint: sf,
        errors: options.sourceErrors ?? [],
      },
    },
    evidence_ids: allIds,
    pending_analysis: pendingIds,
    invalidated_work_ids: options.invalidatedWorkIds ?? existing.invalidated_work_ids,
    review_evidence_by_work: options.reviewEvidenceByWork ?? existing.review_evidence_by_work,
    reconciliation_sources: options.reconciliationSources ?? existing.reconciliation_sources,
    retracted_evidence: options.retractedEvidence ?? existing.retracted_evidence,
  });

  store.saveState("demo", ledger);
  return { records, ledger };
}

function makeProposal(
  packet: ReturnType<StateStore["readPacket"]>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const ev = packet.evidence[0]?.evidence_id;
  return {
    packet_id: packet.packet_id,
    packet_digest: packet.packet_digest,
    project_id: packet.project_id,
    base_generation_id: packet.base_generation_id,
    collection_revision: packet.collection_revision,
    project_summary: "A synthetic checkpoint implementation.",
    work_updates: ev
      ? [
          {
            work_id: "work-a",
            title: "Checkpoint handling",
            actions: ["Implemented checkpoint handling."],
            claims: [
              {
                claim_id: "checkpoint",
                statement: "Adds checkpoint handling.",
                status: "observed",
                evidence_refs: [ev],
              },
            ],
            implementation_status: "implemented",
            analysis_status: "ready",
            provenance: { evidence_refs: [ev], source_ids: ["code"] },
          },
        ]
      : [],
    analyzed_evidence_ids: packet.allowed_evidence_ids,
    ...overrides,
  };
}

// ============================================================================
// 1. semantic.ts tests
// ============================================================================

test("detectFileKind classifies all supported extensions and unknown paths", () => {
  assert.equal(detectFileKind(null), "unknown");
  assert.equal(detectFileKind(undefined), "unknown");
  assert.equal(detectFileKind(""), "unknown");
  assert.equal(detectFileKind("app/main.PY"), "python");
  assert.equal(detectFileKind("notebooks/exp.ipynb"), "notebook");
  assert.equal(detectFileKind("cmd/server.go"), "go");
  assert.equal(detectFileKind("src/index.ts"), "typescript");
  assert.equal(detectFileKind("src/App.tsx"), "typescript");
  assert.equal(detectFileKind("lib/util.js"), "javascript");
  assert.equal(detectFileKind("lib/util.jsx"), "javascript");
  assert.equal(detectFileKind("lib/util.mjs"), "javascript");
  assert.equal(detectFileKind("lib/util.cjs"), "javascript");
  assert.equal(detectFileKind("src/Main.java"), "java");
  assert.equal(detectFileKind("proto/orders.proto"), "protobuf");
  assert.equal(detectFileKind("api/spec.yaml"), "yaml");
  assert.equal(detectFileKind("api/spec.yml"), "yaml");
  assert.equal(detectFileKind("db/schema.sql"), "sql");
  assert.equal(detectFileKind("README.md"), "markdown");
  assert.equal(detectFileKind("package.json"), "json");
  assert.equal(detectFileKind("notes.txt"), "text");
});

test("extractSemanticSymbols extracts symbols for Go, TS/JS, Java, Proto, SQL, YAML, Markdown, Python, and Notebooks", () => {
  // Python (_PY_FALLBACK) + git diff stripping
  const pyDiff = [
    "commit: abc123",
    "diff --git a/engine.py b/engine.py",
    "--- a/engine.py",
    "+++ b/engine.py",
    "@@ -1,3 +1,5 @@",
    "-def removed_fn():",
    "+class Engine:",
    "+    def run(self):",
    "+        return 1",
    "+async def serve_http(port):",
    "+    return port",
  ].join("\n");
  const [pyKind, pySyms] = extractSemanticSymbols("engine.py", pyDiff);
  assert.equal(pyKind, "python");
  assert.deepEqual(pySyms, ["class Engine", "def run", "def serve_http"]);

  // Notebook (python defs + markdown headings)
  const [nbKind, nbSyms] = extractSemanticSymbols(
    "exp.ipynb",
    "# Experiment Overview\n\ndef train_model(x):\n    return x\n\n## Results\n",
  );
  assert.equal(nbKind, "notebook");
  assert.deepEqual(nbSyms, ["def train_model", "# Experiment Overview", "## Results"]);

  // Go
  const [goKind, goSyms] = extractSemanticSymbols(
    "service/handler.go",
    "package handler\ntype OrderStore interface {}\ntype Order struct {}\nfunc (h *Handler) CreateOrder(ctx Context) {}\n",
  );
  assert.equal(goKind, "go");
  assert.deepEqual(goSyms, [
    "package handler",
    "type OrderStore interface",
    "type Order struct",
    "func CreateOrder",
  ]);

  // TypeScript & JavaScript
  const [tsKind, tsSyms] = extractSemanticSymbols(
    "src/app.ts",
    "export interface Config {}\nexport type Result = string;\nexport default async function startServer() {}\nconst helper = 1;\n",
  );
  assert.equal(tsKind, "typescript");
  assert.deepEqual(tsSyms, ["Config", "Result", "startServer", "helper"]);

  // Java
  const [javaKind, javaSyms] = extractSemanticSymbols(
    "OrderService.java",
    "package com.example.orders;\npublic class OrderService {\n  public static Order createOrder(String id) {\n    return null;\n  }\n}\n",
  );
  assert.equal(javaKind, "java");
  assert.deepEqual(javaSyms, [
    "package com.example.orders",
    "class OrderService",
    "method createOrder",
  ]);

  // Protobuf
  const [protoKind, protoSyms] = extractSemanticSymbols(
    "orders.proto",
    "package orders.v1;\nservice OrderApi {\n  rpc CreateOrder (CreateReq) returns (CreateResp);\n}\nmessage CreateReq {}\n",
  );
  assert.equal(protoKind, "protobuf");
  assert.deepEqual(protoSyms, [
    "package orders.v1",
    "service OrderApi",
    "rpc CreateOrder",
    "message CreateReq",
  ]);

  // SQL
  const [sqlKind, sqlSyms] = extractSemanticSymbols(
    "schema.sql",
    "CREATE TABLE IF NOT EXISTS users (id INT);\nCREATE OR REPLACE VIEW active_users AS SELECT * FROM users;\n",
  );
  assert.equal(sqlKind, "sql");
  assert.deepEqual(sqlSyms, ["TABLE users", "VIEW active_users"]);

  // YAML
  const [yamlKind, yamlSyms] = extractSemanticSymbols(
    "openapi.yaml",
    "paths:\n  /v1/orders/{id}:\n    get:\n      operationId: getOrderById\n",
  );
  assert.equal(yamlKind, "yaml");
  assert.deepEqual(yamlSyms, ["path /v1/orders/{id}", "operation getOrderById"]);

  // Markdown
  const [mdKind, mdSyms] = extractSemanticSymbols(
    "README.md",
    "# Main Title\n## Architecture\n### Details\n#### Ignored Level 4\n",
  );
  assert.equal(mdKind, "markdown");
  assert.deepEqual(mdSyms, ["# Main Title", "## Architecture", "### Details"]);
});

test("buildSemanticMap assigns work_ids, handles deleted status, and sanitizes paths/symbols", () => {
  const fx = setupFixture({
    redactValues: ["SecretCorp"],
    workUnits: [
      { work_id: "api-work", context: "API", include_paths: ["src/*.ts"] },
      { work_id: "all-ts", context: "All TS", include_paths: ["**/*.ts"] },
    ],
  });
  try {
    const req = fx.store.sourceRequest("demo", "code");
    const active = makeEvidence(
      req,
      "rev-1",
      "src/service.ts",
      "export class SecretCorpClient {}\nexport function handle() {}\n",
      { attribution: "self" },
    );
    const deleted = makeEvidence(
      req,
      "deleted-rev-2",
      "src/old.ts",
      "File deleted from source snapshot.",
      { attribution: "shared" },
    );
    const policy = createPrivacyPolicy(["SecretCorp"], "redaction-v2");
    const map = buildSemanticMap(fx.cfg.registry.projects[0], [active, deleted], policy);
    assert.equal(map.length, 2);
    assert.equal(map[0].path, "src/old.ts");
    assert.equal(map[0].status, "deleted");
    assert.equal(map[0].attribution, "shared");
    assert.deepEqual(map[0].work_ids, ["all-ts", "api-work"]);

    assert.equal(map[1].path, "src/service.ts");
    assert.equal(map[1].status, "active");
    assert.equal(map[1].attribution, "self");
    assert.deepEqual(map[1].work_ids, ["all-ts", "api-work"]);
    assert.deepEqual(map[1].symbols, ["handle"]);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. investigation.ts tests
// ============================================================================

test("createPacket builds valid packet with deterministic packet_id, aliases, and semantic_map", () => {
  const fx = setupFixture({
    workUnits: [{ work_id: "checkpoint-work", context: "Checkpoints", include_paths: ["*.py"] }],
  });
  try {
    const { records } = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "class Engine:\n    def execute(self):\n        return 1\n" },
    ]);
    const res = createPacket(fx.store, "demo");
    assert.equal(res.status, "created");
    assert.equal(res.evidence_count, 1);
    assert.ok(res.packet_id?.startsWith("packet-"));
    assert.deepEqual(res.asDict(), {
      status: "created",
      packet_id: res.packet_id,
      evidence_count: 1,
      relative_path: `packets/${res.packet_id}/packet.json`,
    });

    const packet = fx.store.readPacket(res.packet_id!);
    validatePacket(packet);
    assert.equal(packetHash(packet), packet.packet_digest);
    assert.equal(packet.packet_id, `packet-${packet.packet_digest.slice(0, 24)}`);
    assert.deepEqual(packet.evidence_aliases, { e1: records[0].evidence_id });
    assert.deepEqual(packet.configured_work_ids, ["checkpoint-work"]);
    assert.equal(packet.semantic_map.length, 1);
    assert.equal(packet.semantic_map[0].path, "one.py");
    assert.deepEqual(packet.semantic_map[0].symbols, ["class Engine", "def execute"]);

    // Tampered packet fails validatePacket with packet_integrity
    assert.throws(
      () => validatePacket({ ...packet, project_title: "Tampered" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "packet_integrity",
    );
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("createPacket handles no_evidence, noop, collection_required, unknown_project, and unknown_work", () => {
  const fx = setupFixture();
  try {
    // Unknown project
    assert.throws(
      () => createPacket(fx.store, "missing-proj"),
      (err: unknown) => err instanceof TracefolioError && err.code === "unknown_project",
    );

    // Uncollected ledger has empty route_fingerprint -> collection_required
    assert.throws(
      () => createPacket(fx.store, "demo"),
      (err: unknown) => err instanceof TracefolioError && err.code === "collection_required",
    );

    // Matching route_fingerprint with zero evidence and zero configured works -> no_evidence
    const pf = projectFingerprint(fx.cfg, fx.cfg.registry.projects[0]);
    fx.store.saveState(
      "demo",
      AnalysisLedgerSchema.parse({ route_fingerprint: pf, collection_revision: 1 }),
    );
    const noEv = createPacket(fx.store, "demo");
    assert.equal(noEv.status, "no_evidence");
    assert.equal(noEv.packet_id, null);
    assert.deepEqual(noEv.asDict(), {
      status: "no_evidence",
      packet_id: null,
      evidence_count: 0,
    });

    // Seed evidence + publish generation -> subsequent createPacket is noop
    const { records } = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n" },
    ]);
    const p1 = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    applyProposalData(fx.store, makeProposal(p1));
    const noop = createPacket(fx.store, "demo");
    assert.equal(noop.status, "noop");
    assert.equal(noop.packet_id, null);

    // Unknown workId throws unknown_work
    assert.throws(
      () => createPacket(fx.store, "demo", { workId: "nonexistent" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unknown_work",
    );

    // Explicit existing workId creates review packet with prior evidence
    const review = createPacket(fx.store, "demo", { workId: "work-a" });
    assert.equal(review.status, "created");
    const reviewPkt = fx.store.readPacket(review.packet_id!);
    assert.deepEqual(reviewPkt.pending_evidence_ids, []);
    assert.deepEqual(reviewPkt.allowed_evidence_ids, [records[0].evidence_id]);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("createPacket enforces max_packet_bytes truncation, backlog splitting, and blocked_budget", () => {
  const fx = setupFixture({ maxPacketBytes: 2400 });
  try {
    seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: `x = "${"A".repeat(650)}"\n` },
      { path: "two.py", payload: `x = "${"B".repeat(650)}"\n` },
    ]);
    const res = createPacket(fx.store, "demo");
    assert.equal(res.status, "created");
    const packet = fx.store.readPacket(res.packet_id!);
    assert.equal(packet.pending_evidence_ids.length, 1);
    assert.equal(fx.store.readState("demo").pending_analysis.length, 2);
    assert.ok(Buffer.byteLength(canonicalJson(packet), "utf8") + 1 <= 2400);

    // Even smaller budget where first candidate cannot fit -> blocked_budget
    fx.cfg.registry.limits.max_packet_bytes = 512;
    const blocked = createPacket(fx.store, "demo");
    assert.equal(blocked.status, "blocked_budget");
    assert.equal(blocked.packet_id, null);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("createPacket filters by workId and generates e1/p1 aliases on incremental updates", () => {
  const fx = setupFixture();
  try {
    const first = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const p1 = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    applyProposalData(fx.store, makeProposal(p1));

    // Add an updated one.py and an unrelated file
    const second = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 2\n", revision: "rev-2" },
      { path: "unrelated.py", payload: "other = 3\n", revision: "rev-2" },
    ]);
    const res = createPacket(fx.store, "demo", { workId: "work-a" });
    assert.equal(res.status, "created");
    const pkt = fx.store.readPacket(res.packet_id!);
    assert.deepEqual(
      pkt.evidence.map((e) => e.source_relative_path),
      ["one.py"],
    );
    assert.equal(pkt.prior_works.length, 1);
    assert.equal(pkt.evidence_aliases.e1, second.records[0].evidence_id);
    assert.equal(pkt.evidence_aliases.p1, first.records[0].evidence_id);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("extendPacket appends fresh context via mock provider and validates revision/scope/staleness", async () => {
  const fx = setupFixture();
  try {
    const shaHex = "b".repeat(64);
    seedEvidenceAndLedger(
      fx.store,
      fx.cfg,
      [{ path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" }],
      {
        inventory: { "one.py": "a".repeat(64), "extra.py": shaHex },
        snapshotExcludeDirs: ["vendor"],
      },
    );
    const created = createPacket(fx.store, "demo");
    const packet = fx.store.readPacket(created.packet_id!);
    const req = fx.store.sourceRequest("demo", "code");

    const seenRevisions: string[] = [];
    const mockProvider: SourceProvider = {
      checkUpdates: () => ({}),
      scanPaths: () => [],
      collectSource: () => {
        throw new Error("not used");
      },
      readContext: async (ctxReq) => {
        seenRevisions.push(ctxReq.revision);
        const ev = makeEvidence(ctxReq.source_request, ctxReq.revision, ctxReq.path, "extra = 42\n", {
          origin: "context",
        });
        return {
          evidence: [ev],
          coverage: CoverageSchema.parse({ state: "complete" }),
        };
      },
    };

    // Unseen revision rejected
    await assert.rejects(
      () =>
        extendPacket(
          fx.store,
          { source_request: req, revision: "unseen-rev", path: "extra.py", packet_id: packet.packet_id },
          { providers: { local_directory: mockProvider } },
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "context_revision",
    );

    // Denied path rejected
    await assert.rejects(
      () =>
        extendPacket(
          fx.store,
          { source_request: req, revision: "rev-1", path: ".env", packet_id: packet.packet_id },
          { providers: { local_directory: mockProvider } },
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "context_out_of_scope",
    );

    // Excluded snapshot dir rejected
    await assert.rejects(
      () =>
        extendPacket(
          fx.store,
          { source_request: req, revision: "rev-1", path: "vendor/a.py", packet_id: packet.packet_id },
          { providers: { local_directory: mockProvider } },
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "context_out_of_scope",
    );

    // Valid extendPacket succeeds and passes sha256:<inventory_digest> for local_directory
    const ext = await extendPacket(
      fx.store,
      { source_request: req, revision: "rev-1", path: "extra.py", packet_id: packet.packet_id },
      { providers: { local_directory: mockProvider } },
    );
    assert.equal(ext.status, "created");
    assert.equal(ext.evidence_count, 2);
    assert.deepEqual(seenRevisions, [`sha256:${shaHex}`]);

    const extendedPkt = fx.store.readPacket(ext.packet_id!);
    validatePacket(extendedPkt);
    assert.equal(extendedPkt.collection_revision, packet.collection_revision + 1);
    assert.equal(fx.store.readState("demo").collection_revision, packet.collection_revision + 1);
    assert.equal(extendedPkt.evidence_aliases.e2, extendedPkt.evidence[1].evidence_id);

    // Original packet is now stale
    await assert.rejects(
      () =>
        extendPacket(
          fx.store,
          { source_request: req, revision: "rev-1", path: "extra.py", packet_id: packet.packet_id },
          { providers: { local_directory: mockProvider } },
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "stale_packet",
    );

    // Extending the new packet with the same evidence is a noop
    const noopExt = await extendPacket(
      fx.store,
      {
        source_request: req,
        revision: `sha256:${shaHex}`,
        path: "extra.py",
        packet_id: extendedPkt.packet_id,
      },
      { providers: { local_directory: mockProvider } },
    );
    assert.equal(noopExt.status, "noop");
    assert.equal(noopExt.packet_id, extendedPkt.packet_id);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. proposals.ts tests
// ============================================================================

test("applyProposalData publishes Gen 1 unreviewed, supports aliases + wildcard [*], and is idempotent", () => {
  const fx = setupFixture();
  try {
    seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const packet = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    const prop = {
      packet_id: packet.packet_id,
      packet_digest: packet.packet_digest,
      project_id: "demo",
      base_generation_id: packet.base_generation_id,
      collection_revision: packet.collection_revision,
      project_summary: "Checkpoint engine summary.",
      work_updates: [
        {
          work_id: "work-a",
          title: "Checkpoint handling",
          actions: ["Implemented checkpoint."],
          skills: [{ name: "Python", evidence_refs: ["e1"] }],
          claims: [
            {
              claim_id: "c1",
              statement: "Adds checkpoint.",
              status: "observed",
              evidence_refs: ["e1"],
            },
          ],
          implementation_status: "implemented",
          analysis_status: "ready",
          provenance: { evidence_refs: ["e1"], source_ids: ["code"] },
        },
      ],
      analyzed_evidence_ids: ["*"],
    };

    const first = applyProposalData(fx.store, prop);
    assert.equal(first.status, "published");
    const gen = fx.store.current("demo")!;
    assert.equal(gen.project.work_ids.length, 1);
    assert.equal(gen.works[0].review_status, "unreviewed");
    assert.equal(gen.works[0].record_revision, 1);
    assert.deepEqual(gen.works[0].provenance.evidence_refs, [packet.evidence[0].evidence_id]);
    assert.deepEqual(gen.works[0].provenance.packet_ids, [packet.packet_id]);
    assert.deepEqual(fx.store.readState("demo").pending_analysis, []);

    // Re-applying identical proposal is idempotent noop
    const second = applyProposalData(fx.store, prop);
    assert.equal(second.status, "noop");
    assert.equal(second.generation_id, first.generation_id);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("applyProposalData rejects unsafe_proposal_content, packet_mismatch, stale_proposal, and review_status tampering", () => {
  const fx = setupFixture({ redactValues: ["TopSecretClient"] });
  try {
    seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const packet = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);

    // Unsafe URL / private literal rejected
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, { project_summary: "See https://private.invalid/api" }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_proposal_content",
    );
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, { project_summary: "Built for TopSecretClient" }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_proposal_content",
    );

    // packet_mismatch on wrong digest or base_generation_id
    assert.throws(
      () => applyProposalData(fx.store, makeProposal(packet, { packet_digest: "0".repeat(64) })),
      (err: unknown) => err instanceof TracefolioError && err.code === "packet_mismatch",
    );
    assert.throws(
      () => applyProposalData(fx.store, makeProposal(packet, { base_generation_id: "gen-wrong" })),
      (err: unknown) => err instanceof TracefolioError && err.code === "packet_mismatch",
    );

    // machine_review_forbidden when LLM tries to set review_status: "user_reviewed"
    const propReview = makeProposal(packet);
    (propReview.work_updates as Array<Record<string, unknown>>)[0].review_status = "user_reviewed";
    assert.throws(
      () => applyProposalData(fx.store, propReview),
      (err: unknown) => err instanceof TracefolioError && err.code === "machine_review_forbidden",
    );

    // stale_proposal when collection_revision advances after packet creation
    const ledger = fx.store.readState("demo");
    ledger.collection_revision += 1;
    fx.store.saveState("demo", ledger);
    assert.throws(
      () => applyProposalData(fx.store, makeProposal(packet)),
      (err: unknown) => err instanceof TracefolioError && err.code === "stale_proposal",
    );
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("applyProposalData enforces Claim.metric measurement/user_note guard and ownership/deployment/assertion guards", () => {
  const fx = setupFixture({
    ownerEmails: ["dev@example.invalid"],
    githubUserId: 12345,
  });
  try {
    const { records } = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", attribution: "shared", evidence_type: "code" },
      {
        path: "docs/bench.md",
        payload: "p99 latency 12.5 ms\n",
        attribution: "self",
        evidence_type: "measurement",
      },
    ]);
    const codeEv = records[0].evidence_id;
    const measEv = records[1].evidence_id;
    const packet = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);

    // 1. Metric backed only by code evidence -> measurement_unverified
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "work-a",
                title: "Perf",
                claims: [
                  {
                    claim_id: "c-metric",
                    statement: "Latency is 12.5 ms.",
                    status: "observed",
                    evidence_refs: [codeEv],
                    metric: {
                      value: "12.5",
                      unit: "ms",
                      scope: "benchmark",
                      evidence_refs: [codeEv],
                    },
                  },
                ],
                implementation_status: "implemented",
                analysis_status: "ready",
                provenance: { evidence_refs: [codeEv], source_ids: ["code"] },
              },
            ],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "measurement_unverified",
    );

    // 2. self_authored backed only by shared evidence -> ownership_unverified
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "work-a",
                title: "Shared",
                claims: [
                  {
                    claim_id: "c1",
                    statement: "Shared change.",
                    status: "observed",
                    evidence_refs: [codeEv],
                  },
                ],
                contribution: "self_authored",
                implementation_status: "implemented",
                analysis_status: "ready",
                provenance: { evidence_refs: [codeEv], source_ids: ["code"] },
              },
            ],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "ownership_unverified",
    );

    // 3. deployed without deployment/user_note evidence -> deployment_unverified
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "work-a",
                title: "Deploy",
                claims: [
                  {
                    claim_id: "c1",
                    statement: "Deployed.",
                    status: "observed",
                    evidence_refs: [codeEv],
                  },
                ],
                implementation_status: "deployed",
                analysis_status: "ready",
                provenance: { evidence_refs: [codeEv], source_ids: ["code"] },
              },
            ],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "deployment_unverified",
    );

    // 4. user_asserted without user_note origin -> assertion_unverified
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "work-a",
                title: "Asserted",
                claims: [
                  {
                    claim_id: "c1",
                    statement: "User asserted.",
                    status: "user_asserted",
                    evidence_refs: [codeEv],
                  },
                ],
                implementation_status: "implemented",
                analysis_status: "ready",
                provenance: { evidence_refs: [codeEv], source_ids: ["code"] },
              },
            ],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "assertion_unverified",
    );

    // 5. Metric backed by measurement evidence + collaborative on shared + self_authored on self -> succeeds!
    const ok = applyProposalData(
      fx.store,
      makeProposal(packet, {
        work_updates: [
          {
            work_id: "work-shared",
            title: "Shared Work",
            claims: [
              {
                claim_id: "c-shared",
                statement: "Shared change.",
                status: "observed",
                evidence_refs: [codeEv],
              },
            ],
            contribution: "collaborative",
            implementation_status: "implemented",
            analysis_status: "ready",
            provenance: { evidence_refs: [codeEv], source_ids: ["code"] },
          },
          {
            work_id: "work-perf",
            title: "Benchmark",
            claims: [
              {
                claim_id: "c-perf",
                statement: "Measured 12.5 ms p99.",
                status: "observed",
                evidence_refs: [measEv],
                metric: {
                  value: "12.5",
                  unit: "ms",
                  scope: "benchmark",
                  evidence_refs: [measEv],
                },
              },
            ],
            contribution: "self_authored",
            implementation_status: "implemented",
            analysis_status: "ready",
            provenance: { evidence_refs: [measEv], source_ids: ["code"] },
          },
        ],
      }),
    );
    assert.equal(ok.status, "published");
    assert.deepEqual(fx.store.current("demo")!.project.work_ids, ["work-perf", "work-shared"]);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("applyProposalData clears settled invalidated_work_ids and reconciles incremental updates", () => {
  const fx = setupFixture();
  try {
    const first = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const p1 = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    applyProposalData(fx.store, makeProposal(p1));

    // Simulate invalidation + new pending evidence on one.py
    const second = seedEvidenceAndLedger(
      fx.store,
      fx.cfg,
      [{ path: "one.py", payload: "checkpoint = 2\n", revision: "rev-2" }],
      {
        invalidatedWorkIds: ["work-a"],
        reviewEvidenceByWork: { "work-a": [first.records[0].evidence_id] },
        reconciliationSources: ["code"],
      },
    );

    const p2 = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    assert.equal(p2.prior_works[0].claims[0].status, "needs_review");

    const res = applyProposalData(fx.store, {
      packet_id: p2.packet_id,
      packet_digest: p2.packet_digest,
      project_id: "demo",
      base_generation_id: p2.base_generation_id,
      collection_revision: p2.collection_revision,
      project_summary: "Reconciled checkpoint summary.",
      work_updates: [
        {
          work_id: "work-a",
          title: "Checkpoint handling",
          claims: [
            {
              claim_id: "checkpoint",
              statement: "Reconciled checkpoint.",
              status: "observed",
              evidence_refs: ["e1"],
            },
          ],
          implementation_status: "implemented",
          analysis_status: "ready",
          provenance: { evidence_refs: ["e1"], source_ids: ["code"] },
        },
      ],
      analyzed_evidence_ids: ["*"],
    });

    assert.equal(res.status, "published");
    const state = fx.store.readState("demo");
    assert.deepEqual(state.invalidated_work_ids, []);
    assert.deepEqual(state.review_evidence_by_work, {});
    assert.deepEqual(state.reconciliation_sources, []);
    assert.deepEqual(state.pending_analysis, []);

    const gen2 = fx.store.current("demo")!;
    assert.equal(gen2.work("work-a").record_revision, 2);
    // Because code was in reconciliation_sources, merged_refs uses only current refs (not old prior_refs)
    assert.deepEqual(gen2.work("work-a").provenance.evidence_refs, [second.records[0].evidence_id]);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("applyProposalData checks evidence_accounting, excluded_evidence, retracted_evidence, and foreign refs", () => {
  const fx = setupFixture();
  try {
    const { records } = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const evId = records[0].evidence_id;
    const packet = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);

    // Missing evidence in accounting
    assert.throws(
      () => applyProposalData(fx.store, makeProposal(packet, { analyzed_evidence_ids: [] })),
      (err: unknown) => err instanceof TracefolioError && err.code === "evidence_accounting",
    );

    // Duplicate evidence in accounting
    assert.throws(
      () =>
        applyProposalData(fx.store, makeProposal(packet, { analyzed_evidence_ids: [evId, evId] })),
      (err: unknown) => err instanceof TracefolioError && err.code === "evidence_accounting",
    );

    // Excluded evidence still referenced by claim -> excluded_evidence_reference
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            analyzed_evidence_ids: [],
            excluded_evidence: [{ evidence_id: evId, reason: "unavailable_content" }],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "excluded_evidence_reference",
    );

    // Foreign evidence in claim -> foreign_evidence
    const foreignProp = makeProposal(packet);
    (
      (foreignProp.work_updates as Array<Record<string, unknown>>)[0].claims as Array<
        Record<string, unknown>
      >
    )[0].evidence_refs = [`ev-${"f".repeat(64)}`];
    assert.throws(
      () => applyProposalData(fx.store, foreignProp),
      (err: unknown) => err instanceof TracefolioError && err.code === "foreign_evidence",
    );

    // Retracted evidence -> evidence_retracted
    const ledger = fx.store.readState("demo");
    ledger.retracted_evidence[evId] = "superseded";
    fx.store.saveState("demo", ledger);
    assert.throws(
      () => applyProposalData(fx.store, makeProposal(packet)),
      (err: unknown) => err instanceof TracefolioError && err.code === "evidence_retracted",
    );
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("semanticOutlinePayload includes header and truncates oversized payloads", () => {
  const shortOut = semanticOutlinePayload("mod.ts", "export function ping() {}\n", 1024);
  assert.ok(shortOut.startsWith("[semantic_outline] kind=typescript"));
  assert.ok(shortOut.includes("symbols: ping"));
  assert.ok(shortOut.includes("export function ping() {}"));

  const bigBody = `export function big() {}\n${"a".repeat(2000)}\nconst tail = 1;\n`;
  const truncated = semanticOutlinePayload("mod.ts", bigBody, 300);
  assert.ok(truncated.includes("...[truncated]..."));
});

test("applyProposalData rejects duplicate_work, unresolved_claim, empty-evidence ready/impl, foreign packet/collection, and preserves unseen works", () => {
  const fx = setupFixture();
  try {
    const { records } = seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const evId = records[0].evidence_id;
    const packet = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);

    // duplicate_work
    const dupProp = makeProposal(packet);
    const w0 = (dupProp.work_updates as Array<Record<string, unknown>>)[0];
    dupProp.work_updates = [w0, structuredClone(w0)];
    assert.throws(
      () => applyProposalData(fx.store, dupProp),
      (err: unknown) => err instanceof TracefolioError && err.code === "duplicate_work",
    );

    // unresolved_claim
    const unresolved = makeProposal(packet);
    (
      (unresolved.work_updates as Array<Record<string, unknown>>)[0].claims as Array<
        Record<string, unknown>
      >
    )[0].status = "needs_review";
    assert.throws(
      () => applyProposalData(fx.store, unresolved),
      (err: unknown) => err instanceof TracefolioError && err.code === "unresolved_claim",
    );

    // ready_requires_evidence
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "fabricated",
                title: "No evidence",
                analysis_status: "ready",
              },
            ],
          }),
        ),
      (err: unknown) => err instanceof TracefolioError && err.code === "ready_requires_evidence",
    );

    // implementation_requires_evidence
    assert.throws(
      () =>
        applyProposalData(
          fx.store,
          makeProposal(packet, {
            work_updates: [
              {
                work_id: "fabricated",
                title: "No evidence impl",
                implementation_status: "implemented",
                analysis_status: "partial",
              },
            ],
          }),
        ),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "implementation_requires_evidence",
    );

    // foreign_packet_reference
    const foreignPkt = makeProposal(packet);
    (
      (foreignPkt.work_updates as Array<Record<string, unknown>>)[0].provenance as Record<
        string,
        unknown
      >
    ).packet_ids = ["packet-foreign-123"];
    assert.throws(
      () => applyProposalData(fx.store, foreignPkt),
      (err: unknown) => err instanceof TracefolioError && err.code === "foreign_packet_reference",
    );

    // foreign_collection_reference
    fx.store.atomicJson(fx.store.safePath("collections", "col-other.json"), {
      project_id: "other-project",
    });
    const foreignCol = makeProposal(packet);
    (
      (foreignCol.work_updates as Array<Record<string, unknown>>)[0].provenance as Record<
        string,
        unknown
      >
    ).collection_ids = ["col-other"];
    assert.throws(
      () => applyProposalData(fx.store, foreignCol),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "foreign_collection_reference",
    );

    // Publish two works in Gen 1, then partial update only work-a -> work-b preserved and Gen 1 immutable
    const twoWorks = makeProposal(packet);
    const workB = structuredClone((twoWorks.work_updates as Array<Record<string, unknown>>)[0]);
    workB.work_id = "work-b";
    (twoWorks.work_updates as Array<Record<string, unknown>>).push(workB);
    const gen1 = applyProposalData(fx.store, twoWorks);
    const workBBefore = canonicalJson(fx.store.current("demo")!.work("work-b"));

    seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 2\n", revision: "rev-2" },
    ]);
    const p2 = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    const gen2 = applyProposalData(fx.store, makeProposal(p2));
    assert.notEqual(gen2.generation_id, gen1.generation_id);
    assert.equal(canonicalJson(fx.store.current("demo")!.work("work-b")), workBBefore);
    assert.equal(fx.store.current("demo")!.work("work-a").record_revision, 2);
    assert.deepEqual(fx.store.current("demo")!.project.work_ids, ["work-a", "work-b"]);

    // Verify lock contention on createPacket and applyProposalData
    fx.store.withLock("demo", () => {
      assert.throws(
        () => createPacket(fx.store, "demo"),
        (err: unknown) =>
          err instanceof TracefolioError && err.code === "project_locked" && err.exitCode === 3,
      );
      assert.throws(
        () => applyProposalData(fx.store, makeProposal(p2)),
        (err: unknown) =>
          err instanceof TracefolioError && err.code === "project_locked" && err.exitCode === 3,
      );
    });
    assert.ok(evId.startsWith("ev-"));
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("investigation and proposals write zero bytes to stdout", () => {
  const fx = setupFixture();
  const stdoutChunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    seedEvidenceAndLedger(fx.store, fx.cfg, [
      { path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" },
    ]);
    const res = createPacket(fx.store, "demo");
    const pkt = fx.store.readPacket(res.packet_id!);
    applyProposalData(fx.store, makeProposal(pkt));
    assert.equal(stdoutChunks.join(""), "");
  } finally {
    process.stdout.write = origWrite;
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test("extractSemanticSymbols resists CWE-1333 ReDoS on 50k-char adversarial inputs across all languages", () => {
  const cases: Array<[string, string]> = [
    ["adv.py", `${" ".repeat(25000)}${"\n".repeat(25000)}async   def   `],
    ["adv.ipynb", `${" ".repeat(25000)}${"\n".repeat(25000)}### `],
    ["adv.go", `func (${" ".repeat(25000)}\n${"x".repeat(25000)}`],
    ["adv.ts", `${" ".repeat(25000)}${"\n".repeat(25000)}export default async `],
    ["adv.js", `${" ".repeat(25000)}${"\n".repeat(25000)}export const `],
    ["adv.java", `${"public \n".repeat(7200)}!`],
    ["adv2.java", `public ${"static ".repeat(7200)}!`],
    ["adv3.java", `public ${"a ".repeat(25000)}!`],
    ["adv.proto", `${" ".repeat(25000)}${"\n".repeat(25000)}rpc `],
    ["adv.sql", `CREATE ${" ".repeat(50000)}!`],
    ["adv.yaml", `${" ".repeat(25000)}${"\n".repeat(25000)}/api/v1:`],
    ["adv.md", `${" ".repeat(25000)}${"\n".repeat(25000)}## `],
  ];

  for (const [filePath, payload] of cases) {
    const start = performance.now();
    extractSemanticSymbols(filePath, payload);
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < 50,
      `ReDoS regression on ${filePath}: took ${elapsedMs.toFixed(1)} ms (limit 50 ms)`,
    );
  }
});

test("semanticOutlinePayload trims multi-byte UTF-8 boundaries cleanly without emitting U+FFFD", () => {
  const thaiPayload = `// ${"กขค".repeat(300)}\n`;
  const emojiPayload = `// ${"🚀✨".repeat(300)}\n`;

  for (const [name, payload] of [
    ["thai.ts", thaiPayload],
    ["emoji.ts", emojiPayload],
  ] as const) {
    for (const budget of [181, 182, 183, 184, 200, 201, 202, 203]) {
      const out = semanticOutlinePayload(name, payload, budget);
      assert.ok(out.includes("...[truncated]..."), `Expected truncation for ${name} budget=${budget}`);
      assert.equal(
        out.includes("\uFFFD"),
        false,
        `Found U+FFFD replacement character in ${name} budget=${budget}`,
      );
    }
  }
});

test("extendPacket logs structured error on unexpected provider crash and releases lock", async () => {
  const fx = setupFixture();
  const stderrChunks: string[] = [];
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    seedEvidenceAndLedger(
      fx.store,
      fx.cfg,
      [{ path: "one.py", payload: "checkpoint = 1\n", revision: "rev-1" }],
      { inventory: { "one.py": "a".repeat(64), "extra.py": "b".repeat(64) } },
    );
    const pkt = fx.store.readPacket(createPacket(fx.store, "demo").packet_id!);
    const req = fx.store.sourceRequest("demo", "code");
    const crashingProvider: SourceProvider = {
      checkUpdates: () => ({}),
      scanPaths: () => [],
      collectSource: () => {
        throw new Error("not used");
      },
      readContext: async () => {
        throw new Error("boom provider crash");
      },
    };

    await assert.rejects(
      () =>
        extendPacket(
          fx.store,
          { source_request: req, revision: "rev-1", path: "extra.py", packet_id: pkt.packet_id },
          { providers: { local_directory: crashingProvider } },
        ),
      /boom provider crash/,
    );

    const logs = stderrChunks.join("");
    assert.ok(logs.includes('"action":"extend_packet_provider_error"'));
    assert.ok(logs.includes('"error_code":"provider_failure"'));
    assert.equal(logs.includes("boom provider crash"), false);

    // Project lock must have been cleanly released in finally
    fx.store.withLock("demo", () => {
      assert.ok(true);
    });
  } finally {
    process.stderr.write = origStderr;
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});
