import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AnalysisLedgerSchema,
  AnalysisProposalSchema,
  AuthorshipAuditReportSchema,
  CoverageSchema,
  DEFAULT_EXCLUDE_PATHS,
  EvidenceRecordSchema,
  InvestigationPacketSchema,
  LEGACY_EVIDENCE_OMITTABLE_DEFAULTS,
  PERMANENT_CONTENT_ERRORS,
  PortfolioSnapshotSchema,
  ProjectRecordSchema,
  ProjectRouteSchema,
  ReviewFeedbackItemSchema,
  RouteRegistrySchema,
  SourceCursorSchema,
  SourceRouteSchema,
  SourceStateSchema,
  StateStore,
  TracefolioError,
  WorkContentSchema,
  WorkRecordSchema,
  Workspace,
  atomicWriteJson,
  canonicalJson,
  classifyEvidenceType,
  compareCodePoints,
  computeLedgerCoverage,
  computePolicyEpoch,
  createLogger,
  digest,
  effectiveWorks,
  evidenceDigestBody,
  evidenceStorageDict,
  isPermanentContentError,
  logEvent,
  logicalId,
  makeCoverage,
  makeEvidence,
  mandatoryAllowed,
  matchGlob,
  parseJsonLossless,
  pathAllowed,
  projectFingerprint,
  pythonDefaultJsonDumps,
  rejectLinks,
  resolveAllowedPath,
  resolveTracefolioHome,
  safeRelative,
  sanitizeText,
  securePrivateRoot,
  snapshotScopeAllows,
  snapshotScopeDescend,
  sourceFingerprint,
  sourceIsSettled,
  toUtc,
  utcNow,
  UtcSchema,
  validProjectFingerprints,
  validateAbsoluteDir,
  workEvidenceRefs,
  type PrivacyPolicy,
  type SourceRequest,
} from "../src/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

test("TracefolioError sets code, safeMessage, exitCode, and formatted message", () => {
  const def = new TracefolioError("some_error");
  assert.ok(def instanceof Error);
  assert.equal(def.code, "some_error");
  assert.equal(def.safeMessage, "Operation could not be completed.");
  assert.equal(def.exitCode, 2);
  assert.equal(def.message, "some_error: Operation could not be completed.");

  const custom = new TracefolioError("project_locked", "Locked by another process.", 3);
  assert.equal(custom.code, "project_locked");
  assert.equal(custom.safeMessage, "Locked by another process.");
  assert.equal(custom.exitCode, 3);
  assert.equal(custom.message, "project_locked: Locked by another process.");
});

test("contracts common: utcNow, toUtc, and UtcSchema validation", () => {
  const now = utcNow();
  assert.match(now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  assert.equal(UtcSchema.parse(now), now);

  assert.equal(toUtc(null), null);
  assert.equal(toUtc(""), null);
  assert.equal(toUtc("   "), null);
  assert.equal(toUtc("not-a-date"), null);
  assert.equal(toUtc(0), "1970-01-01T00:00:00Z");
  assert.equal(toUtc("2026-05-01T10:30:45+07:00"), "2026-05-01T03:30:45Z");
  assert.equal(toUtc("2026-05-01T10:30:45"), "2026-05-01T10:30:45Z");
  assert.equal(toUtc(new Date("2026-05-01T10:30:45.999Z")), "2026-05-01T10:30:45Z");

  assert.throws(() => UtcSchema.parse("2026-05-01T10:30:45+00:00"));
  assert.throws(() => UtcSchema.parse("2026-02-30T10:30:45Z"));
});

test("contracts routes: strict validation, defaults, and binding_shape rules", () => {
  const reg = RouteRegistrySchema.parse({});
  assert.equal(reg.schema_version, "1.0.0");
  assert.equal(reg.language, "en");
  assert.equal(reg.state_dir_env, "TRACEFOLIO_STATE_DIR");
  assert.equal(reg.limits.max_commits_per_run, 200);
  assert.equal(reg.limits.max_packet_bytes, 2097152);
  assert.deepEqual(reg.owner.author_emails, []);
  assert.deepEqual(reg.privacy.redact_values, []);
  assert.deepEqual(reg.projects, []);
  assert.ok(DEFAULT_EXCLUDE_PATHS.includes(".git/**"));

  // Extra field forbidden
  assert.throws(() => RouteRegistrySchema.parse({ extra_unknown: true }));

  // Valid GitHub source
  const gh = SourceRouteSchema.parse({
    source_id: "main",
    kind: "github",
    repository: "octocat/hello-world",
  });
  assert.equal(gh.collection_mode, "commits");
  assert.equal(gh.visibility, "public");
  assert.deepEqual(gh.include_paths, ["README.md"]);

  // Invalid GitHub binding shapes
  assert.throws(() =>
    SourceRouteSchema.parse({
      source_id: "main",
      kind: "github",
      repository: "octocat/hello-world",
      root_path: "/tmp/repo",
    }),
  );
  assert.throws(() =>
    SourceRouteSchema.parse({
      source_id: "main",
      kind: "github_public",
      repository: "octocat/hello-world",
      visibility: "private",
    }),
  );
  assert.throws(() =>
    SourceRouteSchema.parse({
      source_id: "main",
      kind: "local_directory",
      root_path: "/tmp/repo",
      ref: "main",
    }),
  );
  assert.throws(() =>
    SourceRouteSchema.parse({
      source_id: "main",
      kind: "local_git",
      root_path: "/tmp/repo",
      ref: "--upload-pack=evil",
    }),
  );
  assert.throws(() =>
    SourceRouteSchema.parse({
      source_id: "main",
      kind: "local_git",
      root_path: "/tmp/repo",
      include_paths: ["../escape.txt"],
    }),
  );

  // Duplicate source IDs rejected
  assert.throws(() =>
    ProjectRouteSchema.parse({
      project_id: "proj-a",
      title: "Proj A",
      context: "Context",
      sources: [
        { source_id: "dup", kind: "github", repository: "octo/a" },
        { source_id: "dup", kind: "github", repository: "octo/b" },
      ],
    }),
  );
});

test("contracts evidence, knowledge, packets, portfolio, audit, review strict schemas", () => {
  const scope = { include_dirs: ["src/api"], exclude_dirs: ["src/api/gen"] };
  assert.equal(snapshotScopeAllows(scope, "src/api/handler.ts"), true);
  assert.equal(snapshotScopeAllows(scope, "src/api/gen/out.ts"), false);
  assert.equal(snapshotScopeAllows(scope, "docs/readme.md"), false);
  assert.equal(snapshotScopeDescend(scope, "src"), true);
  assert.equal(snapshotScopeDescend(scope, "src/api/gen"), false);
  assert.equal(snapshotScopeDescend(scope, "docs"), false);

  const cursor = SourceCursorSchema.parse({
    file_stats: { "src/a.ts": [1024, 1735455162123456789n] },
  });
  assert.equal(cursor.file_stats["src/a.ts"][1], 1735455162123456789n);
  assert.equal(cursor.page, 1);
  assert.equal(cursor.listed_complete, true);

  assert.throws(() =>
    WorkContentSchema.parse({
      work_id: "w1",
      title: "Work 1",
      claims: [
        { claim_id: "c1", statement: "A", status: "observed", evidence_refs: ["ev-1"] },
        { claim_id: "c1", statement: "B", status: "observed", evidence_refs: ["ev-1"] },
      ],
    }),
  );

  // Validate strictness across other schemas
  assert.throws(() =>
    PortfolioSnapshotSchema.parse({
      configured_project_count: 0,
      entries: [],
      unexpected: 1,
    }),
  );
  assert.throws(() =>
    AnalysisProposalSchema.parse({
      packet_id: "packet-1",
      packet_digest: "abc",
      project_id: "p1",
      collection_revision: 0,
      project_summary: "Summary",
      unexpected: 1,
    }),
  );
  const audit = AuthorshipAuditReportSchema.parse({
    scope: "all",
    identity: {},
    configured_project_count: 0,
  });
  assert.equal(audit.identity.github_authenticated, false);

  const feedback = ReviewFeedbackItemSchema.parse({
    project_id: "p1",
    work_id: "w1",
    verdict: "correct",
  });
  assert.equal(feedback.schema_version, "1.0.0");
  assert.ok(InvestigationPacketSchema);
  assert.ok(CoverageSchema);
  assert.ok(ProjectRecordSchema);
  assert.ok(WorkRecordSchema);
});

test("canonical: Unicode code-point sorting, canonicalJson, pythonDefaultJsonDumps, BigInt lossless round-trip", () => {
  // UTF-16 puts \uE000 (0xE000) AFTER \u{1F600} (high surrogate 0xD83D),
  // whereas Unicode code-point order puts 0xE000 BEFORE 0x1F600!
  assert.ok(compareCodePoints("\uE000", "\u{1F600}") < 0);
  const obj = { "\u{1F600}": 1, "\uE000": 2, b: 3, a: 4 };
  assert.equal(canonicalJson(obj), '{"a":4,"b":3,"\uE000":2,"\u{1F600}":1}');

  // ensure_ascii=False in canonicalJson vs ensure_ascii=True + ", " / ": " in pythonDefaultJsonDumps
  assert.equal(canonicalJson(["ไทย", "abc"]), '["ไทย","abc"]');
  assert.equal(
    pythonDefaultJsonDumps(["abc", "ความลับ", "\u{1F600}"]),
    '["abc", "\\u0e04\\u0e27\\u0e32\\u0e21\\u0e25\\u0e31\\u0e1a", "\\ud83d\\ude00"]',
  );

  // 19-digit st_mtime_ns lossless BigInt round-trip
  const raw = '{"file_stats":{"a.py":[42,1735455162123456789],"neg":[-9007199254740995,3.5]}}';
  const parsed = parseJsonLossless(raw) as {
    file_stats: { "a.py": [number, bigint]; neg: [bigint, number] };
  };
  assert.equal(typeof parsed.file_stats["a.py"][0], "number");
  assert.equal(parsed.file_stats["a.py"][0], 42);
  assert.equal(typeof parsed.file_stats["a.py"][1], "bigint");
  assert.equal(parsed.file_stats["a.py"][1], 1735455162123456789n);
  assert.equal(parsed.file_stats.neg[0], -9007199254740995n);
  assert.equal(parsed.file_stats.neg[1], 3.5);
  assert.equal(canonicalJson(parsed), raw);

  // evidenceStorageDict omits null supersedes_evidence_id
  const rec = EvidenceRecordSchema.parse({
    evidence_id: "ev-abc",
    project_id: "p1",
    source_id: "s1",
    origin: "snapshot",
    revision: "rev1",
    content_digest: "abc",
    payload: "hello",
  });
  const stored = evidenceStorageDict(rec);
  assert.equal("supersedes_evidence_id" in stored, false);
  const body = evidenceDigestBody(rec);
  assert.equal("evidence_id" in body, false);
  assert.equal("content_digest" in body, false);
  assert.equal(LEGACY_EVIDENCE_OMITTABLE_DEFAULTS.evidence_type, "code");
  assert.equal(LEGACY_EVIDENCE_OMITTABLE_DEFAULTS.supersedes_evidence_id, null);
  assert.equal(digest({ a: 1 }).length, 64);
});

test("privacy: sanitizeText covers all 8 regex patterns + literal redactions + Thai text", () => {
  const policy: PrivacyPolicy = {
    literals: ["secret$1value", "secret$1value-extended"],
    epoch: "redaction-v2",
  };
  const input = [
    "literal: secret$1value-extended and SECRET$1VALUE",
    "token: ghp_1234567890abcdef12345",
    "api_key = my_super_secret_value",
    "url: https://example.com/path?a=1 and postgresql://user:pass@host/db",
    "email: alice.dev@example.org",
    "win: C:\\Users\\Alice\\repo\\file.ts",
    "posix: /home/alice/secret.txt and ไทย/foo and relative/bar",
    "unc: \\\\fileserver\\share\\doc.txt",
    "ip: 10.0.0.1 192.168.1.50 172.16.0.1 172.32.0.1",
  ].join("\n");

  const res = sanitizeText(input, policy);
  assert.ok(res.text.includes("literal: [PRIVATE_VALUE] and [PRIVATE_VALUE]"));
  assert.ok(res.text.includes("token: [REDACTED_CREDENTIAL]"));
  assert.ok(res.text.includes("[REDACTED_CREDENTIAL]"));
  assert.ok(!res.text.includes("my_super_secret_value"));
  assert.ok(res.text.includes("url: [REDACTED_URL] and [REDACTED_URL]"));
  assert.ok(res.text.includes("email: [REDACTED_EMAIL]"));
  assert.ok(res.text.includes("win: [REDACTED_ABSOLUTE_PATH]"));
  assert.ok(res.text.includes("posix: [REDACTED_ABSOLUTE_PATH] and ไทย/foo and relative/bar"));
  assert.ok(res.text.includes("unc: [REDACTED_ABSOLUTE_PATH]"));
  assert.ok(
    res.text.includes(
      "ip: [REDACTED_PRIVATE_IP] [REDACTED_PRIVATE_IP] [REDACTED_PRIVATE_IP] 172.32.0.1",
    ),
  );
  assert.deepEqual(res.redactions, [
    "absolute_path",
    "credential",
    "email",
    "private_ip",
    "private_value",
    "url",
  ]);
});

test("privacy: safeRelative, mandatoryAllowed, matchGlob, pathAllowed, resolveAllowedPath, rejectLinks", () => {
  assert.equal(safeRelative("src//a/./b.ts"), "src/a/b.ts");
  for (const bad of ["", "/abs", "a\\b", "../up", "a:b", "CON", "dir/nul.txt", "com1", "a. ", "a."]) {
    assert.throws(() => safeRelative(bad), (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_path");
  }

  assert.equal(mandatoryAllowed("src/index.ts"), true);
  assert.equal(mandatoryAllowed(".gitignore"), true);
  assert.equal(mandatoryAllowed(".dockerignore"), true);
  assert.equal(mandatoryAllowed(".git/config"), false);
  assert.equal(mandatoryAllowed("node_modules/pkg/index.js"), false);
  assert.equal(mandatoryAllowed(".env.production"), false);
  assert.equal(mandatoryAllowed("keys/server.pem"), false);
  assert.equal(mandatoryAllowed("package-lock.json"), false);
  assert.equal(mandatoryAllowed("my-recovery-code.txt"), false);
  assert.equal(mandatoryAllowed(".hidden/secret.ts"), false);

  assert.equal(matchGlob("foo.ts", "**/foo.ts"), true);
  assert.equal(matchGlob("a/b/foo.ts", "**/foo.ts"), true);
  assert.equal(matchGlob("src/test.ts", "src/**/test.ts"), true);
  assert.equal(matchGlob("src/a/b/test.ts", "src/**/test.ts"), true);
  assert.equal(pathAllowed("src/app.ts", ["**"], ["dist/**"]), true);
  assert.equal(pathAllowed("dist/app.js", ["**"], ["dist/**"]), false);

  // resolveAllowedPath & rejectLinks with real temp directories
  const tmp = makeTempDir("tf-priv-");
  try {
    const root = path.join(tmp, "repo");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

    const resolved = resolveAllowedPath(root, "src/new-file.ts");
    assert.equal(resolved, path.join(fs.realpathSync.native(root), "src", "new-file.ts"));

    // Create a directory junction on Windows (or symlink on POSIX) that escapes root
    const escapeLink = path.join(root, "escape");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, escapeLink, linkType);

    assert.throws(
      () => resolveAllowedPath(root, "escape/secret.txt"),
      (err: unknown) => err instanceof TracefolioError && err.code === "path_escape",
    );
    assert.throws(
      () => rejectLinks(path.join(escapeLink, "secret.txt")),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fingerprints: Thai policy.epoch, sourceFingerprint, projectFingerprint, validProjectFingerprints", () => {
  const epoch = computePolicyEpoch(["ความลับ", "alpha-secret"]);
  assert.ok(epoch.startsWith("redaction-v2-"));
  assert.equal(epoch.length, "redaction-v2-".length + 64);

  const tmp = makeTempDir("tf-fp-");
  try {
    const home = path.join(tmp, "home");
    const ws = Workspace.open(home);
    const registry = RouteRegistrySchema.parse({
      state_dir_env: null,
      owner: { author_emails: ["Dev@Example.com"], github_user_id: 42 },
      privacy: { redact_values: ["ความลับ", "alpha-secret"] },
      projects: [
        {
          project_id: "demo",
          title: "Demo",
          context: "Demo context",
          sources: [
            {
              source_id: "main",
              kind: "github",
              collection_mode: "commits",
              repository: "octocat/demo",
            },
          ],
        },
      ],
    });
    ws.save(registry);
    const cfg = ws.resolveConfig();
    assert.equal(cfg.policy.epoch, epoch);

    const project = cfg.registry.projects[0];
    const source = project.sources[0];
    const sfTrue = sourceFingerprint(cfg, project, source, { includeDefaultMode: true });
    const sfFalse = sourceFingerprint(cfg, project, source, { includeDefaultMode: false });
    assert.notEqual(sfTrue, sfFalse);

    const valid = validProjectFingerprints(cfg, project);
    assert.equal(valid.size, 2);
    assert.ok(valid.has(projectFingerprint(cfg, project, { includeDefaultMode: true })));
    assert.ok(valid.has(projectFingerprint(cfg, project, { includeDefaultMode: false })));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace: open, load, save, lock, resolveTracefolioHome, validateAbsoluteDir, atomicWriteJson", () => {
  const tmp = makeTempDir("tf-ws-");
  try {
    const home = path.join(tmp, "tracefolio-home");
    assert.equal(resolveTracefolioHome(home), fs.realpathSync.native(tmp) + path.sep + "tracefolio-home");
    assert.throws(
      () => validateAbsoluteDir("relative/path", { allowMissing: true }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
    assert.throws(
      () => validateAbsoluteDir(os.homedir(), { allowMissing: true }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );

    const ws = Workspace.open(home);
    assert.ok(fs.existsSync(ws.configPath));
    const loaded = ws.load();
    assert.equal(loaded.state_dir_env, null);
    assert.deepEqual(loaded.projects, []);

    ws.withLock(() => {
      assert.throws(
        () => ws.withLock(() => undefined),
        (err: unknown) =>
          err instanceof TracefolioError && err.code === "workspace_locked" && err.exitCode === 3,
      );
    });

    const jsonTarget = path.join(tmp, "atomic.json");
    atomicWriteJson(jsonTarget, { z: 1, a: 2 });
    assert.equal(fs.readFileSync(jsonTarget, "utf8"), '{\n  "a": 2,\n  "z": 1\n}\n');
    securePrivateRoot(path.join(tmp, "priv-dir"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sources/base: PERMANENT_CONTENT_ERRORS, classifyEvidenceType, makeCoverage, makeEvidence", () => {
  assert.equal(isPermanentContentError("pdf_encrypted"), true);
  assert.equal(isPermanentContentError("transient_network_error"), false);
  assert.ok(PERMANENT_CONTENT_ERRORS.has("invalid_notebook"));

  const request: SourceRequest = {
    project_id: "proj-1",
    source: SourceRouteSchema.parse({
      source_id: "main",
      kind: "github",
      repository: "octo/repo",
      measurement_paths: ["custom/eval.txt"],
    }),
    locator: "octo/repo",
    limits: RouteRegistrySchema.parse({}).limits,
    policy: { literals: ["top-secret-token"], epoch: "redaction-v2" },
    owner_emails: new Set<string>(),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: { include_dirs: [], exclude_dirs: [] },
  };

  assert.equal(classifyEvidenceType(request, "custom/eval.txt", "no numbers"), "measurement");
  assert.equal(classifyEvidenceType(request, "src/benchmark.ts", "p99 latency 12ms"), "code");
  assert.equal(classifyEvidenceType(request, "docs/benchmark.md", "p99 latency 12ms"), "measurement");
  assert.equal(classifyEvidenceType(request, "docs/report.pdf", "accuracy: 94.5%"), "measurement");
  assert.equal(classifyEvidenceType(request, "docs/notes.md", "just prose"), "code");

  const cov = makeCoverage(request, "abc123", false, ["b", "a", "a"]);
  assert.equal(cov.state, "partial");
  assert.deepEqual(cov.sources[0].limitations, ["a", "b"]);

  const ev = makeEvidence(request, "abc123", "docs/benchmark.md", "top-secret-token p99 15ms");
  assert.equal(ev.evidence_type, "measurement");
  assert.ok(ev.payload.includes("[PRIVATE_VALUE]"));
  assert.deepEqual(ev.redactions, ["private_value"]);
  assert.equal(ev.evidence_id, `ev-${ev.content_digest}`);
});

test("state: logicalId, sourceIsSettled, computeLedgerCoverage, StateStore lock/evidence/legacy/publish", () => {
  assert.equal(logicalId("valid-id-1"), "valid-id-1");
  assert.throws(
    () => logicalId("INVALID_ID"),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_identifier",
  );

  const settledState = SourceStateSchema.parse({
    cursor: { pending: [], verification_pending: [], target: null },
    coverage: {
      state: "partial",
      sources: [{ source_id: "s1", collection_state: "partial", limitations: ["pdf_encrypted"] }],
    },
    fingerprint: "fp1",
  });
  assert.equal(sourceIsSettled(settledState), true);

  const ledger = AnalysisLedgerSchema.parse({
    sources: { s1: settledState },
    pending_analysis: ["ev-1"],
  });
  const ledCov = computeLedgerCoverage(ledger);
  assert.equal(ledCov.state, "partial");
  assert.equal(ledCov.pending_evidence_count, 1);

  const tmp = makeTempDir("tf-state-");
  try {
    const home = path.join(tmp, "home");
    const ws = Workspace.open(home);
    ws.save(
      RouteRegistrySchema.parse({
        state_dir_env: null,
        projects: [
          {
            project_id: "proj-1",
            title: "Project 1",
            context: "Context 1",
            sources: [{ source_id: "main", kind: "github", repository: "octo/repo" }],
          },
        ],
      }),
    );
    const cfg = ws.resolveConfig();
    const store = StateStore.open(cfg);
    assert.ok(fs.existsSync(path.join(cfg.state_root, "policy.json")));

    // Lock contention
    store.withLock("proj-1", () => {
      assert.throws(
        () => store.withLock("proj-1", () => undefined),
        (err: unknown) =>
          err instanceof TracefolioError && err.code === "project_locked" && err.exitCode === 3,
      );
    });

    // Put & read normal evidence
    const req = store.sourceRequest("proj-1", "main");
    const ev = makeEvidence(req, "rev1", "README.md", "Hello world");
    store.putEvidence(ev);
    const readBack = store.readEvidence(ev.evidence_id);
    assert.deepEqual(readBack, ev);

    // Read legacy pre-v0.2.3 evidence (missing evidence_type & supersedes_evidence_id)
    const legacyBody = {
      schema_version: "1.0.0",
      language: "en",
      project_id: "proj-1",
      source_id: "main",
      origin: "snapshot",
      revision: "rev0",
      source_relative_path: "README.md",
      payload: "Legacy content",
      attribution: "unverified",
      completeness: "complete",
      redactions: [],
      normalization: null,
      cells: [],
    };
    const legacyHash = digest(legacyBody);
    const legacyId = `ev-${legacyHash}`;
    const legacyRecord = {
      ...legacyBody,
      evidence_id: legacyId,
      content_digest: legacyHash,
    };
    fs.writeFileSync(
      path.join(cfg.state_root, "evidence", `${legacyId}.json`),
      `${canonicalJson(legacyRecord)}\n`,
      "utf8",
    );
    const parsedLegacy = store.readEvidence(legacyId);
    assert.equal(parsedLegacy.evidence_type, "code");
    assert.equal(parsedLegacy.supersedes_evidence_id, null);

    // Save & read state with 19-digit BigInt file_stats
    const st = AnalysisLedgerSchema.parse({
      collection_revision: 1,
      sources: {
        main: {
          cursor: { file_stats: { "README.md": [11, 1735455162123456789n] } },
          coverage: { state: "complete", sources: [{ source_id: "main", collection_state: "complete" }] },
          fingerprint: "fp",
        },
      },
      evidence_ids: [ev.evidence_id],
    });
    store.saveState("proj-1", st);
    const loadedState = store.readState("proj-1");
    assert.equal(loadedState.sources.main.cursor.file_stats["README.md"][1], 1735455162123456789n);

    // Publish generation + idempotent proposal_digest + effectiveWorks + workEvidenceRefs
    const work = WorkRecordSchema.parse({
      project_id: "proj-1",
      work_id: "w-1",
      record_revision: 1,
      title: "Work One",
      review_status: "user_reviewed",
      claims: [{ claim_id: "c-1", statement: "Built it", status: "observed", evidence_refs: [ev.evidence_id] }],
      provenance: { source_ids: ["main"], evidence_refs: [ev.evidence_id] },
    });
    assert.deepEqual([...workEvidenceRefs(work)], [ev.evidence_id]);

    const projectRec = ProjectRecordSchema.parse({
      project_id: "proj-1",
      record_revision: 1,
      title: "Project 1",
      summary: "Summary",
      source_ids: ["main"],
      work_ids: ["w-1"],
      evidence_ids: [ev.evidence_id],
      coverage: computeLedgerCoverage(loadedState),
    });

    const pub1 = store.publish("proj-1", null, projectRec, [work], loadedState, {
      proposalDigest: "prop-digest-1",
    });
    assert.equal(pub1.status, "published");

    const pub2 = store.publish("proj-1", null, projectRec, [work], loadedState, {
      proposalDigest: "prop-digest-1",
    });
    assert.equal(pub2.status, "noop");
    assert.equal(pub2.generation_id, pub1.generation_id);

    const gen = store.current("proj-1");
    assert.ok(gen);
    assert.equal(gen.generation_id, pub1.generation_id);
    assert.equal(gen.works.length, 1);

    const invalidatedLedger = AnalysisLedgerSchema.parse({
      ...store.readState("proj-1"),
      invalidated_work_ids: ["w-1"],
    });
    const eff = effectiveWorks(gen, invalidatedLedger);
    assert.equal(eff[0].review_status, "unreviewed");
    assert.equal(eff[0].claims[0].status, "needs_review");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("security regressions: dangling symlink escape, un-normalized rejectLinks, Windows drive-relative, fnmatch brackets, Thai boundaries, safePath NUL, logger", () => {
  // [CRITICAL-1] Dangling symlink / junction pointing to non-existent file outside root -> path_escape
  const tmp = makeTempDir("tf-sec-");
  try {
    const root = path.join(tmp, "repo");
    const outsideMissing = path.join(tmp, "outside-missing-dir");
    const sibling = path.join(tmp, "sibling");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });

    const danglingLink = path.join(root, "dangling");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outsideMissing, danglingLink, linkType);

    assert.throws(
      () => resolveAllowedPath(root, "dangling/secret.txt"),
      (err: unknown) => err instanceof TracefolioError && err.code === "path_escape",
    );

    // [IMPORTANT-1] Un-normalized ancestor path with '..' collapsing away a junction/symlink
    const realTarget = path.join(tmp, "real-dir");
    fs.mkdirSync(realTarget, { recursive: true });
    const junc = path.join(root, "junc");
    fs.symlinkSync(realTarget, junc, linkType);
    const traversalPath = `${junc}${path.sep}..${path.sep}sibling`;
    assert.throws(
      () => rejectLinks(traversalPath),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );

    // [IMPORTANT-2] Windows drive-relative paths like /foo/bar or \foo\bar rejected with unsafe_root
    if (process.platform === "win32") {
      for (const badWin of ["/foo/bar", "\\foo\\bar", "C:relative"]) {
        assert.throws(
          () => validateAbsoluteDir(badWin, { allowMissing: true }),
          (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
        );
      }
    }

    // [IMPORTANT-5] safePath rejects NUL byte; atomicWriteJson wraps mkdir errors into state_write_failed
    const home = path.join(tmp, "home");
    const ws = Workspace.open(home);
    const store = StateStore.open(ws.resolveConfig());
    assert.throws(
      () => store.safePath("projects", "bad\0id"),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_state_path",
    );

    const blockingFile = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blockingFile, "x", "utf8");
    assert.throws(
      () => atomicWriteJson(path.join(blockingFile, "child.json"), { a: 1 }),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "state_write_failed" &&
        !err.safeMessage.includes(blockingFile),
    );
    assert.throws(
      () => store.atomicJson(path.join(blockingFile, "child.json"), { a: 1 }),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "state_write_failed" &&
        !err.safeMessage.includes(blockingFile),
    );

    // [MINOR-1] Object.hasOwn guards against prototype keys like "toString" / "constructor"
    const fakeLedger = AnalysisLedgerSchema.parse({
      collection_revision: 0,
    });
    assert.equal(Object.hasOwn(fakeLedger.accepted_proposals, "toString"), false);

    // [MINOR-2] Workspace.load() enforces 32 MiB read budget without reading huge file
    const bigHome = path.join(tmp, "big-home");
    const bigWs = Workspace.open(bigHome);
    const fd = fs.openSync(bigWs.configPath, "w");
    try {
      fs.ftruncateSync(fd, 33554433);
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(
      () => bigWs.load(),
      (err: unknown) => err instanceof TracefolioError && err.code === "state_read_budget",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // [IMPORTANT-3] fnmatch bracket edge cases: []a], [!]], and reversed range [z-a]
  assert.equal(matchGlob("]", "[]a]"), true);
  assert.equal(matchGlob("a", "[]a]"), true);
  assert.equal(matchGlob("b", "[]a]"), false);
  assert.equal(matchGlob("x", "[!]]"), true);
  assert.equal(matchGlob("]", "[!]]"), false);
  assert.equal(matchGlob("a", "[z-a]"), false);

  // [IMPORTANT-4] Thai-adjacent redaction matches Python \b Unicode semantics
  const emptyPolicy: PrivacyPolicy = { literals: [], epoch: "redaction-v2" };
  const s1 = sanitizeText("รหัสghp_1234567890abcdef12345", emptyPolicy);
  assert.equal(s1.text, "รหัสghp_1234567890abcdef12345");
  assert.deepEqual(s1.redactions, []);

  const s2 = sanitizeText("ลิงก์https://example.com", emptyPolicy);
  assert.equal(s2.text, "ลิงก์[REDACTED_URL]");
  assert.deepEqual(s2.redactions, ["url"]);

  const s3 = sanitizeText("อีเมลalice@example.com", emptyPolicy);
  assert.equal(s3.text, "อีเมลalice@example.com");
  assert.deepEqual(s3.redactions, []);

  // [MINOR-4] stderr-only structured JSON logger
  const lines: string[] = [];
  const logger = createLogger("state", (line) => {
    lines.push(line);
  });
  logger.error("lock_failed", "project_locked");
  logEvent(
    { log_level: "INFO", module_name: "workspace", action: "open", error_code: null },
    (line) => {
      lines.push(line);
    },
  );
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith("\n"));
  const first = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(first.log_level, "ERROR");
  assert.equal(first.service_name, "tracefolio-mcp");
  assert.equal(first.module_name, "state");
  assert.equal(first.action, "lock_failed");
  assert.equal(first.error_code, "project_locked");
  assert.match(String(first.timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

  const second = JSON.parse(lines[1]) as Record<string, unknown>;
  assert.equal(second.log_level, "INFO");
  assert.equal(second.error_code, null);
});
