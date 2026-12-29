"""Cross-language PoC Parity Harness (Test A: Python -> TS, Test B: TS -> Python).

Runs strictly against an isolated synthetic TRACEFOLIO_HOME inside ts-poc/.poc-sandbox
and NEVER reads or modifies the user's real ~/.tracefolio/.
"""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import sys
import time
import zlib
from dataclasses import asdict
from pathlib import Path

WORKTREE_ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = WORKTREE_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from tracefolio.collection import project_fingerprint, source_fingerprint  # noqa: E402
from tracefolio.contracts.common import Coverage, SourceCoverage, utc_now  # noqa: E402
from tracefolio.contracts.evidence import EvidenceRecord, SourceCursor  # noqa: E402
from tracefolio.contracts.knowledge import (  # noqa: E402
    Claim,
    Metric,
    ProjectRecord,
    Provenance,
    Skill,
    WorkRecord,
)
from tracefolio.errors import TracefolioError  # noqa: E402
from tracefolio.portfolio import summarize_portfolio  # noqa: E402
from tracefolio.privacy import PrivacyPolicy, sanitize_text  # noqa: E402
from tracefolio.resume import check_resume_layout  # noqa: E402
from tracefolio.sources.base import digest, evidence_digest_body  # noqa: E402
from tracefolio.state import AnalysisLedger, SourceState, StateStore  # noqa: E402
from tracefolio.workspace import Workspace  # noqa: E402

POC_DIR = Path(__file__).resolve().parent
BUNDLE_PATH = POC_DIR / "dist" / "poc-cli.mjs"
SANDBOX_DIR = POC_DIR / ".poc-sandbox"


def run_ts(args: list[str], *, stdin_obj: object | None = None) -> tuple[int, dict]:
    stdin_text = json.dumps(stdin_obj, ensure_ascii=False) if stdin_obj is not None else None
    proc = subprocess.run(
        ["node", str(BUNDLE_PATH), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if not proc.stdout.strip():
        raise RuntimeError(
            f"TS CLI produced empty stdout (code={proc.returncode}, stderr={proc.stderr!r})"
        )
    return proc.returncode, json.loads(proc.stdout.strip())


def write_synthetic_png(path: Path, width: int = 850, height: int = 1100) -> None:
    """Write a valid 8-bit RGB PNG with symmetric margins (~0.40in top & bottom on US Letter)."""
    top_margin = 40  # 40/1100 * 11.0 = 0.400in
    bottom_margin = 44  # 44/1100 * 11.0 = 0.440in
    left_margin = 45
    right_margin = 45

    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        in_y = top_margin <= y < (height - bottom_margin)
        if not in_y:
            raw.extend(b"\xff" * (width * 3))
        else:
            row = bytearray(b"\xff" * (width * 3))
            # Draw dark text-like block inside margins
            for x in range(left_margin, width - right_margin):
                idx = x * 3
                row[idx] = 20
                row[idx + 1] = 20
                row[idx + 2] = 20
            raw.extend(row)

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=6)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png)


def make_evidence(
    *,
    project_id: str,
    source_id: str,
    origin: str,
    revision: str,
    rel_path: str | None,
    payload: str,
    evidence_type: str,
    policy: PrivacyPolicy,
) -> EvidenceRecord:
    clean = sanitize_text(payload, policy)
    rec = EvidenceRecord(
        evidence_id="pending",
        content_digest="pending",
        project_id=project_id,
        source_id=source_id,
        origin=origin,
        revision=revision,
        source_relative_path=rel_path,
        payload=clean.text,
        attribution="self",
        evidence_type=evidence_type,
        completeness="complete",
        redactions=clean.redactions,
        normalization=None,
        cells=[],
    )
    h = digest(evidence_digest_body(rec))
    rec.evidence_id = "ev-" + h
    rec.content_digest = h
    return rec


def main() -> int:
    if not BUNDLE_PATH.exists():
        print(f"ERROR: Single-file bundle not found at {BUNDLE_PATH}", file=sys.stderr)
        return 1

    if SANDBOX_DIR.exists():
        shutil.rmtree(SANDBOX_DIR)
    SANDBOX_DIR.mkdir(parents=True, exist_ok=True)

    home_dir = SANDBOX_DIR / "tracefolio-home"
    proj_dir = SANDBOX_DIR / "sample-project"
    proj_dir.mkdir(parents=True, exist_ok=True)
    (proj_dir / "README.md").write_text("# Sample Project\n", encoding="utf-8")
    (proj_dir / "src").mkdir()
    (proj_dir / "src" / "app.py").write_text("print('hello')\n", encoding="utf-8")

    # =========================================================================
    # SETUP: Build high-risk Python reference workspace & verified Generation 1
    # =========================================================================
    ws = Workspace.open(home=home_dir)
    ws.update_owner_identity(
        github_user_id=123456,
        github_login="poc-dev",
        author_emails=["Dev@Example.com", "dev2@example.com"],
    )
    ws.connect_directory(
        path=str(proj_dir),
        project_id="demo-proj",
        title="Demo Parity Project",
        context="High-risk parity validation project.",
        source_id="main",
        collection_mode="snapshot",
    )
    # Multiple redact values including Thai Unicode (tests R2: python json.dumps spacing + ensure_ascii)
    ws.manage_project(
        "update",
        redact_values=["AcmeSecretCorp", "โครงการลับไทย", "InternalCodename99"],
    )

    config = ws.resolve_config(project_ids=["demo-proj"], require_local_dirs=True)
    store = StateStore.open(config)
    project_route = config.registry.projects[0]
    source_route = project_route.sources[0]

    # 1) Legacy pre-v0.2.3 evidence (omits supersedes_evidence_id AND evidence_type on disk)
    legacy_body = {
        "schema_version": "1.0.0",
        "language": "en",
        "project_id": "demo-proj",
        "source_id": "main",
        "origin": "snapshot",
        "revision": "rev-legacy-1",
        "source_relative_path": "README.md",
        "payload": "Legacy snapshot evidence body",
        "attribution": "self",
        "completeness": "complete",
        "redactions": [],
        "normalization": None,
        "cells": [],
    }
    legacy_hash = digest(legacy_body)
    legacy_id = "ev-" + legacy_hash
    legacy_disk = {**legacy_body, "evidence_id": legacy_id, "content_digest": legacy_hash}
    store._atomic_json(store._path("evidence", legacy_id + ".json"), legacy_disk)
    # Verify Python itself reads the legacy record cleanly
    assert store.read_evidence(legacy_id).evidence_type == "code"

    # 2) Modern v0.2.3+ Unicode code evidence
    ev_unicode = make_evidence(
        project_id="demo-proj",
        source_id="main",
        origin="snapshot",
        revision="rev-2",
        rel_path="src/app.py",
        payload="Implemented router for AcmeSecretCorp (ระบบส่งข้อความ 🚀) by dev@example.com",
        evidence_type="code",
        policy=config.policy,
    )
    store.put_evidence(ev_unicode)

    # 3) Measurement user_note evidence
    ev_meas = make_evidence(
        project_id="demo-proj",
        source_id="main",
        origin="user_note",
        revision="user-note-seed001",
        rel_path=None,
        payload="Production load test measured p95 latency of 180ms across 10k req/s.",
        evidence_type="measurement",
        policy=config.policy,
    )
    store.put_evidence(ev_meas)

    # 19-digit st_mtime_ns timestamps exceeding JS Number.MAX_SAFE_INTEGER (9007199254740991)
    NS_APP = 1735448400123456789
    NS_README = 1735448400987654321

    src_fp = source_fingerprint(config, project_route, source_route)
    proj_fp = project_fingerprint(config, project_route)

    cursor = SourceCursor(
        collection_mode="snapshot",
        fingerprint=src_fp,
        head="dir-head-001",
        inventory={"README.md": legacy_id, "src/app.py": ev_unicode.evidence_id},
        file_stats={"src/app.py": [NS_APP, 4096], "README.md": [NS_README, 512]},
        observed_at=utc_now(),
    )
    src_cov = Coverage(
        state="complete",
        pending_evidence_count=0,
        sources=[
            SourceCoverage(
                source_id="main",
                revision="dir-head-001",
                collection_state="complete",
                analysis_state="complete",
                limitations=[],
            )
        ],
    )
    ledger = AnalysisLedger(
        collection_revision=1,
        route_fingerprint=proj_fp,
        sources={
            "main": SourceState(cursor=cursor, coverage=src_cov, fingerprint=src_fp, errors=[])
        },
        evidence_ids=[legacy_id, ev_unicode.evidence_id, ev_meas.evidence_id],
    )
    store.save_state("demo-proj", ledger)

    work1 = WorkRecord(
        project_id="demo-proj",
        work_id="router-core",
        title="Low-Latency Request Router",
        problem="Reduce tail latency under burst traffic.",
        actions=["Built bounded async router", "Benchmarked production traffic"],
        skills=[Skill(name="Python", evidence_refs=[ev_unicode.evidence_id])],
        claims=[
            Claim(
                claim_id="latency-p95",
                statement="Achieved 180ms p95 latency at 10k req/s.",
                status="observed",
                evidence_refs=[ev_meas.evidence_id, ev_unicode.evidence_id],
                metric=Metric(
                    value="180",
                    unit="ms",
                    scope="production load test 10k req/s",
                    evidence_refs=[ev_meas.evidence_id],
                ),
            )
        ],
        contribution="self_authored",
        implementation_status="deployed",
        analysis_status="ready",
        review_status="user_reviewed",
        unknowns=[],
        provenance=Provenance(
            source_ids=["main"],
            evidence_refs=sorted([legacy_id, ev_unicode.evidence_id, ev_meas.evidence_id]),
            collection_ids=[],
            packet_ids=[],
        ),
        record_revision=1,
    )
    proj_rec = ProjectRecord(
        project_id="demo-proj",
        record_revision=1,
        title="Demo Parity Project",
        summary="Verified router work.",
        review_status="user_reviewed",
        source_ids=["main"],
        work_ids=["router-core"],
        evidence_ids=[legacy_id, ev_unicode.evidence_id, ev_meas.evidence_id],
        coverage=src_cov,
        unknowns=[],
    )
    pub1 = store.publish("demo-proj", None, proj_rec, [work1], ledger)
    gen1_id = pub1.generation_id

    png_path = SANDBOX_DIR / "resume_page1.png"
    write_synthetic_png(png_path)

    results: list[dict] = []

    def record_result(test_id: str, name: str, passed: bool, detail: str) -> None:
        results.append({"id": test_id, "name": name, "passed": passed, "detail": detail})
        tag = "PASS" if passed else "FAIL"
        print(f"[{tag}] {test_id} — {name}: {detail}")

    # =========================================================================
    # TEST A: Backward Compatibility (Python -> TS Single-File Bundle)
    # =========================================================================
    code, ts_verify = run_ts(["verify-state", "--home", str(home_dir), "--project", "demo-proj"])
    assert code == 0, f"verify-state failed: {ts_verify}"

    # A1: policy.json epoch parity (R2)
    a1_ok = ts_verify["policy_epoch"] == config.policy.epoch
    record_result(
        "A1",
        "policy.json Epoch Parity (R2: multi-redact + Thai Unicode)",
        a1_ok,
        f"py={config.policy.epoch[:26]}... ts={ts_verify['policy_epoch'][:26]}...",
    )

    # A2: Evidence digest verification (R1: Legacy + Unicode + Measurement)
    ts_ev_ids = [e["evidence_id"] for e in ts_verify["evidences"]]
    a2_ok = ts_ev_ids == [legacy_id, ev_unicode.evidence_id, ev_meas.evidence_id]
    record_result(
        "A2",
        "Evidence SHA-256 Digest Parity (R1: Legacy + Unicode + Modern)",
        a2_ok,
        f"verified {len(ts_ev_ids)}/3 evidence files identically",
    )

    # A3: Source & Project Fingerprint Parity (R4)
    a3_ok = (
        ts_verify["project_fingerprint"] == proj_fp
        and ts_verify["source_fingerprints"]["main"] == src_fp
        and ts_verify["project_fingerprint"] == ts_verify["ledger_route_fingerprint"]
    )
    record_result(
        "A3",
        "Source & Project Fingerprint Parity (R4)",
        a3_ok,
        f"proj_fp match={ts_verify['project_fingerprint'] == proj_fp}, src_fp match={ts_verify['source_fingerprints']['main'] == src_fp}",
    )

    # A4: Verified Work Preservation in TS summarize_portfolio (R4)
    code, ts_sum = run_ts(["summarize", "--home", str(home_dir)])
    py_sum = summarize_portfolio(store, config.registry)
    ts_entry = ts_sum["entries"][0]
    py_entry = py_sum.entries[0]
    a4_ok = (
        code == 0
        and ts_entry["status"] == py_entry.status == "ready"
        and ts_entry["errors"] == []
        and ts_entry["works"][0]["review_status"] == "user_reviewed"
        and ts_entry["works"][0]["record_revision"] == 1
    )
    record_result(
        "A4",
        "Verified Work Preservation (user_reviewed not downgraded)",
        a4_ok,
        f"status={ts_entry['status']}, review_status={ts_entry['works'][0]['review_status']}, errors={ts_entry['errors']}",
    )

    # A5: 64-bit st_mtime_ns BigInt precision (R10)
    ts_stats = ts_verify["file_stats"]["main"]
    a5_ok = (
        ts_stats["src/app.py"] == [str(NS_APP), "4096"]
        and ts_stats["README.md"] == [str(NS_README), "512"]
    )
    record_result(
        "A5",
        "64-bit st_mtime_ns BigInt Precision (R10)",
        a5_ok,
        f"app.py mtime_ns={ts_stats['src/app.py'][0]} (expected {NS_APP})",
    )

    # A6: Privacy Redaction Regex Parity (R8)
    redact_cases = [
        "Token ghp_1234567890abcdef123456 and sk-abcdef1234567890xyz",
        "password: MySuperSecretValue\nAPI_KEY = xyz987654321",
        "Connect to https://internal.corp/v1/jobs and postgresql://db:5432/prod",
        "Contact alice.smith@example.org from 192.168.10.25 or 10.0.4.9",
        r"Windows path C:\Users\Alice\secret\file.txt and UNC \\fileserver\team\doc.pdf",
        "POSIX path /home/alice/projects/secret/main.py and relative src/app.py",
        "Mentioned AcmeSecretCorp and โครงการลับไทย and InternalCodename99",
        "Safe technical sentence with 180ms p95 latency and 99.5% pass rate.",
    ]
    py_redacted = [
        {"text": sanitize_text(c, config.policy).text, "redactions": sanitize_text(c, config.policy).redactions}
        for c in redact_cases
    ]
    code, ts_red = run_ts(
        ["sanitize"],
        stdin_obj={
            "policy": {"literals": list(config.policy.literals), "epoch": config.policy.epoch},
            "cases": redact_cases,
        },
    )
    mismatches = []
    for idx, (py_r, ts_r) in enumerate(zip(py_redacted, ts_red["results"], strict=True)):
        if py_r != ts_r:
            mismatches.append({"case": idx, "py": py_r, "ts": ts_r})
    a6_ok = code == 0 and len(mismatches) == 0
    record_result(
        "A6",
        "Privacy Redaction Regex Parity (R8: 8 edge cases)",
        a6_ok,
        f"{len(redact_cases) - len(mismatches)}/{len(redact_cases)} exact matches"
        + (f" mismatches={mismatches}" if mismatches else ""),
    )

    # A7: Pure-Node PNG Layout Checker Parity (R6)
    py_layout = asdict(check_resume_layout(png_path, page_size="us-letter", force_stdlib=True))
    code, ts_layout = run_ts(["check-layout", "--target", str(png_path), "--page-size", "us-letter"])
    layout_keys = [
        "width_px",
        "height_px",
        "top_px",
        "bottom_px",
        "left_px",
        "right_px",
        "top_in",
        "bottom_in",
        "left_in",
        "right_in",
        "bottom_to_top_ratio",
        "vertical_delta_in",
        "abs_vertical_delta_in",
        "status",
    ]
    layout_diffs = {
        k: (py_layout[k], ts_layout.get(k))
        for k in layout_keys
        if py_layout[k] != ts_layout.get(k)
    }
    a7_ok = code == 0 and len(layout_diffs) == 0
    record_result(
        "A7",
        "Pure-Node PNG Layout Checker Parity (R6: node:zlib)",
        a7_ok,
        f"status={ts_layout.get('status')}, top_in={ts_layout.get('top_in')}, bottom_in={ts_layout.get('bottom_in')}, diffs={layout_diffs}",
    )

    # =========================================================================
    # TEST B: Forward / Rollback Safety (TS Writes -> Python Reads Back)
    # =========================================================================

    # B1: TS add_evidence -> Python StateStore.read_evidence()
    code, ts_add = run_ts(
        ["add-evidence", "--home", str(home_dir), "--project", "demo-proj"],
        stdin_obj={
            "payload": "Benchmark v2 for AcmeSecretCorp (password=secret999, 10.0.0.5): p95 latency dropped to 120ms.",
            "evidence_type": "measurement",
            "source_id": "main",
            "reason": "Add Round 2 benchmark from TS engine",
        },
    )
    assert code == 0, f"TS add-evidence failed: {ts_add}"
    new_ev_id = ts_add["evidence_id"]

    # Re-open completely fresh Python Workspace & StateStore
    py_ws2 = Workspace.open(home=home_dir, read_only=True)
    py_cfg2 = py_ws2.resolve_config(project_ids=["demo-proj"], require_local_dirs=True)
    py_store2 = StateStore.open(py_cfg2, read_only=True)
    py_read_ev = py_store2.read_evidence(new_ev_id)
    b1_ok = (
        py_read_ev.evidence_id == new_ev_id
        and py_read_ev.evidence_type == "measurement"
        and "secret999" not in py_read_ev.payload
        and "AcmeSecretCorp" not in py_read_ev.payload
        and "[REDACTED_CREDENTIAL]" in py_read_ev.payload
    )
    record_result(
        "B1",
        "TS add_evidence -> Python read_evidence() Integrity & Redaction",
        b1_ok,
        f"python verified {new_ev_id[:18]}... redactions={py_read_ev.redactions}",
    )

    # B2: TS amend_work (Round 2+) -> Python read_state + current + summarize_portfolio
    code, ts_amend = run_ts(
        ["amend-work", "--home", str(home_dir), "--project", "demo-proj", "--work", "router-core"],
        stdin_obj={
            "title": "Low-Latency Request Router v2",
            "claims": [
                {
                    "claim_id": "latency-p95-v2",
                    "statement": "Reduced p95 latency from 180ms to 120ms in v2 benchmark.",
                    "status": "user_asserted",
                    "evidence_refs": [new_ev_id, ev_unicode.evidence_id],
                    "metric": {
                        "value": "120",
                        "unit": "ms",
                        "scope": "v2 production benchmark",
                        "evidence_refs": [new_ev_id],
                    },
                }
            ],
            "review_status": "user_reviewed",
            "reason": "Round 2 verified amendment via TS engine",
        },
    )
    assert code == 0, f"TS amend-work failed: {ts_amend}"
    gen2_id = ts_amend["generation_id"]

    py_ledger2 = py_store2.read_state("demo-proj")
    py_gen2 = py_store2.current("demo-proj", py_ledger2)
    py_sum2 = summarize_portfolio(py_store2, py_cfg2.registry)
    py_e2 = py_sum2.entries[0]
    gen1_preserved = (home_dir / "state" / "projects" / "demo-proj" / "generations" / gen1_id / "project.json").exists()
    b2_ok = (
        gen1_preserved
        and py_gen2 is not None
        and py_gen2.generation_id == gen2_id
        and gen2_id != gen1_id
        and py_gen2.works[0].record_revision == 2
        and py_gen2.works[0].review_status == "user_reviewed"
        and py_e2.status == "ready"
        and py_e2.errors == []
    )
    record_result(
        "B2",
        "TS amend_work (Round 2+) -> Python read_state & summarize_portfolio",
        b2_ok,
        f"gen1_preserved={gen1_preserved}, gen2={gen2_id[:14]}..., rev={py_gen2.works[0].record_revision if py_gen2 else None}, status={py_e2.status}",
    )

    # B3: R10 Round-Trip — Python re-reads file_stats after TS wrote state.json!
    py_stats_after_ts = py_ledger2.sources["main"].cursor.file_stats
    b3_ok = (
        py_stats_after_ts["src/app.py"] == [NS_APP, 4096]
        and py_stats_after_ts["README.md"] == [NS_README, 512]
    )
    record_result(
        "B3",
        "R10 Round-Trip: 64-bit st_mtime_ns preserved after TS state.json write",
        b3_ok,
        f"python read back app.py={py_stats_after_ts['src/app.py'][0]} (exact={py_stats_after_ts['src/app.py'][0] == NS_APP})",
    )

    # B4: Shared Atomic Lock Contention (Both Directions: TS->Py and Py->TS)
    ready_file = SANDBOX_DIR / "ts_lock_ready"
    ts_holder = subprocess.Popen(
        [
            "node",
            str(BUNDLE_PATH),
            "hold-lock",
            "--home",
            str(home_dir),
            "--project",
            "demo-proj",
            "--ready-file",
            str(ready_file),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    ts_to_py_blocked = False
    try:
        deadline = time.monotonic() + 5.0
        while not ready_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert ready_file.exists(), "TS lock holder did not become ready"
        try:
            with py_store2.lock("demo-proj"):
                pass
        except TracefolioError as exc:
            ts_to_py_blocked = exc.code == "project_locked"
    finally:
        if ts_holder.stdin:
            ts_holder.stdin.close()
        ts_holder.wait(timeout=10)

    py_to_ts_blocked = False
    with py_store2.lock("demo-proj"):
        lk_code, lk_resp = run_ts(["try-lock", "--home", str(home_dir), "--project", "demo-proj"])
        py_to_ts_blocked = lk_code == 3 and lk_resp.get("error") == "project_locked"

    b4_ok = ts_to_py_blocked and py_to_ts_blocked
    record_result(
        "B4",
        "Shared Atomic Directory Lock Contention (TS->Py & Py->TS)",
        b4_ok,
        f"TS->Py blocked={ts_to_py_blocked}, Py->TS blocked={py_to_ts_blocked}",
    )

    # =========================================================================
    # Performance & Bundle Metrics
    # =========================================================================
    bundle_bytes = BUNDLE_PATH.stat().st_size

    ts_times = []
    for _ in range(5):
        t0 = time.perf_counter()
        subprocess.run(["node", str(BUNDLE_PATH), "ping"], capture_output=True, check=True)
        ts_times.append((time.perf_counter() - t0) * 1000)

    py_times = []
    for _ in range(5):
        t0 = time.perf_counter()
        subprocess.run(
            [sys.executable, "-c", "import tracefolio.mcp_server"],
            capture_output=True,
            check=True,
        )
        py_times.append((time.perf_counter() - t0) * 1000)

    summary = {
        "total": len(results),
        "passed": sum(1 for r in results if r["passed"]),
        "failed": sum(1 for r in results if not r["passed"]),
        "bundle_bytes": bundle_bytes,
        "ts_startup_ms_avg": round(sum(ts_times) / len(ts_times), 1),
        "py_import_ms_avg": round(sum(py_times) / len(py_times), 1),
        "results": results,
    }
    print("\n=== POC SUMMARY JSON ===")
    print(json.dumps(summary, indent=2, ensure_ascii=False))

    # Clean temporary sandbox after run
    shutil.rmtree(SANDBOX_DIR, ignore_errors=True)
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
