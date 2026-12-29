"""Cross-language Python <-> TypeScript Wave 1 Status Parity tests.

Compares ``inspect_project(store, route, check_updates=False)`` outputs between
Python (``tracefolio.status``) and TypeScript (``packages/tracefolio-mcp/src/status.ts``)
across all project states (``reuse``, ``analyze``, ``missing``, ``blocked``, ``disabled``)
in isolated ``tmp_path`` homes.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from tracefolio.collection import project_fingerprint, source_fingerprint
from tracefolio.contracts.common import Coverage, SourceCoverage
from tracefolio.contracts.evidence import SnapshotScope, SourceCursor
from tracefolio.contracts.knowledge import Claim, ProjectRecord, Provenance, WorkRecord
from tracefolio.contracts.routes import ProjectRoute, RouteRegistry, SourceRoute, WorkUnit
from tracefolio.sources.base import evidence
from tracefolio.state import AnalysisLedger, SourceState, StateStore
from tracefolio.status import inspect_project
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _run_ts_inspect_all(home: Path) -> dict[str, dict]:
    script = """
    import fs from "node:fs";
    import { Workspace, StateStore } from "./src/index.ts";
    import { inspectProject } from "./src/status.ts";

    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const ws = Workspace.open(input.home, { readOnly: true });
    const cfg = ws.resolveConfig({ requireLocalDirs: false });
    const store = StateStore.open(cfg, { readOnly: true });
    const out = {};
    for (const route of cfg.registry.projects) {
      out[route.project_id] = await inspectProject(store, route, { checkUpdates: false });
    }
    process.stdout.write(JSON.stringify(out));
    """
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps({"home": str(home)}),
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


def _seed_published_project(
    store: StateStore,
    cfg,
    route: ProjectRoute,
    *,
    coverage_state: str = "complete",
    limitations: list[str] | None = None,
    errors: list[str] | None = None,
    skipped: dict[str, str] | None = None,
    pending_analysis: list[str] | None = None,
    invalidated_work_ids: list[str] | None = None,
    reconciliation_sources: list[str] | None = None,
    route_fingerprint_override: str | None = None,
    analysis_status: str = "ready",
    claim_status: str = "observed",
    work_ids: list[str] | None = None,
) -> str:
    src_route = route.sources[0]
    req = store.source_request(route.project_id, src_route.source_id)
    ev = evidence(req, "rev-1", "main.py", "def main(): return 1\n", origin="snapshot")
    store.put_evidence(ev)

    src_state = SourceState(
        cursor=SourceCursor(
            collection_mode=src_route.collection_mode,
            snapshot_scope=SnapshotScope(include_dirs=["src"], exclude_dirs=["dist"]),
            head="head-001",
            inventory={"main.py": "digest-1"},
            skipped=skipped or {},
            authorship_head="head-001",
            observed_at="2026-05-01T10:00:00Z",
        ),
        coverage=Coverage(
            state=coverage_state,
            sources=[
                SourceCoverage(
                    source_id=src_route.source_id,
                    revision="rev-1",
                    collection_state=coverage_state,
                    limitations=limitations or [],
                )
            ],
        ),
        fingerprint=source_fingerprint(cfg, route, src_route),
        errors=errors or [],
    )

    ledger = AnalysisLedger(
        collection_revision=1,
        route_fingerprint=(
            route_fingerprint_override
            if route_fingerprint_override is not None
            else project_fingerprint(cfg, route)
        ),
        sources={src_route.source_id: src_state},
        evidence_ids=[ev.evidence_id],
        pending_analysis=pending_analysis if pending_analysis is not None else [],
        invalidated_work_ids=invalidated_work_ids or [],
        reconciliation_sources=reconciliation_sources or [],
    )
    store.save_state(route.project_id, ledger)

    resolved_work_ids = work_ids if work_ids is not None else ["work-a"]
    works = [
        WorkRecord(
            project_id=route.project_id,
            work_id=wid,
            record_revision=1,
            title=f"Work {wid}",
            analysis_status=analysis_status,
            review_status="unreviewed",
            claims=[
                Claim(
                    claim_id="c-1",
                    statement="Implemented core logic",
                    status=claim_status,
                    evidence_refs=[ev.evidence_id],
                )
            ],
            provenance=Provenance(
                source_ids=[src_route.source_id],
                evidence_refs=[ev.evidence_id],
            ),
        )
        for wid in resolved_work_ids
    ]

    proj_rec = ProjectRecord(
        project_id=route.project_id,
        record_revision=1,
        title=route.title,
        summary="Project summary",
        source_ids=[src_route.source_id],
        work_ids=resolved_work_ids,
        evidence_ids=[ev.evidence_id],
        coverage=ledger.coverage(),
    )
    with store.lock(route.project_id):
        store.publish_locked(route.project_id, None, proj_rec, works, ledger)
    return ev.evidence_id


def test_wave1_status_parity_all_project_states(tmp_path: Path) -> None:
    """Python and TS inspect_project(check_updates=False) match identically across all states."""
    home = tmp_path / "tf-home"
    repo_dir = tmp_path / "sample-repo"
    repo_dir.mkdir(parents=True, exist_ok=True)
    (repo_dir / "main.py").write_text("def main(): return 1\n", encoding="utf-8")
    resolved_repo = str(repo_dir.resolve())

    def _local_src(work_units: list[WorkUnit] | None = None) -> SourceRoute:
        return SourceRoute(
            source_id="code",
            kind="local_directory",
            collection_mode="snapshot",
            root_path=resolved_repo,
            include_paths=["**"],
            work_units=work_units
            if work_units is not None
            else [WorkUnit(work_id="work-a", context="Primary work", include_paths=["main.py"])],
        )

    projects = [
        ProjectRoute(
            project_id="proj-reuse",
            title="Reuse Ready",
            context="Complete settled project",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-reuse-perm-skip",
            title="Reuse Permanent Skip",
            context="Settled with permanent skips",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-analyze-pending",
            title="Analyze Pending",
            context="Has pending evidence",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-analyze-review",
            title="Analyze Review Required",
            context="Has invalidated work with settled source",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-missing-empty",
            title="Missing Empty",
            context="Never collected",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-missing-work",
            title="Missing Configured Work",
            context="Generation missing configured work unit",
            sources=[
                _local_src(
                    work_units=[
                        WorkUnit(work_id="work-a", context="Present", include_paths=["main.py"]),
                        WorkUnit(work_id="work-b", context="Missing", include_paths=["other.py"]),
                    ]
                )
            ],
        ),
        ProjectRoute(
            project_id="proj-blocked-drift",
            title="Blocked Route Drift",
            context="Drifted route plus pending evidence",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-blocked-incomplete",
            title="Blocked Incomplete Source",
            context="Transient rate limit limitation",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-blocked-review",
            title="Blocked Explicit Review",
            context="Claim needs review",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-blocked-corrupt",
            title="Blocked Corrupt State",
            context="Corrupt state file",
            sources=[_local_src()],
        ),
        ProjectRoute(
            project_id="proj-disabled",
            title="Disabled Project",
            context="Disabled route",
            enabled=False,
            sources=[_local_src()],
        ),
    ]

    ws = Workspace.open(home)
    ws.save(
        RouteRegistry(
            state_dir_env=None,
            owner={"author_emails": ["dev@example.com"]},
            projects=projects,
        )
    )
    cfg = ws.resolve_config(require_local_dirs=False)
    store = StateStore.open(cfg)
    by_id = {p.project_id: p for p in cfg.registry.projects}

    # Seed each project state
    _seed_published_project(store, cfg, by_id["proj-reuse"])
    _seed_published_project(
        store,
        cfg,
        by_id["proj-reuse-perm-skip"],
        coverage_state="partial",
        limitations=["pdf_encrypted", "binary_not_supported"],
        skipped={"blob.bin": "binary_not_supported"},
    )
    ev_pending = _seed_published_project(store, cfg, by_id["proj-analyze-pending"])
    ledger_p = store.read_state("proj-analyze-pending")
    ledger_p.pending_analysis = [ev_pending]
    store.save_state("proj-analyze-pending", ledger_p)

    _seed_published_project(
        store,
        cfg,
        by_id["proj-analyze-review"],
        invalidated_work_ids=["work-a"],
    )
    # proj-missing-empty intentionally left uncollected
    _seed_published_project(
        store,
        cfg,
        by_id["proj-missing-work"],
        work_ids=["work-a"],
    )
    ev_drift = _seed_published_project(
        store,
        cfg,
        by_id["proj-blocked-drift"],
        route_fingerprint_override="stale-route-fingerprint",
    )
    ledger_d = store.read_state("proj-blocked-drift")
    ledger_d.pending_analysis = [ev_drift]
    store.save_state("proj-blocked-drift", ledger_d)

    _seed_published_project(
        store,
        cfg,
        by_id["proj-blocked-incomplete"],
        coverage_state="partial",
        limitations=["github_rate_limited"],
        errors=["transient_error"],
    )
    _seed_published_project(
        store,
        cfg,
        by_id["proj-blocked-review"],
        claim_status="needs_review",
    )

    corrupt_dir = cfg.state_root / "projects" / "proj-blocked-corrupt"
    corrupt_dir.mkdir(parents=True, exist_ok=True)
    (corrupt_dir / "CURRENT").write_text("{corrupt-json", encoding="utf-8")

    py_statuses = {
        route.project_id: inspect_project(store, route, check_updates=False)
        for route in cfg.registry.projects
    }
    ts_statuses = _run_ts_inspect_all(home)

    # Sanity-check Python actually produced all 5 expected analysis_action categories
    assert py_statuses["proj-reuse"]["analysis_action"] == "reuse"
    assert py_statuses["proj-reuse-perm-skip"]["analysis_action"] == "reuse"
    assert py_statuses["proj-analyze-pending"]["analysis_action"] == "analyze"
    assert py_statuses["proj-analyze-review"]["analysis_action"] == "analyze"
    assert py_statuses["proj-missing-empty"]["analysis_action"] == "missing"
    assert py_statuses["proj-missing-work"]["analysis_action"] == "missing"
    assert py_statuses["proj-blocked-drift"]["analysis_action"] == "blocked"
    assert py_statuses["proj-blocked-incomplete"]["analysis_action"] == "blocked"
    assert py_statuses["proj-blocked-review"]["analysis_action"] == "blocked"
    assert py_statuses["proj-blocked-corrupt"]["analysis_action"] == "blocked"
    assert py_statuses["proj-disabled"]["analysis_action"] == "disabled"

    # Strict byte-level JSON parity across every project and every field
    assert ts_statuses == py_statuses
