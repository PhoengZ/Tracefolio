"""Cross-language Python <-> TypeScript Wave 1 Portfolio Parity tests.

Verifies byte-for-byte JSON parity of ``summarize_portfolio()``, ``brief_portfolio()``,
and ``export_portfolio()`` across multiple project states (ready with user_reviewed,
partial with invalidated_work_ids, route_changed, disabled, pending, and broken)
in isolated synthetic ``tmp_path`` homes.
"""

from __future__ import annotations

import copy
import json
import re
import subprocess
from pathlib import Path

from tracefolio.collection import project_fingerprint, source_fingerprint
from tracefolio.contracts.common import Coverage, SourceCoverage
from tracefolio.contracts.evidence import SourceCursor
from tracefolio.contracts.knowledge import (
    Claim,
    Metric,
    ProjectRecord,
    Provenance,
    Skill,
    WorkRecord,
)
from tracefolio.contracts.portfolio import PortfolioSnapshot
from tracefolio.contracts.routes import ProjectRoute, RouteRegistry, SourceRoute, WorkUnit
from tracefolio.portfolio import brief_portfolio, export_portfolio, summarize_portfolio
from tracefolio.sources.base import canonical, evidence
from tracefolio.state import AnalysisLedger, SourceState, StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"
UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")
PINNED_UTC = "2026-01-01T00:00:00.000000Z"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute a small ESM snippet against packages/tracefolio-mcp via Node + tsx."""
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


def _normalize_runtime_timestamps(snapshot: dict) -> dict:
    """Pin only runtime-minted generated_at fields; keep on-disk timestamps untouched."""
    cloned = copy.deepcopy(snapshot)
    assert UTC_RE.match(cloned["generated_at"]), f"Invalid snapshot UTC: {cloned['generated_at']}"
    cloned["generated_at"] = PINNED_UTC
    for entry in cloned["entries"]:
        for work in entry["works"]:
            if (
                work["analysis_status"] == "pending"
                and work["unknowns"] == ["This configured work item has not been analyzed."]
                and work["provenance"]["evidence_refs"] == []
            ):
                assert UTC_RE.match(work["generated_at"])
                work["generated_at"] = PINNED_UTC
    return cloned


def _build_multi_state_workspace(tmp_path: Path) -> tuple[Workspace, StateStore]:
    home = tmp_path / "tf-home"
    local_dir = tmp_path / "local-repo"
    local_dir.mkdir(parents=True, exist_ok=True)
    (local_dir / "main.py").write_text("print('ok')\n", encoding="utf-8")

    ws = Workspace.open(home)
    registry = RouteRegistry(
        state_dir_env=None,
        owner={
            "author_emails": ["dev@example.invalid"],
            "github_user_id": 999001,
            "github_login": "synthetic-dev",
        },
        privacy={"redact_values": ["ความลับไทย", "secret-token-value"]},
        projects=[
            ProjectRoute(
                project_id="proj-ready",
                title="Ready Service",
                context="Verified production service",
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="github",
                        collection_mode="commits",
                        repository="octocat/ready-service",
                        include_paths=["**"],
                    ),
                    SourceRoute(
                        source_id="docs",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_path=str(local_dir.resolve()),
                        include_paths=["**"],
                    ),
                ],
            ),
            ProjectRoute(
                project_id="proj-partial",
                title="Partial Invalidation Project",
                context="Service with invalidated work and pending unit",
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        collection_mode="commits",
                        repository="octocat/partial-service",
                        include_paths=["**"],
                        work_units=[
                            WorkUnit(
                                work_id="pending-unit",
                                context="Configured but not yet analyzed",
                                include_paths=["retry.py"],
                            )
                        ],
                    )
                ],
            ),
            ProjectRoute(
                project_id="proj-route-changed",
                title="Route Changed Project",
                context="Updated context after publish",
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        collection_mode="commits",
                        repository="octocat/route-changed",
                        include_paths=["**"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="proj-disabled",
                title="Disabled Project",
                context="Disabled context",
                enabled=False,
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        repository="octocat/disabled",
                    )
                ],
            ),
            ProjectRoute(
                project_id="proj-pending",
                title="Pending Project",
                context="Freshly configured project",
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        repository="octocat/pending",
                        work_units=[
                            WorkUnit(
                                work_id="unread-work",
                                context="Investigate pending work unit",
                                include_paths=["app.py"],
                            )
                        ],
                    )
                ],
            ),
            ProjectRoute(
                project_id="proj-broken",
                title="Broken Project",
                context="Corrupted pointer project",
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        repository="octocat/broken",
                    )
                ],
            ),
        ],
    )
    ws.save(registry)
    cfg = ws.resolve_config()
    store = StateStore.open(cfg)

    # 1. proj-ready: verified user_reviewed work, legacy fingerprint (include_default_mode=False),
    #    multi-source activity window, metrics, and unsorted skills.
    ready_route = cfg.registry.projects[0]
    ev_ready = evidence(
        store.source_request("proj-ready", "repo"),
        "rev-ready-1",
        "docs/bench.md",
        "p99 latency 14.2 ms",
        origin="snapshot",
    )
    store.put_evidence(ev_ready)
    ready_ledger = AnalysisLedger(
        collection_revision=2,
        route_fingerprint=project_fingerprint(cfg, ready_route, include_default_mode=False),
        sources={
            "repo": SourceState(
                cursor=SourceCursor(
                    first_activity_at="2025-03-01T00:00:00Z",
                    last_activity_at="2025-11-20T10:00:00Z",
                    activity_source="git_commit_dates",
                ),
                coverage=Coverage(
                    state="complete",
                    sources=[
                        SourceCoverage(
                            source_id="repo",
                            revision="rev-ready-1",
                            collection_state="complete",
                            analysis_state="complete",
                            limitations=["beta_note"],
                        )
                    ],
                ),
                fingerprint=source_fingerprint(
                    cfg, ready_route, ready_route.sources[0], include_default_mode=False
                ),
            ),
            "docs": SourceState(
                cursor=SourceCursor(
                    first_activity_at="2025-01-15T08:00:00Z",
                    last_activity_at="2025-12-01T18:30:00Z",
                    activity_source="filesystem_mtime",
                ),
                coverage=Coverage(
                    state="complete",
                    sources=[
                        SourceCoverage(
                            source_id="docs",
                            revision="rev-docs-1",
                            collection_state="complete",
                            analysis_state="complete",
                            limitations=["alpha_note", "beta_note"],
                        )
                    ],
                ),
                fingerprint=source_fingerprint(
                    cfg, ready_route, ready_route.sources[1], include_default_mode=False
                ),
            ),
        },
        evidence_ids=[ev_ready.evidence_id],
    )
    store.save_state("proj-ready", ready_ledger)
    ready_work = WorkRecord(
        project_id="proj-ready",
        work_id="stream-engine",
        record_revision=2,
        title="Streaming Engine",
        problem="High tail latency under burst load",
        actions=["Replaced blocking queue", "Benchmarked p99 latency"],
        skills=[
            Skill(name="TypeScript", evidence_refs=[ev_ready.evidence_id]),
            Skill(name="Go", evidence_refs=[ev_ready.evidence_id]),
            Skill(name="Docker", evidence_refs=[ev_ready.evidence_id]),
        ],
        claims=[
            Claim(
                claim_id="c-impl",
                statement="Implemented non-blocking stream pipeline",
                status="observed",
                evidence_refs=[ev_ready.evidence_id],
            ),
            Claim(
                claim_id="c-p99",
                statement="Measured p99 latency of 14.2 ms",
                status="observed",
                evidence_refs=[ev_ready.evidence_id],
                metric=Metric(
                    value="14.2",
                    unit="ms",
                    scope="synthetic burst suite",
                    evidence_refs=[ev_ready.evidence_id],
                ),
            ),
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        unknowns=[],
        provenance=Provenance(
            source_ids=["repo", "docs"],
            evidence_refs=[ev_ready.evidence_id],
            collection_ids=["col-1"],
            packet_ids=["pkt-1"],
        ),
        generated_at="2025-12-02T00:00:00.000000Z",
    )
    ready_project = ProjectRecord(
        project_id="proj-ready",
        record_revision=2,
        title="Ready Service",
        summary="Low-latency streaming service",
        review_status="user_reviewed",
        source_ids=["repo", "docs"],
        work_ids=["stream-engine"],
        evidence_ids=[ev_ready.evidence_id],
        coverage=ready_ledger.coverage(),
        generated_at="2025-12-02T00:00:00.000000Z",
    )
    store.publish("proj-ready", None, ready_project, [ready_work], store.read_state("proj-ready"))

    # 2. proj-partial: published generation + invalidated_work_ids + pending_analysis + work_unit
    partial_route = cfg.registry.projects[1]
    ev_partial = evidence(
        store.source_request("proj-partial", "main"),
        "rev-partial-1",
        "src/worker.py",
        "def run(): pass\n",
        origin="snapshot",
    )
    store.put_evidence(ev_partial)
    partial_ledger = AnalysisLedger(
        collection_revision=3,
        route_fingerprint=project_fingerprint(cfg, partial_route, include_default_mode=True),
        sources={
            "main": SourceState(
                cursor=SourceCursor(
                    first_activity_at="2025-04-01T00:00:00Z",
                    last_activity_at="2025-10-01T00:00:00Z",
                    activity_source="github_repo_and_head_dates",
                ),
                coverage=Coverage(
                    state="complete",
                    sources=[
                        SourceCoverage(
                            source_id="main",
                            revision="rev-partial-1",
                            collection_state="complete",
                            analysis_state="partial",
                            limitations=["truncated_diff"],
                        )
                    ],
                ),
                fingerprint=source_fingerprint(cfg, partial_route, partial_route.sources[0]),
            )
        },
        evidence_ids=[ev_partial.evidence_id],
        pending_analysis=[ev_partial.evidence_id],
        invalidated_work_ids=["worker-job"],
    )
    store.save_state("proj-partial", partial_ledger)
    partial_work = WorkRecord(
        project_id="proj-partial",
        work_id="worker-job",
        record_revision=1,
        title="Background Worker",
        actions=["Added retry backoff"],
        skills=[Skill(name="Python", evidence_refs=[ev_partial.evidence_id])],
        claims=[
            Claim(
                claim_id="c-retry",
                statement="Added exponential retry backoff",
                status="observed",
                evidence_refs=[ev_partial.evidence_id],
            )
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        provenance=Provenance(source_ids=["main"], evidence_refs=[ev_partial.evidence_id]),
        generated_at="2025-10-02T00:00:00.000000Z",
    )
    partial_project = ProjectRecord(
        project_id="proj-partial",
        record_revision=1,
        title="Partial Invalidation Project",
        summary="Worker subsystem",
        source_ids=["main"],
        work_ids=["worker-job"],
        evidence_ids=[ev_partial.evidence_id],
        coverage=partial_ledger.coverage(),
        generated_at="2025-10-02T00:00:00.000000Z",
    )
    store.publish(
        "proj-partial", None, partial_project, [partial_work], store.read_state("proj-partial")
    )

    # 3. proj-route-changed: published user_reviewed work with mismatched route_fingerprint
    rc_route = cfg.registry.projects[2]
    ev_rc = evidence(
        store.source_request("proj-route-changed", "main"),
        "rev-rc-1",
        "README.md",
        "# Route Changed\n",
        origin="snapshot",
    )
    store.put_evidence(ev_rc)
    rc_ledger = AnalysisLedger(
        collection_revision=1,
        route_fingerprint="0" * 64,  # Stale/mismatched fingerprint
        sources={
            "main": SourceState(
                cursor=SourceCursor(),
                coverage=Coverage(
                    state="complete",
                    sources=[
                        SourceCoverage(
                            source_id="main",
                            revision="rev-rc-1",
                            collection_state="complete",
                            analysis_state="complete",
                        )
                    ],
                ),
                fingerprint=source_fingerprint(cfg, rc_route, rc_route.sources[0]),
            )
        },
        evidence_ids=[ev_rc.evidence_id],
    )
    store.save_state("proj-route-changed", rc_ledger)
    rc_work = WorkRecord(
        project_id="proj-route-changed",
        work_id="cli-tool",
        record_revision=1,
        title="CLI Tool",
        skills=[Skill(name="Rust", evidence_refs=[ev_rc.evidence_id])],
        claims=[
            Claim(
                claim_id="c-cli",
                statement="Built CLI wrapper",
                status="observed",
                evidence_refs=[ev_rc.evidence_id],
            )
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        provenance=Provenance(source_ids=["main"], evidence_refs=[ev_rc.evidence_id]),
        generated_at="2025-09-01T00:00:00.000000Z",
    )
    rc_project = ProjectRecord(
        project_id="proj-route-changed",
        record_revision=1,
        title="Route Changed Project",
        summary="CLI wrapper summary",
        review_status="user_reviewed",
        source_ids=["main"],
        work_ids=["cli-tool"],
        evidence_ids=[ev_rc.evidence_id],
        coverage=rc_ledger.coverage(),
        generated_at="2025-09-01T00:00:00.000000Z",
    )
    store.publish(
        "proj-route-changed",
        None,
        rc_project,
        [rc_work],
        store.read_state("proj-route-changed"),
    )

    # 6. proj-broken: corrupted CURRENT pointer
    store._atomic_json(
        store._path("projects", "proj-broken", "CURRENT"),
        {"revision_id": "missing-revision"},
    )

    return ws, store


def test_wave1_portfolio_summarize_and_brief_byte_for_byte_parity(tmp_path: Path) -> None:
    """Python and TS summarize_portfolio() and brief_portfolio() match byte-for-byte."""
    ws, py_store = _build_multi_state_workspace(tmp_path)
    py_cfg = ws.resolve_config()

    py_snapshot = summarize_portfolio(py_store, py_cfg.registry)
    py_brief = brief_portfolio(py_snapshot)

    ts_export_path = py_cfg.state_root / "exports" / "ts-portfolio.json"
    py_export_path = py_cfg.state_root / "exports" / "py-portfolio.json"

    ts_out = _run_ts(
        """
        import fs from "node:fs";
        import { Workspace, StateStore, canonicalJson } from "./src/index.ts";
        import {
          summarizePortfolio,
          briefPortfolio,
          exportPortfolio,
        } from "./src/portfolio.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg, { readOnly: true });
        const snapshot = summarizePortfolio(store, cfg.registry);
        const brief = briefPortfolio(snapshot);
        exportPortfolio(store, snapshot, input.exportPath);

        process.stdout.write(JSON.stringify({
          snapshot,
          briefCanonical: canonicalJson(brief),
        }));
        """,
        {"home": str(ws.home), "exportPath": str(ts_export_path)},
    )

    # Sanity-check expected statuses across all 6 projects
    assert [e.status for e in py_snapshot.entries] == [
        "ready",
        "partial",
        "partial",
        "disabled",
        "pending",
        "error",
    ]
    assert py_snapshot.entries[0].works[0].review_status == "user_reviewed"
    assert py_snapshot.entries[1].works[0].review_status == "unreviewed"
    assert "route_changed" in [e.code for e in py_snapshot.entries[2].errors]
    assert py_snapshot.entries[2].works[0].review_status == "unreviewed"
    assert py_snapshot.entries[5].errors[0].code == "state_read_failed"

    # 1. brief_portfolio() is 100% literal byte-for-byte identical (no timestamp normalization!)
    py_brief_canonical = canonical(py_brief).decode("utf-8")
    assert ts_out["briefCanonical"] == py_brief_canonical

    # 2. summarize_portfolio() is byte-for-byte identical after pinning runtime-minted generated_at
    py_norm = _normalize_runtime_timestamps(py_snapshot.model_dump(mode="json"))
    ts_norm = _normalize_runtime_timestamps(ts_out["snapshot"])
    assert canonical(ts_norm) == canonical(py_norm)

    # 3. Exported JSON file written by TS parses cleanly with Python Pydantic and matches Python export
    ts_exported_raw = ts_export_path.read_text(encoding="utf-8")
    parsed_by_py = PortfolioSnapshot.model_validate_json(ts_exported_raw)
    assert parsed_by_py.configured_project_count == py_snapshot.configured_project_count
    export_portfolio(py_store, parsed_by_py, py_export_path)
    assert ts_exported_raw == py_export_path.read_text(encoding="utf-8")
