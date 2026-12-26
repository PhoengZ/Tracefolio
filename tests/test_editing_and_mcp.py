"""End-to-end tests for Tracefolio's 14-tool MCP Server and Round 2+ editable evidence engine."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from test_github_source import FakeGitHub
from test_oauth_and_workspace import FakeKeyring
from test_proposals import proposal_for
from test_resume_layout_checker import _write_synthetic_png

from tracefolio.mcp_server import create_server
from tracefolio.state import StateStore
from tracefolio.workspace import Workspace

EXPECTED_14_TOOLS = {
    "github_auth_start",
    "github_auth_complete",
    "github_auth_status",
    "github_list_repos",
    "source_connect_github",
    "source_connect_directory",
    "source_manage",
    "portfolio_status",
    "evidence_collect",
    "investigation_packet",
    "proposal_apply",
    "evidence_edit",
    "portfolio_summarize",
    "resume_render",
}


def _call_tool(server, name: str, arguments: dict) -> dict:
    raw = asyncio.run(server.call_tool(name, arguments))
    structured = getattr(raw, "structured_content", None)
    if isinstance(structured, dict):
        return structured
    if isinstance(raw, tuple) and len(raw) == 2 and isinstance(raw[1], dict):
        return raw[1]
    content = getattr(raw, "content", raw[0] if isinstance(raw, tuple) else raw)
    if isinstance(content, list) and content:
        text = getattr(content[0], "text", None)
        if text is not None:
            return json.loads(text)
    raise AssertionError(f"Unexpected MCP call_tool return format: {type(raw)} {raw!r}")


def test_mcp_server_registers_exact_14_focused_tools(tmp_path: Path):
    server = create_server(home=tmp_path / "tf-home")
    tools = asyncio.run(server.list_tools())
    names = {t.name for t in tools}
    assert len(tools) == 14
    assert names == EXPECTED_14_TOOLS
    for tool in tools:
        assert tool.description and len(tool.description.strip()) > 10


def test_end_to_end_round1_confirm_and_round2_edit_evidence_and_work(tmp_path: Path):
    tf_home = tmp_path / "tf-home"
    src_dir = tmp_path / "rag-router"
    src_dir.mkdir()
    (src_dir / "router.py").write_text("def route(q: str) -> str:\n    return 'sql'\n", encoding="utf-8")

    server = create_server(home=tf_home, keyring_backend=FakeKeyring())

    # 1. Dynamically connect local directory via MCP tool
    conn = _call_tool(
        server,
        "source_connect_directory",
        {
            "path": str(src_dir),
            "project_id": "rag-router",
            "title": "RAG Query Router",
            "context": "Deterministic query router.",
        },
    )
    assert conn["status"] == "created"
    assert conn["kind"] == "local_directory"

    scope = {"project_ids": ["rag-router"]}
    saved = _call_tool(server, "portfolio_status", scope)
    live = _call_tool(server, "portfolio_status", {**scope, "check_updates": True})
    assert live["projects"][0]["sources"][0]["update"]["status"] == "initial"
    assert _call_tool(server, "portfolio_status", scope) == saved

    scan = _call_tool(server, "evidence_collect", {"project_ids": ["rag-router"], "scan_only": True})
    assert list(scan["paths"].values()) == [["router.py"]]
    assert scan["next_offset"] is None
    source_id = next(iter(scan["paths"]))
    (src_dir / "generated").mkdir()
    (src_dir / "generated" / "copy.py").write_text("generated = True")

    # 2. Collect evidence & create packet
    collected = _call_tool(server, "evidence_collect", {
        "project_ids": ["rag-router"], "exclude_dirs": {source_id: ["generated"]},
    })
    assert collected["projects"][0]["status"] == "complete"
    assert collected["projects"][0]["new_evidence"] == 1

    live = _call_tool(server, "portfolio_status", {**scope, "check_updates": True})
    assert live["projects"][0]["has_updates"] is False
    assert live["projects"][0]["pending_evidence_count"] == 1

    pkt_resp = _call_tool(
        server,
        "investigation_packet",
        {"action": "create", "project_id": "rag-router", "include_payload": True},
    )
    assert pkt_resp["status"] == "created"
    packet_dict = pkt_resp["packet"]

    # 3. Apply LLM proposal (Round 1 -> Generation 1, unreviewed)
    ws = Workspace.open(tf_home)
    store = StateStore.open(ws.resolve_config())
    packet_obj = store.read_packet(pkt_resp["packet_id"])
    prop = proposal_for(packet_obj)
    prop["work_updates"][0]["work_id"] = "checkpoint"
    prop["work_updates"][0]["provenance"]["source_ids"] = ["main"]
    pub1 = _call_tool(server, "proposal_apply", {"project_id": "rag-router", "proposal": prop})
    assert pub1["status"] == "published"
    gen1_id = pub1["generation_id"]

    # 4. Round 1 confirmation via evidence_edit(action="review_work") -> Generation 2
    rev1 = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "review_work",
            "project_id": "rag-router",
            "work_id": "checkpoint",
            "review_status": "user_reviewed",
            "reason": "Verified Round 1 summary.",
        },
    )
    assert rev1["status"] == "reviewed"
    assert rev1["review_status"] == "user_reviewed"
    assert rev1["record_revision"] == 2
    gen2_id = rev1["generation_id"]
    assert gen2_id != gen1_id

    # 5. Round 2: User adds a measurement evidence note and amends the already-confirmed work!
    ev_added = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "add_evidence",
            "project_id": "rag-router",
            "evidence_type": "measurement",
            "payload": "Recorded 2026-12-01. Measured p95 latency 420ms across 5,000 production queries.",
            "reason": "Add owner-verified production latency measurement.",
        },
    )
    assert ev_added["status"] == "added"
    ev_meas_id = ev_added["evidence_id"]

    code_ev_id = packet_dict["allowed_evidence_ids"][0]
    amended = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "amend_work",
            "project_id": "rag-router",
            "work_id": "checkpoint",
            "title": "Deterministic RAG Query Router with Latency SLA",
            "claims": [
                {
                    "claim_id": "router-impl",
                    "statement": "Implemented deterministic SQL routing.",
                    "status": "observed",
                    "evidence_refs": [code_ev_id],
                },
                {
                    "claim_id": "router-p95",
                    "statement": "Achieved 420ms p95 latency on 5,000 production queries.",
                    "status": "user_asserted",
                    "evidence_refs": [ev_meas_id],
                    "metric": {
                        "value": "420",
                        "unit": "ms",
                        "scope": "p95 latency across 5,000 production queries (2026-12-01)",
                        "evidence_refs": [ev_meas_id],
                    },
                },
            ],
            "review_status": "user_reviewed",
            "reason": "Round 2 refinement after production benchmark.",
        },
    )
    assert amended["status"] == "amended"
    assert amended["record_revision"] == 3
    assert amended["review_status"] == "user_reviewed"
    gen3_id = amended["generation_id"]
    assert len({gen1_id, gen2_id, gen3_id}) == 3

    # Verify prior immutable generations remain untouched on disk
    gen1_work_file = ws.state_root / "projects" / "rag-router" / "generations" / gen1_id / "works" / "checkpoint.json"
    assert json.loads(gen1_work_file.read_text(encoding="utf-8"))["record_revision"] == 1

    # 6. Round 2b: User updates the measurement evidence -> supersedes old ID & auto-rewrites work refs!
    ev_updated = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "update_evidence",
            "project_id": "rag-router",
            "evidence_id": ev_meas_id,
            "payload": "Recorded 2026-12-02. Corrected p95 latency 390ms across 5,000 production queries.",
            "reason": "Correct latency number after warm-cache run.",
        },
    )
    assert ev_updated["status"] == "updated"
    assert ev_updated["supersedes_evidence_id"] == ev_meas_id
    assert ev_updated["affected_work_ids"] == ["checkpoint"]
    ev_meas_v2 = ev_updated["evidence_id"]
    assert ev_meas_v2 != ev_meas_id

    full_summary = _call_tool(
        server,
        "portfolio_summarize",
        {"project_ids": ["rag-router"], "view": "full"},
    )
    work_after_update = full_summary["entries"][0]["works"][0]
    assert work_after_update["record_revision"] == 4
    p95_claim = next(c for c in work_after_update["claims"] if c["claim_id"] == "router-p95")
    assert p95_claim["evidence_refs"] == [ev_meas_v2]
    assert p95_claim["metric"]["evidence_refs"] == [ev_meas_v2]

    # Updating an already-superseded ID is rejected
    dup_sup = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "update_evidence",
            "project_id": "rag-router",
            "evidence_id": ev_meas_id,
            "payload": "Stale supersede attempt",
        },
    )
    assert dup_sup["error"] == "evidence_superseded"

    # 7. Retracting the updated evidence strips dangling refs and marks work unreviewed
    retracted = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "retract_evidence",
            "project_id": "rag-router",
            "evidence_id": ev_meas_v2,
            "reason": "Benchmark superseded by new architecture.",
        },
    )
    assert retracted["status"] == "retracted"
    assert retracted["affected_work_ids"] == ["checkpoint"]

    brief_after_retract = _call_tool(
        server,
        "portfolio_summarize",
        {"project_ids": ["rag-router"], "view": "brief"},
    )
    retracted_work = brief_after_retract["entries"][0]["works"][0]
    assert retracted_work["review_status"] == "unreviewed"
    assert retracted_work["metrics"] == []

    # 8. Reopen & remove work
    reopened = _call_tool(
        server,
        "evidence_edit",
        {"action": "reopen_work", "project_id": "rag-router", "work_id": "checkpoint", "reason": "Re-analyze"},
    )
    assert reopened["status"] == "reopened"
    status_after_reopen = _call_tool(server, "portfolio_status", {"project_ids": ["rag-router"]})
    assert "checkpoint" in status_after_reopen["projects"][0]["invalidated_work_ids"]

    removed = _call_tool(
        server,
        "evidence_edit",
        {"action": "remove_work", "project_id": "rag-router", "work_id": "checkpoint", "reason": "Obsolete"},
    )
    assert removed["status"] == "removed"
    final_brief = _call_tool(server, "portfolio_summarize", {"project_ids": ["rag-router"], "view": "brief"})
    assert final_brief["entries"][0]["works"] == []


def test_mcp_github_list_connect_and_resume_render(tmp_path: Path):
    tf_home = tmp_path / "tf-home"

    class FakeListableGitHub(FakeGitHub):
        def list_repositories(self, *, include_private=False, include_contributed=True, per_page=50):
            repos = [
                {"repository": "example/demo", "private": False, "default_branch": "main"},
                {"repository": "example/secret-repo", "private": True, "default_branch": "main"},
            ]
            return repos if include_private else [r for r in repos if not r["private"]]

    def fake_resume_runner(yaml_path: Path, out_dir: Path) -> tuple[int, str]:
        (out_dir / "CV.pdf").write_bytes(b"%PDF-1.4\n")
        _write_synthetic_png(out_dir / "CV_1.png", width=850, height=1100, ink_box=(45, 45, 805, 1052))
        return 0, ""

    server = create_server(
        home=tf_home,
        github_transport=FakeListableGitHub(),
        keyring_backend=FakeKeyring(),
        resume_runner=fake_resume_runner,
    )

    # Public-first repo listing
    pub_list = _call_tool(server, "github_list_repos", {"include_private": False})
    assert pub_list["count"] == 1
    assert pub_list["repositories"][0]["repository"] == "example/demo"

    # Opt-in private repo listing
    all_list = _call_tool(server, "github_list_repos", {"include_private": True})
    assert all_list["count"] == 2

    # Connect GitHub repo (public-first default)
    gh_conn = _call_tool(
        server,
        "source_connect_github",
        {"repository": "example/demo", "project_id": "gh-demo", "title": "GitHub Demo"},
    )
    assert gh_conn["visibility"] == "public"
    assert gh_conn["kind"] == "github"

    # Resume profile + render + check_layout via MCP tool
    assert _call_tool(server, "resume_render", {"action": "get_profile"})["exists"] is False
    saved = _call_tool(
        server,
        "resume_render",
        {"action": "save_profile", "profile": {"basics": {"name": "Synthetic User"}}},
    )
    assert saved["status"] == "saved"
    rendered = _call_tool(
        server,
        "resume_render",
        {
            "action": "render",
            "role_slug": "Backend-Engineer",
            "rendercv_yaml": "cv:\n  name: Synthetic User\n",
        },
    )
    assert rendered["status"] == "rendered"
    assert rendered["layout"]["status"] == "PASS"

    # Safe error handling on unknown project (does not raise uncaught exception)
    err = _call_tool(server, "portfolio_status", {"project_ids": ["does-not-exist"]})
    assert err["error"] == "unknown_project"


def test_evidence_edit_redacts_secrets_and_strips_code_only_metrics_on_retract(tmp_path: Path):
    tf_home = tmp_path / "tf-home"
    src_dir = tmp_path / "svc"
    src_dir.mkdir()
    (src_dir / "app.py").write_text("x = 1\n", encoding="utf-8")

    server = create_server(home=tf_home, keyring_backend=FakeKeyring())
    _call_tool(
        server,
        "source_connect_directory",
        {"path": str(src_dir), "project_id": "svc", "title": "Service"},
    )
    _call_tool(server, "evidence_collect", {"project_ids": ["svc"]})
    pkt = _call_tool(
        server, "investigation_packet", {"action": "create", "project_id": "svc", "include_payload": True}
    )
    code_ev = pkt["packet"]["allowed_evidence_ids"][0]
    ws = Workspace.open(tf_home)
    store = StateStore.open(ws.resolve_config())
    prop = proposal_for(store.read_packet(pkt["packet_id"]))
    prop["work_updates"][0]["work_id"] = "svc-work"
    prop["work_updates"][0]["provenance"]["source_ids"] = ["main"]
    _call_tool(server, "proposal_apply", {"project_id": "svc", "proposal": prop})

    # Add measurement evidence containing a secret token -> must be redacted before persistence
    secret_tok = "ghp_" + "Z" * 36
    ev_add = _call_tool(
        server,
        "evidence_edit",
        {
            "action": "add_evidence",
            "project_id": "svc",
            "evidence_type": "measurement",
            "payload": f"Measured 99.1% pass rate; leaked token {secret_tok}",
        },
    )
    meas_ev = ev_add["evidence_id"]
    stored_ev = store.read_evidence(meas_ev)
    assert secret_tok not in stored_ev.payload
    assert "[REDACTED_CREDENTIAL]" in stored_ev.payload

    # Attach claim whose metric cites BOTH [code_ev, meas_ev]
    _call_tool(
        server,
        "evidence_edit",
        {
            "action": "amend_work",
            "project_id": "svc",
            "work_id": "svc-work",
            "claims": [
                {
                    "claim_id": "dual-ref-claim",
                    "statement": "Pass rate 99.1% on benchmark.",
                    "status": "observed",
                    "evidence_refs": [code_ev, meas_ev],
                    "metric": {
                        "value": "99.1",
                        "unit": "percent",
                        "scope": "100-case eval",
                        "evidence_refs": [code_ev, meas_ev],
                    },
                }
            ],
        },
    )

    # Retracting meas_ev must drop the metric (not leave a code-only metric!)
    _call_tool(
        server,
        "evidence_edit",
        {"action": "retract_evidence", "project_id": "svc", "evidence_id": meas_ev, "reason": "invalid"},
    )
    summary = _call_tool(server, "portfolio_summarize", {"project_ids": ["svc"], "view": "full"})
    claim = summary["entries"][0]["works"][0]["claims"][0]
    assert claim["evidence_refs"] == [code_ev]
    assert claim["metric"] is None

    # Subsequent amend_work must succeed without measurement_unverified
    re_amend = _call_tool(
        server,
        "evidence_edit",
        {"action": "amend_work", "project_id": "svc", "work_id": "svc-work", "title": "Service Clean"},
    )
    assert re_amend["status"] == "amended"


def test_read_evidence_backward_compat_and_tamper_detection(tmp_path):
    """Legacy evidence files without supersedes_evidence_id/evidence_type pass integrity checks,
    v0.2.3 files with explicit supersedes_evidence_id=None also pass, and tampering still fails."""
    import pytest

    from tracefolio.contracts.routes import Limits, SourceRoute
    from tracefolio.errors import TracefolioError
    from tracefolio.privacy import PrivacyPolicy
    from tracefolio.sources.base import SourceRequest, digest, evidence
    from tracefolio.state import StateStore
    from tracefolio.workspace import Workspace

    home = tmp_path / "tracefolio_home"
    ws = Workspace.open(home=home)
    store = StateStore.open(ws.resolve_config())

    def _write_raw(body: dict) -> str:
        h = digest(body)
        eid = "ev-" + h
        payload = dict(body, evidence_id=eid, content_digest=h)
        store._atomic_json(store._path("evidence", eid + ".json"), payload)
        return eid

    base_fields = {
        "schema_version": "1.0.0",
        "language": "en",
        "project_id": "legacy-proj",
        "source_id": "main",
        "origin": "snapshot",
        "revision": "abc123",
        "source_relative_path": "app.py",
        "payload": "print('hello')",
        "attribution": "self",
        "completeness": "complete",
        "redactions": [],
        "normalization": None,
        "cells": [],
    }

    # 1. Pre-v0.2.3 file (has evidence_type, omits supersedes_evidence_id)
    pre_023_body = dict(base_fields, evidence_type="code")
    pre_023_id = _write_raw(pre_023_body)
    rec1 = store.read_evidence(pre_023_id)
    assert rec1.evidence_id == pre_023_id
    assert rec1.supersedes_evidence_id is None
    assert rec1.evidence_type == "code"

    # Re-collecting identical content yields the exact same ID and put_evidence is idempotent
    req = SourceRequest(
        project_id="legacy-proj",
        source=SourceRoute(
            source_id="main",
            kind="local_directory",
            root_path=str(tmp_path),
            include_paths=["*.py"],
        ),
        locator=str(tmp_path),
        limits=Limits(),
        policy=PrivacyPolicy(),
    )
    rebuilt = evidence(req, "abc123", "app.py", "print('hello')", origin="snapshot", attribution="self")
    assert rebuilt.evidence_id == pre_023_id
    store.put_evidence(rebuilt)

    # 2. Even older file (omits both supersedes_evidence_id and evidence_type)
    oldest_id = _write_raw(base_fields)
    rec2 = store.read_evidence(oldest_id)
    assert rec2.evidence_id == oldest_id
    assert rec2.evidence_type == "code"
    assert rec2.supersedes_evidence_id is None

    # 3. v0.2.3 file (explicit supersedes_evidence_id: None included in digest)
    v023_body = dict(base_fields, evidence_type="code", supersedes_evidence_id=None)
    v023_id = _write_raw(v023_body)
    rec3 = store.read_evidence(v023_id)
    assert rec3.evidence_id == v023_id
    assert rec3.supersedes_evidence_id is None

    # 4. Tampering with a legacy file still triggers evidence_integrity
    tampered_path = store._path("evidence", pre_023_id + ".json")
    tampered = json.loads(tampered_path.read_text(encoding="utf-8"))
    tampered["payload"] = "print('tampered')"
    tampered_path.write_text(json.dumps(tampered), encoding="utf-8")
    with pytest.raises(TracefolioError, match="evidence_integrity"):
        store.read_evidence(pre_023_id)
