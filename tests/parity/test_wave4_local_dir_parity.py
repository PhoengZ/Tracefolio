"""Cross-language Python <-> TypeScript Wave 4B LocalDirectoryProvider Parity tests.

Verifies exact parity between:
- ``src/tracefolio/sources/local_directory.py`` <->
  ``packages/tracefolio-mcp/src/sources/local_directory.ts``

including ADR §5.1 item #16 & Risk R10 mandatory checks:
- Python collects a local directory (with 19-digit 64-bit ``st_mtime_ns`` beyond
  IEEE-754 safe integer precision) -> saves ``state.json`` -> TS loads ``state.json``
  losslessly via ``BigInt`` and calls ``checkUpdates()`` / ``inspectProject(checkUpdates=True)``
  -> MUST return ``"unchanged"`` (0 false diffs), and modifying 1 file detects ONLY that 1 file.
- Reverse round-trip: TS collects & saves ``state.json`` + evidence -> Python loads &
  verifies evidence SHA-256 integrity and ``check_updates()`` returns ``"unchanged"``.
- Direct parity of ``scanPaths``, ``collectSource``, ``checkUpdates``, and ``readContext``.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

from tracefolio.collection import collect_projects
from tracefolio.contracts.evidence import SnapshotScope
from tracefolio.contracts.routes import Limits, ProjectRoute, RouteRegistry, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy
from tracefolio.private_config import ResolvedConfig
from tracefolio.sources.base import ContextRequest, SourceRequest
from tracefolio.sources.local_directory import LocalDirectoryProvider
from tracefolio.state import StateStore

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"

# 19-digit nanosecond timestamp divisible by 100ns (exact on Windows NTFS and Linux),
# yet NOT representable as IEEE-754 double (float64 rounds it to ...768, off by 68ns!).
EXACT_64BIT_NS_A = 1_735_448_400_123_456_700
EXACT_64BIT_NS_B = 1_735_448_500_987_654_300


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


def _build_synthetic_pdf(pages: list[str]) -> bytes:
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
        escaped = page_text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1") if page_text else b""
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
        f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(out)


def _populate_synthetic_dir(root: Path, outside: Path) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir(parents=True, exist_ok=True)
    (root / "node_modules" / "dep").mkdir(parents=True, exist_ok=True)
    outside.mkdir(parents=True, exist_ok=True)

    f_alpha = root / "src" / "alpha.py"
    f_thai = root / "src" / "ไทย.py"
    f_nb = root / "analysis.ipynb"
    f_pdf = root / "docs" / "eval_report.pdf"
    f_bin = root / "data.custombin"
    f_env = root / ".env"
    f_nm = root / "node_modules" / "dep" / "ignored.py"
    f_out = outside / "escaped.py"

    f_alpha.write_text("secret = 'acme-secret-corp'\nalpha = 1\n", encoding="utf-8")
    f_thai.write_text("# ภาษาไทย\nval = 42\n", encoding="utf-8")
    f_nb.write_text(
        json.dumps(
            {
                "cells": [
                    {
                        "cell_type": "code",
                        "source": ["score = 0.91\n"],
                        "outputs": [{"text": "STRIPPED_OUTPUT"}],
                    },
                    {"cell_type": "markdown", "source": ["# Evaluation Notes"]},
                ]
            }
        ),
        encoding="utf-8",
    )
    f_pdf.write_bytes(_build_synthetic_pdf(["Evaluated router on 100 cases: pass rate 88.5%"]))
    f_bin.write_bytes(b"\x00\x01\x02BINARY")
    f_env.write_text("TOKEN=DO_NOT_READ\n", encoding="utf-8")
    f_nm.write_text("ignored = True\n", encoding="utf-8")
    f_out.write_text("ESCAPED = True\n", encoding="utf-8")

    # Set exact 64-bit nanosecond mtimes (unsafe for IEEE-754 float64!)
    os.utime(f_alpha, ns=(EXACT_64BIT_NS_A, EXACT_64BIT_NS_A))
    os.utime(f_thai, ns=(EXACT_64BIT_NS_B, EXACT_64BIT_NS_B))
    os.utime(f_nb, ns=(EXACT_64BIT_NS_A, EXACT_64BIT_NS_A))
    os.utime(f_pdf, ns=(EXACT_64BIT_NS_B, EXACT_64BIT_NS_B))
    os.utime(f_bin, ns=(EXACT_64BIT_NS_A, EXACT_64BIT_NS_A))

    # Add an external directory symlink/junction that MUST NOT be followed
    link = root / "linked_outside"
    if os.name == "nt":
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
            capture_output=True,
            check=False,
        )
    else:
        link.symlink_to(outside, target_is_directory=True)


def test_adr_r10_python_collect_to_ts_check_updates_zero_false_diffs(tmp_path):
    """ADR §5.1 #16 & Risk R10 mandatory end-to-end check:
    Python writes state.json -> TS reads state.json with lossless BigInt st_mtime_ns ->
    checkUpdates & inspectProject MUST report unchanged (0 false diffs), then modifying
    1 file detects ONLY that 1 file.
    """
    assert int(float(EXACT_64BIT_NS_A)) != EXACT_64BIT_NS_A

    src_dir = tmp_path / "project_src"
    outside = tmp_path / "outside"
    state_root = tmp_path / "state"
    _populate_synthetic_dir(src_dir, outside)

    # Confirm OS preserved the non-float64-safe nanosecond mtime
    actual_ns = (src_dir / "src" / "alpha.py").stat().st_mtime_ns
    assert int(float(actual_ns)) != actual_ns, (
        f"Expected filesystem to preserve >53-bit mtime_ns, got {actual_ns}"
    )

    registry = RouteRegistry(
        state_dir_env="TRACEFOLIO_STATE_DIR",
        projects=[
            ProjectRoute(
                project_id="demo-dir",
                title="Demo Directory",
                context="Synthetic R10 parity project",
                sources=[
                    SourceRoute(
                        source_id="files",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_env="TRACEFOLIO_TEST_ROOT",
                        include_paths=["**"],
                    )
                ],
            )
        ],
    )
    config = ResolvedConfig(
        registry=registry,
        state_root=state_root,
        config_paths=[],
        locators={("demo-dir", "files"): str(src_dir)},
        policy=PrivacyPolicy((str(src_dir), "acme-secret-corp")),
    )

    # 1. Python collects & persists state.json
    collect_projects(config, ["demo-dir"])
    py_store = StateStore.open(config, read_only=True)
    py_ledger = py_store.read_state("demo-dir")
    py_cursor = py_ledger.sources["files"].cursor
    assert py_cursor.file_stats["src/alpha.py"][0] == actual_ns

    ts_check_script = """
import fs from "node:fs";
import { RouteRegistrySchema } from "./src/contracts/index.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { LocalDirectoryProvider } from "./src/sources/local_directory.js";
import { StateStore } from "./src/state.js";
import { inspectProject } from "./src/status.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const registry = RouteRegistrySchema.parse(input.registry);
const config = {
  registry,
  state_root: input.stateRoot,
  config_paths: [],
  locators: new Map([["demo-dir\\0files", input.srcDir]]),
  policy: createPrivacyPolicy([input.srcDir, "acme-secret-corp"], "redaction-v2"),
  author_emails: new Set(),
  github_user_id: null,
  github_login: null,
};

const store = StateStore.open(config, { readOnly: true });
const ledger = store.readState("demo-dir");
const cursor = ledger.sources.files.cursor;
const req = store.sourceRequest("demo-dir", "files");
const provider = new LocalDirectoryProvider();

const directUpdate = provider.checkUpdates(req, cursor);
const status = await inspectProject(store, registry.projects[0], {
  checkUpdates: true,
  providers: { local_directory: provider },
});

process.stdout.write(
  JSON.stringify({
    loadedMtimeType: typeof cursor.file_stats["src/alpha.py"][0],
    loadedMtimeStr: String(cursor.file_stats["src/alpha.py"][0]),
    directUpdate,
    hasUpdates: status.has_updates,
    statusUpdate: status.sources[0].update,
  }),
);
"""
    ts_payload = {
        "registry": registry.model_dump(mode="json"),
        "stateRoot": str(state_root),
        "srcDir": str(src_dir),
    }

    # 2. TS reads Python-written state.json -> MUST report unchanged (0 false diffs!)
    ts_unchanged = _run_ts(ts_check_script, ts_payload)
    assert ts_unchanged["loadedMtimeType"] == "bigint"
    assert ts_unchanged["loadedMtimeStr"] == str(actual_ns)
    assert ts_unchanged["directUpdate"] == {
        "status": "unchanged",
        "method": "mtime_size",
        "paths": [],
        "path_count": 0,
        "truncated": False,
    }
    assert ts_unchanged["hasUpdates"] is False
    assert ts_unchanged["statusUpdate"]["status"] == "unchanged"

    # 3. Modify ONLY 1 file -> TS MUST detect ONLY that 1 file!
    (src_dir / "src" / "alpha.py").write_text("alpha = 2\nupdated = True\n", encoding="utf-8")
    ts_changed = _run_ts(ts_check_script, ts_payload)
    assert ts_changed["directUpdate"] == {
        "status": "changed",
        "method": "mtime_size",
        "paths": ["src/alpha.py"],
        "path_count": 1,
        "truncated": False,
    }
    assert ts_changed["hasUpdates"] is True
    assert ts_changed["statusUpdate"]["paths"] == ["src/alpha.py"]


def test_reverse_roundtrip_ts_write_state_to_python_check_updates(tmp_path):
    """Forward / Rollback check: TS collects & writes state.json + evidence ->
    Python reads state & evidence with 100% SHA-256 integrity and 0 false diffs.
    """
    src_dir = tmp_path / "project_src"
    outside = tmp_path / "outside"
    state_root = tmp_path / "state"
    _populate_synthetic_dir(src_dir, outside)

    registry = RouteRegistry(
        state_dir_env="TRACEFOLIO_STATE_DIR",
        projects=[
            ProjectRoute(
                project_id="demo-dir",
                title="Demo Directory",
                context="TS to Python parity project",
                sources=[
                    SourceRoute(
                        source_id="files",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_env="TRACEFOLIO_TEST_ROOT",
                        include_paths=["**"],
                    )
                ],
            )
        ],
    )
    config = ResolvedConfig(
        registry=registry,
        state_root=state_root,
        config_paths=[],
        locators={("demo-dir", "files"): str(src_dir)},
        policy=PrivacyPolicy((str(src_dir), "acme-secret-corp")),
    )

    ts_collect_script = """
import fs from "node:fs";
import { RouteRegistrySchema } from "./src/contracts/index.js";
import { sourceFingerprint } from "./src/fingerprints.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { LocalDirectoryProvider } from "./src/sources/local_directory.js";
import { AnalysisLedgerSchema, StateStore } from "./src/state.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const registry = RouteRegistrySchema.parse(input.registry);
const config = {
  registry,
  state_root: input.stateRoot,
  config_paths: [],
  locators: new Map([["demo-dir\\0files", input.srcDir]]),
  policy: createPrivacyPolicy([input.srcDir, "acme-secret-corp"], "redaction-v2"),
  author_emails: new Set(),
  github_user_id: null,
  github_login: null,
};

const store = StateStore.open(config);
const req = store.sourceRequest("demo-dir", "files");
const provider = new LocalDirectoryProvider();
const collected = await provider.collectSource(req, null);
for (const ev of collected.evidence) {
  store.putEvidence(ev);
}
const ledger = AnalysisLedgerSchema.parse({
  collection_revision: 1,
  evidence_ids: collected.evidence.map((e) => e.evidence_id),
  sources: {
    files: {
      cursor: collected.cursor,
      coverage: collected.coverage,
      fingerprint: sourceFingerprint(config, registry.projects[0], registry.projects[0].sources[0]),
      errors: [],
    },
  },
});
store.saveState("demo-dir", ledger);
process.stdout.write(JSON.stringify({ evidenceIds: ledger.evidence_ids }));
"""
    ts_out = _run_ts(
        ts_collect_script,
        {
            "registry": registry.model_dump(mode="json"),
            "stateRoot": str(state_root),
            "srcDir": str(src_dir),
        },
    )

    py_store = StateStore.open(config, read_only=True)
    py_ledger = py_store.read_state("demo-dir")
    assert py_ledger.evidence_ids == ts_out["evidenceIds"]
    for ev_id in py_ledger.evidence_ids:
        rec = py_store.read_evidence(ev_id)
        assert rec.evidence_id == ev_id

    py_req = py_store.source_request("demo-dir", "files")
    py_update = LocalDirectoryProvider().check_updates(py_req, py_ledger.sources["files"].cursor)
    assert py_update == {
        "status": "unchanged",
        "method": "mtime_size",
        "paths": [],
        "path_count": 0,
        "truncated": False,
    }


def test_direct_scan_collect_context_and_budget_parity(tmp_path):
    """Byte-for-byte parity of scanPaths, collectSource (initial, fast-path, edit,
    deletion, budget resume), and readContext between Python and TypeScript."""
    src_dir = tmp_path / "work_dir"
    outside = tmp_path / "outside"
    _populate_synthetic_dir(src_dir, outside)

    def _make_py_req(
        *,
        collection_mode: str = "snapshot",
        include_paths: list[str] | None = None,
        limits: Limits | None = None,
        scope: SnapshotScope | None = None,
    ) -> SourceRequest:
        return SourceRequest(
            project_id="demo-parity",
            source=SourceRoute(
                source_id="files",
                kind="local_directory",
                collection_mode=collection_mode,
                root_env="TRACEFOLIO_TEST_ROOT",
                include_paths=include_paths or ["**"],
            ),
            locator=str(src_dir),
            limits=limits or Limits(),
            policy=PrivacyPolicy((str(src_dir), "acme-secret-corp")),
            owner_emails=frozenset({"owner@example.invalid"}),
            snapshot_scope=scope or SnapshotScope(),
        )

    py_provider = LocalDirectoryProvider()
    req = _make_py_req()

    py_scanned = py_provider.scan_paths(req)
    py_scoped = py_provider.scan_paths(
        _make_py_req(scope=SnapshotScope(include_dirs=["src"], exclude_dirs=["docs"]))
    )
    py_first = py_provider.collect_source(req, None)
    py_second = py_provider.collect_source(req, py_first.cursor)

    alpha_ev = next(e for e in py_first.evidence if e.source_relative_path == "src/alpha.py")
    py_ctx_ok = py_provider.read_context(
        ContextRequest(source_request=req, revision=alpha_ev.revision, path="src/alpha.py")
    )

    def _py_err(fn) -> str:
        try:
            fn()
            return "NO_ERROR"
        except TracefolioError as err:
            return err.code

    py_ctx_oob = _py_err(
        lambda: py_provider.read_context(
            ContextRequest(source_request=req, revision=alpha_ev.revision, path=".env")
        )
    )
    py_ctx_rev = _py_err(
        lambda: py_provider.read_context(
            ContextRequest(source_request=req, revision="sha256:stale", path="src/alpha.py")
        )
    )

    # Budgeted non-snapshot run (max_files_per_source=1)
    budget_req = _make_py_req(
        collection_mode="commits",
        include_paths=["**/*.py"],
        limits=Limits(max_files_per_source=1),
    )
    py_budget_1 = py_provider.collect_source(budget_req, None)
    py_budget_2 = py_provider.collect_source(budget_req, py_budget_1.cursor)

    ts_script = """
import fs from "node:fs";
import { canonicalJson } from "./src/canonical.js";
import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceRouteSchema,
} from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { LocalDirectoryProvider } from "./src/sources/local_directory.js";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const makeReq = (opts = {}) => ({
  project_id: "demo-parity",
  source: SourceRouteSchema.parse({
    source_id: "files",
    kind: "local_directory",
    collection_mode: opts.collectionMode ?? "snapshot",
    root_env: "TRACEFOLIO_TEST_ROOT",
    include_paths: opts.includePaths ?? ["**"],
  }),
  locator: input.srcDir,
  limits: LimitsSchema.parse(opts.limits ?? {}),
  policy: createPrivacyPolicy([input.srcDir, "acme-secret-corp"], "redaction-v2"),
  owner_emails: new Set(["owner@example.invalid"]),
  owner_github_id: null,
  owner_github_login: null,
  snapshot_scope: SnapshotScopeSchema.parse(opts.scope ?? {}),
});

const provider = new LocalDirectoryProvider();
const req = makeReq();
const scanned = provider.scanPaths(req);
const scoped = provider.scanPaths(makeReq({ scope: { include_dirs: ["src"], exclude_dirs: ["docs"] } }));
const first = await provider.collectSource(req, null);
const second = await provider.collectSource(req, first.cursor);

const alphaEv = first.evidence.find((e) => e.source_relative_path === "src/alpha.py");
const ctxOk = await provider.readContext({
  source_request: req,
  revision: alphaEv.revision,
  path: "src/alpha.py",
});

const captureErr = async (fn) => {
  try {
    await fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof TracefolioError ? err.code : String(err);
  }
};

const ctxOob = await captureErr(() =>
  provider.readContext({ source_request: req, revision: alphaEv.revision, path: ".env" }),
);
const ctxRev = await captureErr(() =>
  provider.readContext({ source_request: req, revision: "sha256:stale", path: "src/alpha.py" }),
);

const budgetReq = makeReq({
  collectionMode: "commits",
  includePaths: ["**/*.py"],
  limits: { max_files_per_source: 1 },
});
const budget1 = await provider.collectSource(budgetReq, null);
const budget2 = await provider.collectSource(budgetReq, budget1.cursor);

const stripObs = (res) => ({
  ...res,
  cursor: { ...res.cursor, observed_at: null },
});

process.stdout.write(
  canonicalJson({
    scanned,
    scoped,
    first: stripObs(first),
    second: stripObs(second),
    ctxOk,
    ctxOob,
    ctxRev,
    budget1: stripObs(budget1),
    budget2: stripObs(budget2),
  }),
);
"""
    ts = _run_ts(ts_script, {"srcDir": str(src_dir)})

    def _py_strip_obs(res) -> dict:
        dumped = res.model_dump(mode="json")
        dumped["cursor"]["observed_at"] = None
        return dumped

    assert ts["scanned"] == py_scanned
    assert ts["scoped"] == py_scoped
    assert ts["first"] == _py_strip_obs(py_first)
    assert ts["second"] == _py_strip_obs(py_second)
    assert ts["second"]["fast_path"] is True
    assert ts["ctxOk"] == py_ctx_ok.model_dump(mode="json")
    assert ts["ctxOob"] == py_ctx_oob == "context_out_of_scope"
    assert ts["ctxRev"] == py_ctx_rev == "context_revision_changed"
    assert ts["budget1"] == _py_strip_obs(py_budget_1)
    assert ts["budget2"] == _py_strip_obs(py_budget_2)

    # Deletion + modification parity
    (src_dir / "src" / "alpha.py").unlink()
    (src_dir / "src" / "ไทย.py").write_text("# แก้ไขแล้ว\nval = 99\n", encoding="utf-8")
    old_ts = time.time() - 10
    os.utime(src_dir / "src" / "ไทย.py", (old_ts, old_ts))

    py_delta = py_provider.collect_source(req, py_second.cursor)
    ts_delta_script = """
import fs from "node:fs";
import { canonicalJson, parseJsonLossless } from "./src/canonical.js";
import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  SourceRouteSchema,
} from "./src/contracts/index.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { LocalDirectoryProvider } from "./src/sources/local_directory.js";

const input = parseJsonLossless(fs.readFileSync(0, "utf8"));
const req = {
  project_id: "demo-parity",
  source: SourceRouteSchema.parse({
    source_id: "files",
    kind: "local_directory",
    collection_mode: "snapshot",
    root_env: "TRACEFOLIO_TEST_ROOT",
    include_paths: ["**"],
  }),
  locator: input.srcDir,
  limits: LimitsSchema.parse({}),
  policy: createPrivacyPolicy([input.srcDir, "acme-secret-corp"], "redaction-v2"),
  owner_emails: new Set(["owner@example.invalid"]),
  owner_github_id: null,
  owner_github_login: null,
  snapshot_scope: SnapshotScopeSchema.parse({}),
};
const cursor = SourceCursorSchema.parse(input.cursor);
const delta = await new LocalDirectoryProvider().collectSource(req, cursor);
process.stdout.write(
  canonicalJson({
    ...delta,
    cursor: { ...delta.cursor, observed_at: null },
  }),
);
"""
    ts_delta = _run_ts(
        ts_delta_script,
        {
            "srcDir": str(src_dir),
            "cursor": py_second.cursor.model_dump(mode="json"),
        },
    )
    assert ts_delta == _py_strip_obs(py_delta)
    assert any(
        ev["source_relative_path"] == "src/alpha.py" and ev["revision"].startswith("deleted-")
        for ev in ts_delta["evidence"]
    )
    assert any(ev["source_relative_path"] == "src/ไทย.py" for ev in ts_delta["evidence"])
