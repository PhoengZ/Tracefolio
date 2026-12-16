"""Resume profile management, optional RenderCV rendering, and 1-page pixel layout verification.

Measures actual rendered ink bounds directly from PNG pixels so layout checks match
what human eyes see. Uses Pillow when installed and falls back to a pure-stdlib PNG
decoder so layout checks work with zero extra dependencies in CI.
"""

from __future__ import annotations

import os
import re
import struct
import subprocess
import sys
import uuid
import zlib
from dataclasses import asdict, dataclass
from pathlib import Path

import yaml

from .errors import TracefolioError
from .private_config import reject_links

PAGE_SIZES_IN: dict[str, tuple[float, float]] = {
    "us-letter": (8.5, 11.0),
    "a4": (8.2677, 11.6929),
}

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$")
_LENGTH_RE = re.compile(r"^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-zA-Z]+)\s*$")

SPACING_CEILINGS: dict[str, tuple[float, str]] = {
    "page.top_margin": (0.48, "in"),
    "page.bottom_margin": (0.48, "in"),
    "typography.line_spacing": (0.50, "em"),
    "sections.space_between_regular_entries": (0.48, "em"),
    "entries.highlights.space_between_items": (0.12, "em"),
    "section_titles.space_above": (0.26, "cm"),
}


def _parse_length(raw: object) -> tuple[float, str] | None:
    if not isinstance(raw, str):
        return None
    match = _LENGTH_RE.fullmatch(raw)
    if not match:
        return None
    return float(match.group(1)), match.group(2).lower()


def _convert_length(value: float, unit: str, target_unit: str, *, body_pt: float = 9.0) -> float | None:
    if unit == target_unit:
        return value
    to_pt = {
        "pt": 1.0,
        "in": 72.0,
        "cm": 72.0 / 2.54,
        "mm": 72.0 / 25.4,
        "em": body_pt,
    }
    if unit not in to_pt or target_unit not in to_pt:
        return None
    return value * to_pt[unit] / to_pt[target_unit]


def audit_design_spacing(parsed_yaml: dict) -> dict:
    """Deterministically audit RenderCV design spacing values against Hard Ceilings."""
    design = parsed_yaml.get("design")
    if not isinstance(design, dict):
        return {"status": "PASS", "warnings": [], "values": {}}

    typography = design.get("typography") if isinstance(design.get("typography"), dict) else {}
    font_size = typography.get("font_size") if isinstance(typography.get("font_size"), dict) else {}
    body_parsed = _parse_length(font_size.get("body"))
    body_pt = (
        _convert_length(body_parsed[0], body_parsed[1], "pt")
        if body_parsed is not None
        else None
    ) or 9.0

    page = design.get("page") if isinstance(design.get("page"), dict) else {}
    sections = design.get("sections") if isinstance(design.get("sections"), dict) else {}
    entries = design.get("entries") if isinstance(design.get("entries"), dict) else {}
    highlights = entries.get("highlights") if isinstance(entries.get("highlights"), dict) else {}
    section_titles = (
        design.get("section_titles") if isinstance(design.get("section_titles"), dict) else {}
    )

    extracted: dict[str, object] = {
        "page.top_margin": page.get("top_margin"),
        "page.bottom_margin": page.get("bottom_margin"),
        "typography.line_spacing": typography.get("line_spacing"),
        "sections.space_between_regular_entries": sections.get("space_between_regular_entries"),
        "entries.highlights.space_between_items": highlights.get("space_between_items"),
        "section_titles.space_above": section_titles.get("space_above"),
    }

    values: dict[str, str] = {}
    warnings: list[str] = []
    for key, raw in extracted.items():
        if raw is None:
            continue
        values[key] = str(raw).strip()
        parsed = _parse_length(raw)
        if parsed is None:
            continue
        max_val, max_unit = SPACING_CEILINGS[key]
        converted = _convert_length(parsed[0], parsed[1], max_unit, body_pt=body_pt)
        if converted is not None and converted > max_val + 1e-6:
            warnings.append(
                f"design.{key}={values[key]} exceeds hard ceiling {max_val:.2f}{max_unit}; "
                "reset toward baseline and add evidenced content instead of inflating whitespace."
            )

    return {
        "status": "WARN" if warnings else "PASS",
        "warnings": warnings,
        "values": values,
    }


@dataclass(frozen=True)
class LayoutMetrics:
    target: str
    png_file: str | None
    png_count: int
    page_size: str
    width_px: int | None
    height_px: int | None
    top_px: int | None
    bottom_px: int | None
    left_px: int | None
    right_px: int | None
    top_in: float | None
    bottom_in: float | None
    left_in: float | None
    right_in: float | None
    top_pct: float | None
    bottom_pct: float | None
    ink_span_pct: float | None
    ink_bottom_pct: float | None
    bottom_to_top_ratio: float | None
    vertical_delta_in: float | None
    abs_vertical_delta_in: float | None
    status: str
    recommendation: str
    failures: list[str]


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_png_stdlib(path: Path) -> tuple[int, int, list[bytearray]]:
    """Decode non-interlaced 8-bit PNG into grayscale rows (0..255)."""
    data = path.read_bytes()
    if len(data) < 8 or data[:8] != PNG_SIGNATURE:
        raise ValueError(f"Not a valid PNG file: {path}")

    pos = 8
    width = height = bit_depth = color_type = interlace = 0
    palette: list[tuple[int, int, int]] = []
    idat_chunks: list[bytes] = []

    while pos + 8 <= len(data):
        length, chunk_type = struct.unpack(">I4s", data[pos : pos + 8])
        pos += 8
        chunk_data = data[pos : pos + length]
        pos += length + 4  # skip CRC
        if chunk_type == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", chunk_data
            )
        elif chunk_type == b"PLTE":
            palette = [
                (chunk_data[i], chunk_data[i + 1], chunk_data[i + 2])
                for i in range(0, len(chunk_data), 3)
            ]
        elif chunk_type == b"IDAT":
            idat_chunks.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if bit_depth != 8 or interlace != 0:
        raise ValueError(
            f"Unsupported PNG format (bit_depth={bit_depth}, interlace={interlace}): {path}"
        )

    channels_by_type = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    if color_type not in channels_by_type:
        raise ValueError(f"Unsupported PNG color_type={color_type}: {path}")
    bpp = channels_by_type[color_type]
    stride = width * bpp

    raw = zlib.decompress(b"".join(idat_chunks))
    expected_len = height * (stride + 1)
    if len(raw) < expected_len:
        raise ValueError(f"Truncated PNG image data in {path}")

    prev = bytearray(stride)
    gray_rows: list[bytearray] = []
    offset = 0

    for _y in range(height):
        filter_type = raw[offset]
        offset += 1
        row = bytearray(raw[offset : offset + stride])
        offset += stride

        if filter_type == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filter_type == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif filter_type == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif filter_type == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                up_left = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth_predictor(left, up, up_left)) & 0xFF
        elif filter_type != 0:
            raise ValueError(f"Unsupported PNG filter type {filter_type}: {path}")

        prev = row

        if color_type == 0:
            gray = bytearray(row)
        elif color_type == 2:
            gray = bytearray(width)
            for x in range(width):
                idx = x * 3
                gray[x] = (77 * row[idx] + 150 * row[idx + 1] + 29 * row[idx + 2]) >> 8
        elif color_type == 3:
            gray = bytearray(width)
            for x in range(width):
                r, g, b = palette[row[x]]
                gray[x] = (77 * r + 150 * g + 29 * b) >> 8
        elif color_type == 4:
            gray = bytearray(width)
            for x in range(width):
                g_val = row[x * 2]
                alpha = row[x * 2 + 1]
                gray[x] = (g_val * alpha + 255 * (255 - alpha)) // 255
        else:
            gray = bytearray(width)
            for x in range(width):
                idx = x * 4
                lum = (77 * row[idx] + 150 * row[idx + 1] + 29 * row[idx + 2]) >> 8
                alpha = row[idx + 3]
                gray[x] = (lum * alpha + 255 * (255 - alpha)) // 255

        gray_rows.append(gray)

    return width, height, gray_rows


def _ink_bounds_pil(
    path: Path, ink_threshold: int
) -> tuple[int, int, tuple[int, int, int, int] | None]:
    from PIL import Image

    with Image.open(path) as img:
        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            rgba = img.convert("RGBA")
            white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
            gray = Image.alpha_composite(white, rgba).convert("L")
        else:
            gray = img.convert("L")
        width, height = gray.size
        mask = gray.point(lambda p: 255 if p < ink_threshold else 0)
        bbox = mask.getbbox()
        return width, height, bbox


def _ink_bounds_stdlib(
    path: Path, ink_threshold: int
) -> tuple[int, int, tuple[int, int, int, int] | None]:
    width, height, gray_rows = _decode_png_stdlib(path)
    top: int | None = None
    bottom: int | None = None
    left = width
    right = -1

    for y, row in enumerate(gray_rows):
        row_min = min(row) if row else 255
        if row_min < ink_threshold:
            if top is None:
                top = y
            bottom = y
            for x, val in enumerate(row):
                if val < ink_threshold:
                    left = min(left, x)
                    break
            for x in range(width - 1, -1, -1):
                if row[x] < ink_threshold:
                    right = max(right, x)
                    break

    if top is None or bottom is None or right < left:
        return width, height, None
    return width, height, (left, top, right + 1, bottom + 1)


def measure_png_ink_bounds(
    path: Path, *, ink_threshold: int = 245, force_stdlib: bool = False
) -> tuple[int, int, tuple[int, int, int, int] | None]:
    if not force_stdlib:
        try:
            return _ink_bounds_pil(path, ink_threshold)
        except ImportError:
            pass
    return _ink_bounds_stdlib(path, ink_threshold)


def check_resume_layout(
    target: Path,
    *,
    page_size: str = "us-letter",
    ink_threshold: int = 245,
    min_margin_in: float = 0.32,
    max_top_margin_in: float = 0.50,
    max_bottom_to_top_ratio: float = 1.45,
    max_vertical_delta_in: float = 0.22,
    max_bottom_tighter_than_top_in: float = 0.12,
    add_content_delta_in: float = 0.30,
    force_stdlib: bool = False,
) -> LayoutMetrics:
    if page_size not in PAGE_SIZES_IN:
        raise ValueError(
            f"Unsupported page_size={page_size!r}; expected one of {list(PAGE_SIZES_IN)}"
        )

    page_w_in, page_h_in = PAGE_SIZES_IN[page_size]

    if target.is_dir():
        pngs = sorted(target.glob("*.png"))
        png_count = len(pngs)
        if png_count == 0:
            return LayoutMetrics(
                target=str(target),
                png_file=None,
                png_count=0,
                page_size=page_size,
                width_px=None,
                height_px=None,
                top_px=None,
                bottom_px=None,
                left_px=None,
                right_px=None,
                top_in=None,
                bottom_in=None,
                left_in=None,
                right_in=None,
                top_pct=None,
                bottom_pct=None,
                ink_span_pct=None,
                ink_bottom_pct=None,
                bottom_to_top_ratio=None,
                vertical_delta_in=None,
                abs_vertical_delta_in=None,
                status="FAIL",
                recommendation="MISSING_PNG",
                failures=["No rendered PNG files found in target directory."],
            )
        if png_count != 1:
            return LayoutMetrics(
                target=str(target),
                png_file=pngs[0].name,
                png_count=png_count,
                page_size=page_size,
                width_px=None,
                height_px=None,
                top_px=None,
                bottom_px=None,
                left_px=None,
                right_px=None,
                top_in=None,
                bottom_in=None,
                left_in=None,
                right_in=None,
                top_pct=None,
                bottom_pct=None,
                ink_span_pct=None,
                ink_bottom_pct=None,
                bottom_to_top_ratio=None,
                vertical_delta_in=None,
                abs_vertical_delta_in=None,
                status="FAIL",
                recommendation="TIGHTEN_TO_1_PAGE",
                failures=[
                    f"Expected exactly 1 PNG page, found {png_count}: {[p.name for p in pngs]}."
                ],
            )
        png_path = pngs[0]
    else:
        if not target.is_file():
            raise FileNotFoundError(f"Target path does not exist: {target}")
        png_path = target
        png_count = 1

    width_px, height_px, bbox = measure_png_ink_bounds(
        png_path, ink_threshold=ink_threshold, force_stdlib=force_stdlib
    )
    if bbox is None:
        return LayoutMetrics(
            target=str(target),
            png_file=png_path.name,
            png_count=png_count,
            page_size=page_size,
            width_px=width_px,
            height_px=height_px,
            top_px=height_px,
            bottom_px=height_px,
            left_px=width_px,
            right_px=width_px,
            top_in=round(page_h_in, 3),
            bottom_in=round(page_h_in, 3),
            left_in=round(page_w_in, 3),
            right_in=round(page_w_in, 3),
            top_pct=100.0,
            bottom_pct=100.0,
            ink_span_pct=0.0,
            ink_bottom_pct=0.0,
            bottom_to_top_ratio=None,
            vertical_delta_in=0.0,
            abs_vertical_delta_in=0.0,
            status="FAIL",
            recommendation="BLANK_PAGE",
            failures=["Rendered PNG contains no visible ink pixels."],
        )

    left_px, top_px, right_excl, bottom_excl = bbox
    right_px = width_px - right_excl
    bottom_px = height_px - bottom_excl

    top_in = top_px / height_px * page_h_in
    bottom_in = bottom_px / height_px * page_h_in
    left_in = left_px / width_px * page_w_in
    right_in = right_px / width_px * page_w_in

    top_pct = top_px / height_px * 100.0
    bottom_pct = bottom_px / height_px * 100.0
    ink_span_pct = (bottom_excl - top_px) / height_px * 100.0
    ink_bottom_pct = bottom_excl / height_px * 100.0

    ratio = bottom_in / top_in if top_in > 0 else float("inf")
    delta_in = bottom_in - top_in
    abs_delta_in = abs(delta_in)

    failures: list[str] = []
    recommendation = "PASS"

    if top_in < min_margin_in:
        failures.append(f"top_in={top_in:.3f}in is below min_margin_in={min_margin_in:.2f}in.")
    if top_in > max_top_margin_in:
        failures.append(
            f"top_in={top_in:.3f}in exceeds max_top_margin_in={max_top_margin_in:.2f}in "
            "(vertical margins inflated; reduce margins toward baseline and add evidenced content)."
        )
    if bottom_in < min_margin_in:
        failures.append(f"bottom_in={bottom_in:.3f}in is below min_margin_in={min_margin_in:.2f}in.")
    if delta_in < -max_bottom_tighter_than_top_in:
        failures.append(
            f"bottom_in={bottom_in:.3f}in is tighter than top_in={top_in:.3f}in by "
            f"{-delta_in:.3f}in (max allowed {max_bottom_tighter_than_top_in:.2f}in)."
        )
    if ratio > max_bottom_to_top_ratio:
        failures.append(
            f"bottom/top ratio={ratio:.2f}x exceeds max={max_bottom_to_top_ratio:.2f}x "
            f"(top={top_in:.3f}in vs bottom={bottom_in:.3f}in)."
        )
    if abs_delta_in > max_vertical_delta_in:
        failures.append(
            f"|bottom - top|={abs_delta_in:.3f}in exceeds max={max_vertical_delta_in:.2f}in "
            f"(top={top_in:.3f}in vs bottom={bottom_in:.3f}in)."
        )

    if failures:
        if bottom_in < min_margin_in or delta_in < -max_bottom_tighter_than_top_in:
            recommendation = "REDUCE_BOTTOM_CROWDING"
        elif top_in < min_margin_in:
            recommendation = "ADJUST_TOP_MARGIN"
        elif top_in > max_top_margin_in:
            recommendation = "REDUCE_MARGINS_AND_ADD_CONTENT"
        elif delta_in >= add_content_delta_in:
            recommendation = "ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE"
        else:
            recommendation = "CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING"

    return LayoutMetrics(
        target=str(target),
        png_file=png_path.name,
        png_count=png_count,
        page_size=page_size,
        width_px=width_px,
        height_px=height_px,
        top_px=top_px,
        bottom_px=bottom_px,
        left_px=left_px,
        right_px=right_px,
        top_in=round(top_in, 3),
        bottom_in=round(bottom_in, 3),
        left_in=round(left_in, 3),
        right_in=round(right_in, 3),
        top_pct=round(top_pct, 2),
        bottom_pct=round(bottom_pct, 2),
        ink_span_pct=round(ink_span_pct, 2),
        ink_bottom_pct=round(ink_bottom_pct, 2),
        bottom_to_top_ratio=round(ratio, 2) if ratio != float("inf") else None,
        vertical_delta_in=round(delta_in, 3),
        abs_vertical_delta_in=round(abs_delta_in, 3),
        status="PASS" if not failures else "FAIL",
        recommendation=recommendation,
        failures=failures,
    )


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex)
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except OSError:
        raise TracefolioError("state_write_failed", exit_code=4) from None
    finally:
        if temp.exists():
            temp.unlink()


def get_profile(workspace) -> dict:
    """Read ~/.tracefolio/profile.yaml if present."""
    path: Path = workspace.profile_path
    reject_links(path)
    if not path.exists():
        return {"exists": False, "profile_path": str(path), "profile": None}
    try:
        raw = path.read_text(encoding="utf-8")
        data = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError):
        raise TracefolioError("invalid_profile", "Could not parse profile.yaml.") from None
    return {"exists": True, "profile_path": str(path), "profile": data}


def save_profile(workspace, profile: dict | str) -> dict:
    """Save personal career profile to ~/.tracefolio/profile.yaml atomically."""
    path: Path = workspace.profile_path
    reject_links(path)
    if isinstance(profile, str):
        try:
            parsed = yaml.safe_load(profile)
            if not isinstance(parsed, dict):
                raise TracefolioError("invalid_profile", "profile YAML must be a mapping.")
            text = profile if profile.endswith("\n") else profile + "\n"
        except yaml.YAMLError:
            raise TracefolioError("invalid_profile", "Invalid YAML in profile.") from None
    elif isinstance(profile, dict):
        text = yaml.safe_dump(profile, sort_keys=False, allow_unicode=True)
    else:
        raise TracefolioError("invalid_profile", "Profile must be a YAML string or object.")
    _atomic_write_text(path, text)
    return {"status": "saved", "profile_path": str(path)}


def _safe_slug(role_slug: str) -> str:
    clean = role_slug.strip()
    if not _SLUG_RE.fullmatch(clean):
        raise TracefolioError(
            "invalid_arguments",
            "role_slug must contain only letters, digits, hyphens, or underscores (1-81 chars).",
        )
    return clean


def render_resume(
    workspace,
    *,
    role_slug: str,
    rendercv_yaml: str,
    page_size: str = "us-letter",
    runner=None,
) -> dict:
    """Write RenderCV YAML under ~/.tracefolio/resumes/Resume-<slug>/, render PDF+PNG, and check layout."""
    slug = _safe_slug(role_slug)
    if page_size not in PAGE_SIZES_IN:
        raise TracefolioError("invalid_arguments", f"Unsupported page_size '{page_size}'.")
    try:
        parsed = yaml.safe_load(rendercv_yaml)
    except yaml.YAMLError:
        raise TracefolioError("invalid_yaml", "RenderCV input is not valid YAML.") from None
    if not isinstance(parsed, dict) or "cv" not in parsed:
        raise TracefolioError("invalid_yaml", "RenderCV YAML must contain a top-level 'cv' section.")
    design = parsed.get("design")
    if isinstance(design, dict):
        page_cfg = design.get("page")
        if isinstance(page_cfg, dict) and page_cfg.get("size") is not None:
            yaml_size = str(page_cfg["size"]).strip().lower()
            if yaml_size != page_size:
                raise TracefolioError(
                    "invalid_yaml",
                    f"design.page.size='{yaml_size}' does not match page_size='{page_size}'.",
                )

    resumes_root = workspace.resumes_dir
    reject_links(resumes_root)
    raw_out_dir = resumes_root / f"Resume-{slug}"
    reject_links(raw_out_dir)
    out_dir = raw_out_dir.resolve()
    if not out_dir.is_relative_to(resumes_root.resolve()):
        raise TracefolioError("unsafe_root", "Output directory escaped resumes root.")
    out_dir.mkdir(parents=True, exist_ok=True)

    yaml_path = out_dir / "resume.yaml"
    reject_links(yaml_path)
    _atomic_write_text(
        yaml_path,
        rendercv_yaml if rendercv_yaml.endswith("\n") else rendercv_yaml + "\n",
    )

    # Clear stale outputs from previous renders so multi-page retries never see old PNGs.
    for pattern in ("*.png", "*.pdf", "*.typ"):
        for stale in out_dir.glob(pattern):
            reject_links(stale)
            if stale.is_file():
                stale.unlink()

    if runner is not None:
        code, stderr = runner(yaml_path, out_dir)
    else:
        try:
            import rendercv  # noqa: F401
        except ImportError:
            raise TracefolioError(
                "rendercv_not_installed",
                "Optional dependency 'rendercv[full]' is not installed. "
                "Install it with: pip install 'tracefolio[resume]' or uv tool install 'tracefolio[resume]'.",
                exit_code=3,
            ) from None
        cmd = [
            sys.executable,
            "-m",
            "rendercv",
            "render",
            str(yaml_path),
            "--output-folder",
            str(out_dir),
            "--dont-generate-markdown",
            "--dont-generate-html",
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=120,
                check=False,
            )
            code, stderr = proc.returncode, (proc.stderr or proc.stdout or "")[-1000:]
        except (OSError, subprocess.TimeoutExpired):
            raise TracefolioError("rendercv_failed", "RenderCV execution failed or timed out.", exit_code=4) from None

    if code != 0:
        raise TracefolioError(
            "rendercv_failed",
            f"RenderCV exited with code {code}: {stderr.strip()[:400]}",
            exit_code=4,
        )

    pdfs = sorted(out_dir.glob("*.pdf"))
    pngs = sorted(out_dir.glob("*.png"))
    layout = asdict(check_resume_layout(out_dir, page_size=page_size))
    spacing_audit = audit_design_spacing(parsed)
    return {
        "status": "rendered",
        "output_dir": str(out_dir),
        "yaml_path": str(yaml_path),
        "pdf_files": [str(p) for p in pdfs],
        "png_files": [str(p) for p in pngs],
        "layout": layout,
        "spacing_audit": spacing_audit,
    }


def check_layout_for_role(
    workspace,
    *,
    role_slug: str | None = None,
    target_path: str | None = None,
    page_size: str = "us-letter",
) -> dict:
    """Run pixel-level 1-page layout check on a rendered resume folder or PNG inside ~/.tracefolio/resumes/."""
    resumes_root = workspace.resumes_dir
    reject_links(resumes_root)
    if role_slug:
        slug = _safe_slug(role_slug)
        raw = resumes_root / f"Resume-{slug}"
        reject_links(raw)
        target = raw.resolve()
        if not target.is_relative_to(resumes_root.resolve()):
            raise TracefolioError("unsafe_root", "Resume target escaped resumes directory.")
    elif target_path:
        raw = Path(target_path)
        if not raw.is_absolute():
            raise TracefolioError("unsafe_root", "target_path must be absolute.")
        reject_links(raw)
        target = raw.resolve()
        if not target.is_relative_to(resumes_root.resolve()):
            raise TracefolioError("unsafe_root", "target_path must be inside Tracefolio resumes directory.")
    else:
        raise TracefolioError("invalid_arguments", "Provide either role_slug or target_path.")
    if not target.exists():
        raise TracefolioError("not_found", f"Resume target does not exist: {target}")
    return asdict(check_resume_layout(target, page_size=page_size))
