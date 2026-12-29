"""Cross-language Python <-> TypeScript Tier 0 Parity Kernel tests.

Verifies ADR-001 parity gates A1, A2, A3, A5, A6, B1, B3, and B4 against
isolated synthetic ``tmp_path`` homes (never touching real ``~/.tracefolio``).
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest

from tracefolio.collection import (
    project_fingerprint,
    source_fingerprint,
    valid_project_fingerprints,
)
from tracefolio.contracts.common import Coverage, SourceCoverage
from tracefolio.contracts.evidence import EvidenceRecord, SourceCursor
from tracefolio.contracts.routes import ProjectRoute, RouteRegistry, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy, _match, resolve_allowed_path, sanitize_text
from tracefolio.private_config import reject_links
from tracefolio.sources.base import canonical, digest, evidence
from tracefolio.state import AnalysisLedger, SourceState, StateStore
from tracefolio.workspace import Workspace, _validate_absolute_dir

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute a small ESM snippet against packages/tracefolio-mcp via Node + tsx."""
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


def _setup_workspace(tmp_path: Path) -> tuple[Workspace, Path]:
    home = tmp_path / "tf-home"
    local_dir = tmp_path / "sample-repo"
    local_dir.mkdir(parents=True, exist_ok=True)
    (local_dir / "README.md").write_text("# Sample\n", encoding="utf-8")

    ws = Workspace.open(home)
    registry = RouteRegistry(
        state_dir_env=None,
        owner={
            "author_emails": ["Dev@Example.com", "alt@example.org"],
            "github_user_id": 123456,
            "github_login": "octocat",
        },
        privacy={"redact_values": ["ความลับไทย", "alpha-secret", "zeta-secret", "abc"]},
        projects=[
            ProjectRoute(
                project_id="proj-gh",
                title="GitHub Project",
                context="Public repo context",
                sources=[
                    SourceRoute(
                        source_id="main",
                        kind="github",
                        collection_mode="commits",
                        repository="octocat/hello-world",
                        include_paths=["**"],
                    ),
                    SourceRoute(
                        source_id="bench",
                        kind="github",
                        collection_mode="snapshot",
                        repository="octocat/hello-world",
                        include_paths=["docs/**"],
                        measurement_paths=["docs/bench*.md"],
                    ),
                ],
            ),
            ProjectRoute(
                project_id="proj-local",
                title="Local Project",
                context="Local workspace context",
                sources=[
                    SourceRoute(
                        source_id="dir",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_path=str(local_dir.resolve()),
                        include_paths=["**"],
                    )
                ],
            ),
        ],
    )
    ws.save(registry)
    return ws, local_dir


def test_a1_policy_epoch_parity_with_thai_redactions(tmp_path: Path) -> None:
    """A1: Python policy.json epoch with multi-value + Thai redactions matches TS 100%."""
    ws, _ = _setup_workspace(tmp_path)
    py_cfg = ws.resolve_config()
    StateStore.open(py_cfg)  # Writes policy.json from Python

    result = _run_ts(
        r"""
        import fs from "node:fs";
        import { Workspace, StateStore } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        StateStore.open(cfg, { readOnly: true });
        process.stdout.write(JSON.stringify({ epoch: cfg.policy.epoch }));
        """,
        {"home": str(ws.home)},
    )
    assert result["epoch"] == py_cfg.policy.epoch


def test_a2_and_b1_evidence_digest_and_legacy_parity(tmp_path: Path) -> None:
    """A2 + B1: Bidirectional Unicode/emoji/legacy evidence digest parity."""
    ws, _ = _setup_workspace(tmp_path)
    py_cfg = ws.resolve_config()
    py_store = StateStore.open(py_cfg)
    req = py_store.source_request("proj-gh", "main")

    # Python writes Unicode + emoji + non-BMP key evidence
    py_ev = evidence(
        req,
        "rev-unicode",
        "docs/บันทึก.md",
        "สวัสดีโลก \U0001f600 secret: ความลับไทย and \ue000",
        origin="snapshot",
    )
    py_store.put_evidence(py_ev)

    # Python also writes a legacy pre-v0.2.3 evidence file (omitting evidence_type & supersedes)
    legacy_body = {
        "schema_version": "1.0.0",
        "language": "en",
        "project_id": "proj-gh",
        "source_id": "main",
        "origin": "snapshot",
        "revision": "rev-legacy",
        "source_relative_path": "README.md",
        "payload": "Legacy pre-v0.2.3 record ไทย",
        "attribution": "unverified",
        "completeness": "complete",
        "redactions": [],
        "normalization": None,
        "cells": [],
    }
    legacy_hash = digest(legacy_body)
    legacy_id = f"ev-{legacy_hash}"
    legacy_record = {
        **legacy_body,
        "evidence_id": legacy_id,
        "content_digest": legacy_hash,
    }
    (py_cfg.state_root / "evidence" / f"{legacy_id}.json").write_bytes(
        canonical(legacy_record) + b"\n"
    )
    # Sanity-check Python reads legacy record
    assert py_store.read_evidence(legacy_id).evidence_type == "code"

    # TS reads both Python records AND writes a new Unicode/Thai evidence record
    result = _run_ts(
        r"""
        import fs from "node:fs";
        import { Workspace, StateStore, makeEvidence, canonicalJson } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const pyRec = store.readEvidence(input.pyEvidenceId);
        const legacyRec = store.readEvidence(input.legacyEvidenceId);

        const req = store.sourceRequest("proj-gh", "main");
        const tsEv = makeEvidence(
          req,
          "rev-from-ts",
          "docs/จากทีเอส.md",
          "Written by TypeScript ไทย \u{1F680} ความลับไทย",
          { origin: "snapshot" }
        );
        store.putEvidence(tsEv);

        const sortCheck = canonicalJson({ "\u{1F600}": 1, "\uE000": 2 });
        process.stdout.write(JSON.stringify({
          pyPayload: pyRec.payload,
          legacyType: legacyRec.evidence_type,
          legacySupersedes: legacyRec.supersedes_evidence_id,
          tsEvidenceId: tsEv.evidence_id,
          tsContentDigest: tsEv.content_digest,
          sortCheck,
        }));
        """,
        {
            "home": str(ws.home),
            "pyEvidenceId": py_ev.evidence_id,
            "legacyEvidenceId": legacy_id,
        },
    )

    assert result["pyPayload"] == py_ev.payload
    assert result["legacyType"] == "code"
    assert result["legacySupersedes"] is None
    assert result["sortCheck"] == canonical({"\U0001f600": 1, "\ue000": 2}).decode("utf-8")

    # B1: Python reads & verifies the evidence written by TS
    py_read_ts = py_store.read_evidence(result["tsEvidenceId"])
    assert isinstance(py_read_ts, EvidenceRecord)
    assert py_read_ts.content_digest == result["tsContentDigest"]
    assert "[PRIVATE_VALUE]" in py_read_ts.payload
    assert "ความลับไทย" not in py_read_ts.payload


def test_a3_source_and_project_fingerprints_parity(tmp_path: Path) -> None:
    """A3: source_fingerprint, project_fingerprint, valid_project_fingerprints match Python."""
    ws, _ = _setup_workspace(tmp_path)
    py_cfg = ws.resolve_config()

    expected: dict[str, dict] = {}
    for proj in py_cfg.registry.projects:
        expected[proj.project_id] = {
            "pf_true": project_fingerprint(py_cfg, proj, include_default_mode=True),
            "pf_false": project_fingerprint(py_cfg, proj, include_default_mode=False),
            "valid": sorted(valid_project_fingerprints(py_cfg, proj)),
            "sources": {
                s.source_id: {
                    "sf_true": source_fingerprint(py_cfg, proj, s, include_default_mode=True),
                    "sf_false": source_fingerprint(py_cfg, proj, s, include_default_mode=False),
                }
                for s in proj.sources
            },
        }

    actual = _run_ts(
        """
        import fs from "node:fs";
        import {
          Workspace,
          sourceFingerprint,
          projectFingerprint,
          validProjectFingerprints,
          compareCodePoints,
        } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const out = {};
        for (const proj of cfg.registry.projects) {
          const sources = {};
          for (const s of proj.sources) {
            sources[s.source_id] = {
              sf_true: sourceFingerprint(cfg, proj, s, { includeDefaultMode: true }),
              sf_false: sourceFingerprint(cfg, proj, s, { includeDefaultMode: false }),
            };
          }
          out[proj.project_id] = {
            pf_true: projectFingerprint(cfg, proj, { includeDefaultMode: true }),
            pf_false: projectFingerprint(cfg, proj, { includeDefaultMode: false }),
            valid: [...validProjectFingerprints(cfg, proj)].sort(compareCodePoints),
            sources,
          };
        }
        process.stdout.write(JSON.stringify(out));
        """,
        {"home": str(ws.home)},
    )
    assert actual == expected


def test_a5_and_b3_lossless_64bit_mtime_ns_round_trip(tmp_path: Path) -> None:
    """A5 + B3: 19-digit st_mtime_ns survives Python -> TS read -> TS save -> Python read."""
    ws, _ = _setup_workspace(tmp_path)
    py_cfg = ws.resolve_config()
    py_store = StateStore.open(py_cfg)

    exact_mtime_ns = 1735448400123456789  # 19 digits (> Number.MAX_SAFE_INTEGER)
    exact_size = 2048
    ledger = AnalysisLedger(
        collection_revision=3,
        sources={
            "dir": SourceState(
                cursor=SourceCursor(file_stats={"README.md": [exact_mtime_ns, exact_size]}),
                coverage=Coverage(
                    state="complete",
                    sources=[SourceCoverage(source_id="dir", collection_state="complete")],
                ),
                fingerprint="fp-local",
            )
        },
    )
    py_store.save_state("proj-local", ledger)

    ts_res = _run_ts(
        """
        import fs from "node:fs";
        import { Workspace, StateStore } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const state = store.readState("proj-local");
        const stats = state.sources.dir.cursor.file_stats["README.md"];
        state.collection_revision += 1;
        store.saveState("proj-local", state);
        process.stdout.write(JSON.stringify({
          mtimeStr: stats[0].toString(),
          mtimeType: typeof stats[0],
          size: Number(stats[1]),
        }));
        """,
        {"home": str(ws.home)},
    )
    assert ts_res["mtimeType"] == "bigint"
    assert ts_res["mtimeStr"] == str(exact_mtime_ns)
    assert ts_res["size"] == exact_size

    # B3: Python reads back the revision saved by TS and verifies exact integer
    reloaded = py_store.read_state("proj-local")
    assert reloaded.collection_revision == 4
    assert reloaded.sources["dir"].cursor.file_stats["README.md"] == [
        exact_mtime_ns,
        exact_size,
    ]


def test_a6_privacy_redaction_parity() -> None:
    """A6: sanitize_text produces identical (text, redactions) between Python and TS."""
    policy = PrivacyPolicy(
        literals=("ความลับไทย", "Acme$1Corp", "Acme$1Corp-Internal"),
        epoch="redaction-v2",
    )
    samples = [
        "literal: Acme$1Corp-Internal and acme$1corp and ความลับไทย",
        "ghp_1234567890abcdef12345 github_pat_1234567890abcdef12345 sk-abcdefghijklmno12345",
        "AKIAIOSFODNN7EXAMPLE hf_abcdefghijklmno12345",
        "password: topsecret\nAPI_KEY=xyz987\nAuthorization: Bearer abc",
        "urls: https://api.example.com/v1?x=1 postgresql://u:p@db/app mongodb+srv://h/d file:///a",
        "contact alice.smith+dev@sub.example.co.uk for details",
        r"win C:\Users\Alice\proj\main.py and unc \\corpfs\share\file.txt",
        "posix /etc/passwd and /var/log/app.log vs relative/path and ไทย/foo and a/b",
        "ips 10.1.2.3 192.168.0.1 172.16.5.4 172.31.255.254 public 172.32.0.1 8.8.8.8",
        "รหัสghp_1234567890abcdef12345",
        "ลิงก์https://example.com",
        "อีเมลalice@example.com",
        "ลิงก์/etc/passwd",
    ]

    expected = [
        {"text": r.text, "redactions": r.redactions}
        for r in (sanitize_text(s, policy) for s in samples)
    ]

    actual = _run_ts(
        """
        import fs from "node:fs";
        import { sanitizeText } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const policy = { literals: input.literals, epoch: "redaction-v2" };
        const out = input.samples.map((s) => sanitizeText(s, policy));
        process.stdout.write(JSON.stringify(out));
        """,
        {"literals": list(policy.literals), "samples": samples},
    )
    assert actual == expected


def test_b4_shared_mkdir_lock_bidirectional(tmp_path: Path) -> None:
    """B4: Shared mkdir directory lock blocks concurrent writers in both directions."""
    ws, _ = _setup_workspace(tmp_path)
    py_cfg = ws.resolve_config()
    py_store = StateStore.open(py_cfg)

    # Direction 1: Python holds lock -> TS must fail with project_locked (exitCode 3)
    with py_store.lock("proj-gh"):
        res = _run_ts(
            """
            import fs from "node:fs";
            import { Workspace, StateStore, TracefolioError } from "./src/index.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const ws = Workspace.open(input.home, { readOnly: true });
            const store = StateStore.open(ws.resolveConfig(), { readOnly: true });
            let caught = null;
            try {
              store.withLock("proj-gh", () => {});
            } catch (err) {
              if (err instanceof TracefolioError) {
                caught = { code: err.code, exitCode: err.exitCode };
              }
            }
            process.stdout.write(JSON.stringify({ caught }));
            """,
            {"home": str(ws.home)},
        )
        assert res["caught"] == {"code": "project_locked", "exitCode": 3}

    # Direction 2: TS acquires lock and holds it while Python attempts store.lock("proj-gh")
    holder_script = """
        import { Workspace, StateStore } from "./src/index.ts";
        const ws = Workspace.open(process.argv[1], { readOnly: true });
        const store = StateStore.open(ws.resolveConfig(), { readOnly: true });
        const release = store.acquireLock("proj-gh");
        process.stdout.write("LOCKED\\n");
        const timer = setTimeout(() => { release(); process.exit(1); }, 10000);
        process.stdin.resume();
        process.stdin.on("end", () => {
          clearTimeout(timer);
          release();
          process.exit(0);
        });
    """
    proc = subprocess.Popen(
        ["node", "--import", "tsx", "--input-type=module", "-e", holder_script, str(ws.home)],
        cwd=str(TS_PKG_DIR),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        ready = proc.stdout.readline().strip()
        err_out = proc.stderr.read() if ready != "LOCKED" and proc.stderr else ""
        assert ready == "LOCKED", f"TS lock holder failed: {err_out}"
        with pytest.raises(TracefolioError) as exc_info, py_store.lock("proj-gh"):
            pass
        assert exc_info.value.code == "project_locked"
        assert exc_info.value.exit_code == 3
    finally:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
        if proc.poll() is None:
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
    assert proc.returncode == 0
    # Lock is cleanly released afterwards
    with py_store.lock("proj-gh"):
        pass


def test_security_and_glob_parity(tmp_path: Path) -> None:
    """Parity for fnmatch brackets, dangling links, rejectLinks, drive-relative, and logger."""
    # 1. fnmatch bracket parity
    glob_cases = [
        ("]", "[]a]"),
        ("a", "[]a]"),
        ("b", "[]a]"),
        ("x", "[!]]"),
        ("]", "[!]]"),
        ("a", "[z-a]"),
    ]
    py_globs = [_match(text, pat) for text, pat in glob_cases]

    # 2. Dangling symlink/junction + un-normalized traversal
    root = tmp_path / "repo"
    root.mkdir()
    outside_missing = tmp_path / "outside-missing"
    real_dir = tmp_path / "real-dir"
    real_dir.mkdir()
    sibling = tmp_path / "sibling"
    sibling.mkdir()
    dangling = root / "dangling"
    junc = root / "junc"

    if os.name == "nt":
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(dangling), str(outside_missing)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(junc), str(real_dir)],
            check=True,
            capture_output=True,
        )
    else:
        os.symlink(outside_missing, dangling)
        os.symlink(real_dir, junc)

    with pytest.raises(TracefolioError) as py_dangling_err:
        resolve_allowed_path(root, "dangling/secret.txt")
    assert py_dangling_err.value.code == "path_escape"

    traversal = f"{junc}{os.sep}..{os.sep}sibling"
    with pytest.raises(TracefolioError) as py_trav_err:
        reject_links(Path(traversal))
    assert py_trav_err.value.code == "unsafe_root"

    py_drive_rel_code: str | None = None
    if os.name == "nt":
        with pytest.raises(TracefolioError) as py_dr_err:
            _validate_absolute_dir("/foo/bar", allow_missing=True)
        py_drive_rel_code = py_dr_err.value.code
        assert py_drive_rel_code == "unsafe_root"

    # Run TS side and compare
    ts_out = _run_ts(
        r"""
        import fs from "node:fs";
        import {
          matchGlob,
          resolveAllowedPath,
          rejectLinks,
          validateAbsoluteDir,
          TracefolioError,
          StateStore,
          Workspace,
        } from "./src/index.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const captureCode = (fn) => {
          try { fn(); return null; }
          catch (err) { return err instanceof TracefolioError ? err.code : String(err); }
        };
        const ws = Workspace.open(input.home);
        const store = StateStore.open(ws.resolveConfig());
        const out = {
          globs: input.globCases.map(([t, p]) => matchGlob(t, p)),
          danglingCode: captureCode(() => resolveAllowedPath(input.root, "dangling/secret.txt")),
          traversalCode: captureCode(() => rejectLinks(input.traversal)),
          driveRelCode: input.isWin
            ? captureCode(() => validateAbsoluteDir("/foo/bar", { allowMissing: true }))
            : null,
          nulSafePathCode: captureCode(() => store.safePath("projects", "a\0b")),
        };
        process.stdout.write(JSON.stringify(out));
        """,
        {
            "globCases": glob_cases,
            "root": str(root),
            "traversal": traversal,
            "isWin": os.name == "nt",
            "home": str(tmp_path / "sec-home"),
        },
    )
    assert ts_out["globs"] == py_globs
    assert ts_out["danglingCode"] == "path_escape"
    assert ts_out["traversalCode"] == "unsafe_root"
    assert ts_out["driveRelCode"] == py_drive_rel_code
    assert ts_out["nulSafePathCode"] == "unsafe_state_path"

    # 3. Verify logger emits structured JSON strictly to stderr and ZERO bytes to stdout
    proc = subprocess.run(
        [
            "node",
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            (
                'import { createLogger } from "./src/index.ts"; '
                'createLogger("parity").warn("test_action", "some_code");'
            ),
        ],
        cwd=str(TS_PKG_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0
    assert proc.stdout == ""
    log_obj = json.loads(proc.stderr.strip())
    assert log_obj["service_name"] == "tracefolio-mcp"
    assert log_obj["log_level"] == "WARN"
    assert log_obj["module_name"] == "parity"
    assert log_obj["action"] == "test_action"
    assert log_obj["error_code"] == "some_code"
