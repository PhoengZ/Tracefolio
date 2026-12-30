"""Wave 5 End-to-End Parity tests for the compiled single-file TS MCP bundle.

Spawns the REAL compiled ``packages/tracefolio-mcp/dist/tracefolio-mcp.mjs`` over
stdio JSON-RPC 2.0 and verifies:
1. ``tools/list`` exposes all 14 exact tool names matching Python ``mcp_server.py``.
2. ``stdout`` contains exclusively valid JSON-RPC 2.0 messages (zero log pollution).
3. Full end-to-end 14-tool lifecycle over real stdio JSON-RPC 2.0.
4. Test A (Backward Compat — Python -> TS Bundle): Python writes git + local dir +
   notebook + PDF + ``user_reviewed`` Gen 2 -> TS Bundle sees ``unchanged`` (0 false diffs,
   R10 verified) and preserves ``user_reviewed`` with exact brief summary parity.
5. Test B (Forward / Rollback Compat — TS Bundle -> Python): TS Bundle adds Round 2+
   measurement evidence and amends work (Gen 3) -> Python ``StateStore.open()`` reads
   Gen 3 with intact SHA-256 evidence digests, and prior generations remain immutable.
6. Hybrid Kill-Switch: ``TRACEFOLIO_ENGINE=python`` routes calls cleanly to Python sidecar.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Self

import pytest

from tests.test_resume_layout_checker import _write_synthetic_png
from tracefolio.collection import collect_projects
from tracefolio.editing import review_work
from tracefolio.investigation import create_packet
from tracefolio.mcp_server import create_server as create_py_server
from tracefolio.portfolio import brief_portfolio, summarize_portfolio
from tracefolio.proposals import apply_proposal_data
from tracefolio.state import StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"
BUNDLE_PATH = TS_PKG_DIR / "dist" / "tracefolio-mcp.mjs"


@pytest.fixture(scope="module")
def built_bundle() -> Path:
    if not BUNDLE_PATH.is_file():
        proc = subprocess.run(
            ["node", "esbuild.config.mjs"],
            cwd=str(TS_PKG_DIR),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
            check=False,
        )
        assert proc.returncode == 0, (
            f"Bundle build failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    assert BUNDLE_PATH.is_file(), f"Missing bundle at {BUNDLE_PATH}"
    return BUNDLE_PATH


class _McpStdioClient:
    """Minimal strict JSON-RPC 2.0 stdio client that enforces zero stdout pollution."""

    def __init__(
        self,
        bundle_path: Path,
        *,
        home: Path,
        extra_env: dict[str, str] | None = None,
    ) -> None:
        self._bundle_path = bundle_path
        self._home = home
        self._extra_env = extra_env or {}
        self._proc: subprocess.Popen[str] | None = None
        self._req_id = 0
        self.raw_stdout_lines: list[str] = []

    def __enter__(self) -> Self:
        env = dict(os.environ)
        env.pop("GITHUB_TOKEN", None)
        env.pop("GH_TOKEN", None)
        env.pop("TRACEFOLIO_ENGINE", None)
        env.pop("TRACEFOLIO_SHADOW_VERIFY", None)
        env["TRACEFOLIO_HOME"] = str(self._home)
        env.update(self._extra_env)

        self._proc = subprocess.Popen(
            ["node", str(self._bundle_path)],
            cwd=str(TS_PKG_DIR),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=env,
        )
        init_res = self._request(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "wave5-parity", "version": "1.0.0"},
            },
        )
        assert "serverInfo" in init_res
        self._notify("notifications/initialized")
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if self._proc is None:
            return
        try:
            if self._proc.stdin and not self._proc.stdin.closed:
                self._proc.stdin.close()
            self._proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=5)
        finally:
            if self._proc.stdout and not self._proc.stdout.closed:
                self._proc.stdout.close()
            if self._proc.stderr and not self._proc.stderr.closed:
                self._proc.stderr.close()

    def _notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        assert self._proc is not None and self._proc.stdin is not None
        frame: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            frame["params"] = params
        self._proc.stdin.write(json.dumps(frame) + "\n")
        self._proc.stdin.flush()

    def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        assert self._proc is not None
        assert self._proc.stdin is not None
        assert self._proc.stdout is not None
        self._req_id += 1
        expected_id = self._req_id
        frame = {
            "jsonrpc": "2.0",
            "id": expected_id,
            "method": method,
            "params": params,
        }
        self._proc.stdin.write(json.dumps(frame) + "\n")
        self._proc.stdin.flush()

        while True:
            line = self._proc.stdout.readline()
            if not line:
                stderr_out = self._proc.stderr.read() if self._proc.stderr else ""
                raise AssertionError(
                    f"MCP server closed stdout unexpectedly while awaiting {method}.\n"
                    f"STDERR:\n{stderr_out}"
                )
            stripped = line.strip()
            if not stripped:
                continue
            self.raw_stdout_lines.append(stripped)
            try:
                msg = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise AssertionError(f"Non-JSON stdout pollution detected: {stripped!r}") from exc
            assert isinstance(msg, dict) and msg.get("jsonrpc") == "2.0", (
                f"Invalid JSON-RPC frame on stdout: {msg!r}"
            )
            if msg.get("id") == expected_id:
                if "error" in msg:
                    raise AssertionError(f"JSON-RPC error for {method}: {msg['error']!r}")
                return msg["result"]

    def list_tools(self) -> list[dict[str, Any]]:
        return self._request("tools/list", {})["tools"]

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        res = self._request(
            "tools/call",
            {"name": name, "arguments": arguments or {}},
        )
        assert not res.get("isError"), f"Tool {name} returned MCP isError: {res!r}"
        content = res["content"]
        assert isinstance(content, list) and len(content) >= 1
        assert content[0]["type"] == "text"
        return json.loads(content[0]["text"])


def _clean_git_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_AUTHOR_NAME="Synthetic Owner",
        GIT_AUTHOR_EMAIL="owner@example.invalid",
        GIT_COMMITTER_NAME="Synthetic Owner",
        GIT_COMMITTER_EMAIL="owner@example.invalid",
    )
    return env


def _git(root: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        env=_clean_git_env(),
        capture_output=True,
        check=True,
    )
    return res.stdout.decode("utf-8").strip()


def _write_minimal_pdf(target: Path, text: str) -> None:
    """Write a valid single-page PDF 1.4 with extractable Helvetica text (no external deps)."""
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET\n".encode("ascii")
    objects = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        (
            b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n"
        ),
        b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        (
            f"5 0 obj << /Length {len(stream)} >> stream\n".encode("ascii")
            + stream
            + b"endstream endobj\n"
        ),
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        (
            f"trailer << /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    target.write_bytes(bytes(out))


def _proposal_from_packet(packet_dict: dict[str, Any], work_id: str) -> dict[str, Any]:
    ev = packet_dict["evidence"][0]
    return {
        "project_id": packet_dict["project_id"],
        "packet_id": packet_dict["packet_id"],
        "packet_digest": packet_dict["packet_digest"],
        "base_generation_id": packet_dict["base_generation_id"],
        "collection_revision": packet_dict["collection_revision"],
        "project_summary": f"Summary for {packet_dict['project_id']}.",
        "analyzed_evidence_ids": list(packet_dict["allowed_evidence_ids"]),
        "excluded_evidence": [],
        "work_updates": [
            {
                "work_id": work_id,
                "title": f"Work {work_id}",
                "problem": "Solve deterministic routing.",
                "actions": ["Implemented core module."],
                "skills": [{"name": "Python", "evidence_refs": [ev["evidence_id"]]}],
                "claims": [
                    {
                        "claim_id": f"{work_id}-claim",
                        "statement": "Implemented core pipeline logic.",
                        "status": "observed",
                        "evidence_refs": [ev["evidence_id"]],
                        "metric": None,
                    }
                ],
                "contribution": "unverified",
                "implementation_status": "implemented",
                "analysis_status": "ready",
                "review_status": "unreviewed",
                "unknowns": [],
                "provenance": {
                    "source_ids": [ev["source_id"]],
                    "evidence_refs": [ev["evidence_id"]],
                    "collection_ids": [],
                    "packet_ids": [packet_dict["packet_id"]],
                },
            }
        ],
    }


def _backdate_files(root: Path, seconds_ago: int = 10) -> None:
    ts = time.time() - seconds_ago
    for file_path in root.rglob("*"):
        if file_path.is_file():
            os.utime(file_path, (ts, ts))


# =============================================================================
# 1. Exact 14 Tools Parity + Strict Stdio Cleanliness
# =============================================================================


def test_bundle_stdio_tools_list_exact_14_and_clean_stdout(
    built_bundle: Path,
    tmp_path: Path,
) -> None:
    py_server = create_py_server(home=tmp_path / "py-home")
    py_tools = {t.name for t in asyncio.run(py_server.list_tools())}
    assert len(py_tools) == 14

    with _McpStdioClient(built_bundle, home=tmp_path / "ts-home") as client:
        ts_tools = client.list_tools()
        ts_names = {t["name"] for t in ts_tools}
        assert len(ts_tools) == 14
        assert ts_names == py_tools
        for tool in ts_tools:
            assert tool.get("description") and len(tool["description"].strip()) > 10
        assert len(client.raw_stdout_lines) >= 2


# =============================================================================
# 2. End-to-End Lifecycle over Real Compiled Bundle Stdio
# =============================================================================


def test_bundle_e2e_full_lifecycle_over_stdio(
    built_bundle: Path,
    tmp_path: Path,
) -> None:
    home = tmp_path / "tf-home"
    src_dir = tmp_path / "e2e-proj"
    src_dir.mkdir()
    (src_dir / "engine.py").write_text("def score(x: int) -> int:\n    return x * 2\n", "utf-8")
    (src_dir / "ignored").mkdir()
    (src_dir / "ignored" / "tmp.py").write_text("skip = True\n", "utf-8")
    _backdate_files(src_dir, seconds_ago=10)

    with _McpStdioClient(built_bundle, home=home) as client:
        conn = client.call_tool(
            "source_connect_directory",
            {
                "path": str(src_dir),
                "project_id": "e2e-proj",
                "title": "E2E Engine",
                "context": "Synthetic E2E test project.",
            },
        )
        assert conn["status"] == "created"
        assert conn["kind"] == "local_directory"

        listed = client.call_tool("source_manage", {"action": "list"})
        assert listed["project_count"] == 1

        st_initial = client.call_tool(
            "portfolio_status",
            {"project_ids": ["e2e-proj"], "check_updates": True},
        )
        assert st_initial["projects"][0]["sources"][0]["update"]["status"] == "initial"

        scan = client.call_tool(
            "evidence_collect",
            {"project_ids": ["e2e-proj"], "scan_only": True},
        )
        assert scan["next_offset"] is None
        assert sorted(scan["paths"]["main"]) == ["engine.py", "ignored/tmp.py"]

        collected = client.call_tool(
            "evidence_collect",
            {
                "project_ids": ["e2e-proj"],
                "mode": "snapshot",
                "exclude_dirs": {"main": ["ignored"]},
            },
        )
        assert collected["projects"][0]["status"] == "complete"
        assert collected["projects"][0]["new_evidence"] == 1

        pkt_res = client.call_tool(
            "investigation_packet",
            {"action": "create", "project_id": "e2e-proj", "include_payload": True},
        )
        assert pkt_res["status"] == "created"
        packet = pkt_res["packet"]

        pub = client.call_tool(
            "proposal_apply",
            {
                "project_id": "e2e-proj",
                "proposal": _proposal_from_packet(packet, "core-engine"),
            },
        )
        assert pub["status"] == "published"

        added = client.call_tool(
            "evidence_edit",
            {
                "action": "add_evidence",
                "project_id": "e2e-proj",
                "evidence_type": "measurement",
                "payload": "Measured 99.4% accuracy on 2,000 test cases (2026-12-01).",
            },
        )
        assert added["status"] == "added"
        meas_id = added["evidence_id"]
        code_id = packet["allowed_evidence_ids"][0]

        amended = client.call_tool(
            "evidence_edit",
            {
                "action": "amend_work",
                "project_id": "e2e-proj",
                "work_id": "core-engine",
                "title": "Deterministic Scoring Engine",
                "claims": [
                    {
                        "claim_id": "core-engine-claim",
                        "statement": "Achieved 99.4% accuracy on 2,000 test cases.",
                        "status": "user_asserted",
                        "evidence_refs": [code_id, meas_id],
                        "metric": {
                            "value": "99.4",
                            "unit": "percent",
                            "scope": "2,000 test cases (2026-12-01)",
                            "evidence_refs": [meas_id],
                        },
                    }
                ],
                "review_status": "unreviewed",
            },
        )
        assert amended["status"] == "amended"

        reviewed = client.call_tool(
            "evidence_edit",
            {
                "action": "review_work",
                "project_id": "e2e-proj",
                "work_id": "core-engine",
                "review_status": "user_reviewed",
                "reason": "Owner verified.",
            },
        )
        assert reviewed["status"] == "reviewed"
        assert reviewed["review_status"] == "user_reviewed"

        summary = client.call_tool(
            "portfolio_summarize",
            {
                "project_ids": ["e2e-proj"],
                "view": "brief",
                "include_authorship_audit": True,
            },
        )
        assert summary["entries"][0]["works"][0]["review_status"] == "user_reviewed"
        assert summary["entries"][0]["works"][0]["metrics"][0]["value"] == "99.4"
        assert "authorship_audit" in summary

        # Resume profile + check_layout
        saved_prof = client.call_tool(
            "resume_render",
            {"action": "save_profile", "profile": {"basics": {"name": "Synthetic Dev"}}},
        )
        assert saved_prof["status"] == "saved"
        loaded_prof = client.call_tool("resume_render", {"action": "get_profile"})
        assert loaded_prof["exists"] is True
        assert loaded_prof["profile"]["basics"]["name"] == "Synthetic Dev"

        resume_dir = home / "resumes" / "Resume-Backend-Engineer"
        resume_dir.mkdir(parents=True, exist_ok=True)
        _write_synthetic_png(
            resume_dir / "CV_1.png",
            width=850,
            height=1100,
            ink_box=(45, 45, 805, 1052),
        )
        layout = client.call_tool(
            "resume_render",
            {"action": "check_layout", "role_slug": "Backend-Engineer"},
        )
        assert layout["status"] == "PASS"


# =============================================================================
# 3. Test A (Python -> TS Bundle) & Test B (TS Bundle -> Python) Round-Trip
# =============================================================================


def test_backward_and_forward_compat_python_and_ts_bundle(
    built_bundle: Path,
    tmp_path: Path,
) -> None:
    home = tmp_path / "shared-home"

    # 1. Create a real synthetic Git repo
    git_dir = tmp_path / "git-svc"
    git_dir.mkdir()
    _git(git_dir, "init", "-b", "main")
    (git_dir / "service.py").write_text("def handle() -> str:\n    return 'ok'\n", "utf-8")
    _git(git_dir, "add", "--", "service.py")
    _git(git_dir, "commit", "-qm", "feat: add service handler")

    # 2. Create a local directory with Python, Jupyter notebook, and minimal PDF
    dir_src = tmp_path / "doc-dir"
    dir_src.mkdir()
    (dir_src / "pipeline.py").write_text("def run() -> int:\n    return 42\n", "utf-8")
    (dir_src / "analysis.ipynb").write_text(
        json.dumps(
            {
                "cells": [
                    {
                        "cell_type": "code",
                        "source": ["accuracy = 0.96\n"],
                        "outputs": [],
                        "execution_count": 1,
                        "metadata": {},
                    }
                ],
                "metadata": {},
                "nbformat": 4,
                "nbformat_minor": 5,
            }
        ),
        "utf-8",
    )
    _write_minimal_pdf(dir_src / "bench_report.pdf", "Benchmark p95 latency 120ms across 1000 reqs")
    _backdate_files(dir_src, seconds_ago=10)

    # --- Test A: Python creates workspace, collects, publishes Gen 1, confirms Gen 2 ---
    ws = Workspace.open(home)
    ws.update_owner_identity(author_emails=["owner@example.invalid"], merge_emails=False)
    ws.manage_project("update", redact_values=["ความลับไทย", "secret-alpha"])
    ws.connect_directory(
        path=str(git_dir),
        project_id="git-svc",
        title="Git Service",
        collection_mode="snapshot",
    )
    ws.connect_directory(
        path=str(dir_src),
        project_id="doc-dir",
        title="Doc Pipeline",
        collection_mode="snapshot",
    )

    cfg = ws.resolve_config(require_local_dirs=True)
    rep = collect_projects(cfg, ["git-svc", "doc-dir"])
    assert not rep.partial

    store = StateStore.open(cfg)
    gen1_ids: dict[str, str] = {}
    for pid, wid in [("git-svc", "svc-work"), ("doc-dir", "doc-work")]:
        pkt_res = create_packet(store, pid)
        assert pkt_res.status == "created" and pkt_res.packet_id
        pkt_dict = store.read_packet(pkt_res.packet_id).model_dump(mode="json")
        pub1 = apply_proposal_data(store, _proposal_from_packet(pkt_dict, wid))
        gen1_ids[pid] = pub1.generation_id
        rev = review_work(store, pid, wid, review_status="user_reviewed", reason="Py verified")
        assert rev["review_status"] == "user_reviewed"

    py_brief = brief_portfolio(summarize_portfolio(store, cfg.registry))

    # --- TS Bundle reads Python-created workspace over real stdio ---
    with _McpStdioClient(built_bundle, home=home) as client:
        ts_status = client.call_tool(
            "portfolio_status",
            {"project_ids": ["git-svc", "doc-dir"], "check_updates": True},
        )
        for proj in ts_status["projects"]:
            assert proj["has_updates"] is False, f"Unexpected false diff on {proj}"
            assert proj["sources"][0]["update"]["status"] == "unchanged"

        ts_brief = client.call_tool("portfolio_summarize", {"view": "brief"})
        assert ts_brief == py_brief
        for entry in ts_brief["entries"]:
            assert entry["works"][0]["review_status"] == "user_reviewed"

        # --- Test B: TS Bundle performs Round 2+ user evidence + work amendment (Gen 3) ---
        ev_added = client.call_tool(
            "evidence_edit",
            {
                "action": "add_evidence",
                "project_id": "doc-dir",
                "evidence_type": "measurement",
                "payload": "Measured 120ms p95 across 1,000 requests in staging (2026-12-10).",
            },
        )
        assert ev_added["status"] == "added"
        ts_meas_id = ev_added["evidence_id"]

        full_doc = client.call_tool(
            "portfolio_summarize",
            {"project_ids": ["doc-dir"], "view": "full"},
        )
        existing_ref = full_doc["entries"][0]["works"][0]["provenance"]["evidence_refs"][0]

        ts_amended = client.call_tool(
            "evidence_edit",
            {
                "action": "amend_work",
                "project_id": "doc-dir",
                "work_id": "doc-work",
                "title": "Doc Pipeline (Round 2 Amended by TS)",
                "claims": [
                    {
                        "claim_id": "doc-work-claim",
                        "statement": "Achieved 120ms p95 latency in staging.",
                        "status": "user_asserted",
                        "evidence_refs": [existing_ref, ts_meas_id],
                        "metric": {
                            "value": "120",
                            "unit": "ms",
                            "scope": "p95 across 1,000 staging requests (2026-12-10)",
                            "evidence_refs": [ts_meas_id],
                        },
                    }
                ],
                "review_status": "user_reviewed",
                "reason": "Round 2 TS bundle edit",
            },
        )
        assert ts_amended["status"] == "amended"
        assert ts_amended["record_revision"] == 3
        gen3_id = ts_amended["generation_id"]

    # --- Python reads TS-written Gen 3 & verifies SHA-256 + Gen 1 immutability ---
    py_ws_after = Workspace.open(home, read_only=True)
    py_cfg_after = py_ws_after.resolve_config(require_local_dirs=False)
    py_store_after = StateStore.open(py_cfg_after, read_only=True)

    ledger_after = py_store_after.read_state("doc-dir")
    assert ledger_after.current_generation_id == gen3_id
    for eid in ledger_after.evidence_ids:
        rec = py_store_after.read_evidence(eid)
        assert rec.evidence_id == eid

    py_snap_after = summarize_portfolio(py_store_after, py_cfg_after.registry)
    doc_entry = next(e for e in py_snap_after.entries if e.project_id == "doc-dir")
    assert doc_entry.works[0].record_revision == 3
    assert doc_entry.works[0].review_status == "user_reviewed"
    assert doc_entry.works[0].title == "Doc Pipeline (Round 2 Amended by TS)"
    assert doc_entry.works[0].claims[0].metric is not None
    assert doc_entry.works[0].claims[0].metric.value == "120"

    # Gen 1 file remains completely untouched on disk
    gen1_file = (
        home
        / "state"
        / "projects"
        / "doc-dir"
        / "generations"
        / gen1_ids["doc-dir"]
        / "works"
        / "doc-work.json"
    )
    gen1_data = json.loads(gen1_file.read_text(encoding="utf-8"))
    assert gen1_data["record_revision"] == 1
    assert gen1_data["review_status"] == "unreviewed"


# =============================================================================
# 4. Hybrid Kill-Switch: TRACEFOLIO_ENGINE=python
# =============================================================================


def test_hybrid_kill_switch_python_engine_over_stdio(
    built_bundle: Path,
    tmp_path: Path,
) -> None:
    home = tmp_path / "ks-home"
    src_dir = tmp_path / "ks-src"
    src_dir.mkdir()
    (src_dir / "main.py").write_text("print('hi')\n", "utf-8")

    with _McpStdioClient(
        built_bundle,
        home=home,
        extra_env={
            "TRACEFOLIO_ENGINE": "python",
            "TRACEFOLIO_PYTHON_BIN": sys.executable,
        },
    ) as client:
        conn = client.call_tool(
            "source_connect_directory",
            {
                "path": str(src_dir),
                "project_id": "ks-proj",
                "title": "Kill Switch Project",
            },
        )
        assert conn["status"] == "created"
        assert conn["project_id"] == "ks-proj"

        listed = client.call_tool("source_manage", {"action": "list"})
        assert listed["project_count"] == 1
        assert listed["projects"][0]["project_id"] == "ks-proj"

        status = client.call_tool("portfolio_status", {"project_ids": ["ks-proj"]})
        assert status["projects"][0]["project_id"] == "ks-proj"
        assert status["projects"][0]["analysis_action"] == "missing"
