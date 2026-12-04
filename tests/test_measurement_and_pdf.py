import json

import pytest

from tracefolio.collection import collect_projects, project_fingerprint, source_fingerprint
from tracefolio.contracts.routes import Limits
from tracefolio.errors import TracefolioError
from tracefolio.investigation import create_packet
from tracefolio.portfolio import brief_portfolio, summarize_portfolio
from tracefolio.privacy import mandatory_allowed
from tracefolio.private_config import load_config
from tracefolio.proposals import apply_proposal
from tracefolio.sources.pdfs import normalize_pdf
from tracefolio.state import StateStore


def _build_synthetic_pdf(text: str) -> bytes:
    """Build a minimal valid single-page PDF 1.4 containing literal ASCII text."""
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("ascii")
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
            + b"\nendstream endobj\n"
        ),
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(out)


def _setup_workspace(tmp_path, monkeypatch, *, include_paths, measurement_paths=None):
    source = tmp_path / "src_repo"
    source.mkdir(parents=True, exist_ok=True)
    private = tmp_path / "private"
    private.mkdir(parents=True, exist_ok=True)
    route = {
        "source_id": "docs-and-code",
        "kind": "local_directory",
        "collection_mode": "snapshot",
        "root_env": "TRACEFOLIO_MEAS_ROOT",
        "include_paths": include_paths,
    }
    if measurement_paths is not None:
        route["measurement_paths"] = measurement_paths
    routes_path = private / "routes.json"
    routes_path.write_text(
        json.dumps(
            {
                "schema_version": "1.0.0",
                "state_dir_env": "TRACEFOLIO_STATE_DIR",
                "projects": [
                    {
                        "project_id": "demo-eval",
                        "title": "Demo Eval Project",
                        "context": "Synthetic project for measurement discovery tests.",
                        "enabled": True,
                        "sources": [route],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("TRACEFOLIO_MEAS_ROOT", str(source))
    monkeypatch.setenv("TRACEFOLIO_STATE_DIR", str(tmp_path / "state"))
    return source, private, routes_path


def test_pdf_is_allowed_and_extracted_with_redaction_and_measurement_type(tmp_path, monkeypatch):
    assert mandatory_allowed("docs/benchmark-report.pdf") is True

    source, private, routes_path = _setup_workspace(
        tmp_path, monkeypatch, include_paths=["docs/**", "src/**"]
    )
    (source / "docs").mkdir()
    (source / "src").mkdir()
    (source / "docs" / "benchmark-report.pdf").write_bytes(
        _build_synthetic_pdf(
            "Evaluated router on 100 cases: pass rate 82.0% via https://private.invalid/run"
        )
    )
    (source / "docs" / "experiment_v1.md").write_text(
        "# Experiment v1\nMeasured accuracy 91.5% on N=200 held-out queries.\n",
        encoding="utf-8",
    )
    (source / "src" / "metrics.py").write_text(
        "TARGET_PASS_RATE = '95.0%'\n",
        encoding="utf-8",
    )

    cfg = load_config(routes_path)
    report = collect_projects(cfg, ["demo-eval"])
    assert not report.partial

    store = StateStore.open(cfg)
    packet = store.read_packet(create_packet(store, "demo-eval").packet_id)
    by_path = {e.source_relative_path: e for e in packet.evidence}

    pdf_ev = by_path["docs/benchmark-report.pdf"]
    assert pdf_ev.normalization == "pdf-text-v1"
    assert pdf_ev.evidence_type == "measurement"
    assert "82.0%" in pdf_ev.payload
    assert "private.invalid" not in pdf_ev.payload
    assert "[REDACTED_URL]" in pdf_ev.payload

    md_ev = by_path["docs/experiment_v1.md"]
    assert md_ev.evidence_type == "measurement"

    code_ev = by_path["src/metrics.py"]
    assert code_ev.evidence_type == "code"

    # Metric citing code-only evidence must still be rejected.
    bad_prop = private / "bad_proposal.json"
    bad_prop.write_text(
        json.dumps(
            {
                "packet_id": packet.packet_id,
                "packet_digest": packet.packet_digest,
                "project_id": "demo-eval",
                "base_generation_id": None,
                "collection_revision": packet.collection_revision,
                "project_summary": "Synthetic eval project.",
                "work_updates": [
                    {
                        "work_id": "eval-work",
                        "title": "Evaluation work",
                        "actions": ["Defined metric constants."],
                        "claims": [
                            {
                                "claim_id": "bad-metric",
                                "statement": "Code claims 95%.",
                                "status": "observed",
                                "evidence_refs": [code_ev.evidence_id],
                                "metric": {
                                    "value": "95.0",
                                    "unit": "percent",
                                    "scope": "code constant",
                                    "evidence_refs": [code_ev.evidence_id],
                                },
                            }
                        ],
                        "implementation_status": "implemented",
                        "analysis_status": "ready",
                        "provenance": {
                            "evidence_refs": [code_ev.evidence_id],
                            "source_ids": ["docs-and-code"],
                        },
                    }
                ],
                "analyzed_evidence_ids": ["*"],
                "excluded_evidence": [],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(TracefolioError, match="measurement_unverified"):
        apply_proposal(store, bad_prop)

    # Metric citing dynamically discovered PDF and Markdown report evidence succeeds.
    good_prop = private / "good_proposal.json"
    good_prop.write_text(
        json.dumps(
            {
                "packet_id": packet.packet_id,
                "packet_digest": packet.packet_digest,
                "project_id": "demo-eval",
                "base_generation_id": None,
                "collection_revision": packet.collection_revision,
                "project_summary": "Synthetic eval project with PDF and Markdown reports.",
                "work_updates": [
                    {
                        "work_id": "eval-work",
                        "title": "Router benchmark evaluation",
                        "actions": ["Evaluated router on synthetic benchmarks."],
                        "claims": [
                            {
                                "claim_id": "pdf-pass-rate",
                                "statement": "PDF benchmark report recorded 82.0% pass rate on 100 cases.",
                                "status": "observed",
                                "evidence_refs": [pdf_ev.evidence_id],
                                "metric": {
                                    "value": "82.0",
                                    "unit": "percent",
                                    "scope": "router pass rate on 100 cases (PDF report)",
                                    "evidence_refs": [pdf_ev.evidence_id],
                                },
                            },
                            {
                                "claim_id": "md-accuracy",
                                "statement": "Markdown report measured 91.5% accuracy on N=200 held-out queries.",
                                "status": "observed",
                                "evidence_refs": [md_ev.evidence_id],
                                "metric": {
                                    "value": "91.5",
                                    "unit": "percent",
                                    "scope": "accuracy on N=200 held-out queries",
                                    "evidence_refs": [md_ev.evidence_id],
                                },
                            },
                        ],
                        "implementation_status": "implemented",
                        "analysis_status": "ready",
                        "review_status": "unreviewed",
                        "provenance": {
                            "evidence_refs": [pdf_ev.evidence_id, md_ev.evidence_id, code_ev.evidence_id],
                            "source_ids": ["docs-and-code"],
                        },
                    }
                ],
                "analyzed_evidence_ids": ["*"],
                "excluded_evidence": [],
            }
        ),
        encoding="utf-8",
    )
    pub = apply_proposal(store, good_prop)
    assert pub.status == "published"

    brief = brief_portfolio(summarize_portfolio(store, cfg.registry))
    work_brief = brief["entries"][0]["works"][0]
    assert work_brief["review_status"] == "unreviewed"
    assert len(work_brief["metrics"]) == 2
    values = {(m["claim_id"], m["value"], m["unit"]) for m in work_brief["metrics"]}
    assert values == {
        ("pdf-pass-rate", "82.0", "percent"),
        ("md-accuracy", "91.5", "percent"),
    }


def test_explicit_measurement_paths_and_backward_compatible_fingerprints(tmp_path, monkeypatch):
    source, _, routes_path = _setup_workspace(
        tmp_path, monkeypatch, include_paths=["notes/**"]
    )
    (source / "notes").mkdir()
    (source / "notes" / "custom_log.txt").write_text(
        "Batch run completed: 42 items processed.\n", encoding="utf-8"
    )
    cfg_without = load_config(routes_path)
    p_without = cfg_without.registry.projects[0]
    fp_src_without = source_fingerprint(cfg_without, p_without, p_without.sources[0])
    fp_proj_without = project_fingerprint(cfg_without, p_without)

    # Explicit empty measurement_paths must preserve identical fingerprints.
    _, _, routes_empty = _setup_workspace(
        tmp_path / "empty_case", monkeypatch, include_paths=["notes/**"], measurement_paths=[]
    )
    monkeypatch.setenv("TRACEFOLIO_MEAS_ROOT", str(source))
    cfg_empty = load_config(routes_empty)
    p_empty = cfg_empty.registry.projects[0]
    assert source_fingerprint(cfg_empty, p_empty, p_empty.sources[0]) == fp_src_without
    assert project_fingerprint(cfg_empty, p_empty) == fp_proj_without

    # Setting measurement_paths classifies the matching file as measurement.
    _, _, routes_with = _setup_workspace(
        tmp_path / "with_case",
        monkeypatch,
        include_paths=["notes/**"],
        measurement_paths=["notes/*.txt"],
    )
    monkeypatch.setenv("TRACEFOLIO_MEAS_ROOT", str(source))
    cfg_with = load_config(routes_with)
    collect_projects(cfg_with, ["demo-eval"])
    store = StateStore.open(cfg_with)
    packet = store.read_packet(create_packet(store, "demo-eval").packet_id)
    assert packet.evidence[0].evidence_type == "measurement"


def test_corrupted_and_truncated_pdf_handling():
    limits = Limits(max_text_file_bytes=200)
    with pytest.raises(TracefolioError, match="invalid_pdf"):
        normalize_pdf(b"%PDF-1.4 corrupted-garbage", limits)

    long_pdf = _build_synthetic_pdf("Measured throughput 500 req/s " * 20)
    text, meta = normalize_pdf(long_pdf, limits)
    assert meta == {"normalization": "pdf-text-v1"}
    assert "[pdf-text-v1 truncated to byte budget]" in text
    assert len(text.encode("utf-8")) <= limits.max_text_file_bytes
