from __future__ import annotations

import struct
import zlib
from pathlib import Path

from tracefolio import resume as checker
from tracefolio.workspace import Workspace


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _write_synthetic_png(
    path: Path,
    *,
    width: int,
    height: int,
    ink_box: tuple[int, int, int, int] | None,
    color_type: int = 2,
    filter_type: int = 0,
) -> Path:
    """Create a valid 8-bit PNG (RGB or RGBA) with a dark rectangle at ink_box."""
    bpp = 3 if color_type == 2 else 4
    white_px = (255, 255, 255) if bpp == 3 else (255, 255, 255, 255)
    ink_px = (20, 20, 20) if bpp == 3 else (20, 20, 20, 255)

    scanlines: list[bytes] = []
    prev_raw = bytearray(width * bpp)

    for y in range(height):
        raw = bytearray(width * bpp)
        for x in range(width):
            is_ink = (
                ink_box is not None
                and ink_box[0] <= x < ink_box[2]
                and ink_box[1] <= y < ink_box[3]
            )
            px = ink_px if is_ink else white_px
            offset = x * bpp
            raw[offset : offset + bpp] = bytes(px)

        if filter_type == 0:
            filtered = bytes(raw)
        elif filter_type == 1:  # Sub
            out = bytearray(len(raw))
            for i in range(len(raw)):
                left = raw[i - bpp] if i >= bpp else 0
                out[i] = (raw[i] - left) & 0xFF
            filtered = bytes(out)
        elif filter_type == 2:  # Up
            filtered = bytes((raw[i] - prev_raw[i]) & 0xFF for i in range(len(raw)))
        elif filter_type == 3:  # Average
            out = bytearray(len(raw))
            for i in range(len(raw)):
                left = raw[i - bpp] if i >= bpp else 0
                out[i] = (raw[i] - ((left + prev_raw[i]) >> 1)) & 0xFF
            filtered = bytes(out)
        elif filter_type == 4:  # Paeth
            out = bytearray(len(raw))
            for i in range(len(raw)):
                a = raw[i - bpp] if i >= bpp else 0
                b = prev_raw[i]
                c = prev_raw[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                out[i] = (raw[i] - pred) & 0xFF
            filtered = bytes(out)
        else:
            raise ValueError(f"Unsupported test filter {filter_type}")

        scanlines.append(bytes([filter_type]) + filtered)
        prev_raw = raw

    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    idat = zlib.compress(b"".join(scanlines))
    payload = (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )
    path.write_bytes(payload)
    return path


def test_balanced_one_page_resume_passes(tmp_path: Path) -> None:
    # 100 px/in synthetic US-Letter canvas: 850 x 1100
    # Top = 45 px (0.45 in), Bottom = 50 px (0.50 in), ratio = 1.11x, delta = +0.05 in
    _write_synthetic_png(
        tmp_path / "Candidate_CV_1.png",
        width=850,
        height=1100,
        ink_box=(45, 45, 805, 1050),
    )

    metrics = checker.check_resume_layout(tmp_path, force_stdlib=True)
    assert metrics.status == "PASS"
    assert metrics.recommendation == "PASS"
    assert metrics.png_count == 1
    assert metrics.top_in == 0.45
    assert metrics.bottom_in == 0.5
    assert metrics.bottom_to_top_ratio == 1.11
    assert metrics.failures == []


def test_bottom_whitespace_asymmetry_fails_with_clear_recommendation(tmp_path: Path) -> None:
    # Mirrors observed bug: top=0.36in, bottom=1.19in -> ratio=3.31x
    _write_synthetic_png(
        tmp_path / "Candidate_CV_1.png",
        width=850,
        height=1100,
        ink_box=(45, 36, 805, 981),
    )

    metrics = checker.check_resume_layout(tmp_path, force_stdlib=True)
    assert metrics.status == "FAIL"
    assert metrics.recommendation == "ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE"
    assert metrics.bottom_to_top_ratio is not None and metrics.bottom_to_top_ratio > 3.0
    assert any("bottom/top ratio" in f for f in metrics.failures)
    assert any("|bottom - top|" in f for f in metrics.failures)


def test_moderate_bottom_excess_recommends_add_content_before_spacing(tmp_path: Path) -> None:
    # top=0.38in, bottom=0.75in -> delta=+0.37in (>= 0.30in), ratio=1.97x
    # Must recommend adding evidenced content before stretching vertical spacing.
    _write_synthetic_png(
        tmp_path / "Candidate_CV_1.png",
        width=850,
        height=1100,
        ink_box=(45, 38, 805, 1025),
    )

    metrics = checker.check_resume_layout(tmp_path, force_stdlib=True)
    assert metrics.status == "FAIL"
    assert metrics.recommendation == "ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE"


def test_small_bottom_residual_recommends_micro_calibration(tmp_path: Path) -> None:
    # top=0.40in, bottom=0.66in -> delta=+0.26in (0.22in < delta < 0.30in), ratio=1.65x
    _write_synthetic_png(
        tmp_path / "Candidate_CV_1.png",
        width=850,
        height=1100,
        ink_box=(45, 40, 805, 1034),
    )

    metrics = checker.check_resume_layout(tmp_path, force_stdlib=True)
    assert metrics.status == "FAIL"
    assert metrics.recommendation == "CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING"


def test_inflated_top_margin_fails_reduce_margins_and_add_content(tmp_path: Path) -> None:
    # Mirrors inflated v2 spacing: top=0.53in (> 0.50in cap), bottom=0.52in (ratio=0.98x)
    _write_synthetic_png(
        tmp_path / "Candidate_CV_1.png",
        width=850,
        height=1100,
        ink_box=(45, 53, 805, 1048),
    )

    metrics = checker.check_resume_layout(tmp_path, force_stdlib=True)
    assert metrics.status == "FAIL"
    assert metrics.recommendation == "REDUCE_MARGINS_AND_ADD_CONTENT"
    assert any("max_top_margin_in" in f for f in metrics.failures)


def test_audit_design_spacing_passes_baseline_and_warns_on_inflation(tmp_path: Path) -> None:
    baseline_yaml = {
        "cv": {"name": "Synthetic Candidate"},
        "design": {
            "page": {"top_margin": "0.40in", "bottom_margin": "0.40in"},
            "typography": {"font_size": {"body": "9pt"}, "line_spacing": "0.48em"},
            "section_titles": {"space_above": "0.24cm"},
            "sections": {"space_between_regular_entries": "0.44em"},
            "entries": {"highlights": {"space_between_items": "0.10em"}},
        },
    }
    ok = checker.audit_design_spacing(baseline_yaml)
    assert ok["status"] == "PASS"
    assert ok["warnings"] == []

    inflated_yaml = {
        "cv": {"name": "Synthetic Candidate"},
        "design": {
            "page": {"top_margin": "0.55in", "bottom_margin": "0.55in"},
            "typography": {"font_size": {"body": "8.9pt"}, "line_spacing": "0.54em"},
            "section_titles": {"space_above": "0.32cm"},
            "sections": {"space_between_regular_entries": "0.55em"},
            "entries": {"highlights": {"space_between_items": "0.17em"}},
        },
    }
    warn = checker.audit_design_spacing(inflated_yaml)
    assert warn["status"] == "WARN"
    assert len(warn["warnings"]) == 6
    assert any("page.top_margin" in w for w in warn["warnings"])
    assert any("typography.line_spacing" in w for w in warn["warnings"])
    assert any("entries.highlights.space_between_items" in w for w in warn["warnings"])


def test_two_page_output_fails_tighten_to_one_page(tmp_path: Path) -> None:
    _write_synthetic_png(tmp_path / "Candidate_CV_1.png", width=85, height=110, ink_box=(5, 5, 80, 105))
    _write_synthetic_png(tmp_path / "Candidate_CV_2.png", width=85, height=110, ink_box=(5, 5, 80, 30))

    metrics = checker.check_resume_layout(tmp_path)
    assert metrics.status == "FAIL"
    assert metrics.png_count == 2
    assert metrics.recommendation == "TIGHTEN_TO_1_PAGE"


def test_bottom_crowding_and_top_crowding_are_rejected(tmp_path: Path) -> None:
    crowded_bottom = _write_synthetic_png(
        tmp_path / "bottom_tight.png",
        width=850,
        height=1100,
        ink_box=(45, 48, 805, 1080),  # bottom=0.20in
    )
    res_bottom = checker.check_resume_layout(crowded_bottom, force_stdlib=True)
    assert res_bottom.status == "FAIL"
    assert res_bottom.recommendation == "REDUCE_BOTTOM_CROWDING"

    crowded_top = _write_synthetic_png(
        tmp_path / "top_tight.png",
        width=850,
        height=1100,
        ink_box=(45, 20, 805, 1075),  # top=0.20in, bottom=0.25in -> both too tight
    )
    res_top = checker.check_resume_layout(crowded_top, force_stdlib=True)
    assert res_top.status == "FAIL"


def test_stdlib_png_decoder_handles_all_filters_and_rgba(tmp_path: Path) -> None:
    expected_box = (12, 18, 70, 92)
    for color_type in (2, 6):
        for filter_type in (0, 1, 2, 3, 4):
            png = _write_synthetic_png(
                tmp_path / f"ct{color_type}_f{filter_type}.png",
                width=85,
                height=110,
                ink_box=expected_box,
                color_type=color_type,
                filter_type=filter_type,
            )
            w, h, bbox = checker.measure_png_ink_bounds(png, force_stdlib=True)
            assert (w, h, bbox) == (85, 110, expected_box)


def test_profile_and_render_resume_with_layout_check(tmp_path: Path) -> None:
    ws = Workspace.open(tmp_path / "tf-home")
    assert checker.get_profile(ws)["exists"] is False
    saved = checker.save_profile(ws, {"basics": {"name": "Synthetic Candidate"}})
    assert saved["status"] == "saved"
    assert checker.get_profile(ws)["profile"]["basics"]["name"] == "Synthetic Candidate"

    def fake_runner(yaml_path: Path, out_dir: Path) -> tuple[int, str]:
        assert yaml_path.exists()
        (out_dir / "CV.pdf").write_bytes(b"%PDF-1.4\n")
        _write_synthetic_png(out_dir / "CV_1.png", width=850, height=1100, ink_box=(45, 45, 805, 1052))
        return 0, ""

    result = checker.render_resume(
        ws,
        role_slug="AI-Engineer",
        rendercv_yaml="cv:\n  name: Synthetic Candidate\n",
        runner=fake_runner,
    )
    assert result["status"] == "rendered"
    assert result["layout"]["status"] == "PASS"
    assert result["layout"]["top_in"] == 0.45
    assert result["layout"]["bottom_in"] == 0.48
    assert result["spacing_audit"]["status"] == "PASS"

    checked = checker.check_layout_for_role(ws, role_slug="AI-Engineer")
    assert checked["status"] == "PASS"

    # Re-rendering after a 2-page spill must clean stale page-2 PNG before checking layout
    out_dir = ws.resumes_dir / "Resume-AI-Engineer"
    _write_synthetic_png(out_dir / "CV_2.png", width=850, height=1100, ink_box=(45, 45, 805, 300))
    rerendered = checker.render_resume(
        ws,
        role_slug="AI-Engineer",
        rendercv_yaml="cv:\n  name: Synthetic Candidate\n",
        runner=fake_runner,
    )
    assert rerendered["layout"]["status"] == "PASS"
    assert rerendered["layout"]["png_count"] == 1


def test_render_resume_page_size_mismatch_and_missing_rendercv(tmp_path: Path, monkeypatch) -> None:
    import builtins

    import pytest

    from tracefolio.errors import TracefolioError

    ws = Workspace.open(tmp_path / "tf-home")
    with pytest.raises(TracefolioError, match="invalid_yaml"):
        checker.render_resume(
            ws,
            role_slug="SWE",
            rendercv_yaml="cv:\n  name: Test\ndesign:\n  page:\n    size: a4\n",
            page_size="us-letter",
        )

    real_import = builtins.__import__

    def block_rendercv(name, *args, **kwargs):
        if name == "rendercv":
            raise ImportError("No module named 'rendercv'")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", block_rendercv)
    with pytest.raises(TracefolioError, match="rendercv_not_installed"):
        checker.render_resume(
            ws,
            role_slug="SWE",
            rendercv_yaml="cv:\n  name: Test\n",
        )


def test_real_rendercv_invocation_when_installed(tmp_path: Path) -> None:
    import pytest

    pytest.importorskip("rendercv")
    ws = Workspace.open(tmp_path / "tf-home")
    sample_yaml = """\
cv:
  name: Synthetic Candidate
  location: Bangkok, Thailand
  email: candidate@example.com
  sections:
    EXPERIENCE:
      - company: Example Corp
        position: Software Engineer
        location: Remote
        start_date: 2025-01
        end_date: present
        highlights:
          - "**Architecture:** Built deterministic MCP evidence tools."
design:
  theme: harvard
  page:
    size: us-letter
    top_margin: 0.42in
    bottom_margin: 0.42in
    left_margin: 0.45in
    right_margin: 0.45in
    show_footer: false
    show_top_note: false
  templates:
    experience_entry:
      main_column: "**COMPANY** — *POSITION* (LOCATION)\\nSUMMARY\\nHIGHLIGHTS"
locale:
  language: english
  present: Present
"""
    res = checker.render_resume(ws, role_slug="Real-Render-Check", rendercv_yaml=sample_yaml)
    assert res["status"] == "rendered"
    assert len(res["pdf_files"]) == 1
    assert len(res["png_files"]) == 1
    assert res["layout"]["png_count"] == 1
