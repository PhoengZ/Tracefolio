import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { digest, evidenceDigestBody } from "../src/canonical.js";
import { utcNow } from "../src/contracts/common.js";
import { EvidenceRecordSchema, type EvidenceRecord } from "../src/contracts/evidence.js";
import {
  ProjectRecordSchema,
  WorkRecordSchema,
  type ProjectRecord,
  type WorkRecord,
} from "../src/contracts/knowledge.js";
import {
  addEvidence,
  amendWork,
  removeWork,
  reopenWork,
  retractEvidence,
  reviewWork,
  updateEvidence,
} from "../src/editing.js";
import { TracefolioError } from "../src/errors.js";
import { StateStore } from "../src/state.js";
import { Workspace } from "../src/workspace.js";
import { connectDirectory, manageProject } from "../src/workspace_ops.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function makeCodeEvidence(
  projectId: string,
  sourceId: string,
  relPath: string,
  payload: string,
): EvidenceRecord {
  const rec = EvidenceRecordSchema.parse({
    evidence_id: "pending",
    content_digest: "pending",
    project_id: projectId,
    source_id: sourceId,
    origin: "snapshot",
    revision: "rev-001",
    source_relative_path: relPath,
    payload,
    attribution: "self",
    evidence_type: "code",
    completeness: "complete",
    redactions: [],
    normalization: null,
    cells: [],
    supersedes_evidence_id: null,
  });
  const h = digest(evidenceDigestBody(rec));
  rec.evidence_id = `ev-${h}`;
  rec.content_digest = h;
  return rec;
}

interface Fixture {
  dir: string;
  ws: Workspace;
  store: StateStore;
  projectId: string;
  otherProjectId: string;
  codeEv: EvidenceRecord;
  otherCodeEv: EvidenceRecord;
  gen1Id: string;
  workId: string;
}

function setupFixture(options: { reviewStatus?: "unreviewed" | "user_reviewed" } = {}): Fixture {
  const reviewStatus = options.reviewStatus ?? "unreviewed";
  const dir = makeTempDir("tf-editing-");
  const ws = Workspace.open(path.join(dir, "tf-home"));

  const srcA = path.join(dir, "proj-a");
  const srcB = path.join(dir, "proj-b");
  fs.mkdirSync(srcA);
  fs.mkdirSync(srcB);
  fs.writeFileSync(path.join(srcA, "router.py"), "def route(q):\n    return 'sql'\n", "utf8");
  fs.writeFileSync(path.join(srcB, "other.py"), "x = 2\n", "utf8");

  connectDirectory(ws, { path: srcA, projectId: "rag-router", title: "RAG Router" });
  connectDirectory(ws, { path: srcB, projectId: "other-proj", title: "Other Project" });
  manageProject(ws, "update", { redactValues: ["acme-secret-corp"] });

  const store = StateStore.open(ws.resolveConfig());
  const codeEv = makeCodeEvidence("rag-router", "main", "router.py", "def route(q): return 'sql'");
  const otherCodeEv = makeCodeEvidence("other-proj", "main", "other.py", "x = 2");
  store.putEvidence(codeEv);
  store.putEvidence(otherCodeEv);

  const ledger = store.readState("rag-router");
  ledger.evidence_ids = [codeEv.evidence_id];

  const workId = "checkpoint";
  const work: WorkRecord = WorkRecordSchema.parse({
    project_id: "rag-router",
    work_id: workId,
    record_revision: 1,
    title: "RAG Query Router",
    problem: "Route queries accurately.",
    actions: ["Implemented SQL route"],
    skills: [{ name: "Python", evidence_refs: [codeEv.evidence_id] }],
    claims: [
      {
        claim_id: "router-impl",
        statement: "Implemented deterministic SQL routing.",
        status: "observed",
        evidence_refs: [codeEv.evidence_id],
        metric: null,
      },
    ],
    contribution: "self_authored",
    implementation_status: "implemented",
    analysis_status: "ready",
    review_status: reviewStatus,
    unknowns: [],
    provenance: {
      source_ids: ["main"],
      evidence_refs: [codeEv.evidence_id],
      collection_ids: ["col-1"],
      packet_ids: ["pkt-1"],
    },
    generated_at: utcNow(),
  });

  const project: ProjectRecord = ProjectRecordSchema.parse({
    project_id: "rag-router",
    record_revision: 1,
    title: "RAG Router",
    summary: "Deterministic query router.",
    review_status: reviewStatus,
    source_ids: ["main"],
    work_ids: [workId],
    evidence_ids: [codeEv.evidence_id],
    coverage: { state: "complete", pending_evidence_count: 0, sources: [] },
    unknowns: [],
    generated_at: utcNow(),
  });

  const pub = store.publish("rag-router", null, project, [work], ledger);
  return {
    dir,
    ws,
    store,
    projectId: "rag-router",
    otherProjectId: "other-proj",
    codeEv,
    otherCodeEv,
    gen1Id: pub.generation_id,
    workId,
  };
}

test("addEvidence persists redacted user_note/measurement/deployment and validates inputs", () => {
  const fx = setupFixture();
  try {
    const secretTok = `ghp_${"Z".repeat(36)}`;
    const res = addEvidence(fx.store, fx.projectId, {
      payload: `  Measured 99.1% pass rate at acme-secret-corp with token ${secretTok}  `,
      evidenceType: "measurement",
      relativePath: "benchmarks/eval.md",
      reason: `benchmark from ${secretTok}`,
    });

    assert.equal(res.status, "added");
    assert.equal(res.project_id, fx.projectId);
    assert.equal(res.evidence_type, "measurement");
    assert.equal(res.supersedes_evidence_id, null);
    assert.deepEqual(res.affected_work_ids, []);
    assert.equal(res.generation_id, fx.gen1Id);
    assert.match(res.evidence_id, /^ev-[0-9a-f]{64}$/);

    const stored = fx.store.readEvidence(res.evidence_id);
    assert.equal(stored.origin, "user_note");
    assert.equal(stored.attribution, "self");
    assert.equal(stored.evidence_type, "measurement");
    assert.equal(stored.source_relative_path, "benchmarks/eval.md");
    assert.equal(stored.payload.includes(secretTok), false);
    assert.equal(stored.payload.includes("acme-secret-corp"), false);
    assert.ok(stored.payload.includes("[REDACTED_CREDENTIAL]"));
    assert.ok(stored.payload.includes("[PRIVATE_VALUE]"));
    assert.deepEqual(stored.redactions, ["credential", "private_value"]);

    const ledger = fx.store.readState(fx.projectId);
    assert.ok(ledger.evidence_ids.includes(res.evidence_id));
    assert.equal(ledger.edit_history.length, 1);
    assert.equal(ledger.edit_history[0].action, "add_evidence");
    assert.equal(String(ledger.edit_history[0].reason).includes(secretTok), false);

    // Default evidenceType is user_note; deployment also accepted
    const noteRes = addEvidence(fx.store, fx.projectId, { payload: "Arch decision note" });
    assert.equal(noteRes.evidence_type, "user_note");
    const depRes = addEvidence(fx.store, fx.projectId, {
      payload: "Deployed to prod",
      evidenceType: "deployment",
    });
    assert.equal(depRes.evidence_type, "deployment");

    // Validation guards
    assert.throws(
      () => addEvidence(fx.store, fx.projectId, { payload: "   " }),
      (e: unknown) => e instanceof TracefolioError && e.code === "invalid_evidence",
    );
    assert.throws(
      () =>
        addEvidence(fx.store, fx.projectId, {
          payload: "ok",
          evidenceType: "code" as unknown as "user_note",
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "invalid_evidence_type",
    );
    assert.throws(
      () => addEvidence(fx.store, "no-such-project", { payload: "ok" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "unknown_project",
    );
    assert.throws(
      () => addEvidence(fx.store, fx.projectId, { payload: "ok", sourceId: "unknown-src" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "unknown_source",
    );
    for (const badRel of ["/abs/path", "a\\b", "C:file", "a/../b", "a\0b"]) {
      assert.throws(
        () => addEvidence(fx.store, fx.projectId, { payload: "ok", relativePath: badRel }),
        (e: unknown) => e instanceof TracefolioError && e.code === "invalid_evidence",
        `Expected invalid_evidence for relativePath=${badRel}`,
      );
    }
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("updateEvidence supersedes user_note, rewrites work refs in new generation, and rejects code evidence", () => {
  const fx = setupFixture({ reviewStatus: "user_reviewed" });
  try {
    const added = addEvidence(fx.store, fx.projectId, {
      payload: "Measured p95 latency 420ms across 5,000 queries.",
      evidenceType: "measurement",
    });
    const evV1 = added.evidence_id;

    // Attach evV1 to work claims, metric, skills, and simulate pending_analysis & review_evidence_by_work
    const amendRes = amendWork(fx.store, fx.projectId, fx.workId, {
      skills: [
        { name: "Python", evidence_refs: [fx.codeEv.evidence_id] },
        { name: "Benchmarking", evidence_refs: [evV1] },
      ],
      claims: [
        {
          claim_id: "router-impl",
          statement: "Implemented SQL routing.",
          status: "observed",
          evidence_refs: [fx.codeEv.evidence_id],
        },
        {
          claim_id: "router-p95",
          statement: "Achieved 420ms p95 latency.",
          status: "user_asserted",
          evidence_refs: [evV1],
          metric: {
            value: "420",
            unit: "ms",
            scope: "5,000 production queries",
            evidence_refs: [evV1],
          },
        },
      ],
      reviewStatus: "user_reviewed",
    });
    const gen2Id = amendRes.generation_id;

    // Seed pending_analysis and review_evidence_by_work with evV1
    const preLedger = fx.store.readState(fx.projectId);
    preLedger.pending_analysis.push(evV1);
    preLedger.review_evidence_by_work[fx.workId] = [fx.codeEv.evidence_id, evV1];
    fx.store.saveState(fx.projectId, preLedger);

    // Update user_note evidence -> supersedes evV1 and publishes Gen 3
    const upd = updateEvidence(fx.store, fx.projectId, evV1, {
      payload: "Corrected p95 latency 390ms across 5,000 queries.",
      reason: "Warm-cache run",
    });
    assert.equal(upd.status, "updated");
    assert.equal(upd.supersedes_evidence_id, evV1);
    assert.deepEqual(upd.affected_work_ids, [fx.workId]);
    assert.equal(upd.evidence_type, "measurement");
    assert.notEqual(upd.evidence_id, evV1);
    assert.notEqual(upd.generation_id, gen2Id);

    // Gen 1 and Gen 2 files remain untouched on disk
    const gen1WorkPath = path.join(
      fx.ws.stateRoot,
      "projects",
      fx.projectId,
      "generations",
      fx.gen1Id,
      "works",
      `${fx.workId}.json`,
    );
    const gen2WorkPath = path.join(
      fx.ws.stateRoot,
      "projects",
      fx.projectId,
      "generations",
      gen2Id,
      "works",
      `${fx.workId}.json`,
    );
    assert.equal(JSON.parse(fs.readFileSync(gen1WorkPath, "utf8")).record_revision, 1);
    assert.equal(JSON.parse(fs.readFileSync(gen2WorkPath, "utf8")).record_revision, 2);

    // Current generation has rewritten refs & record_revision == 3
    const gen3 = fx.store.current(fx.projectId)!;
    assert.equal(gen3.generation_id, upd.generation_id);
    const work3 = gen3.work(fx.workId);
    assert.equal(work3.record_revision, 3);
    assert.equal(work3.review_status, "user_reviewed");
    const p95 = work3.claims.find((c) => c.claim_id === "router-p95")!;
    assert.deepEqual(p95.evidence_refs, [upd.evidence_id]);
    assert.deepEqual(p95.metric!.evidence_refs, [upd.evidence_id]);
    assert.deepEqual(
      work3.skills.find((s) => s.name === "Benchmarking")!.evidence_refs,
      [upd.evidence_id],
    );
    assert.equal(work3.provenance.evidence_refs.includes(evV1), false);
    assert.equal(work3.provenance.evidence_refs.includes(upd.evidence_id), true);

    const postLedger = fx.store.readState(fx.projectId);
    assert.equal(postLedger.superseded_evidence[evV1], upd.evidence_id);
    assert.equal(postLedger.pending_analysis.includes(evV1), false);
    assert.deepEqual(postLedger.review_evidence_by_work[fx.workId], [
      fx.codeEv.evidence_id,
      upd.evidence_id,
    ]);

    // Reject superseding collected code evidence (both via updateEvidence and addEvidence)
    assert.throws(
      () => updateEvidence(fx.store, fx.projectId, fx.codeEv.evidence_id, { payload: "hack" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "immutable_source_evidence",
    );
    assert.throws(
      () =>
        addEvidence(fx.store, fx.projectId, {
          payload: "hack",
          supersedesEvidenceId: fx.codeEv.evidence_id,
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "immutable_source_evidence",
    );

    // Reject updating an already-superseded ID
    assert.throws(
      () => updateEvidence(fx.store, fx.projectId, evV1, { payload: "stale supersede" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "evidence_superseded",
    );

    // Reject foreign project evidence
    assert.throws(
      () => updateEvidence(fx.store, fx.projectId, fx.otherCodeEv.evidence_id, { payload: "x" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "foreign_evidence",
    );

    // Superseding an unreferenced user_note does NOT publish a new generation
    const unref = addEvidence(fx.store, fx.projectId, { payload: "Unreferenced note v1" });
    const unrefUpd = updateEvidence(fx.store, fx.projectId, unref.evidence_id, {
      payload: "Unreferenced note v2",
    });
    assert.equal(unrefUpd.status, "updated");
    assert.deepEqual(unrefUpd.affected_work_ids, []);
    assert.equal(unrefUpd.generation_id, upd.generation_id);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("retractEvidence strips claims/code-only metrics, downgrades review_status, and keeps prior generation intact", () => {
  const fx = setupFixture({ reviewStatus: "user_reviewed" });
  try {
    const meas1 = addEvidence(fx.store, fx.projectId, {
      payload: "Benchmark 99.1% pass rate",
      evidenceType: "measurement",
    }).evidence_id;
    const meas2 = addEvidence(fx.store, fx.projectId, {
      payload: "Second independent benchmark 98.5%",
      evidenceType: "measurement",
    }).evidence_id;

    const amended = amendWork(fx.store, fx.projectId, fx.workId, {
      skills: [
        { name: "Python", evidence_refs: [fx.codeEv.evidence_id] },
        { name: "EvalOnly", evidence_refs: [meas1] },
      ],
      claims: [
        {
          claim_id: "dual-ref-claim",
          statement: "99.1% pass rate backed by code + meas1.",
          status: "observed",
          evidence_refs: [fx.codeEv.evidence_id, meas1],
          metric: {
            value: "99.1",
            unit: "percent",
            scope: "100-case eval",
            evidence_refs: [fx.codeEv.evidence_id, meas1],
          },
        },
        {
          claim_id: "sole-ref-claim",
          statement: "Backed solely by meas1.",
          status: "user_asserted",
          evidence_refs: [meas1],
        },
        {
          claim_id: "multi-meas-claim",
          statement: "Backed by both meas1 and meas2.",
          status: "observed",
          evidence_refs: [meas1, meas2],
          metric: {
            value: "98.5",
            unit: "percent",
            scope: "combined eval",
            evidence_refs: [meas1, meas2],
          },
        },
      ],
      reviewStatus: "user_reviewed",
    });
    const genBeforeRetract = amended.generation_id;

    const ret = retractEvidence(fx.store, fx.projectId, meas1, {
      reason: "Invalidated by acme-secret-corp audit",
    });
    assert.equal(ret.status, "retracted");
    assert.deepEqual(ret.affected_work_ids, [fx.workId]);
    assert.notEqual(ret.generation_id, genBeforeRetract);

    // Prior generation untouched
    const prevWorkPath = path.join(
      fx.ws.stateRoot,
      "projects",
      fx.projectId,
      "generations",
      genBeforeRetract,
      "works",
      `${fx.workId}.json`,
    );
    assert.equal(JSON.parse(fs.readFileSync(prevWorkPath, "utf8")).claims.length, 3);

    const genAfter = fx.store.current(fx.projectId)!;
    assert.equal(genAfter.project.review_status, "unreviewed");
    const workAfter = genAfter.work(fx.workId);
    assert.equal(workAfter.review_status, "unreviewed");
    assert.equal(workAfter.analysis_status, "partial");

    // sole-ref-claim removed; dual-ref-claim keeps codeEv ref but metric is dropped; multi-meas-claim keeps metric with meas2
    assert.deepEqual(
      workAfter.claims.map((c) => c.claim_id),
      ["dual-ref-claim", "multi-meas-claim"],
    );
    const dualClaim = workAfter.claims.find((c) => c.claim_id === "dual-ref-claim")!;
    assert.deepEqual(dualClaim.evidence_refs, [fx.codeEv.evidence_id]);
    assert.equal(dualClaim.metric, null);

    const multiClaim = workAfter.claims.find((c) => c.claim_id === "multi-meas-claim")!;
    assert.deepEqual(multiClaim.evidence_refs, [meas2]);
    assert.deepEqual(multiClaim.metric!.evidence_refs, [meas2]);

    // EvalOnly skill dropped
    assert.deepEqual(
      workAfter.skills.map((s) => s.name),
      ["Python"],
    );
    assert.equal(workAfter.provenance.evidence_refs.includes(meas1), false);

    // Retraction & dropped-metric unknowns recorded with redacted reason
    assert.ok(workAfter.unknowns.some((u) => u.includes("[PRIVATE_VALUE]") && u.includes(meas1)));
    assert.ok(workAfter.unknowns.some((u) => u.includes("dual-ref-claim")));

    // Cannot update retracted evidence or cite it in amendWork
    assert.throws(
      () => updateEvidence(fx.store, fx.projectId, meas1, { payload: "revive" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "evidence_retracted",
    );
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          claims: [
            {
              claim_id: "bad",
              statement: "Uses retracted",
              status: "observed",
              evidence_refs: [meas1],
            },
          ],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "evidence_retracted",
    );

    // Subsequent title-only amend succeeds without measurement_unverified
    const cleanAmend = amendWork(fx.store, fx.projectId, fx.workId, {
      title: "Cleaned Router",
      reviewStatus: "user_reviewed",
    });
    assert.equal(cleanAmend.status, "amended");

    // Foreign evidence rejected
    assert.throws(
      () => retractEvidence(fx.store, fx.projectId, fx.otherCodeEv.evidence_id),
      (e: unknown) => e instanceof TracefolioError && e.code === "foreign_evidence",
    );
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("amendWork enforces metric guard, validates refs, sanitizes text, and clears invalidation", () => {
  const fx = setupFixture({ reviewStatus: "user_reviewed" });
  try {
    // Reject Claim.metric referencing only code evidence
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          claims: [
            {
              claim_id: "code-only-metric",
              statement: "Claims 99% from code only.",
              status: "observed",
              evidence_refs: [fx.codeEv.evidence_id],
              metric: {
                value: "99",
                unit: "percent",
                scope: "unverified",
                evidence_refs: [fx.codeEv.evidence_id],
              },
            },
          ],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "measurement_unverified",
    );

    // Reject foreign and dangling evidence refs
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          claims: [
            {
              claim_id: "foreign",
              statement: "Foreign ref",
              status: "observed",
              evidence_refs: [fx.otherCodeEv.evidence_id],
            },
          ],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "foreign_evidence",
    );
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          claims: [
            {
              claim_id: "dangling",
              statement: "Missing ref",
              status: "observed",
              evidence_refs: [`ev-${"0".repeat(64)}`],
            },
          ],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "state_read_failed",
    );

    // Reject blank title and invalid claims/skills payloads
    assert.throws(
      () => amendWork(fx.store, fx.projectId, fx.workId, { title: "   " }),
      (e: unknown) => e instanceof TracefolioError && e.code === "invalid_arguments",
    );
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          skills: [{ name: "", evidence_refs: [] }],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "invalid_arguments",
    );
    assert.throws(
      () =>
        amendWork(fx.store, fx.projectId, fx.workId, {
          claims: [{ claim_id: "BAD ID", statement: "x", status: "observed", evidence_refs: [] }],
        }),
      (e: unknown) => e instanceof TracefolioError && e.code === "invalid_arguments",
    );

    // Reopen first so work is invalidated, then amend with user_reviewed to clear invalidation
    reopenWork(fx.store, fx.projectId, fx.workId, { reason: "Needs refresh" });
    assert.ok(fx.store.readState(fx.projectId).invalidated_work_ids.includes(fx.workId));

    const res = amendWork(fx.store, fx.projectId, fx.workId, {
      title: "Router for acme-secret-corp",
      problem: "Contact dev@example.invalid about routing.",
      actions: ["Built router at https://internal.example.invalid/app"],
      unknowns: ["Check acme-secret-corp SLA"],
      contribution: "collaborative",
      implementationStatus: "deployed",
      analysisStatus: "ready",
      projectSummary: "Updated summary for acme-secret-corp",
      reviewStatus: "user_reviewed",
      reason: "Confirmed after review",
    });

    assert.equal(res.status, "amended");
    assert.equal(res.review_status, "user_reviewed");
    assert.equal(res.record_revision, 3);
    assert.equal(fx.store.readState(fx.projectId).invalidated_work_ids.includes(fx.workId), false);

    const cur = fx.store.current(fx.projectId)!;
    assert.equal(cur.project.summary, "Updated summary for [PRIVATE_VALUE]");
    const w = cur.work(fx.workId);
    assert.equal(w.title, "Router for [PRIVATE_VALUE]");
    assert.equal(w.problem, "Contact [REDACTED_EMAIL] about routing.");
    assert.deepEqual(w.actions, ["Built router at [REDACTED_URL]"]);
    assert.deepEqual(w.unknowns, ["Check [PRIVATE_VALUE] SLA"]);
    assert.equal(w.contribution, "collaborative");
    assert.equal(w.implementation_status, "deployed");
    assert.equal(w.analysis_status, "ready");
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("reviewWork, reopenWork, and removeWork enforce lifecycle transitions and immutability", () => {
  const fx = setupFixture({ reviewStatus: "unreviewed" });
  try {
    // 1. reviewWork confirms unreviewed -> user_reviewed
    const rev1 = reviewWork(fx.store, fx.projectId, fx.workId, {
      reviewStatus: "user_reviewed",
      reason: "Verified Round 1",
    });
    assert.equal(rev1.status, "reviewed");
    assert.equal(rev1.record_revision, 2);
    assert.equal(rev1.review_status, "user_reviewed");
    assert.notEqual(rev1.generation_id, fx.gen1Id);
    assert.equal(fx.store.current(fx.projectId)!.project.review_status, "user_reviewed");

    // 2. reviewWork noop when status unchanged (no new generation published)
    const noop = reviewWork(fx.store, fx.projectId, fx.workId, {
      reviewStatus: "user_reviewed",
    });
    assert.equal(noop.status, "noop");
    assert.equal(noop.generation_id, rev1.generation_id);
    assert.equal(noop.record_revision, 2);

    // 3. reopenWork resets work and invalidates it; reviewWork rejects confirming invalidated work
    const reop = reopenWork(fx.store, fx.projectId, fx.workId, { reason: "Re-analyze" });
    assert.equal(reop.status, "reopened");
    assert.equal(reop.record_revision, 3);
    assert.equal(reop.review_status, "unreviewed");
    assert.notEqual(reop.generation_id, rev1.generation_id);
    assert.deepEqual(fx.store.readState(fx.projectId).invalidated_work_ids, [fx.workId]);
    assert.equal(fx.store.current(fx.projectId)!.work(fx.workId).analysis_status, "partial");

    assert.throws(
      () => reviewWork(fx.store, fx.projectId, fx.workId, { reviewStatus: "user_reviewed" }),
      (e: unknown) => e instanceof TracefolioError && e.code === "work_invalidated",
    );

    // 4. removeWork drops work from current generation while prior generations remain intact
    const rem = removeWork(fx.store, fx.projectId, fx.workId, { reason: "Obsolete" });
    assert.equal(rem.status, "removed");
    assert.equal(rem.previous_generation_id, reop.generation_id);
    assert.notEqual(rem.generation_id, reop.generation_id);
    assert.deepEqual(fx.store.current(fx.projectId)!.works, []);
    assert.deepEqual(fx.store.current(fx.projectId)!.project.work_ids, []);
    assert.deepEqual(fx.store.readState(fx.projectId).invalidated_work_ids, []);

    const gen1WorkPath = path.join(
      fx.ws.stateRoot,
      "projects",
      fx.projectId,
      "generations",
      fx.gen1Id,
      "works",
      `${fx.workId}.json`,
    );
    assert.equal(fs.existsSync(gen1WorkPath), true);

    // Unknown work & no_generation errors
    assert.throws(
      () => reviewWork(fx.store, fx.projectId, "missing-work"),
      (e: unknown) => e instanceof TracefolioError && e.code === "unknown_work",
    );
    assert.throws(
      () => reopenWork(fx.store, fx.otherProjectId, "w1"),
      (e: unknown) => e instanceof TracefolioError && e.code === "no_generation",
    );
    assert.throws(
      () => removeWork(fx.store, fx.otherProjectId, "w1"),
      (e: unknown) => e instanceof TracefolioError && e.code === "no_generation",
    );
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("all 7 editing mutations fail with project_locked (exit 3) under lock contention", () => {
  const fx = setupFixture({ reviewStatus: "unreviewed" });
  try {
    const noteId = addEvidence(fx.store, fx.projectId, { payload: "Initial note" }).evidence_id;

    // Hold project lock externally
    const lockPath = fx.store.safePath("locks", fx.projectId);
    fs.mkdirSync(lockPath, { recursive: true });

    const assertLocked = (fn: () => unknown, label: string) => {
      assert.throws(
        fn,
        (e: unknown) =>
          e instanceof TracefolioError && e.code === "project_locked" && e.exitCode === 3,
        `Expected project_locked for ${label}`,
      );
    };

    assertLocked(() => addEvidence(fx.store, fx.projectId, { payload: "x" }), "addEvidence");
    assertLocked(
      () => updateEvidence(fx.store, fx.projectId, noteId, { payload: "y" }),
      "updateEvidence",
    );
    assertLocked(() => retractEvidence(fx.store, fx.projectId, noteId), "retractEvidence");
    assertLocked(
      () => amendWork(fx.store, fx.projectId, fx.workId, { title: "New" }),
      "amendWork",
    );
    assertLocked(
      () => reviewWork(fx.store, fx.projectId, fx.workId, { reviewStatus: "user_reviewed" }),
      "reviewWork",
    );
    assertLocked(() => reopenWork(fx.store, fx.projectId, fx.workId), "reopenWork");
    assertLocked(() => removeWork(fx.store, fx.projectId, fx.workId), "removeWork");
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("editing writes zero stdout and leaks no user payloads or secrets to stderr", () => {
  const fx = setupFixture({ reviewStatus: "unreviewed" });
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  try {
    const secretPayload = "ULTRA-SECRET-BENCHMARK-9991 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const ev = addEvidence(fx.store, fx.projectId, {
      payload: secretPayload,
      evidenceType: "measurement",
    });
    const upd = updateEvidence(fx.store, fx.projectId, ev.evidence_id, {
      payload: "UPDATED-SECRET-PAYLOAD-9992",
    });
    reviewWork(fx.store, fx.projectId, fx.workId, { reviewStatus: "user_reviewed" });
    amendWork(fx.store, fx.projectId, fx.workId, { title: "SECRET-TITLE-9993" });
    retractEvidence(fx.store, fx.projectId, upd.evidence_id, { reason: "SECRET-REASON-9994" });
    reopenWork(fx.store, fx.projectId, fx.workId);
    removeWork(fx.store, fx.projectId, fx.workId);

    assert.equal(stdoutChunks.join(""), "");
    const stderrOut = stderrChunks.join("");
    assert.ok(stderrOut.includes('"module_name":"editing"'));
    assert.equal(stderrOut.includes("ULTRA-SECRET-BENCHMARK-9991"), false);
    assert.equal(stderrOut.includes("UPDATED-SECRET-PAYLOAD-9992"), false);
    assert.equal(stderrOut.includes("SECRET-TITLE-9993"), false);
    assert.equal(stderrOut.includes("SECRET-REASON-9994"), false);
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
