"""Cross-language Python <-> TypeScript Wave 4B LocalGitProvider Parity tests.

Verifies exact parity between:
- ``src/tracefolio/sources/local_git.py`` <-> ``packages/tracefolio-mcp/src/sources/local_git.ts``

running BOTH providers against the EXACT same synthetic git repositories across:
- ``commits`` mode (initial, incremental, fast-path, activity backfill, commit budget,
  merges, renames, out-of-scope renames, notebooks, force-push reconciliation, attribution)
- ``snapshot`` mode (initial, incremental, deletions, binary permanent skip, symlink 120000,
  snapshot_scope, mode switch from commits cursor, incremental authorship index cache)
- ``check_updates`` (initial, unchanged, changed, diverged)
- ``scan_paths``
- ``read_context`` (code + notebook + error codes)
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

from tracefolio.contracts.evidence import SnapshotScope, SourceCursor
from tracefolio.contracts.routes import Limits, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy
from tracefolio.sources.base import ContextRequest, SourceRequest
from tracefolio.sources.local_git import LocalGitProvider

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _clean_git_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
    )
    if extra:
        env.update(extra)
    return env


def _git(root: Path, *args: str, env_extra: dict[str, str] | None = None) -> str:
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        env=_clean_git_env(env_extra),
        capture_output=True,
        check=True,
    )
    return res.stdout.decode("utf-8").strip()


def _commit(
    root: Path,
    content: str | bytes,
    message: str = "update",
    filename: str = "main.py",
    env_extra: dict[str, str] | None = None,
) -> str:
    target = root / Path(*filename.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, bytes):
        target.write_bytes(content)
    else:
        target.write_text(content, encoding="utf-8")
    _git(root, "add", "--", filename, env_extra=env_extra)
    _git(root, "commit", "-qm", message, env_extra=env_extra)
    return _git(root, "rev-parse", "HEAD")


def _commit_symlink(root: Path, link_path: str, link_target: str, message: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(root), "hash-object", "-w", "--stdin"],
        input=link_target.encode("utf-8"),
        env=_clean_git_env(),
        capture_output=True,
        check=True,
    )
    blob_sha = proc.stdout.decode("utf-8").strip()
    _git(root, "update-index", "--add", "--cacheinfo", f"120000,{blob_sha},{link_path}")
    _git(root, "commit", "-qm", message)
    return _git(root, "rev-parse", "HEAD")


def _notebook(source: str, output: str = "FAKE_OUTPUT_SECRET") -> str:
    return json.dumps(
        {
            "cells": [
                {
                    "cell_type": "code",
                    "source": [source],
                    "outputs": [{"text": output}],
                    "execution_count": 1,
                    "metadata": {"secret": "META_SECRET"},
                },
                {
                    "cell_type": "markdown",
                    "source": ["Notebook notes"],
                    "attachments": {"a": "ATTACH_SECRET"},
                },
            ],
            "metadata": {"secret": "ROOT_SECRET"},
        }
    )


def _init_repo(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.name", "Synthetic Owner")
    _git(root, "config", "user.email", "owner@example.invalid")


def _make_req(
    root: Path,
    *,
    collection_mode: str = "commits",
    include_paths: list[str] | None = None,
    exclude_paths: list[str] | None = None,
    ref: str | None = None,
    owner_emails: frozenset[str] = frozenset({"owner@example.invalid"}),
    limits: Limits | None = None,
    snapshot_scope: SnapshotScope | None = None,
) -> SourceRequest:
    return SourceRequest(
        project_id="demo",
        source=SourceRoute(
            source_id="code",
            kind="local_git",
            collection_mode=collection_mode,
            root_env="TRACEFOLIO_TEST_ROOT",
            ref=ref,
            include_paths=include_paths or ["**/*.py", "*.ipynb", "README.md"],
            exclude_paths=exclude_paths or [],
        ),
        locator=str(root),
        limits=limits or Limits(),
        policy=PrivacyPolicy((str(root),)),
        owner_emails=owner_emails,
        snapshot_scope=snapshot_scope or SnapshotScope(),
    )


def _req_to_payload(req: SourceRequest) -> dict:
    return {
        "project_id": req.project_id,
        "source": req.source.model_dump(mode="json"),
        "locator": req.locator,
        "limits": req.limits.model_dump(mode="json"),
        "policy_literals": list(req.policy.literals),
        "owner_emails": sorted(req.owner_emails),
        "snapshot_scope": req.snapshot_scope.model_dump(mode="json"),
    }


TS_RUNNER = r"""
import { readFileSync } from "node:fs";
import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  SourceRouteSchema,
} from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import { LocalGitProvider } from "./src/sources/local_git.js";

const input = JSON.parse(readFileSync(0, "utf8"));
const r = input.request;
const req = {
  project_id: r.project_id,
  source: SourceRouteSchema.parse(r.source),
  locator: r.locator,
  limits: LimitsSchema.parse(r.limits),
  policy: createPrivacyPolicy(r.policy_literals),
  owner_emails: new Set(r.owner_emails),
  owner_github_id: null,
  owner_github_login: null,
  snapshot_scope: SnapshotScopeSchema.parse(r.snapshot_scope),
};

const provider = new LocalGitProvider();
const cursor = input.cursor ? SourceCursorSchema.parse(input.cursor) : null;

try {
  let result;
  if (input.action === "collect_source") {
    result = await provider.collectSource(req, cursor);
  } else if (input.action === "check_updates") {
    result = await provider.checkUpdates(req, cursor ?? SourceCursorSchema.parse({}));
  } else if (input.action === "scan_paths") {
    result = await provider.scanPaths(req);
  } else if (input.action === "read_context") {
    result = await provider.readContext({
      source_request: req,
      revision: input.revision,
      path: input.path,
    });
  } else {
    throw new Error("unknown action: " + input.action);
  }
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (err) {
  if (err instanceof TracefolioError) {
    process.stdout.write(JSON.stringify({ ok: false, code: err.code, exit_code: err.exitCode }));
  } else {
    throw err;
  }
}
"""


def _run_ts(payload: dict) -> dict:
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", TS_RUNNER],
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


def test_commits_mode_full_lifecycle_parity(tmp_path: Path) -> None:
    repo = tmp_path / "commits_repo"
    _init_repo(repo)
    _commit(
        repo,
        "value = 1\n",
        "initial commit",
        "main.py",
        {"GIT_AUTHOR_DATE": "2025-11-05T10:00:00+07:00", "GIT_COMMITTER_DATE": "2025-11-05T10:00:00+07:00"},
    )
    # Multi-file commit + noise file + AI trailer
    (repo / "alpha.py").write_text("alpha = 1\n", encoding="utf-8")
    (repo / "beta.py").write_text("beta = 2\n", encoding="utf-8")
    (repo / "poetry.lock").write_text("lock = 1\n", encoding="utf-8")
    _git(repo, "add", "alpha.py", "beta.py", "poetry.lock")
    _git(
        repo,
        "commit",
        "-qm",
        "multi file feature\n\nBody only once.\n\nCo-authored-by: Claude <noreply@anthropic.com>",
    )
    # Human coauthored + peer commit + notebook
    _commit(
        repo,
        "shared = 1\n",
        "pair change\n\nCo-authored-by: Peer <peer@example.invalid>",
        "shared.py",
    )
    _commit(
        repo,
        "peer = 1\n",
        "peer work",
        "peer.py",
        {"GIT_AUTHOR_EMAIL": "peer@example.invalid", "GIT_COMMITTER_EMAIL": "peer@example.invalid"},
    )
    _commit(repo, _notebook("x = 1"), "add notebook", "nb.ipynb")
    _commit(repo, _notebook("x = 2", "OTHER_SECRET"), "update notebook", "nb.ipynb")
    # Pure R100 rename
    _git(repo, "mv", "alpha.py", "renamed_alpha.py")
    _git(repo, "commit", "-qm", "rename alpha")
    # Merge commit
    _git(repo, "checkout", "-qb", "feature")
    _commit(repo, "value = 2\n", "feature edit", "main.py")
    _git(repo, "checkout", "-q", "main")
    _commit(repo, "value = 3\n", "main edit", "main.py")
    subprocess.run(
        ["git", "-C", str(repo), "merge", "feature"],
        env=_clean_git_env(),
        capture_output=True,
        check=False,
    )
    head1 = _commit(
        repo,
        "resolved = 4\n",
        "merge resolution",
        "main.py",
        {"GIT_AUTHOR_DATE": "2026-02-14T18:30:00+07:00", "GIT_COMMITTER_DATE": "2026-02-14T18:30:00+07:00"},
    )

    py_provider = LocalGitProvider()
    req = _make_req(repo)

    # 1. Full initial collection
    py_initial = py_provider.collect_source(req, None)
    ts_initial = _run_ts({"action": "collect_source", "request": _req_to_payload(req), "cursor": None})
    assert ts_initial["ok"] is True
    assert ts_initial["result"] == py_initial.model_dump(mode="json")

    # 2. Fast-path noop
    py_noop = py_provider.collect_source(req, py_initial.cursor)
    ts_noop = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": py_initial.cursor.model_dump(mode="json"),
        }
    )
    assert ts_noop["ok"] is True
    assert ts_noop["result"] == py_noop.model_dump(mode="json")

    # 3. Legacy cursor activity-window backfill
    legacy = SourceCursor(head=head1)
    py_backfill = py_provider.collect_source(req, legacy)
    ts_backfill = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": legacy.model_dump(mode="json"),
        }
    )
    assert ts_backfill["ok"] is True
    assert ts_backfill["result"] == py_backfill.model_dump(mode="json")

    # 4. Incremental collection with intermediate churn, revert, and out-of-scope rename
    _commit(repo, "temp = 1\n", "temp edit", "beta.py")
    _commit(repo, "beta = 2\n", "revert beta", "beta.py")
    _commit(repo, "note = 1\n", "add out-of-scope txt", "secret.txt")
    _git(repo, "mv", "secret.txt", "imported.py")
    _git(repo, "commit", "-qm", "rename txt to py")

    py_inc = py_provider.collect_source(req, py_initial.cursor)
    ts_inc = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": py_initial.cursor.model_dump(mode="json"),
        }
    )
    assert ts_inc["ok"] is True
    assert ts_inc["result"] == py_inc.model_dump(mode="json")

    # 5. Commit budget partial resume parity
    budget_req = _make_req(repo, limits=Limits(max_commits_per_run=2))
    py_part = py_provider.collect_source(budget_req, None)
    ts_part = _run_ts(
        {"action": "collect_source", "request": _req_to_payload(budget_req), "cursor": None}
    )
    assert ts_part["ok"] is True
    assert ts_part["result"] == py_part.model_dump(mode="json")

    # 6. Force-push / orphan history reconciliation parity
    _git(repo, "checkout", "--orphan", "rebuilt")
    _git(repo, "rm", "-rfq", ".")
    _commit(repo, "fresh = 1\n", "fresh root", "main.py")
    py_recon = py_provider.collect_source(req, py_initial.cursor)
    ts_recon = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": py_initial.cursor.model_dump(mode="json"),
        }
    )
    assert ts_recon["ok"] is True
    assert ts_recon["result"] == py_recon.model_dump(mode="json")
    assert "history_reconciled" in py_recon.warnings


def test_snapshot_mode_and_authorship_cache_parity(tmp_path: Path) -> None:
    repo = tmp_path / "snap_repo"
    _init_repo(repo)
    _commit(repo, "v = 1\n", "init", "main.py")
    _commit(repo, "helper = 1\n", "add helper", "pkg/helper.py")
    _commit(repo, "vendor = 1\n", "add excluded dir", "vendor_ext/lib.py")
    _commit(repo, _notebook("cell = 1"), "add nb", "work.ipynb")
    _commit(repo, b"\x00\x01\x02BIN", "add binary", "blob.custombin")
    _commit_symlink(repo, "link.py", "/etc/passwd", "add symlink")

    py_provider = LocalGitProvider()
    req = _make_req(
        repo,
        collection_mode="snapshot",
        include_paths=["**"],
        snapshot_scope=SnapshotScope(exclude_dirs=["vendor_ext"]),
    )

    # 1. scan_paths parity
    py_paths = py_provider.scan_paths(req)
    ts_paths = _run_ts({"action": "scan_paths", "request": _req_to_payload(req), "cursor": None})
    assert ts_paths["ok"] is True
    assert ts_paths["result"] == py_paths

    # 2. Initial snapshot parity (including authorship_head, authorship_mode, path_attributions, skipped)
    py_first = py_provider.collect_source(req, None)
    ts_first = _run_ts({"action": "collect_source", "request": _req_to_payload(req), "cursor": None})
    assert ts_first["ok"] is True
    assert ts_first["result"] == py_first.model_dump(mode="json")
    assert py_first.cursor.authorship_mode == "solo_owner"
    assert py_first.cursor.skipped == {"blob.custombin": "content_budget_or_binary"}

    # 3. Fast-path noop parity (with persisted snapshot_scope)
    settled = py_first.cursor.model_copy(update={"snapshot_scope": req.snapshot_scope})
    py_noop = py_provider.collect_source(req, settled)
    ts_noop = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": settled.model_dump(mode="json"),
        }
    )
    assert ts_noop["ok"] is True
    assert ts_noop["result"] == py_noop.model_dump(mode="json")
    assert py_noop.fast_path is True

    # 4. Incremental snapshot update: peer edits main.py, owner adds new.py, deletes pkg/helper.py
    _commit(
        repo,
        "v = 2\n",
        "peer edit",
        "main.py",
        {"GIT_AUTHOR_EMAIL": "peer@example.invalid", "GIT_COMMITTER_EMAIL": "peer@example.invalid"},
    )
    _commit(repo, "added = True\n", "add new module", "new.py")
    _git(repo, "rm", "-q", "pkg/helper.py")
    _git(repo, "commit", "-qm", "retire old helper")

    py_delta = py_provider.collect_source(req, settled)
    ts_delta = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": settled.model_dump(mode="json"),
        }
    )
    assert ts_delta["ok"] is True
    assert ts_delta["result"] == py_delta.model_dump(mode="json")
    assert py_delta.cursor.authorship_mode == "mixed"
    assert py_delta.cursor.path_attributions["main.py"] == "shared"
    assert py_delta.cursor.path_attributions["new.py"] == "self"

    # 5. Mode switch from commits cursor (no inventory) -> snapshot recognizes deletion
    commits_cursor = SourceCursor(head=settled.head, snapshot_scope=req.snapshot_scope)
    py_switch = py_provider.collect_source(req, commits_cursor)
    ts_switch = _run_ts(
        {
            "action": "collect_source",
            "request": _req_to_payload(req),
            "cursor": commits_cursor.model_dump(mode="json"),
        }
    )
    assert ts_switch["ok"] is True
    assert ts_switch["result"] == py_switch.model_dump(mode="json")


def test_check_updates_parity(tmp_path: Path) -> None:
    repo = tmp_path / "updates_repo"
    _init_repo(repo)
    head1 = _commit(repo, "a = 1\n", "c1", "a.py")
    py_provider = LocalGitProvider()
    req = _make_req(repo)

    for cursor in (SourceCursor(), SourceCursor(head=head1)):
        py_res = py_provider.check_updates(req, cursor)
        ts_res = _run_ts(
            {
                "action": "check_updates",
                "request": _req_to_payload(req),
                "cursor": cursor.model_dump(mode="json"),
            }
        )
        assert ts_res["ok"] is True
        assert ts_res["result"] == py_res

    _commit(repo, "b = 2\n", "c2", "b.py")
    head3 = _commit(repo, "c = 3\n", "c3", "sub/c.py")
    py_changed = py_provider.check_updates(req, SourceCursor(head=head1))
    ts_changed = _run_ts(
        {
            "action": "check_updates",
            "request": _req_to_payload(req),
            "cursor": SourceCursor(head=head1).model_dump(mode="json"),
        }
    )
    assert ts_changed["ok"] is True
    assert ts_changed["result"] == py_changed

    # Diverged
    _git(repo, "checkout", "--orphan", "diverged")
    _commit(repo, "d = 4\n", "orphan", "a.py")
    py_div = py_provider.check_updates(req, SourceCursor(head=head3))
    ts_div = _run_ts(
        {
            "action": "check_updates",
            "request": _req_to_payload(req),
            "cursor": SourceCursor(head=head3).model_dump(mode="json"),
        }
    )
    assert ts_div["ok"] is True
    assert ts_div["result"] == py_div


def test_read_context_and_error_codes_parity(tmp_path: Path) -> None:
    repo = tmp_path / "ctx_repo"
    _init_repo(repo)
    head1 = _commit(repo, "orig = 1\n", "c1", "main.py")
    nb_head = _commit(repo, _notebook("ctx_cell = 9"), "c2", "nb.ipynb")
    sym_head = _commit_symlink(repo, "sym.py", "/etc/hosts", "c3")
    _commit(repo, "orig = 2\n", "c4", "main.py")

    py_provider = LocalGitProvider()
    req = _make_req(repo)

    # Pinned code file + notebook context parity
    for rev, rel_path in ((head1, "main.py"), (nb_head, "nb.ipynb")):
        py_ctx = py_provider.read_context(ContextRequest(req, rev, rel_path))
        ts_ctx = _run_ts(
            {
                "action": "read_context",
                "request": _req_to_payload(req),
                "cursor": None,
                "revision": rev,
                "path": rel_path,
            }
        )
        assert ts_ctx["ok"] is True
        assert ts_ctx["result"] == py_ctx.model_dump(mode="json")

    # Error code parity: context_out_of_scope, symlink_not_followed, git_root_required
    sub = repo / "nested"
    sub.mkdir()
    sub_req = _make_req(sub)
    error_cases = [
        (req, head1, ".env", "context_out_of_scope"),
        (req, sym_head, "sym.py", "symlink_not_followed"),
        (sub_req, head1, "main.py", "git_root_required"),
    ]
    for case_req, rev, rel_path, expected_code in error_cases:
        py_err = None
        try:
            py_provider.read_context(ContextRequest(case_req, rev, rel_path))
        except TracefolioError as exc:
            py_err = (exc.code, exc.exit_code)
        ts_err = _run_ts(
            {
                "action": "read_context",
                "request": _req_to_payload(case_req),
                "cursor": None,
                "revision": rev,
                "path": rel_path,
            }
        )
        assert py_err is not None
        assert py_err[0] == expected_code
        assert ts_err == {"ok": False, "code": py_err[0], "exit_code": py_err[1]}
