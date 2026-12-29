"""Cross-language Python <-> TypeScript Wave 3 Editing Engine Parity tests.

Verifies bidirectional Round-Trip compatibility between ``src/tracefolio/editing.py``
and ``packages/tracefolio-mcp/src/editing.ts`` in isolated ``tmp_path`` homes:
- Python creates Gen 1 (with a ``user_reviewed`` work and an ``unreviewed`` work)
  -> TS runs all 7 editing actions (``addEvidence``, ``amendWork``, ``updateEvidence``,
  ``retractEvidence``, ``reviewWork``, ``reopenWork``, ``removeWork``)
  -> Python ``StateStore.read_state()``, ``read_evidence()``, ``current()``, and
  ``summarize_portfolio()`` read EVERY generation cleanly with zero errors and Gen 1
  remains byte-for-byte intact on disk.
- Bidirectional continuation: Python performs Round 2+ mutations on TS-created state &
  evidence -> TS ``StateStore`` and ``summarizePortfolio`` read identically.
- Cross-language ``state/locks/<project_id>`` contention works in both directions.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from tracefolio import editing as py_editing
from tracefolio.collection import project_fingerprint
from tracefolio.contracts.common import Coverage, SourceCoverage, utc_now
from tracefolio.contracts.evidence import EvidenceRecord, SourceCursor
from tracefolio.contracts.knowledge import Claim, ProjectRecord, Provenance, Skill, WorkRecord
from tracefolio.errors import TracefolioError
from tracefolio.portfolio import brief_portfolio, summarize_portfolio
from tracefolio.sources.base import digest, evidence_digest_body
from tracefolio.state import SourceState, StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute an ESM snippet against packages/tracefolio-mcp via Node + tsx."""
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS runner exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def _seed_python_gen1(tmp_path: Path) -> tuple[Workspace, StateStore, str, str, str]:
    """Create a valid Python workspace + Gen 1 (work-a user_reviewed, work-b unreviewed)."""
    home = tmp_path / "tf-home"
    src_dir = tmp_path / "rag-router"
    src_dir.mkdir()
    (src_dir / "router.py").write_text("def route(q: str) -> str:\n    return 'sql'\n", encoding="utf-8")

    ws = Workspace.open(home)
    ws.connect_directory(
        path=str(src_dir),
        project_id="rag-router",
        title="RAG Query Router",
        context="Deterministic query router.",
    )
    ws.manage_project("update", redact_values=["acme-secret-corp", "รหัสลับ-ไทย"])

    cfg = ws.resolve_config()
    store = StateStore.open(cfg)
    route = cfg.registry.projects[0]

    code_rec = EvidenceRecord(
        evidence_id="pending",
        content_digest="pending",
        project_id="rag-router",
        source_id="main",
        origin="snapshot",
        revision="snap-001",
        source_relative_path="router.py",
        payload="def route(q: str) -> str:\n    return 'sql'\n",
        attribution="self",
        evidence_type="code",
        completeness="complete",
        redactions=[],
        normalization=None,
        cells=[],
        supersedes_evidence_id=None,
    )
    h = digest(evidence_digest_body(code_rec))
    code_rec.evidence_id = "ev-" + h
    code_rec.content_digest = h
    store.put_evidence(code_rec)

    fp = project_fingerprint(cfg, route)
    ledger = store.read_state("rag-router")
    ledger.route_fingerprint = fp
    ledger.collection_revision = 1
    ledger.evidence_ids = [code_rec.evidence_id]
    ledger.sources["main"] = SourceState(
        cursor=SourceCursor(head="snap-001"),
        coverage=Coverage(
            state="complete",
            sources=[
                SourceCoverage(
                    source_id="main",
                    revision="snap-001",
                    collection_state="complete",
                    analysis_state="complete",
                )
            ],
        ),
        fingerprint=fp,
    )
    store.save_state("rag-router", ledger)

    work_a = WorkRecord(
        project_id="rag-router",
        work_id="work-a",
        record_revision=1,
        title="Deterministic SQL Router",
        problem="Route queries deterministically.",
        actions=["Implemented SQL router"],
        skills=[Skill(name="Python", evidence_refs=[code_rec.evidence_id])],
        claims=[
            Claim(
                claim_id="router-impl",
                statement="Implemented deterministic SQL routing.",
                status="observed",
                evidence_refs=[code_rec.evidence_id],
            )
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        unknowns=[],
        provenance=Provenance(
            source_ids=["main"],
            evidence_refs=[code_rec.evidence_id],
            collection_ids=["col-1"],
            packet_ids=["pkt-1"],
        ),
        generated_at=utc_now(),
    )
    work_b = WorkRecord(
        project_id="rag-router",
        work_id="work-b",
        record_revision=1,
        title="Secondary Draft Work",
        problem="Draft scope.",
        actions=["Initial draft"],
        skills=[Skill(name="Python", evidence_refs=[code_rec.evidence_id])],
        claims=[
            Claim(
                claim_id="draft-claim",
                statement="Initial draft routing component.",
                status="observed",
                evidence_refs=[code_rec.evidence_id],
            )
        ],
        contribution="self_authored",
        implementation_status="prototype",
        analysis_status="ready",
        review_status="unreviewed",
        unknowns=[],
        provenance=Provenance(
            source_ids=["main"],
            evidence_refs=[code_rec.evidence_id],
            collection_ids=["col-1"],
            packet_ids=["pkt-1"],
        ),
        generated_at=utc_now(),
    )

    project = ProjectRecord(
        project_id="rag-router",
        record_revision=1,
        title="RAG Query Router",
        summary="Deterministic query router.",
        review_status="unreviewed",
        source_ids=["main"],
        work_ids=["work-a", "work-b"],
        evidence_ids=[code_rec.evidence_id],
        coverage=ledger.coverage(),
        unknowns=[],
        generated_at=utc_now(),
    )
    pub = store.publish("rag-router", None, project, [work_a, work_b], ledger)
    return ws, store, str(home), code_rec.evidence_id, pub.generation_id


def test_python_gen1_then_ts_all_7_editing_actions_read_cleanly_by_python(
    tmp_path: Path,
) -> None:
    """Python creates Gen 1 (user_reviewed) -> TS runs all 7 actions -> Python reads every generation cleanly."""
    ws, store, home_str, code_ev_id, gen1_id = _seed_python_gen1(tmp_path)

    gen1_dir = ws.state_root / "projects" / "rag-router" / "generations" / gen1_id
    gen1_project_bytes = (gen1_dir / "project.json").read_bytes()
    gen1_work_a_bytes = (gen1_dir / "works" / "work-a.json").read_bytes()
    gen1_work_b_bytes = (gen1_dir / "works" / "work-b.json").read_bytes()

    ts_out = _run_ts(
        r"""
        import fs from "node:fs";
        import {
          addEvidence,
          amendWork,
          removeWork,
          reopenWork,
          retractEvidence,
          reviewWork,
          updateEvidence,
        } from "./src/editing.ts";
        import { briefPortfolio, summarizePortfolio } from "./src/portfolio.ts";
        import { StateStore } from "./src/state.ts";
        import { Workspace } from "./src/workspace.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        const store = StateStore.open(ws.resolveConfig());

        // 1. addEvidence (measurement with secret + Thai redacted literal)
        const added = addEvidence(store, "rag-router", {
          payload: "Measured p95 latency 420ms at acme-secret-corp (รหัสลับ-ไทย) across 5,000 queries.",
          evidenceType: "measurement",
          relativePath: "benchmarks/p95.md",
          reason: "Owner-verified benchmark",
        });

        // 2. amendWork on already user_reviewed work-a -> Gen 2
        const amended = amendWork(store, "rag-router", "work-a", {
          title: "Deterministic SQL Router with Latency Benchmark",
          claims: [
            {
              claim_id: "router-impl",
              statement: "Implemented deterministic SQL routing.",
              status: "observed",
              evidence_refs: [input.code_ev_id],
            },
            {
              claim_id: "router-p95",
              statement: "Achieved 420ms p95 latency across 5,000 production queries.",
              status: "user_asserted",
              evidence_refs: [input.code_ev_id, added.evidence_id],
              metric: {
                value: "420",
                unit: "ms",
                scope: "5,000 production queries",
                evidence_refs: [input.code_ev_id, added.evidence_id],
              },
            },
          ],
          projectSummary: "Deterministic router verified on 5,000 queries.",
          reviewStatus: "user_reviewed",
          reason: "Add Round 2 benchmark",
        });

        // 3. reviewWork on work-b (unreviewed -> user_reviewed) -> Gen 3 (project becomes user_reviewed!)
        const reviewed = reviewWork(store, "rag-router", "work-b", {
          reviewStatus: "user_reviewed",
          reason: "Confirmed secondary work",
        });

        // 4. updateEvidence supersedes measurement & rewrites work-a refs -> Gen 4
        const updated = updateEvidence(store, "rag-router", added.evidence_id, {
          payload: "Corrected p95 latency 390ms across 5,000 queries after warm-cache.",
          reason: "Warm-cache correction",
        });

        // 5. retractEvidence strips code-only metric from work-a & downgrades to unreviewed -> Gen 5
        const retracted = retractEvidence(store, "rag-router", updated.evidence_id, {
          reason: "Superseded by v2 architecture",
        });

        // 6. reopenWork on work-b -> Gen 6 (invalidates work-b)
        const reopened = reopenWork(store, "rag-router", "work-b", {
          reason: "Needs re-analysis",
        });

        // 7. removeWork on work-b -> Gen 7
        const removed = removeWork(store, "rag-router", "work-b", {
          reason: "Obsolete draft",
        });

        const tsSnapshot = summarizePortfolio(store, store.config.registry);
        const tsBrief = briefPortfolio(tsSnapshot);

        process.stdout.write(JSON.stringify({
          added,
          amended,
          reviewed,
          updated,
          retracted,
          reopened,
          removed,
          tsBrief,
          tsSnapshot,
        }));
        """,
        {"home": home_str, "code_ev_id": code_ev_id},
    )

    assert ts_out["added"]["status"] == "added"
    assert ts_out["amended"]["status"] == "amended"
    assert ts_out["reviewed"]["status"] == "reviewed"
    assert ts_out["updated"]["status"] == "updated"
    assert ts_out["updated"]["affected_work_ids"] == ["work-a"]
    assert ts_out["retracted"]["status"] == "retracted"
    assert ts_out["retracted"]["affected_work_ids"] == ["work-a"]
    assert ts_out["reopened"]["status"] == "reopened"
    assert ts_out["removed"]["status"] == "removed"

    # All 7 generations (Gen 1 + 6 published by TS) are distinct
    gen_ids = [
        gen1_id,
        ts_out["amended"]["generation_id"],
        ts_out["reviewed"]["generation_id"],
        ts_out["updated"]["generation_id"],
        ts_out["retracted"]["generation_id"],
        ts_out["reopened"]["generation_id"],
        ts_out["removed"]["generation_id"],
    ]
    assert len(set(gen_ids)) == 7

    # Gen 1 is byte-for-byte intact on disk
    assert (gen1_dir / "project.json").read_bytes() == gen1_project_bytes
    assert (gen1_dir / "works" / "work-a.json").read_bytes() == gen1_work_a_bytes
    assert (gen1_dir / "works" / "work-b.json").read_bytes() == gen1_work_b_bytes

    # Python re-opens store and reads state, EVERY evidence record, current(), and summarize_portfolio()
    py_ws = Workspace.open(home_str, read_only=True)
    py_cfg = py_ws.resolve_config()
    py_store = StateStore.open(py_cfg, read_only=True)

    py_ledger = py_store.read_state("rag-router")
    assert py_ledger.current_generation_id == ts_out["removed"]["generation_id"]
    assert len(py_ledger.edit_history) == 7
    assert [e["action"] for e in py_ledger.edit_history] == [
        "add_evidence",
        "amend_work",
        "review_work",
        "update_evidence",
        "retract_evidence",
        "reopen_work",
        "remove_work",
    ]
    ev_v1 = ts_out["added"]["evidence_id"]
    ev_v2 = ts_out["updated"]["evidence_id"]
    assert py_ledger.superseded_evidence == {ev_v1: ev_v2}
    assert ev_v2 in py_ledger.retracted_evidence
    assert py_ledger.invalidated_work_ids == []

    # Verify Python read_evidence() passes content-addressed integrity for ALL evidence IDs
    for eid in py_ledger.evidence_ids:
        rec = py_store.read_evidence(eid)
        assert rec.evidence_id == eid
    rec_v1 = py_store.read_evidence(ev_v1)
    assert "acme-secret-corp" not in rec_v1.payload
    assert "รหัสลับ-ไทย" not in rec_v1.payload
    assert "[PRIVATE_VALUE]" in rec_v1.payload
    rec_v2 = py_store.read_evidence(ev_v2)
    assert rec_v2.supersedes_evidence_id == ev_v1

    # Verify EVERY historical generation on disk parses cleanly through Python Pydantic schemas
    gens_root = py_ws.state_root / "projects" / "rag-router" / "generations"
    for gid in gen_ids:
        proj_data = json.loads((gens_root / gid / "project.json").read_text(encoding="utf-8"))
        proj_model = ProjectRecord.model_validate(proj_data)
        for wid in proj_model.work_ids:
            work_data = json.loads(
                (gens_root / gid / "works" / f"{wid}.json").read_text(encoding="utf-8")
            )
            WorkRecord.model_validate(work_data)

    # Verify Python current() and summarize_portfolio() match TS output cleanly
    py_gen = py_store.current("rag-router", py_ledger)
    assert py_gen is not None
    assert [w.work_id for w in py_gen.works] == ["work-a"]
    work_a_final = py_gen.work("work-a")
    assert work_a_final.review_status == "unreviewed"
    assert work_a_final.record_revision == 4
    p95_claim = next(c for c in work_a_final.claims if c.claim_id == "router-p95")
    assert p95_claim.evidence_refs == [code_ev_id]
    assert p95_claim.metric is None

    py_snapshot = summarize_portfolio(py_store, py_cfg.registry)
    assert py_snapshot.entries[0].errors == []
    py_brief = brief_portfolio(py_snapshot)
    assert py_brief == ts_out["tsBrief"]
    py_dump = py_snapshot.model_dump(mode="json")
    ts_dump = dict(ts_out["tsSnapshot"])
    assert py_dump.pop("generated_at").endswith("Z")
    assert ts_dump.pop("generated_at").endswith("Z")
    assert py_dump == ts_dump

    # Bidirectional continuation: Python now edits the TS-mutated state -> TS reads cleanly
    py_note = py_editing.add_evidence(
        store,
        "rag-router",
        payload="Python Round 3 measurement: 350ms p95 latency.",
        evidence_type="measurement",
    )
    py_amended = py_editing.amend_work(
        store,
        "rag-router",
        "work-a",
        title="Router Refined in Python Round 3",
        claims=[
            {
                "claim_id": "router-p95-v3",
                "statement": "350ms p95 latency.",
                "status": "user_asserted",
                "evidence_refs": [code_ev_id, py_note["evidence_id"]],
                "metric": {
                    "value": "350",
                    "unit": "ms",
                    "scope": "Round 3 benchmark",
                    "evidence_refs": [py_note["evidence_id"]],
                },
            }
        ],
        review_status="user_reviewed",
        reason="Round 3 Python confirmation",
    )

    ts_after_py = _run_ts(
        r"""
        import fs from "node:fs";
        import { briefPortfolio, summarizePortfolio } from "./src/portfolio.ts";
        import { StateStore } from "./src/state.ts";
        import { Workspace } from "./src/workspace.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const store = StateStore.open(ws.resolveConfig(), { readOnly: true });
        const ev = store.readEvidence(input.py_ev_id);
        const cur = store.current("rag-router");
        const snap = summarizePortfolio(store, store.config.registry);
        process.stdout.write(JSON.stringify({
          ev_id: ev.evidence_id,
          gen_id: cur.generation_id,
          work_title: cur.work("work-a").title,
          brief: briefPortfolio(snap),
        }));
        """,
        {"home": home_str, "py_ev_id": py_note["evidence_id"]},
    )

    assert ts_after_py["ev_id"] == py_note["evidence_id"]
    assert ts_after_py["gen_id"] == py_amended["generation_id"]
    assert ts_after_py["work_title"] == "Router Refined in Python Round 3"
    assert ts_after_py["brief"] == brief_portfolio(summarize_portfolio(store, store.config.registry))


def test_cross_language_project_lock_contention_for_editing(tmp_path: Path) -> None:
    """Python and TS honor the shared state/locks/<project_id> directory in both directions."""
    _, store, home_str, _, _ = _seed_python_gen1(tmp_path)

    # 1. Python holds store.lock("rag-router") -> TS editing fails with project_locked (exit 3)
    with store.lock("rag-router"):
        ts_lock_out = _run_ts(
            r"""
            import fs from "node:fs";
            import { addEvidence, amendWork, removeWork, reopenWork, reviewWork } from "./src/editing.ts";
            import { TracefolioError } from "./src/errors.ts";
            import { StateStore } from "./src/state.ts";
            import { Workspace } from "./src/workspace.ts";

            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const ws = Workspace.open(input.home);
            const store = StateStore.open(ws.resolveConfig());

            const probe = (fn) => {
              try {
                fn();
                return null;
              } catch (err) {
                return err instanceof TracefolioError ? [err.code, err.exitCode] : ["other", -1];
              }
            };

            process.stdout.write(JSON.stringify({
              add: probe(() => addEvidence(store, "rag-router", { payload: "blocked" })),
              amend: probe(() => amendWork(store, "rag-router", "work-a", { title: "blocked" })),
              review: probe(() => reviewWork(store, "rag-router", "work-b", { reviewStatus: "user_reviewed" })),
              reopen: probe(() => reopenWork(store, "rag-router", "work-a")),
              remove: probe(() => removeWork(store, "rag-router", "work-b")),
            }));
            """,
            {"home": home_str},
        )

    assert ts_lock_out == {
        "add": ["project_locked", 3],
        "amend": ["project_locked", 3],
        "review": ["project_locked", 3],
        "reopen": ["project_locked", 3],
        "remove": ["project_locked", 3],
    }

    # 2. External lock directory created in state/locks/rag-router -> Python editing raises project_locked (exit 3)
    lock_dir = store._path("locks", "rag-router")
    lock_dir.mkdir(parents=True)
    try:
        with pytest.raises(TracefolioError) as exc_info:
            py_editing.add_evidence(store, "rag-router", payload="blocked-py")
        assert exc_info.value.code == "project_locked"
        assert exc_info.value.exit_code == 3
    finally:
        lock_dir.rmdir()
