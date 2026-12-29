"""Cross-language Python <-> TypeScript Wave 4B GitHub API Parity tests.

Verifies exact parity between:
- ``src/tracefolio/sources/github_api.py`` <-> ``packages/tracefolio-mcp/src/sources/github_api.ts``

Feeds identical mocked GitHub REST API responses to BOTH Python and TypeScript
implementations and asserts exact equality of:
- ``evidence_id``, ``content_digest``, ``records``, ``cursor``, ``coverage``, ``warnings``,
  ``invalidated_paths``, ``changed``, ``fast_path``
- ``check_updates``, ``scan_paths``, ``read_context``, and ``list_repositories``
- public-first, repository-move, invalid-locator, symlink, and rate-limit behavior.
"""

from __future__ import annotations

import base64
import io
import json
import subprocess
import urllib.request
from pathlib import Path
from typing import Any

from tracefolio.contracts.evidence import SnapshotScope, SourceCursor
from tracefolio.contracts.routes import Limits, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy
from tracefolio.sources.base import ContextRequest, SourceRequest
from tracefolio.sources.github_api import (
    ApiResponse,
    GitHubApiProvider,
    GitHubHttpClient,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"

SHA1 = "1" * 40
SHA2 = "2" * 40
SHA3 = "3" * 40


def _b64(text: str | bytes) -> str:
    raw = text if isinstance(text, bytes) else text.encode("utf-8")
    return base64.b64encode(raw).decode("ascii")


def _route_key(path: str, params: dict[str, str] | None = None) -> str:
    items = sorted((params or {}).items())
    qs = "&".join(f"{k}={v}" for k, v in items)
    return f"{path}?{qs}" if qs else path


class TableTransport:
    """Deterministic route-table GitHub API mock shared identically by Python and TS."""

    def __init__(self, routes: dict[str, dict[str, Any]]):
        self.routes = routes

    def get_json(self, path: str, params: dict[str, str] | None = None) -> ApiResponse:
        params = params or {}
        entry = self.routes.get(_route_key(path, params)) or self.routes.get(path)
        if entry is None:
            raise AssertionError(f"Unexpected mock GitHub call: {path} {params!r}")
        if "error" in entry:
            err = TracefolioError(entry["error"], exit_code=entry.get("exit_code", 3))
            if "retry_after" in entry and entry["retry_after"] is not None:
                err.retry_after = entry["retry_after"]
            raise err
        return ApiResponse(
            data=entry["data"],
            headers=dict(entry.get("headers") or {}),
            byte_count=entry.get("byte_count", 0),
        )


TS_HARNESS = r"""
import fs from "node:fs";
import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  SourceRouteSchema,
} from "./src/contracts/index.js";
import { TracefolioError } from "./src/errors.js";
import { createPrivacyPolicy } from "./src/privacy.js";
import {
  GitHubApiProvider,
  GitHubHttpClient,
  listRepositories,
} from "./src/sources/github_api.js";

const payload = JSON.parse(fs.readFileSync(0, "utf8"));

function routeKey(reqPath, params) {
  const entries = Object.entries(params || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const qs = entries.map(([k, v]) => `${k}=${v}`).join("&");
  return qs ? `${reqPath}?${qs}` : reqPath;
}

function makeTransport(routes) {
  return {
    getJson(reqPath, params = {}) {
      const entry = routes[routeKey(reqPath, params)] ?? routes[reqPath];
      if (!entry) {
        throw new Error(`Unexpected mock GitHub call in TS: ${reqPath} ${JSON.stringify(params)}`);
      }
      if (entry.error) {
        const err = new TracefolioError(entry.error, "Operation could not be completed.", entry.exit_code ?? 3);
        if (entry.retry_after !== undefined && entry.retry_after !== null) {
          err.retryAfter = entry.retry_after;
          err.retry_after = entry.retry_after;
        }
        throw err;
      }
      return {
        data: entry.data,
        headers: entry.headers || {},
        byte_count: entry.byte_count || 0,
      };
    },
  };
}

function buildSourceRequest(spec) {
  return {
    project_id: spec.project_id,
    source: SourceRouteSchema.parse(spec.source),
    locator: spec.locator,
    limits: LimitsSchema.parse(spec.limits || {}),
    policy: createPrivacyPolicy(spec.redact_values || [], "redaction-v2"),
    owner_emails: new Set(spec.owner_emails || []),
    owner_github_id: spec.owner_github_id ?? null,
    owner_github_login: spec.owner_github_login ?? null,
    snapshot_scope: SnapshotScopeSchema.parse(spec.snapshot_scope || {}),
  };
}

async function runAction(action) {
  try {
    if (action.kind === "list_repositories") {
      if (action.via === "fetch") {
        const fetchFn = async (input) => {
          const url = new URL(String(input));
          const params = {};
          url.searchParams.forEach((v, k) => { params[k] = v; });
          const entry = action.routes[routeKey(url.pathname, params)] ?? action.routes[url.pathname];
          if (!entry) {
            throw new Error(`Unexpected fetch URL: ${url.href}`);
          }
          return new Response(JSON.stringify(entry.data), {
            status: entry.status ?? 200,
            headers: entry.headers || {},
          });
        };
        const client = new GitHubHttpClient({ token: action.token, fetchFn });
        const value = await client.listRepositories({
          includePrivate: action.include_private,
          includeContributed: action.include_contributed,
          perPage: action.per_page,
        });
        return { ok: true, value };
      }
      const value = await listRepositories({
        transport: makeTransport(action.routes),
        includePrivate: action.include_private,
        includeContributed: action.include_contributed,
        perPage: action.per_page,
      });
      return { ok: true, value };
    }

    const provider = new GitHubApiProvider(makeTransport(action.routes));
    const req = buildSourceRequest(action.request);
    if (action.kind === "check_updates") {
      const cursor = SourceCursorSchema.parse(action.cursor || {});
      return { ok: true, value: await provider.checkUpdates(req, cursor) };
    }
    if (action.kind === "scan_paths") {
      return { ok: true, value: await provider.scanPaths(req) };
    }
    if (action.kind === "collect_source") {
      const prev = action.previous ? SourceCursorSchema.parse(action.previous) : null;
      return { ok: true, value: await provider.collectSource(req, prev) };
    }
    if (action.kind === "read_context") {
      return {
        ok: true,
        value: await provider.readContext({
          source_request: req,
          revision: action.revision,
          path: action.path,
        }),
      };
    }
    throw new Error(`Unknown action kind: ${action.kind}`);
  } catch (err) {
    if (err instanceof TracefolioError) {
      return {
        ok: false,
        code: err.code,
        exitCode: err.exitCode,
        retryAfter: err.retryAfter ?? err.retry_after ?? null,
      };
    }
    throw err;
  }
}

const results = [];
for (const action of payload.actions) {
  results.push(await runAction(action));
}
process.stdout.write(JSON.stringify({ results }));
"""


def _run_ts_actions(actions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", TS_HARNESS],
        cwd=str(TS_PKG_DIR),
        input=json.dumps({"actions": actions}),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS harness exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)["results"]


def _build_py_request(spec: dict[str, Any]) -> SourceRequest:
    return SourceRequest(
        project_id=spec["project_id"],
        source=SourceRoute.model_validate(spec["source"]),
        locator=spec["locator"],
        limits=Limits.model_validate(spec.get("limits") or {}),
        policy=PrivacyPolicy(literals=tuple(spec.get("redact_values") or [])),
        owner_emails=frozenset(spec.get("owner_emails") or []),
        owner_github_id=spec.get("owner_github_id"),
        owner_github_login=spec.get("owner_github_login"),
        snapshot_scope=SnapshotScope.model_validate(spec.get("snapshot_scope") or {}),
    )


def _dump_py_result(fn) -> dict[str, Any]:
    try:
        res = fn()
        if hasattr(res, "model_dump"):
            return {"ok": True, "value": res.model_dump(mode="json")}
        return {"ok": True, "value": res}
    except TracefolioError as err:
        return {
            "ok": False,
            "code": err.code,
            "exitCode": err.exit_code,
            "retryAfter": getattr(err, "retry_after", None),
        }


def _default_req_spec(**overrides: Any) -> dict[str, Any]:
    source = {
        "source_id": "code",
        "kind": "github_public",
        "collection_mode": "commits",
        "repository_env": "TRACEFOLIO_DEMO_REPO",
        "include_paths": ["**/*.py", "*.ipynb"],
        "exclude_paths": [],
    }
    if "source" in overrides:
        source.update(overrides.pop("source"))
    spec: dict[str, Any] = {
        "project_id": "demo",
        "source": source,
        "locator": "example/demo",
        "limits": {},
        "redact_values": ["secret-value-123"],
        "owner_emails": ["owner@example.invalid"],
        "owner_github_id": 777,
        "owner_github_login": "synthetic-owner",
        "snapshot_scope": {},
    }
    spec.update(overrides)
    return spec


def test_check_updates_and_scan_paths_parity():
    repo_meta = {
        "private": False,
        "default_branch": "main",
        "full_name": "example/demo",
        "created_at": "2025-09-10T08:00:00Z",
    }
    base_routes: dict[str, dict[str, Any]] = {
        "/repos/example/demo": {"data": repo_meta},
        _route_key("/repos/example/demo/commits", {"sha": "main", "per_page": "1"}): {
            "data": [{"sha": SHA2}],
        },
        _route_key(
            f"/repos/example/demo/compare/{SHA1}...{SHA2}",
            {"page": "1", "per_page": "1"},
        ): {
            "data": {
                "status": "ahead",
                "total_commits": 3,
                "files": [
                    {"filename": "pkg/mod.py", "previous_filename": "pkg/old.py"},
                    {"filename": ".env"},
                    {"filename": "notes.txt"},
                ],
            },
        },
        _route_key(
            f"/repos/example/demo/compare/{SHA3}...{SHA2}",
            {"page": "1", "per_page": "1"},
        ): {
            "data": {"status": "diverged", "total_commits": 2, "files": []},
        },
        _route_key("/repos/example/demo/git/trees/main", {"recursive": "1"}): {
            "data": {
                "sha": SHA2,
                "truncated": False,
                "tree": [
                    {"path": "src/app.py", "mode": "100644", "type": "blob", "sha": "b1"},
                    {"path": "link.py", "mode": "120000", "type": "blob", "sha": "b2"},
                    {"path": "README.md", "mode": "100644", "type": "blob", "sha": "b3"},
                    {"path": "analysis.ipynb", "mode": "100644", "type": "blob", "sha": "b4"},
                ],
            },
        },
    }

    truncated_routes = dict(base_routes)
    truncated_routes[
        _route_key(f"/repos/example/demo/compare/{SHA1}...{SHA2}", {"page": "1", "per_page": "1"})
    ] = {
        "data": {
            "status": "ahead",
            "total_commits": 12,
            "files": [{"filename": f"f{i}.py"} for i in range(300)],
        },
    }

    req_spec = _default_req_spec()
    actions = [
        {"kind": "check_updates", "routes": base_routes, "request": req_spec, "cursor": {}},
        {
            "kind": "check_updates",
            "routes": base_routes,
            "request": req_spec,
            "cursor": {"head": SHA2},
        },
        {
            "kind": "check_updates",
            "routes": base_routes,
            "request": req_spec,
            "cursor": {"head": SHA1},
        },
        {
            "kind": "check_updates",
            "routes": base_routes,
            "request": req_spec,
            "cursor": {"head": SHA3},
        },
        {
            "kind": "check_updates",
            "routes": truncated_routes,
            "request": req_spec,
            "cursor": {"head": SHA1},
        },
        {"kind": "scan_paths", "routes": base_routes, "request": req_spec},
    ]

    py_req = _build_py_request(req_spec)
    py_results = [
        _dump_py_result(
            lambda a=a: GitHubApiProvider(TableTransport(a["routes"])).check_updates(
                py_req, SourceCursor.model_validate(a["cursor"])
            )
            if a["kind"] == "check_updates"
            else GitHubApiProvider(TableTransport(a["routes"])).scan_paths(py_req)
        )
        for a in actions
    ]
    ts_results = _run_ts_actions(actions)

    assert ts_results == py_results
    assert py_results[0]["value"] == {"status": "initial", "current_head": SHA2}
    assert py_results[1]["value"]["status"] == "unchanged"
    assert py_results[2]["value"]["paths"] == ["pkg/mod.py", "pkg/old.py"]
    assert py_results[3]["value"] == {"status": "diverged", "current_head": SHA2}
    assert py_results[4]["value"]["truncated"] is True
    assert py_results[4]["value"]["path_count"] is None
    assert py_results[5]["value"] == ["analysis.ipynb", "src/app.py"]


def test_commits_mode_pagination_missing_patch_pr_context_authorship_and_rate_limit_parity():
    repo_meta = {
        "private": False,
        "default_branch": "main",
        "full_name": "example/demo",
        "created_at": "2025-09-10T08:00:00Z",
    }
    routes: dict[str, dict[str, Any]] = {
        "/repos/example/demo": {"data": repo_meta},
        "/repos/example/demo/commits/main": {
            "data": {
                "sha": SHA2,
                "commit": {"author": {"date": "2026-03-01T15:45:00Z"}},
            },
        },
        _route_key("/repos/example/demo/commits", {"sha": SHA2, "per_page": "100", "page": "1"}): {
            "data": [{"sha": SHA2}],
            "headers": {"link": '<https://api.github.com/next>; rel="next"'},
        },
        _route_key("/repos/example/demo/commits", {"sha": SHA2, "per_page": "100", "page": "2"}): {
            "data": [{"sha": SHA1}],
        },
        _route_key(f"/repos/example/demo/commits/{SHA1}", {"per_page": "100", "page": "1"}): {
            "data": {
                "sha": SHA1,
                "author": {"id": 777},
                "commit": {
                    "message": (
                        "Add router core with secret-value-123\n\n"
                        "Co-authored-by: Claude <noreply@anthropic.com>"
                    ),
                    "author": {"email": "owner@example.invalid", "date": "2026-01-10T10:00:00Z"},
                },
                "parents": [],
                "files": [
                    {
                        "filename": "router.py",
                        "status": "added",
                        "patch": "@@ -0,0 +1,2 @@\n+def route(x):\n+    return x\n",
                    },
                ],
            },
        },
        _route_key(f"/repos/example/demo/commits/{SHA2}", {"per_page": "100", "page": "1"}): {
            "data": {
                "sha": SHA2,
                "author": {"id": 777},
                "commit": {
                    "message": (
                        "Refine router scoring\n\n"
                        "Co-authored-by: Teammate <teammate@example.invalid>"
                    ),
                    "author": {"email": "owner@example.invalid", "date": "2026-02-15T12:00:00Z"},
                },
                "parents": [{"sha": SHA1}],
                "files": [
                    # Missing patch triggers reconstruction via /contents/ at parent & head
                    {"filename": "router.py", "status": "modified", "changes": 2},
                ],
            },
        },
        _route_key(f"/repos/example/demo/commits/{SHA1}/pulls", {"per_page": "100", "page": "1"}): {
            "data": [
                {
                    "number": 12,
                    "title": "Router rollout",
                    "body": "Contact dev@example.invalid for secret-value-123 details.",
                },
            ],
        },
        _route_key(f"/repos/example/demo/commits/{SHA2}/pulls", {"per_page": "100", "page": "1"}): {
            "data": [
                {"number": 12, "title": "Router rollout", "body": "Duplicate PR should appear once"},
            ],
        },
        _route_key("/repos/example/demo/contents/router.py", {"ref": SHA1}): {
            "data": {
                "type": "file",
                "encoding": "base64",
                "content": _b64("def route(x):\n    return x\n"),
            },
        },
        _route_key("/repos/example/demo/contents/router.py", {"ref": SHA2}): {
            "data": {
                "type": "file",
                "encoding": "base64",
                "content": _b64("def route(x):\n    return x * 2\n"),
            },
        },
    }

    req_spec = _default_req_spec()
    py_req = _build_py_request(req_spec)
    py_provider = GitHubApiProvider(TableTransport(routes))

    # Run 1 (history page 1 -> partial)
    py_run1 = _dump_py_result(lambda: py_provider.collect_source(py_req, None))
    # Run 2 (history page 2 + commit details + missing-patch rebuild -> complete)
    py_cursor1 = SourceCursor.model_validate(py_run1["value"]["cursor"])
    py_run2 = _dump_py_result(lambda: py_provider.collect_source(py_req, py_cursor1))
    # Run 3 (fast-path at same HEAD)
    py_cursor2 = SourceCursor.model_validate(py_run2["value"]["cursor"])
    py_run3 = _dump_py_result(lambda: py_provider.collect_source(py_req, py_cursor2))

    # Rate-limit with retry_after scenario
    rl_routes = dict(routes)
    rl_routes[_route_key("/repos/example/demo/commits", {"sha": SHA2, "per_page": "100", "page": "1"})] = {
        "data": [{"sha": SHA2}, {"sha": SHA1}],
    }
    rl_routes[_route_key(f"/repos/example/demo/commits/{SHA1}", {"per_page": "100", "page": "1"})] = {
        "error": "github_rate_limited",
        "exit_code": 3,
        "retry_after": 45,
    }
    py_rl = _dump_py_result(
        lambda: GitHubApiProvider(TableTransport(rl_routes)).collect_source(py_req, None)
    )

    # Inaccessible comparison base triggers history_reconciled
    reconcile_routes = dict(routes)
    reconcile_routes[
        _route_key(f"/repos/example/demo/compare/{SHA3}...{SHA2}", {"per_page": "100", "page": "1"})
    ] = {"error": "github_not_found", "exit_code": 3}
    reconcile_routes[
        _route_key("/repos/example/demo/commits", {"sha": SHA2, "per_page": "100", "page": "1"})
    ] = {"data": [{"sha": SHA2}]}
    py_reconcile = _dump_py_result(
        lambda: GitHubApiProvider(TableTransport(reconcile_routes)).collect_source(
            py_req, SourceCursor(head=SHA3)
        )
    )

    ts_results = _run_ts_actions(
        [
            {"kind": "collect_source", "routes": routes, "request": req_spec, "previous": None},
            {
                "kind": "collect_source",
                "routes": routes,
                "request": req_spec,
                "previous": py_run1["value"]["cursor"],
            },
            {
                "kind": "collect_source",
                "routes": routes,
                "request": req_spec,
                "previous": py_run2["value"]["cursor"],
            },
            {"kind": "collect_source", "routes": rl_routes, "request": req_spec, "previous": None},
            {
                "kind": "collect_source",
                "routes": reconcile_routes,
                "request": req_spec,
                "previous": {"head": SHA3},
            },
        ]
    )

    assert ts_results == [py_run1, py_run2, py_run3, py_rl, py_reconcile]
    assert py_run1["value"]["coverage"]["state"] == "partial"
    assert py_run2["value"]["coverage"]["state"] == "complete"
    assert len(py_run2["value"]["evidence"]) == 2
    assert py_run2["value"]["evidence"][0]["attribution"] == "self"
    assert py_run2["value"]["evidence"][1]["attribution"] == "unverified"
    assert "retry_after_seconds:45" in py_rl["value"]["coverage"]["sources"][0]["limitations"]
    assert "history_reconciled" in py_reconcile["value"]["warnings"]
    assert py_run3["value"]["fast_path"] is True


def test_snapshot_mode_incremental_authorship_deletions_symlinks_and_binary_skip_parity():
    repo_meta = {
        "private": False,
        "default_branch": "main",
        "full_name": "example/demo",
        "created_at": "2025-09-10T08:00:00Z",
    }
    routes_v1: dict[str, dict[str, Any]] = {
        "/repos/example/demo": {"data": repo_meta},
        "/repos/example/demo/commits/main": {
            "data": {"sha": SHA1, "commit": {"author": {"date": "2026-01-20T09:00:00Z"}}},
        },
        _route_key(f"/repos/example/demo/git/trees/{SHA1}", {"recursive": "1"}): {
            "data": {
                "sha": SHA1,
                "truncated": False,
                "tree": [
                    {"path": "main.py", "mode": "100644", "type": "blob", "sha": "blob-main-1"},
                    {"path": "old.py", "mode": "100644", "type": "blob", "sha": "blob-old-1"},
                    {"path": "assets/data.custombin", "mode": "100644", "type": "blob", "sha": "blob-bin-1"},
                    {"path": "sym.py", "mode": "120000", "type": "blob", "sha": "blob-sym-1"},
                    {"path": "vendor/skip.py", "mode": "100644", "type": "blob", "sha": "blob-v1"},
                ],
            },
        },
        "/repos/example/demo/git/blobs/blob-main-1": {
            "data": {"encoding": "base64", "content": _b64("def run():\n    return 1\n")},
        },
        "/repos/example/demo/git/blobs/blob-old-1": {
            "data": {"encoding": "base64", "content": _b64("OLD = True\n")},
        },
        "/repos/example/demo/git/blobs/blob-bin-1": {
            "data": {"encoding": "base64", "content": _b64(b"\x00\x01BINARY")},
        },
        _route_key("/repos/example/demo/commits", {"sha": SHA1, "per_page": "100", "page": "1"}): {
            "data": [
                {
                    "sha": SHA1,
                    "author": {"id": 777},
                    "commit": {
                        "message": "Initial owner commit",
                        "author": {"email": "owner@example.invalid"},
                    },
                    "parents": [],
                },
            ],
        },
    }

    routes_v2: dict[str, dict[str, Any]] = {
        "/repos/example/demo": {"data": repo_meta},
        "/repos/example/demo/commits/main": {
            "data": {"sha": SHA2, "commit": {"author": {"date": "2026-03-01T15:45:00Z"}}},
        },
        _route_key(
            f"/repos/example/demo/compare/{SHA1}...{SHA2}",
            {"page": "1", "per_page": "1"},
        ): {
            "data": {
                "status": "ahead",
                "total_commits": 1,
                "files": [
                    {"filename": "main.py", "status": "modified"},
                    {"filename": "old.py", "status": "removed"},
                ],
            },
        },
        f"/repos/example/demo/compare/{SHA1}...{SHA2}": {
            "data": {
                "status": "ahead",
                "total_commits": 1,
                "commits": [
                    {
                        "sha": SHA2,
                        "author": {"id": 888},
                        "commit": {
                            "message": "Peer edits main and retires old",
                            "author": {"email": "peer@example.invalid"},
                        },
                        "parents": [{"sha": SHA1}],
                    },
                ],
            },
        },
        _route_key(f"/repos/example/demo/commits/{SHA2}", {"per_page": "100", "page": "1"}): {
            "data": {
                "sha": SHA2,
                "author": {"id": 888},
                "commit": {
                    "message": "Peer edits main and retires old",
                    "author": {"email": "peer@example.invalid"},
                },
                "parents": [{"sha": SHA1}],
                "files": [
                    {"filename": "main.py", "status": "modified"},
                    {"filename": "old.py", "status": "removed"},
                ],
            },
        },
        f"/repos/example/demo/git/trees/{SHA2}": {
            "data": {
                "sha": SHA2,
                "truncated": False,
                "tree": [
                    {"path": "main.py", "mode": "100644", "type": "blob", "sha": "blob-main-2"},
                    {"path": "assets/data.custombin", "mode": "100644", "type": "blob", "sha": "blob-bin-1"},
                ],
            },
        },
        _route_key(f"/repos/example/demo/git/trees/{SHA2}", {"recursive": "1"}): {
            "data": {
                "sha": SHA2,
                "truncated": False,
                "tree": [
                    {"path": "main.py", "mode": "100644", "type": "blob", "sha": "blob-main-2"},
                    {"path": "assets/data.custombin", "mode": "100644", "type": "blob", "sha": "blob-bin-1"},
                ],
            },
        },
        "/repos/example/demo/git/blobs/blob-main-2": {
            "data": {"encoding": "base64", "content": _b64("def run():\n    return 2\n")},
        },
        _route_key(
            "/repos/example/demo/commits",
            {"sha": SHA2, "path": "old.py", "per_page": "1"},
        ): {
            "data": [{"sha": SHA2, "commit": {"message": "Retire old module"}}],
        },
        _route_key(f"/repos/example/demo/commits/{SHA2}/pulls", {"per_page": "100", "page": "1"}): {
            "data": [{"number": 9, "title": "Cleanup", "body": "Dropped old.py."}],
        },
    }

    req_spec = _default_req_spec(
        source={"collection_mode": "snapshot", "include_paths": ["**"]},
        snapshot_scope={"exclude_dirs": ["vendor"]},
    )
    py_req = _build_py_request(req_spec)

    # Run 1: initial snapshot
    py_r1 = _dump_py_result(
        lambda: GitHubApiProvider(TableTransport(routes_v1)).collect_source(py_req, None)
    )
    # Persist snapshot_scope on cursor just like collection.py does before Run 2
    cursor1_dict = dict(py_r1["value"]["cursor"])
    cursor1_dict["snapshot_scope"] = {"include_dirs": [], "exclude_dirs": ["vendor"]}
    # Run 2: incremental delta update with peer commit + file deletion
    py_r2 = _dump_py_result(
        lambda: GitHubApiProvider(TableTransport(routes_v2)).collect_source(
            py_req, SourceCursor.model_validate(cursor1_dict)
        )
    )
    # Run 3: legacy cursor at same HEAD backfills activity window via fast_path
    legacy_cursor = {
        "head": SHA2,
        "inventory": {"main.py": "blob-main-2"},
        "snapshot_scope": {"include_dirs": [], "exclude_dirs": ["vendor"]},
    }
    py_r3 = _dump_py_result(
        lambda: GitHubApiProvider(TableTransport(routes_v2)).collect_source(
            py_req, SourceCursor.model_validate(legacy_cursor)
        )
    )

    ts_results = _run_ts_actions(
        [
            {"kind": "collect_source", "routes": routes_v1, "request": req_spec, "previous": None},
            {
                "kind": "collect_source",
                "routes": routes_v2,
                "request": req_spec,
                "previous": cursor1_dict,
            },
            {
                "kind": "collect_source",
                "routes": routes_v2,
                "request": req_spec,
                "previous": legacy_cursor,
            },
        ]
    )

    assert ts_results == [py_r1, py_r2, py_r3]
    assert py_r1["value"]["cursor"]["authorship_mode"] == "solo_owner"
    assert py_r1["value"]["cursor"]["skipped"] == {
        "assets/data.custombin": "content_budget_or_binary"
    }
    assert "symlink_not_followed" in py_r1["value"]["coverage"]["sources"][0]["limitations"]
    assert py_r2["value"]["cursor"]["authorship_mode"] == "mixed"
    main_ev = next(
        e for e in py_r2["value"]["evidence"] if e["source_relative_path"] == "main.py"
    )
    assert main_ev["attribution"] == "shared"
    del_ev = next(e for e in py_r2["value"]["evidence"] if e["source_relative_path"] == "old.py")
    assert "Retire old module" in del_ev["payload"]
    assert "PR #9: Cleanup" in del_ev["payload"]
    assert py_r3["value"]["fast_path"] is True
    assert py_r3["value"]["cursor"]["first_activity_at"] == "2025-09-10T08:00:00Z"


def test_read_context_and_security_guards_parity():
    routes: dict[str, dict[str, Any]] = {
        "/repos/example/demo": {
            "data": {"private": False, "default_branch": "main", "full_name": "example/demo"},
        },
        _route_key("/repos/example/demo/contents/src/app.py", {"ref": SHA1}): {
            "data": {
                "type": "file",
                "encoding": "base64",
                "content": _b64("def main():\n    return 'secret-value-123'\n"),
            },
        },
        _route_key("/repos/example/demo/contents/src/large.py", {"ref": SHA1}): {
            "data": {"type": "file", "encoding": "none", "sha": "blob-large-1"},
        },
        "/repos/example/demo/git/blobs/blob-large-1": {
            "data": {"encoding": "base64", "content": _b64("LARGE = 42\n")},
        },
    }
    private_routes = {
        "/repos/example/demo": {
            "data": {"private": True, "default_branch": "main", "full_name": "example/demo"},
        },
        "/repos/example/demo/commits/main": {"data": {"sha": SHA1}},
        _route_key("/repos/example/demo/commits", {"sha": SHA1, "per_page": "100", "page": "1"}): {
            "data": [],
        },
    }
    moved_routes = {
        "/repos/example/demo": {
            "data": {"private": False, "default_branch": "main", "full_name": "moved/demo"},
        },
    }

    pub_spec = _default_req_spec()
    priv_public_spec = _default_req_spec(
        source={"kind": "github", "visibility": "public", "repository": "example/demo", "repository_env": None}
    )
    priv_optin_spec = _default_req_spec(
        source={"kind": "github", "visibility": "private", "repository": "example/demo", "repository_env": None}
    )
    bad_locator_spec = _default_req_spec(locator="example/../secret")

    actions = [
        {
            "kind": "read_context",
            "routes": routes,
            "request": pub_spec,
            "revision": SHA1,
            "path": "src/app.py",
        },
        {
            "kind": "read_context",
            "routes": routes,
            "request": pub_spec,
            "revision": SHA1,
            "path": "src/large.py",
        },
        {
            "kind": "read_context",
            "routes": routes,
            "request": pub_spec,
            "revision": SHA1,
            "path": "blocked.txt",
        },
        {
            "kind": "collect_source",
            "routes": private_routes,
            "request": priv_public_spec,
            "previous": None,
        },
        {
            "kind": "collect_source",
            "routes": private_routes,
            "request": priv_optin_spec,
            "previous": None,
        },
        {
            "kind": "collect_source",
            "routes": moved_routes,
            "request": pub_spec,
            "previous": None,
        },
        {
            "kind": "collect_source",
            "routes": routes,
            "request": bad_locator_spec,
            "previous": None,
        },
    ]

    py_results = []
    for a in actions:
        py_req = _build_py_request(a["request"])
        prov = GitHubApiProvider(TableTransport(a["routes"]))
        if a["kind"] == "read_context":
            py_results.append(
                _dump_py_result(
                    lambda p=prov, r=py_req, act=a: p.read_context(
                        ContextRequest(r, act["revision"], act["path"])
                    )
                )
            )
        else:
            py_results.append(_dump_py_result(lambda p=prov, r=py_req: p.collect_source(r, None)))

    ts_results = _run_ts_actions(actions)

    # Exact parity on success payloads and error codes across all 7 cases
    for idx, (py_r, ts_r) in enumerate(zip(py_results, ts_results, strict=True)):
        assert ts_r["ok"] == py_r["ok"], f"Case {idx} ok mismatch: {ts_r} vs {py_r}"
        if py_r["ok"]:
            assert ts_r["value"] == py_r["value"], f"Case {idx} value mismatch"
        else:
            assert ts_r["code"] == py_r["code"], f"Case {idx} error code mismatch"

    assert py_results[0]["ok"] is True
    assert py_results[1]["ok"] is True
    assert py_results[2]["code"] == "context_out_of_scope"
    assert py_results[3]["code"] == "github_not_public"
    assert ts_results[3]["exitCode"] == 3
    assert py_results[4]["ok"] is True
    assert py_results[5]["code"] == "github_repository_moved"
    assert py_results[6]["code"] == "invalid_repository"


def test_list_repositories_parity(monkeypatch):
    raw_repos = [
        {
            "full_name": "owner/public-alpha",
            "private": False,
            "default_branch": "main",
            "description": "D" * 240,
            "language": "Python",
            "updated_at": "2026-03-01T10:00:00Z",
            "archived": False,
            "fork": False,
        },
        {
            "full_name": "owner/private-beta",
            "private": True,
            "default_branch": "develop",
            "description": None,
            "language": "TypeScript",
            "updated_at": "2026-03-02T11:00:00Z",
            "archived": True,
            "fork": True,
        },
        {
            "full_name": "bad/../locator",
            "private": False,
            "default_branch": "main",
        },
        "not-a-dict",
    ]

    class _FakeResp(io.BytesIO):
        def __init__(self, body: bytes):
            super().__init__(body)
            self.headers = {}

    def fake_urlopen(request, timeout=30):
        assert request.full_url.startswith("https://api.github.com/user/repos?")
        return _FakeResp(json.dumps(raw_repos).encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    py_client = GitHubHttpClient(token="gho_parity_test")

    cases = [
        {"include_private": False, "include_contributed": True, "per_page": 50},
        {"include_private": True, "include_contributed": False, "per_page": 500},
        {"include_private": False, "include_contributed": False, "per_page": 0},
    ]

    py_outputs = [py_client.list_repositories(**c) for c in cases]
    routes = {"/user/repos": {"data": raw_repos}}
    ts_fetch_results = _run_ts_actions(
        [
            {"kind": "list_repositories", "via": "fetch", "token": "gho_parity_test", "routes": routes, **c}
            for c in cases
        ]
    )
    ts_transport_results = _run_ts_actions(
        [
            {"kind": "list_repositories", "via": "transport", "routes": routes, **c}
            for c in cases
        ]
    )

    assert [r["value"] for r in ts_fetch_results] == py_outputs
    assert [r["value"] for r in ts_transport_results] == py_outputs
    assert len(py_outputs[0]) == 1
    assert len(py_outputs[0][0]["description"]) == 200
    assert len(py_outputs[1]) == 2
    assert py_outputs[1][1]["private"] is True
