"""Cross-language Python <-> TypeScript Wave 1 Resume Core Parity tests.

Verifies exact parity between ``src/tracefolio/resume.py`` and
``packages/tracefolio-mcp/src/{png_layout,resume}.ts`` across:
- ``check_resume_layout`` (all 5 PNG color types, all 5 filters, all layout recommendations)
- ``audit_design_spacing`` (all 6 hard ceilings and unit conversions)
- ``get_profile`` / ``save_profile`` (bidirectional Python <-> TS round-trip)
- ``render_resume`` & ``check_layout_for_role`` (with mock runner, stale cleanup, and guards)
"""

from __future__ import annotations

import json
import struct
import subprocess
import zlib
from dataclasses import asdict
from pathlib import Path

import pytest

from tracefolio import resume as py_resume
from tracefolio.errors import TracefolioError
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


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _write_png(
    path: Path,
    *,
    width: int,
    height: int,
    ink_box: tuple[int, int, int, int] | None,
    color_type: int = 2,
    filter_type: int = 0,
) -> Path:
    """Create a valid 8-bit non-interlaced PNG for any color type (0,2,3,4,6) and filter (0..4)."""
    bpp = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    stride = width * bpp
    scanlines: list[bytes] = []
    prev_raw = bytearray(stride)

    for y in range(height):
        raw = bytearray(stride)
        for x in range(width):
            is_ink = (
                ink_box is not None
                and ink_box[0] <= x < ink_box[2]
                and ink_box[1] <= y < ink_box[3]
            )
            off = x * bpp
            if color_type == 0:
                raw[off] = 20 if is_ink else 255
            elif color_type == 2:
                v = 20 if is_ink else 255
                raw[off : off + 3] = bytes((v, v, v))
            elif color_type == 3:
                raw[off] = 1 if is_ink else 0
            elif color_type == 4:
                raw[off : off + 2] = bytes((20 if is_ink else 255, 255))
            elif color_type == 6:
                v = 20 if is_ink else 255
                raw[off : off + 4] = bytes((v, v, v, 255))

        if filter_type == 0:
            filtered = bytes(raw)
        elif filter_type == 1:
            filtered = bytes(
                (raw[i] - (raw[i - bpp] if i >= bpp else 0)) & 0xFF for i in range(stride)
            )
        elif filter_type == 2:
            filtered = bytes((raw[i] - prev_raw[i]) & 0xFF for i in range(stride))
        elif filter_type == 3:
            filtered = bytes(
                (raw[i] - (((raw[i - bpp] if i >= bpp else 0) + prev_raw[i]) >> 1)) & 0xFF
                for i in range(stride)
            )
        elif filter_type == 4:
            filtered = bytes(
                (
                    raw[i]
                    - _paeth(
                        raw[i - bpp] if i >= bpp else 0,
                        prev_raw[i],
                        prev_raw[i - bpp] if i >= bpp else 0,
                    )
                )
                & 0xFF
                for i in range(stride)
            )
        else:
            raise ValueError(f"Unsupported filter_type={filter_type}")

        scanlines.append(bytes([filter_type]) + filtered)
        prev_raw = raw

    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    chunks = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", ihdr)]
    if color_type == 3:
        chunks.append(_png_chunk(b"PLTE", bytes((255, 255, 255, 20, 20, 20))))
    chunks.append(_png_chunk(b"IDAT", zlib.compress(b"".join(scanlines))))
    chunks.append(_png_chunk(b"IEND", b""))
    path.write_bytes(b"".join(chunks))
    return path


def test_check_resume_layout_parity_all_color_types_filters_and_recommendations(
    tmp_path: Path,
) -> None:
    """Every LayoutMetrics field, rounding, recommendation, and failure string matches 100%."""
    cases: list[tuple[str, Path, str]] = []

    # 1. Color types x filters matrix on 1-page PNGs
    for ct in (0, 2, 3, 4, 6):
        for ft in (0, 1, 2, 3, 4):
            png = _write_png(
                tmp_path / f"ct{ct}_f{ft}.png",
                width=85,
                height=110,
                ink_box=(5, 5, 80, 105),
                color_type=ct,
                filter_type=ft,
            )
            cases.append((f"ct{ct}_f{ft}", png, "us-letter"))

    # 2. All layout recommendation branches + A4 + directory cases
    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()
    cases.append(("missing_png", empty_dir, "us-letter"))

    two_dir = tmp_path / "two_pages"
    two_dir.mkdir()
    _write_png(two_dir / "CV_1.png", width=85, height=110, ink_box=(5, 5, 80, 105))
    _write_png(two_dir / "CV_2.png", width=85, height=110, ink_box=(5, 5, 80, 40))
    cases.append(("two_pages", two_dir, "us-letter"))

    pass_dir = tmp_path / "pass_dir"
    pass_dir.mkdir()
    _write_png(pass_dir / "Candidate_CV_1.png", width=850, height=1100, ink_box=(45, 45, 805, 1050))
    cases.append(("pass_us_letter", pass_dir, "us-letter"))
    cases.append(("pass_a4", pass_dir, "a4"))

    layout_scenarios = [
        ("blank", None),
        ("inflated_top", (45, 53, 805, 1048)),
        ("bottom_excess", (45, 38, 805, 1025)),
        ("small_residual", (45, 40, 805, 1034)),
        ("tight_bottom", (45, 48, 805, 1080)),
        ("tight_top", (45, 20, 805, 1060)),
        ("zero_top", (45, 0, 805, 1050)),
    ]
    for name, box in layout_scenarios:
        p = _write_png(tmp_path / f"{name}.png", width=850, height=1100, ink_box=box)
        cases.append((name, p, "us-letter"))

    py_results = {
        name: asdict(py_resume.check_resume_layout(target, page_size=page_size, force_stdlib=True))
        for name, target, page_size in cases
    }

    ts_results = _run_ts(
        r"""
        import fs from "node:fs";
        import { checkResumeLayout } from "./src/png_layout.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const out = {};
        for (const item of input.cases) {
          out[item.name] = checkResumeLayout(item.target, { pageSize: item.page_size });
        }
        process.stdout.write(JSON.stringify(out));
        """,
        {
            "cases": [
                {"name": name, "target": str(target), "page_size": page_size}
                for name, target, page_size in cases
            ]
        },
    )

    for name, expected in py_results.items():
        assert ts_results[name] == expected, f"Mismatch for layout case '{name}'"


def test_audit_design_spacing_parity() -> None:
    """audit_design_spacing returns byte-identical warnings, values, and status in Python & TS."""
    docs = {
        "no_design": {"cv": {"name": "Synthetic Candidate"}},
        "baseline": {
            "cv": {"name": "Synthetic Candidate"},
            "design": {
                "page": {"top_margin": "0.40in", "bottom_margin": "1.0cm"},
                "typography": {"font_size": {"body": "9pt"}, "line_spacing": "4.5pt"},
                "section_titles": {"space_above": "2.6mm"},
                "sections": {"space_between_regular_entries": "0.44em"},
                "entries": {"highlights": {"space_between_items": "0.10em"}},
            },
        },
        "all_inflated": {
            "cv": {"name": "Synthetic Candidate"},
            "design": {
                "page": {"top_margin": "0.55in", "bottom_margin": "15mm"},
                "typography": {"font_size": {"body": "8.9pt"}, "line_spacing": "0.54em"},
                "section_titles": {"space_above": "0.32cm"},
                "sections": {"space_between_regular_entries": "0.55em"},
                "entries": {"highlights": {"space_between_items": "0.17em"}},
            },
        },
        "custom_body_and_non_string": {
            "cv": {"name": "Synthetic Candidate"},
            "design": {
                "page": {"top_margin": 0.6, "bottom_margin": "35pt"},
                "typography": {"font_size": {"body": "12pt"}, "line_spacing": "6.5pt"},
                "section_titles": {"space_above": "unknown_unit"},
            },
        },
    }

    py_results = {name: py_resume.audit_design_spacing(doc) for name, doc in docs.items()}
    ts_results = _run_ts(
        r"""
        import fs from "node:fs";
        import { auditDesignSpacing } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const out = {};
        for (const [name, doc] of Object.entries(input.docs)) {
          out[name] = auditDesignSpacing(doc);
        }
        process.stdout.write(JSON.stringify(out));
        """,
        {"docs": docs},
    )

    assert ts_results == py_results


def test_profile_round_trip_parity(tmp_path: Path) -> None:
    """Python and TS get_profile / save_profile interoperate cleanly in both directions."""
    home = tmp_path / "tf-home"
    ws = Workspace.open(home)

    # 1. Both report missing profile identically
    py_empty = py_resume.get_profile(ws)
    ts_empty = _run_ts(
        r"""
        import fs from "node:fs";
        import { Workspace } from "./src/workspace.ts";
        import { getProfile } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        process.stdout.write(JSON.stringify(getProfile(ws)));
        """,
        {"home": str(home)},
    )
    assert ts_empty == py_empty

    # 2. Python saves profile -> TS reads identically
    sample_profile = {
        "basics": {
            "name": "Synthetic Candidate",
            "location": "Bangkok, ไทย",
            "email": "candidate@example.com",
        },
        "skills": ["TypeScript", "Python", "MCP"],
    }
    py_saved = py_resume.save_profile(ws, sample_profile)
    ts_read = _run_ts(
        r"""
        import fs from "node:fs";
        import { Workspace } from "./src/workspace.ts";
        import { getProfile } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        process.stdout.write(JSON.stringify(getProfile(ws)));
        """,
        {"home": str(home)},
    )
    assert py_saved["status"] == "saved"
    assert ts_read == py_resume.get_profile(ws)

    # 3. TS saves updated profile -> Python reads identically
    updated_profile = {
        "basics": {
            "name": "Updated Candidate",
            "location": "Remote, ไทย",
        },
        "education": [{"institution": "Example University", "degree": "B.Eng"}],
    }
    ts_saved = _run_ts(
        r"""
        import fs from "node:fs";
        import { Workspace } from "./src/workspace.ts";
        import { saveProfile } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        process.stdout.write(JSON.stringify(saveProfile(ws, input.profile)));
        """,
        {"home": str(home), "profile": updated_profile},
    )
    assert ts_saved == {"status": "saved", "profile_path": str(ws.profile_path)}
    assert py_resume.get_profile(ws) == {
        "exists": True,
        "profile_path": str(ws.profile_path),
        "profile": updated_profile,
    }


def test_render_resume_and_check_layout_for_role_parity(tmp_path: Path) -> None:
    """render_resume (with mock runner) and check_layout_for_role match across Python & TS."""
    py_home = tmp_path / "py-home"
    ts_home = tmp_path / "ts-home"
    py_ws = Workspace.open(py_home)
    Workspace.open(ts_home)

    sample_yaml = (
        "cv:\n"
        "  name: Synthetic Candidate\n"
        "design:\n"
        "  page:\n"
        "    size: us-letter\n"
        "    top_margin: 0.42in\n"
        "    bottom_margin: 0.42in\n"
        "  typography:\n"
        "    font_size:\n"
        "      body: 9pt\n"
        "    line_spacing: 0.55em\n"
    )

    # Pre-seed a synthetic PNG template to copy inside both mock runners for exact byte equality
    fixture_png = _write_png(
        tmp_path / "fixture_page1.png",
        width=850,
        height=1100,
        ink_box=(45, 45, 805, 1052),
    )
    fixture_bytes = fixture_png.read_bytes()

    # Pre-seed stale files in both output dirs to verify identical stale cleanup
    for home in (py_home, ts_home):
        stale_dir = home / "resumes" / "Resume-Backend-SWE"
        stale_dir.mkdir(parents=True, exist_ok=True)
        (stale_dir / "old_page2.png").write_bytes(fixture_bytes)
        (stale_dir / "old.typ").write_text("// stale\n", encoding="utf-8")

    def py_mock_runner(yaml_path: Path, out_dir: Path) -> tuple[int, str]:
        assert yaml_path.exists()
        assert not (out_dir / "old_page2.png").exists()
        assert not (out_dir / "old.typ").exists()
        (out_dir / "Candidate_CV.pdf").write_bytes(b"%PDF-1.4\n")
        (out_dir / "Candidate_CV_1.png").write_bytes(fixture_bytes)
        return 0, ""

    py_out = py_resume.render_resume(
        py_ws,
        role_slug="Backend-SWE",
        rendercv_yaml=sample_yaml,
        page_size="us-letter",
        runner=py_mock_runner,
    )

    ts_out = _run_ts(
        r"""
        import fs from "node:fs";
        import path from "node:path";
        import { Workspace } from "./src/workspace.ts";
        import { renderResume, checkLayoutForRole } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.ts_home);
        const fixtureBytes = fs.readFileSync(input.fixture_png);

        const rendered = renderResume(ws, {
          roleSlug: "Backend-SWE",
          rendercvYaml: input.sample_yaml,
          pageSize: "us-letter",
          runner: (yamlPath, outDir) => {
            if (!fs.existsSync(yamlPath)) throw new Error("missing resume.yaml");
            if (fs.existsSync(path.join(outDir, "old_page2.png"))) {
              throw new Error("stale png not cleaned");
            }
            if (fs.existsSync(path.join(outDir, "old.typ"))) {
              throw new Error("stale typ not cleaned");
            }
            fs.writeFileSync(path.join(outDir, "Candidate_CV.pdf"), Buffer.from("%PDF-1.4\n"));
            fs.writeFileSync(path.join(outDir, "Candidate_CV_1.png"), fixtureBytes);
            return [0, ""];
          },
        });

        // Cross-read Python-rendered resume using TS checkLayoutForRole
        const pyWs = Workspace.open(input.py_home, { readOnly: true });
        const tsCheckOfPy = checkLayoutForRole(pyWs, { roleSlug: "Backend-SWE" });

        process.stdout.write(JSON.stringify({ rendered, tsCheckOfPy }));
        """,
        {
            "ts_home": str(ts_home),
            "py_home": str(py_home),
            "fixture_png": str(fixture_png),
            "sample_yaml": sample_yaml,
        },
    )

    ts_rendered = ts_out["rendered"]
    assert ts_rendered["status"] == py_out["status"] == "rendered"
    assert [Path(p).name for p in ts_rendered["pdf_files"]] == [
        Path(p).name for p in py_out["pdf_files"]
    ]
    assert [Path(p).name for p in ts_rendered["png_files"]] == [
        Path(p).name for p in py_out["png_files"]
    ]
    assert ts_rendered["spacing_audit"] == py_out["spacing_audit"]
    assert ts_rendered["spacing_audit"]["status"] == "WARN"

    # Compare layout metrics ignoring workspace-specific target path
    py_layout_norm = {**py_out["layout"], "target": "<out_dir>"}
    ts_layout_norm = {**ts_rendered["layout"], "target": "<out_dir>"}
    assert ts_layout_norm == py_layout_norm

    # Cross-language check_layout_for_role parity:
    # TS reading Python's output == Python reading Python's output
    assert ts_out["tsCheckOfPy"] == py_resume.check_layout_for_role(py_ws, role_slug="Backend-SWE")
    # Python reading TS's output == TS's rendered layout
    ts_ws_py = Workspace.open(ts_home, read_only=True)
    assert py_resume.check_layout_for_role(ts_ws_py, role_slug="Backend-SWE") == ts_rendered["layout"]

    # Error code parity for page_size mismatch and unsafe path escape
    with pytest.raises(TracefolioError) as py_err:
        py_resume.render_resume(
            py_ws,
            role_slug="SWE",
            rendercv_yaml="cv:\n  name: Test\ndesign:\n  page:\n    size: a4\n",
            page_size="us-letter",
            runner=py_mock_runner,
        )
    ts_err = _run_ts(
        r"""
        import fs from "node:fs";
        import { TracefolioError } from "./src/errors.ts";
        import { Workspace } from "./src/workspace.ts";
        import { renderResume, checkLayoutForRole } from "./src/resume.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.ts_home);
        const codes = {};
        try {
          renderResume(ws, {
            roleSlug: "SWE",
            rendercvYaml: "cv:\n  name: Test\ndesign:\n  page:\n    size: a4\n",
            pageSize: "us-letter",
            runner: () => [0, ""],
          });
        } catch (err) {
          codes.size_mismatch = err instanceof TracefolioError ? err.code : "other";
        }
        try {
          checkLayoutForRole(ws, { targetPath: input.outside_png });
        } catch (err) {
          codes.escape = err instanceof TracefolioError ? err.code : "other";
        }
        process.stdout.write(JSON.stringify(codes));
        """,
        {"ts_home": str(ts_home), "outside_png": str(fixture_png)},
    )
    assert ts_err["size_mismatch"] == py_err.value.code == "invalid_yaml"
    with pytest.raises(TracefolioError) as py_escape:
        py_resume.check_layout_for_role(py_ws, target_path=str(fixture_png))
    assert ts_err["escape"] == py_escape.value.code == "unsafe_root"
