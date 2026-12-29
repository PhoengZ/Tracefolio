"""Cross-language Python <-> TypeScript Wave 4A Doc Parsers Parity tests.

Verifies exact parity between:
- ``src/tracefolio/sources/pdfs.py``       <-> ``packages/tracefolio-mcp/src/sources/pdfs.ts``
- ``src/tracefolio/sources/notebooks.py``  <-> ``packages/tracefolio-mcp/src/sources/notebooks.ts``
- ``src/tracefolio/sources/changes.py``    <-> ``packages/tracefolio-mcp/src/sources/changes.ts``

including byte-for-byte ``difflib.unified_diff`` output and exact ``evidence_id`` parity
on ``collect_deltas`` across multi-commit groups, renames, notebooks, redactions, and
rate-limit aborts.
"""

from __future__ import annotations

import base64
import difflib
import json
import subprocess
from pathlib import Path

from tracefolio.contracts.evidence import SnapshotScope
from tracefolio.contracts.routes import Limits, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy
from tracefolio.sources.base import SourceRequest
from tracefolio.sources.changes import FileChange, collect_deltas
from tracefolio.sources.notebooks import (
    filter_changed_cells,
    normalize_notebook,
    normalize_text,
)
from tracefolio.sources.pdfs import (
    _truncate_utf8,
    is_document_artifact,
    is_pdf,
    normalize_pdf,
)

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


def _build_synthetic_pdf(pages: list[str], *, encrypted: bool = False) -> bytes:
    """Build a minimal valid multi-page PDF 1.4 with optional /Encrypt dictionary."""
    page_obj_nums = [4 + i * 2 for i in range(len(pages))]
    kids = " ".join(f"{n} 0 R" for n in page_obj_nums)
    objects: list[bytes] = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        f"2 0 obj << /Type /Pages /Kids [{kids}] /Count {len(pages)} >> endobj\n".encode("ascii"),
        b"3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    ]
    for i, page_text in enumerate(pages):
        page_num = 4 + i * 2
        content_num = page_num + 1
        if page_text:
            escaped = page_text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
        else:
            stream = b""
        objects.append(
            (
                f"{page_num} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_num} 0 R >> endobj\n"
            ).encode("ascii")
        )
        objects.append(
            f"{content_num} 0 obj << /Length {len(stream)} >> stream\n".encode("ascii")
            + stream
            + b"\nendstream endobj\n"
        )

    encrypt_ref = ""
    if encrypted:
        enc_num = 4 + len(pages) * 2
        o_hex = "01" * 32
        u_hex = "02" * 32
        objects.append(
            (
                f"{enc_num} 0 obj << /Filter /Standard /V 1 /R 2 "
                f"/O <{o_hex}> /U <{u_hex}> /P -4 >> endobj\n"
            ).encode("ascii")
        )
        encrypt_ref = f" /Encrypt {enc_num} 0 R /ID [<0123456789ABCDEF> <0123456789ABCDEF>]"

    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        (
            f"trailer << /Size {len(offsets)} /Root 1 0 R{encrypt_ref} >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(out)


def _capture_py_error(fn) -> dict:
    try:
        value = fn()
        return {"ok": True, "value": value}
    except TracefolioError as err:
        return {"ok": False, "code": err.code, "exitCode": err.exit_code}


def test_pdf_helpers_truncation_and_extraction_parity():
    paths = ["a.pdf", "A.PDF", "nb.ipynb", "NB.IPYNB", "src/app.ts", "README.md"]
    py_predicates = {p: [is_pdf(p), is_document_artifact(p)] for p in paths}

    sample_utf8 = "aกข🚀zทดสอบ123"
    marker_len = len(b"\n# [pdf-text-v1 truncated to byte budget]\n")
    budgets = [0, 5] + [marker_len + k for k in range(len(sample_utf8.encode("utf-8")) + 2)]
    py_truncations = [_truncate_utf8(sample_utf8, b) for b in budgets]

    pdf_cases = {
        "single": _build_synthetic_pdf(["Evaluated router on 100 cases: pass rate 82.0%"]),
        "multi_skip_blank_and_nul": _build_synthetic_pdf(
            ["First page summary", "", "Third\x00 page metrics"]
        ),
        "long_truncated": _build_synthetic_pdf(
            [f"Page {i + 1}: Measured throughput 500 req/s on held-out cases" for i in range(8)]
        ),
        "empty_page": _build_synthetic_pdf([""]),
        "encrypted": _build_synthetic_pdf(["Confidential report"], encrypted=True),
        "corrupted": b"%PDF-1.4 corrupted-garbage",
        "zero_bytes": b"",
    }

    default_limits = Limits()
    small_text_limits = Limits(max_text_file_bytes=180)
    tiny_raw_limits = Limits(max_notebook_bytes=50)

    def _run_py_pdf(name: str, limits: Limits, full_content: bool = False) -> dict:
        res = _capture_py_error(
            lambda: list(normalize_pdf(pdf_cases[name], limits, full_content=full_content))
        )
        return res

    py_pdf_results = {
        "single": _run_py_pdf("single", default_limits),
        "multi_skip_blank_and_nul": _run_py_pdf("multi_skip_blank_and_nul", default_limits),
        "long_truncated": _run_py_pdf("long_truncated", small_text_limits),
        "long_full": _run_py_pdf("long_truncated", tiny_raw_limits, full_content=True),
        "raw_budget": _run_py_pdf("single", tiny_raw_limits),
        "empty_page": _run_py_pdf("empty_page", default_limits),
        "encrypted": _run_py_pdf("encrypted", default_limits),
        "corrupted": _run_py_pdf("corrupted", default_limits),
        "zero_bytes": _run_py_pdf("zero_bytes", default_limits),
    }

    ts_script = """
import fs from "node:fs";
import { LimitsSchema } from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import { isPdf, isDocumentArtifact, truncatePdfUtf8, normalizePdf } from "./src/sources/pdfs.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const predicates = Object.fromEntries(
  input.paths.map((p) => [p, [isPdf(p), isDocumentArtifact(p)]]),
);
const truncations = input.budgets.map((b) => truncatePdfUtf8(input.sampleUtf8, b));

const defaultLimits = LimitsSchema.parse({});
const smallTextLimits = LimitsSchema.parse({ max_text_file_bytes: 180 });
const tinyRawLimits = LimitsSchema.parse({ max_notebook_bytes: 50 });

async function runCase(name, limits, fullContent = false) {
  const raw = Buffer.from(input.pdfsB64[name], "base64");
  try {
    const [text, meta] = await normalizePdf(raw, limits, { fullContent });
    return { ok: true, value: [text, meta] };
  } catch (err) {
    if (err instanceof TracefolioError) {
      return { ok: false, code: err.code, exitCode: err.exitCode };
    }
    throw err;
  }
}

const pdfResults = {
  single: await runCase("single", defaultLimits),
  multi_skip_blank_and_nul: await runCase("multi_skip_blank_and_nul", defaultLimits),
  long_truncated: await runCase("long_truncated", smallTextLimits),
  long_full: await runCase("long_truncated", tinyRawLimits, true),
  raw_budget: await runCase("single", tinyRawLimits),
  empty_page: await runCase("empty_page", defaultLimits),
  encrypted: await runCase("encrypted", defaultLimits),
  corrupted: await runCase("corrupted", defaultLimits),
  zero_bytes: await runCase("zero_bytes", defaultLimits),
};

process.stdout.write(JSON.stringify({ predicates, truncations, pdfResults }));
"""
    ts = _run_ts(
        ts_script,
        {
            "paths": paths,
            "sampleUtf8": sample_utf8,
            "budgets": budgets,
            "pdfsB64": {k: base64.b64encode(v).decode("ascii") for k, v in pdf_cases.items()},
        },
    )

    assert ts["predicates"] == py_predicates
    assert ts["truncations"] == py_truncations
    assert ts["pdfResults"] == py_pdf_results


def test_notebooks_normalize_text_and_filter_changed_cells_parity():
    valid_notebooks = [
        json.dumps(
            {
                "cells": [
                    {
                        "cell_type": "code",
                        "source": ["x = 1\n", "y = 'ไทย🚀'\n"],
                        "outputs": [{"text": "SECRET_OUT"}],
                        "metadata": {"secret": "META"},
                    },
                    {"cell_type": "raw", "source": ["ignored"]},
                    {"cell_type": "markdown", "source": "# Title\nDetail"},
                    {"cell_type": "code"},
                ],
                "metadata": {"root": "IGNORED"},
            }
        ),
        json.dumps({"cells": []}),
    ]
    bad_notebooks = [
        "{malformed",
        "[]",
        json.dumps({}),
        json.dumps({"cells": "bad"}),
        json.dumps({"cells": [42]}),
        json.dumps({"cells": [{"cell_type": "code", "source": None}]}),
        json.dumps({"cells": [{"cell_type": "code", "source": ["ok", 123]}]}),
        '{"cells":[{"cell_type":"code","source":"\\ud800"}]}',
        '{"cells":[{"cell_type":"markdown","source":["ok","\\udfff"]}]}',
    ]

    py_nb_valid = [
        {"text": r.text, "cells": r.cells}
        for r in (normalize_notebook(raw) for raw in valid_notebooks)
    ]
    py_nb_bad = [_capture_py_error(lambda r=raw: normalize_notebook(r)) for raw in bad_notebooks]

    # normalize_text cases
    default_limits = Limits()
    small_limits = Limits(max_text_file_bytes=64, max_notebook_bytes=512)
    text_cases: list[tuple[str, bytes, str, Limits, bool]] = [
        ("utf8_plain", "hello ไทย\n".encode(), "src/a.py", default_limits, False),
        ("utf8_sig", b"\xef\xbb\xbfhello\n", "src/a.py", default_limits, False),
        ("utf8_double_sig", b"\xef\xbb\xbf\xef\xbb\xbfhello\n", "src/a.py", default_limits, False),
        ("utf16_le", "alpha=1 ไทย\n".encode("utf-16"), "notes.txt", default_limits, False),
        (
            "utf16_be",
            b"\xfe\xff" + "beta=2\n".encode("utf-16-be"),
            "notes.txt",
            default_limits,
            False,
        ),
        ("utf32_le_bom", b"\xff\xfe\x00\x00A\x00\x00\x00", "notes.txt", default_limits, False),
        ("utf32_be_bom", b"\x00\x00\xfe\xff\x00\x00\x00A", "notes.txt", default_limits, False),
        ("utf16_odd_invalid", b"\xff\xfeA", "notes.txt", default_limits, False),
        ("binary_nul", b"abc\x00def", "bin.dat", default_limits, False),
        ("non_utf8", b"\x80\x81\xfe", "bad.txt", default_limits, False),
        ("raw_budget_exceeded", b"x" * 65, "big.py", small_limits, False),
        (
            "nb_huge_output_ok",
            json.dumps(
                {"cells": [{"cell_type": "code", "source": ["a=1"], "outputs": [{"t": "z" * 200}]}]}
            ).encode("utf-8"),
            "work.ipynb",
            small_limits,
            False,
        ),
        (
            "nb_normalized_budget_exceeded",
            json.dumps({"cells": [{"cell_type": "code", "source": ["a" * 80]}]}).encode("utf-8"),
            "work.ipynb",
            small_limits,
            False,
        ),
        (
            "nb_full_content_bypass",
            json.dumps({"cells": [{"cell_type": "code", "source": ["a" * 80]}]}).encode("utf-8"),
            "work.ipynb",
            small_limits,
            True,
        ),
        (
            "pdf_delegated",
            _build_synthetic_pdf(["Delegated via normalizeText"]),
            "docs/Report.PDF",
            default_limits,
            False,
        ),
    ]

    py_text_results = {
        name: _capture_py_error(
            lambda b=raw, p=fpath, lim=lim, fc=fc: list(normalize_text(b, p, lim, full_content=fc))
        )
        for name, raw, fpath, lim, fc in text_cases
    }

    # filter_changed_cells cases
    c0 = {"cell_index": 0, "cell_type": "code", "source_digest": "d0"}
    c1 = {"cell_index": 1, "cell_type": "markdown", "source_digest": "d1"}
    c1_md_changed = {"cell_index": 1, "cell_type": "markdown", "source_digest": "d2"}
    c0_as_md = {"cell_index": 0, "cell_type": "markdown", "source_digest": "d0"}
    filter_cases = [
        ({}, {"normalization": "notebook-source-v1", "cells": [c0]}),
        ({"cells": []}, {"normalization": "notebook-source-v1", "cells": [c0]}),
        ({"cells": [c0]}, {}),
        (
            {"normalization": "notebook-source-v1", "cells": [c0, c1]},
            {"normalization": "notebook-source-v1", "cells": [c0, c1_md_changed]},
        ),
        (
            {"normalization": "notebook-source-v1", "cells": [c0, c1]},
            {"normalization": "notebook-source-v1", "cells": [c0, c1]},
        ),
        (
            {"normalization": "notebook-source-v1", "cells": [c0]},
            {"normalization": "notebook-source-v1", "cells": [c0_as_md]},
        ),
    ]
    py_filter_results = [filter_changed_cells(b, a) for b, a in filter_cases]

    ts_script = """
import fs from "node:fs";
import { LimitsSchema } from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import {
  normalizeNotebook,
  normalizeText,
  filterChangedCells,
} from "./src/sources/notebooks.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const nbValid = input.validNotebooks.map((raw) => normalizeNotebook(raw));
const nbBad = input.badNotebooks.map((raw) => {
  try {
    return { ok: true, value: normalizeNotebook(raw) };
  } catch (err) {
    if (err instanceof TracefolioError) {
      return { ok: false, code: err.code, exitCode: err.exitCode };
    }
    throw err;
  }
});

const textResults = {};
for (const c of input.textCases) {
  const raw = Buffer.from(c.b64, "base64");
  const limits = LimitsSchema.parse(c.limits);
  try {
    const [text, meta] = await normalizeText(raw, c.path, limits, { fullContent: c.fullContent });
    textResults[c.name] = { ok: true, value: [text, meta] };
  } catch (err) {
    if (err instanceof TracefolioError) {
      textResults[c.name] = { ok: false, code: err.code, exitCode: err.exitCode };
    } else {
      throw err;
    }
  }
}

const filterResults = input.filterCases.map(([before, after]) => filterChangedCells(before, after));
process.stdout.write(JSON.stringify({ nbValid, nbBad, textResults, filterResults }));
"""
    ts = _run_ts(
        ts_script,
        {
            "validNotebooks": valid_notebooks,
            "badNotebooks": bad_notebooks,
            "textCases": [
                {
                    "name": name,
                    "b64": base64.b64encode(raw).decode("ascii"),
                    "path": fpath,
                    "limits": lim.model_dump(mode="json"),
                    "fullContent": fc,
                }
                for name, raw, fpath, lim, fc in text_cases
            ],
            "filterCases": filter_cases,
        },
    )

    assert ts["nbValid"] == py_nb_valid
    assert ts["nbBad"] == py_nb_bad
    assert ts["textResults"] == py_text_results
    assert ts["filterResults"] == py_filter_results


def test_unified_diff_byte_for_byte_parity():
    # Large file (>= 200 lines) with repeated popular lines to verify SequenceMatcher autojunk parity
    large_before = "".join(
        "common_line()\n" if i % 4 == 0 else f"line_{i} = {i}\n" for i in range(250)
    )
    large_after = "".join(
        "common_line()\n"
        if i % 4 == 0
        else (f"line_{i} = {i * 2}\n" if i in (5, 120, 245) else f"line_{i} = {i}\n")
        for i in range(250)
    )

    diff_pairs = [
        ("empty_both", "", ""),
        ("identical", "a\nb\nc\n", "a\nb\nc\n"),
        ("added_single", "", "hello\n"),
        ("added_no_nl", "", "hello"),
        ("deleted_single", "hello\n", ""),
        ("deleted_multi", "a\nb\nc\n", ""),
        ("single_line_replace", "old\n", "new\n"),
        ("no_trailing_nl_both", "a\nb", "a\nc"),
        ("no_trailing_nl_added", "a\nb", "a\nb\nc"),
        ("crlf_and_cr", "a\r\nb\rc\n", "a\r\nb2\rc\n"),
        ("multi_hunk", "1\n2\n3\n4\n5\n6\n7\n8\n", "1a\n2\n3\n4\n5\n6\n7\n8b\n"),
        ("unicode_thai", "บรรทัด1\nบรรทัด2\n🚀\n", "บรรทัด1\nแก้แล้ว\n🚀\nเพิ่ม\n"),
        ("large_autojunk", large_before, large_after),
    ]

    py_diffs = {
        name: "".join(
            difflib.unified_diff(
                before.splitlines(True),
                after.splitlines(True),
                fromfile="before",
                tofile="after",
                n=1,
            )
        )
        for name, before, after in diff_pairs
    }

    ts_script = """
import fs from "node:fs";
import { splitLinesKeepEnds, unifiedDiff } from "./src/sources/changes.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const diffs = {};
for (const [name, before, after] of input.pairs) {
  diffs[name] = unifiedDiff(splitLinesKeepEnds(before), splitLinesKeepEnds(after), {
    fromfile: "before",
    tofile: "after",
    n: 1,
  }).join("");
}
process.stdout.write(JSON.stringify({ diffs }));
"""
    ts = _run_ts(ts_script, {"pairs": diff_pairs})
    assert ts["diffs"] == py_diffs


def test_collect_deltas_exact_evidence_id_parity():
    route = SourceRoute(
        source_id="main",
        kind="local_git",
        root_path="/synthetic/repo",
        include_paths=["**"],
    )
    policy = PrivacyPolicy(literals=("acme-secret-corp",), epoch="redaction-v2")
    req = SourceRequest(
        project_id="demo-proj",
        source=route,
        locator="/synthetic/repo",
        limits=Limits(),
        policy=policy,
        owner_emails=frozenset({"owner@example.test"}),
        owner_github_id=None,
        owner_github_login=None,
        snapshot_scope=SnapshotScope(),
    )

    nb_c1 = normalize_notebook(
        json.dumps(
            {
                "cells": [
                    {"cell_type": "code", "source": ["a = 1"]},
                    {"cell_type": "markdown", "source": ["v1"]},
                ]
            }
        )
    )
    nb_c2 = normalize_notebook(
        json.dumps(
            {
                "cells": [
                    {"cell_type": "code", "source": ["a = 1"]},
                    {"cell_type": "markdown", "source": ["v2"]},
                ]
            }
        )
    )

    blob_map: dict[str, tuple[str, dict]] = {
        "p0:src/old.py": ("token = 'acme-secret-corp'\nval = 1\n", {}),
        "c2:src/new.py": ("token = 'acme-secret-corp'\nval = 2\n", {}),
        "r1:root.py": ("same = 1\n", {}),
        "r2:root.py": ("same = 1\n", {}),
        "p0:gone.py": ("bye = 1\n", {}),
        "c1:nb.ipynb": (
            nb_c1.text,
            {"normalization": "notebook-source-v1", "cells": nb_c1.cells},
        ),
        "c2:nb.ipynb": (
            nb_c2.text,
            {"normalization": "notebook-source-v1", "cells": nb_c2.cells},
        ),
    }

    changes = [
        FileChange(
            sha="c0",
            parent="p0",
            path="README.md",
            old_path="README.md",
            status="M",
            message="update docs",
            attribution="self",
            patch="@@ -1 +1 @@\n-old\n+new\n",
        ),
        FileChange(
            sha="c1",
            parent="p0",
            path="src/new.py",
            old_path="src/old.py",
            status="R",
            message="rename module",
            attribution="self",
        ),
        FileChange(
            sha="c2",
            parent="c1",
            path="src/new.py",
            old_path="src/new.py",
            status="M",
            message="bump val",
            attribution="other",
        ),
        FileChange(
            sha="r1",
            parent=None,
            path="root.py",
            old_path="root.py",
            status="A",
            message="root import",
            attribution="self",
        ),
        FileChange(
            sha="r2",
            parent="r1",
            path="root.py",
            old_path="root.py",
            status="M",
            message="noop edit",
            attribution="self",
        ),
        FileChange(
            sha="d1",
            parent="p0",
            path="gone.py",
            old_path="gone.py",
            status="D",
            message="remove obsolete",
            attribution="self",
        ),
        FileChange(
            sha="c1",
            parent=None,
            path="nb.ipynb",
            old_path="nb.ipynb",
            status="A",
            message="add nb",
            attribution="self",
            patch="IGNORED",
        ),
        FileChange(
            sha="c2",
            parent="c1",
            path="nb.ipynb",
            old_path="nb.ipynb",
            status="M",
            message="edit nb",
            attribution="self",
            patch="IGNORED",
        ),
        FileChange(
            sha="e1",
            parent="p0",
            path="broken.bin",
            old_path="broken.bin",
            status="M",
            message="binary change",
            attribution="self",
        ),
        FileChange(
            sha="rl1",
            parent="p0",
            path="rate.py",
            old_path="rate.py",
            status="M",
            message="hit rate limit",
            attribution="self",
        ),
        FileChange(
            sha="rl2",
            parent="rl1",
            path="after_rate.py",
            old_path="after_rate.py",
            status="M",
            message="after rate limit",
            attribution="self",
        ),
    ]

    def py_read(rev: str, path: str) -> tuple[str, dict]:
        if path == "broken.bin":
            raise TracefolioError("content_budget_or_binary", exit_code=3)
        if path == "rate.py":
            err = TracefolioError("github_rate_limited", exit_code=3)
            err.retry_after = 30
            raise err
        return blob_map[f"{rev}:{path}"]

    py_limitations: list[str] = []
    py_records, py_paths, py_retry = collect_deltas(req, changes, py_read, py_limitations)

    ts_script = """
import fs from "node:fs";
import { LimitsSchema, SnapshotScopeSchema, SourceRouteSchema } from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { collectDeltas } from "./src/sources/changes.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const req = {
  project_id: "demo-proj",
  source: SourceRouteSchema.parse({
    source_id: "main",
    kind: "local_git",
    root_path: "/synthetic/repo",
    include_paths: ["**"],
  }),
  locator: "/synthetic/repo",
  limits: LimitsSchema.parse({}),
  policy: createPrivacyPolicy(["acme-secret-corp"], "redaction-v2"),
  owner_emails: new Set(["owner@example.test"]),
  owner_github_id: null,
  owner_github_login: null,
  snapshot_scope: SnapshotScopeSchema.parse({}),
};

const read = async (rev, p) => {
  if (p === "broken.bin") {
    throw new TracefolioError("content_budget_or_binary", "binary", 3);
  }
  if (p === "rate.py") {
    const err = new TracefolioError("github_rate_limited", "rate limited", 3);
    err.retryAfter = 30;
    throw err;
  }
  return input.blobMap[`${rev}:${p}`];
};

const limitations = [];
const res = await collectDeltas(req, input.changes, read, limitations);
process.stdout.write(
  JSON.stringify({
    records: res.records,
    paths: res.paths,
    retry: [...res.retry].sort(),
    limitations,
  }),
);
"""
    ts = _run_ts(
        ts_script,
        {
            "blobMap": {k: [v[0], v[1]] for k, v in blob_map.items()},
            "changes": [
                {
                    "sha": c.sha,
                    "parent": c.parent,
                    "path": c.path,
                    "old_path": c.old_path,
                    "status": c.status,
                    "message": c.message,
                    "attribution": c.attribution,
                    "patch": c.patch,
                }
                for c in changes
            ],
        },
    )

    assert ts["limitations"] == py_limitations
    assert ts["paths"] == py_paths
    assert ts["retry"] == sorted(py_retry)
    assert len(ts["records"]) == len(py_records)
    for ts_rec, py_rec in zip(ts["records"], py_records, strict=True):
        py_dump = py_rec.model_dump(mode="json")
        assert ts_rec == py_dump, f"Mismatch for {py_rec.revision}:{py_rec.source_relative_path}"
