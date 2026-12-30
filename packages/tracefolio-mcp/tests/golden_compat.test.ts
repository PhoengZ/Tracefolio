/**
 * Pure-Node static golden compatibility tests guaranteeing permanent backward
 * compatibility with pre-existing Python-generated ~/.tracefolio/ workspaces,
 * evidence records, redaction epochs, fingerprints, 64-bit mtime_ns cursors,
 * and immutable Round 2+ generations (ADR-001 R1, R2, R4, R10).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseJsonLossless } from "../src/canonical.js";
import { amendWork } from "../src/editing.js";
import {
  computePolicyEpoch,
  projectFingerprint,
  sourceFingerprint,
} from "../src/fingerprints.js";
import { StateStore } from "../src/state.js";
import { inspectProject } from "../src/status.js";
import { Workspace } from "../src/workspace.js";
import { connectGithub, manageProject } from "../src/workspace_ops.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

// Frozen constants generated and verified directly by the legacy Python v0.2.5 runtime:
const GOLDEN_POLICY_EPOCH =
  "redaction-v2-dd3363f7192bd8c539af9edb81e1d8543c95b4c7801a872d0557c33fd9b11b5b";
const GOLDEN_GITHUB_SRC_FP =
  "7c0afc7509acb76a023f9827277eb23ad77d4ecfce432e255027b35b00481e91";
const GOLDEN_GITHUB_PROJ_FP =
  "a2af617539242a14b33c16890a3087e2e0ccb4162ead256f7cc4045ad1d9ca0e";

// Pre-v0.2.3 legacy EvidenceRecord (omits evidence_type="code" & supersedes_evidence_id)
// containing Thai text + non-BMP emoji, hashed by legacy Python v0.2.5 runtime.
const GOLDEN_LEGACY_EVIDENCE = {
  schema_version: "1.0.0",
  language: "en",
  project_id: "demo",
  source_id: "main",
  origin: "git_commit",
  revision: "abc1234",
  source_relative_path: "src/app.py",
  payload: "สรุปงาน 🚀\ndef solve(): return 42\n",
  attribution: "self",
  completeness: "complete",
  redactions: [],
  normalization: null,
  cells: [],
  content_digest: "0a5a6b7b4357435e7e96013b597afdad2ddad334e9946653cc0d7c0d02954acf",
  evidence_id: "ev-0a5a6b7b4357435e7e96013b597afdad2ddad334e9946653cc0d7c0d02954acf",
} as const;

test("R2 golden: multi-redact Thai + ASCII policy.json epoch matches legacy Python byte-for-byte", () => {
  const epoch = computePolicyEpoch(["secret-corp", "ความลับ", "abcd"]);
  assert.equal(epoch, GOLDEN_POLICY_EPOCH);
});

test("R4 golden: route & source fingerprints match legacy Python and avoid false configuration_changed", () => {
  const tmp = makeTempDir("tf-golden-fp-");
  try {
    const home = path.join(tmp, "tf-home");
    const ws = Workspace.open(home);
    connectGithub(ws, {
      repository: "example-org/demo-repo",
      projectId: "demo",
      title: "Demo",
      allowPrivate: false,
    });
    manageProject(ws, "update", {
      projectId: "demo",
      redactValues: ["secret-corp", "ความลับ", "abcd"],
    });
    const config = ws.resolveConfig({ requireLocalDirs: false });
    const proj = config.registry.projects[0];
    const src = proj.sources[0];

    assert.equal(config.policy.epoch, GOLDEN_POLICY_EPOCH);
    assert.equal(sourceFingerprint(config, proj, src), GOLDEN_GITHUB_SRC_FP);
    assert.equal(projectFingerprint(config, proj), GOLDEN_GITHUB_PROJ_FP);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R1 & R10 & Round 2+ golden: reads legacy pre-v0.2.3 ev-*.json, preserves 19-digit st_mtime_ns, and keeps Gen 1 immutable", async () => {
  const tmp = makeTempDir("tf-golden-state-");
  try {
    const home = path.join(tmp, "tf-home");
    const ws = Workspace.open(home);
    connectGithub(ws, {
      repository: "example-org/demo-repo",
      projectId: "demo",
      title: "Demo",
      allowPrivate: false,
    });
    manageProject(ws, "update", {
      projectId: "demo",
      redactValues: ["secret-corp", "ความลับ", "abcd"],
    });
    const config = ws.resolveConfig({ requireLocalDirs: false });
    const proj = config.registry.projects[0];

    // Seed a legacy Python-era state root with policy.json, pre-v0.2.3 ev-*.json,
    // 19-digit 64-bit st_mtime_ns in cursor.file_stats, and a user_reviewed Gen 1 work.
    const stateRoot = config.state_root;
    const evDir = path.join(stateRoot, "evidence");
    const gen1Dir = path.join(stateRoot, "projects", "demo", "generations", "gen-0001");
    const rev1Dir = path.join(stateRoot, "projects", "demo", "revisions", "rev-0001");
    fs.mkdirSync(evDir, { recursive: true });
    fs.mkdirSync(path.join(gen1Dir, "works"), { recursive: true });
    fs.mkdirSync(rev1Dir, { recursive: true });

    fs.writeFileSync(
      path.join(stateRoot, "policy.json"),
      JSON.stringify({ privacy_policy: GOLDEN_POLICY_EPOCH }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(evDir, `${GOLDEN_LEGACY_EVIDENCE.evidence_id}.json`),
      JSON.stringify(GOLDEN_LEGACY_EVIDENCE, null, 2),
      "utf8",
    );

    const legacyMtimeNs = "1735448400123456789"; // 19 digits (> Number.MAX_SAFE_INTEGER)
    const rawStateJson = `{
  "current_generation_id": "gen-0001",
  "collection_revision": 1,
  "route_fingerprint": "${GOLDEN_GITHUB_PROJ_FP}",
  "sources": {
    "main": {
      "cursor": {
        "schema_version": "1.0.0",
        "language": "en",
        "fingerprint": "${GOLDEN_GITHUB_SRC_FP}",
        "head": "abc1234",
        "file_stats": {
          "src/app.py": [${legacyMtimeNs}, 42]
        }
      },
      "coverage": {
        "state": "complete",
        "pending_evidence_count": 0,
        "sources": [
          {
            "source_id": "main",
            "revision": "abc1234",
            "collection_state": "complete",
            "analysis_state": "complete",
            "limitations": []
          }
        ]
      },
      "fingerprint": "${GOLDEN_GITHUB_SRC_FP}",
      "errors": []
    }
  },
  "evidence_ids": ["${GOLDEN_LEGACY_EVIDENCE.evidence_id}"],
  "pending_analysis": [],
  "invalidated_work_ids": [],
  "accepted_proposals": {},
  "analysis_exclusions": {},
  "reconciliation_sources": [],
  "review_evidence_by_work": {},
  "superseded_evidence": {},
  "retracted_evidence": {},
  "edit_history": []
}`;
    fs.writeFileSync(path.join(rev1Dir, "state.json"), rawStateJson, "utf8");

    const gen1Project = {
      schema_version: "1.0.0",
      language: "en",
      project_id: "demo",
      record_revision: 1,
      title: "Demo",
      summary: "Legacy Python-generated summary.",
      review_status: "user_reviewed",
      source_ids: ["main"],
      work_ids: ["solver"],
      evidence_ids: [GOLDEN_LEGACY_EVIDENCE.evidence_id],
      coverage: {
        state: "complete",
        pending_evidence_count: 0,
        sources: [
          {
            source_id: "main",
            revision: "abc1234",
            collection_state: "complete",
            analysis_state: "complete",
            limitations: [],
          },
        ],
      },
      unknowns: [],
      generated_at: "2026-01-15T10:00:00Z",
    };
    const gen1Work = {
      schema_version: "1.0.0",
      language: "en",
      project_id: "demo",
      work_id: "solver",
      title: "Deterministic solver",
      problem: "Legacy problem statement.",
      actions: ["Implemented solve()"],
      skills: [{ name: "Python", evidence_refs: [GOLDEN_LEGACY_EVIDENCE.evidence_id] }],
      claims: [
        {
          claim_id: "c1",
          statement: "Implemented deterministic solver.",
          status: "observed",
          evidence_refs: [GOLDEN_LEGACY_EVIDENCE.evidence_id],
          metric: null,
        },
      ],
      contribution: "self_authored",
      implementation_status: "implemented",
      analysis_status: "ready",
      review_status: "user_reviewed",
      record_revision: 1,
      unknowns: [],
      provenance: {
        source_ids: ["main"],
        evidence_refs: [GOLDEN_LEGACY_EVIDENCE.evidence_id],
        collection_ids: [],
        packet_ids: [],
      },
      generated_at: "2026-01-15T10:00:00Z",
    };
    const gen1WorkPath = path.join(gen1Dir, "works", "solver.json");
    const gen1WorkRawBefore = JSON.stringify(gen1Work, null, 2);
    fs.writeFileSync(path.join(gen1Dir, "project.json"), JSON.stringify(gen1Project, null, 2), "utf8");
    fs.writeFileSync(gen1WorkPath, gen1WorkRawBefore, "utf8");
    fs.writeFileSync(
      path.join(stateRoot, "projects", "demo", "CURRENT"),
      JSON.stringify({ revision_id: "rev-0001" }),
      "utf8",
    );

    // 1. Verify StateStore opens cleanly against legacy policy.json & verifies pre-v0.2.3 ev-*.json SHA-256
    const store = StateStore.open(config, { readOnly: true });
    const ev = store.readEvidence(GOLDEN_LEGACY_EVIDENCE.evidence_id);
    assert.equal(ev.evidence_id, GOLDEN_LEGACY_EVIDENCE.evidence_id);
    assert.equal(ev.evidence_type, "code");
    assert.equal(ev.supersedes_evidence_id, null);

    // 2. Verify inspectProject reports exact fingerprint match & preserves Gen 1 without route_changed
    const status = await inspectProject(store, proj);
    assert.equal(status.analysis_action, "reuse");
    assert.deepEqual(status.reasons, []);
    assert.equal(status.generation_id, "gen-0001");

    // 3. Verify 19-digit 64-bit st_mtime_ns survived lossless BigInt read
    const state = store.readState("demo");
    assert.equal(state.sources.main.cursor.file_stats["src/app.py"][0], 1735448400123456789n);

    // 4. Perform Round 2+ amendWork -> creates gen-0002 (record_revision=2), keeps Gen 1 untouched,
    //    and preserves 19-digit st_mtime_ns verbatim in the newly written revision state.json
    const rwStore = StateStore.open(config);
    const amended = amendWork(rwStore, "demo", "solver", {
      title: "Deterministic solver (amended)",
    });
    assert.equal(amended.record_revision, 2);
    assert.equal(amended.review_status, "user_reviewed");
    assert.equal(amended.previous_generation_id, "gen-0001");
    assert.notEqual(amended.generation_id, "gen-0001");
    assert.equal(fs.readFileSync(gen1WorkPath, "utf8"), gen1WorkRawBefore);

    const pointer = JSON.parse(
      fs.readFileSync(path.join(stateRoot, "projects", "demo", "CURRENT"), "utf8"),
    );
    const latestStateRaw = fs.readFileSync(
      path.join(stateRoot, "projects", "demo", "revisions", pointer.revision_id, "state.json"),
      "utf8",
    );
    assert.ok(
      latestStateRaw.includes(legacyMtimeNs),
      "19-digit st_mtime_ns must survive re-serialization verbatim without float rounding",
    );
    const reparsed = parseJsonLossless(latestStateRaw) as Record<string, unknown>;
    assert.ok(reparsed);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
