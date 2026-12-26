import base64
import copy
import io
import urllib.error
import urllib.request

import pytest

from tracefolio.contracts.routes import Limits, SourceRoute
from tracefolio.errors import TracefolioError
from tracefolio.privacy import PrivacyPolicy
from tracefolio.sources.base import SourceRequest
from tracefolio.sources.github_api import (
    ApiResponse,
    GitHubApiProvider,
    GitHubHttpClient,
    GitHubPublicProvider,
)

SHA = "a" * 40
OLDER = "b" * 40


class FakeGitHub:
    def __init__(self):
        self.private = False
        self.fail_detail = False
        self.binary = False
        self.history_pages = [[{"sha": SHA}]]
        self.files_pages = [[{"filename": "main.py", "status": "added",
                             "patch": "@@ -0,0 +1 @@\n+checkpoint = 1"}]]
        self.calls = []

    def get_json(self, path, params=None):
        params = params or {}
        self.calls.append((path, params))
        if path.endswith("/pulls"):
            return ApiResponse([])
        page = int(params.get("page", 1))
        if path == "/repos/example/demo":
            return ApiResponse({"private": self.private, "default_branch": "main",
                                "full_name": "example/demo"})
        if path == "/repos/example/demo/commits/main":
            return ApiResponse({"sha": SHA})
        if path == "/repos/example/demo/commits":
            values = self.history_pages[page - 1]
            headers = {"link": '<https://api.github.com/next>; rel="next"'} if page < len(self.history_pages) else {}
            return ApiResponse(values, headers)
        if path.endswith(("/commits/" + SHA, "/commits/" + OLDER)):
            if self.fail_detail:
                raise TracefolioError("github_rate_limited", exit_code=3)
            files = copy.deepcopy(self.files_pages[page - 1])
            if self.binary:
                files[0].pop("patch", None)
            headers = {"link": '<https://api.github.com/next>; rel="next"'} if page < len(self.files_pages) else {}
            return ApiResponse({"sha": path.rsplit("/", 1)[1],
                                "commit": {"message": "vague update",
                                           "author": {"email": "author@example.invalid"}},
                                "parents": [], "files": files}, headers)
        if "/contents/" in path:
            text = b"checkpoint = 1\n"
            return ApiResponse({"type": "file", "size": len(text), "encoding": "base64",
                                "content": base64.b64encode(text).decode()})
        if "/git/trees/" in path:
            return ApiResponse({
                "sha": SHA,
                "truncated": False,
                "tree": [
                    {"path": "main.py", "mode": "100644", "type": "blob", "sha": "blob-main-1", "size": 32},
                    {"path": "ignored.txt", "mode": "100644", "type": "blob", "sha": "blob-ign", "size": 10},
                ],
            })
        if path.endswith("/git/blobs/blob-main-1"):
            text = b"def run_pipeline(items):\n    return len(items)\n"
            return ApiResponse({"sha": "blob-main-1", "size": len(text), "encoding": "base64",
                                "content": base64.b64encode(text).decode()})
        raise AssertionError("Unexpected fake API request: " + path)


def req():
    return SourceRequest("demo", SourceRoute(
        source_id="code", kind="github_public", repository_env="TRACEFOLIO_DEMO_REPO",
        include_paths=["**/*.py", "*.ipynb"]), "example/demo", Limits(), PrivacyPolicy())


def test_github_update_check_compares_pinned_head_and_limits_paths():
    from tracefolio.contracts.evidence import SourceCursor

    api = FakeGitHub()
    original = api.get_json

    def compare(path, params=None):
        if "/compare/" in path:
            assert path.endswith(OLDER + "..." + SHA)
            return ApiResponse({"status": "ahead", "total_commits": 3, "files": [
                {"filename": "main.py"}, {"filename": ".env"}, {"filename": "ignored.txt"}]})
        return original(path, params)

    api.get_json = compare
    provider = GitHubPublicProvider(api)
    assert provider.check_updates(req(), SourceCursor(head=SHA))["status"] == "unchanged"
    result = provider.check_updates(req(), SourceCursor(head=OLDER))
    assert result["commit_count"] == 3 and result["paths"] == ["main.py"]
    assert not any("/git/blobs/" in path or path.endswith("/pulls") for path, _ in api.calls)


def test_github_snapshot_delta_only_fetches_changed_content_and_deletion_context():
    from tracefolio.contracts.evidence import SourceCursor

    api = FakeGitHub()
    original = api.get_json

    def changes(path, params=None):
        if "/compare/" in path:
            return ApiResponse({"status": "ahead", "files": [
                {"filename": "main.py", "status": "modified"},
                {"filename": "old.py", "status": "removed"}]})
        if path.endswith("/commits") and params.get("path") == "old.py":
            assert params["sha"] == SHA
            return ApiResponse([{"sha": SHA, "commit": {"message": "Retire old adapter"}}])
        if path.endswith("/pulls"):
            return ApiResponse([{"number": 9, "title": "Cleanup", "body": "Moved to new adapter."}])
        return original(path, params)

    api.get_json = changes
    request = req()
    request.source.collection_mode = "snapshot"
    cursor = SourceCursor(head=OLDER, inventory={
        "main.py": "old-main", "old.py": "deleted", "untouched.py": "stable"})
    result = GitHubPublicProvider(api).collect_source(request, cursor)
    assert result.cursor.inventory["untouched.py"] == "stable"
    assert result.cursor.head == SHA
    deleted = next(e for e in result.evidence if e.source_relative_path == "old.py")
    assert "Retire old adapter" in deleted.payload and "Moved to new adapter." in deleted.payload
    assert len([p for p, _ in api.calls if "/git/blobs/" in p]) == 1
    assert not any(params.get("recursive") for _, params in api.calls)


def test_github_snapshot_uses_tree_when_compare_is_incomplete():
    from tracefolio.contracts.evidence import SourceCursor

    api = FakeGitHub()
    original = api.get_json

    def capped(path, params=None):
        if "/compare/" in path:
            return ApiResponse({"status": "ahead", "files": [
                {"filename": f"file{i}.py", "status": "removed"} for i in range(300)]})
        return original(path, params)

    api.get_json = capped
    request = req()
    request.source.collection_mode = "snapshot"
    older = SourceCursor(head=OLDER, inventory={"main.py": "blob-main-1"})
    result = GitHubPublicProvider(api).collect_source(request, older)
    assert result.cursor.head == SHA
    assert result.evidence == []
    assert any(params.get("recursive") for _, params in api.calls)


def test_github_shared_pull_context_once_and_optional_failure():
    api = FakeGitHub()
    api.history_pages = [[{"sha": SHA}, {"sha": OLDER}]]
    original = api.get_json

    def pulls(path, params=None):
        if path.endswith("/pulls"):
            return ApiResponse([{"number": 42, "title": "Remove legacy path",
                                 "body": "Superseded by pipeline. person@example.invalid"}])
        return original(path, params)

    api.get_json = pulls
    result = GitHubPublicProvider(api).collect_source(req(), None)
    text = "\n".join(record.payload for record in result.evidence)
    assert text.count("PR #42") == 1 and text.count("Superseded by pipeline") == 1
    assert "person@example.invalid" not in text
    assert {r.revision for r in result.evidence} == {SHA, OLDER}

    request = req()
    request.limits.max_commits_per_run = 1
    provider = GitHubPublicProvider(api)
    first = provider.collect_source(request, None)
    second = provider.collect_source(request, first.cursor)
    assert second.cursor.head == SHA
    assert sum("PR #42" in r.payload for r in first.evidence + second.evidence) == 1

    def denied(path, params=None):
        if path.endswith("/pulls"):
            raise TracefolioError("github_not_found", exit_code=3)
        return original(path, params)

    api.get_json = denied
    result = GitHubPublicProvider(api).collect_source(req(), None)
    assert "pull_request_context_unavailable" in result.warnings
    assert result.cursor.head == SHA and result.evidence


def test_public_commit_message_diff_and_unknown_authorship():
    result = GitHubPublicProvider(FakeGitHub()).collect_source(req(), None)
    assert result.coverage.state == "complete"
    assert "vague update" in result.evidence[0].payload
    assert "checkpoint = 1" in result.evidence[0].payload
    assert result.evidence[0].attribution == "unverified"
    assert result.cursor.head == SHA


def test_rate_limit_retains_safe_retry_after_without_http_body(monkeypatch):
    class _Headers(dict):
        def items(self):
            return super().items()

    def fake_urlopen(request, timeout=30):
        raise urllib.error.HTTPError(
            request.full_url,
            429,
            "Too Many Requests",
            hdrs=_Headers({"Retry-After": "60"}),
            fp=io.BytesIO(b'{"message":"PRIVATE_HTTP_BODY"}'),
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(TracefolioError) as caught:
        GitHubHttpClient(token="gho_SECRET_TOKEN_VALUE").get_json("/repos/example/demo", {})
    assert caught.value.code == "github_rate_limited"
    assert caught.value.retry_after == 60
    assert "PRIVATE_HTTP_BODY" not in str(caught.value)
    assert "gho_SECRET_TOKEN_VALUE" not in str(caught.value)


def test_history_and_detail_pagination_preserve_coverage():
    api = FakeGitHub()
    api.history_pages = [[{"sha": SHA}], [{"sha": OLDER}]]
    provider = GitHubPublicProvider(api)
    first = provider.collect_source(req(), None)
    assert first.coverage.state == "partial" and first.cursor.head is None
    second = provider.collect_source(req(), first.cursor)
    assert second.cursor.head == SHA
    assert {e.revision for e in second.evidence} == {SHA, OLDER}
    api = FakeGitHub()
    api.files_pages.append([{"filename": "second.py", "status": "added",
                             "patch": "@@ -0,0 +1 @@\n+second = 2"}])
    result = GitHubPublicProvider(api).collect_source(req(), None)
    assert {e.source_relative_path for e in result.evidence} == {"main.py", "second.py"}


def test_rate_limit_preserves_pending_commit_and_last_checkpoint():
    api = FakeGitHub()
    api.fail_detail = True
    first = GitHubPublicProvider(api).collect_source(req(), None)
    assert first.coverage.state == "partial"
    assert first.cursor.head is None and SHA in first.cursor.pending
    api.fail_detail = False
    assert GitHubPublicProvider(api).collect_source(req(), first.cursor).cursor.head == SHA


def test_public_repository_becoming_private_does_not_fallback_to_auth_or_local():
    api = FakeGitHub()
    provider = GitHubPublicProvider(api)
    first = provider.collect_source(req(), None)
    api.private = True
    with pytest.raises(TracefolioError, match="github_not_public"):
        provider.collect_source(req(), first.cursor)
    assert first.cursor.head == SHA


def test_commit_content_can_exceed_http_metadata_limit(monkeypatch):
    import json

    api = FakeGitHub()
    api.files_pages[0][0]["patch"] = "@@ -0,0 +1 @@\n+" + "y" * 8192 + "end-marker"

    class FakeResponse(io.BytesIO):
        def __init__(self, data):
            super().__init__(data)
            self.headers = {}

    def open_response(request, timeout):
        path = urllib.parse.urlsplit(request.full_url).path
        response = api.get_json(path)
        return FakeResponse(json.dumps(response.data).encode())

    monkeypatch.setattr(urllib.request, "urlopen", open_response)
    client = GitHubHttpClient(token="test-only", response_limit=1024)
    result = GitHubPublicProvider(client).collect_source(req(), None)
    assert result.cursor.head == SHA
    assert result.evidence[0].payload.endswith("end-marker")


def test_github_commits_ignore_previous_diff_and_total_byte_limits():
    api = FakeGitHub()
    api.files_pages[0][0]["patch"] = "@@ -0,0 +1 @@\n+" + "x" * 540000 + "end-marker"
    request = req()
    request.limits.max_diff_bytes_per_commit = 10
    request.limits.max_total_source_bytes = 10
    provider = GitHubPublicProvider(api)
    result = provider.collect_source(request, None)
    assert result.cursor.head == SHA and not result.cursor.pending
    assert result.evidence[0].payload.endswith("end-marker")
    assert provider.collect_source(request, result.cursor).fast_path


def test_github_missing_text_patch_is_rebuilt_from_pinned_revisions():
    api = FakeGitHub()
    api.files_pages = [[{"filename": "main.py", "status": "modified", "changes": 2}]]
    original = api.get_json

    def content(path, params=None):
        if "/contents/" in path:
            assert params["ref"] in {SHA, OLDER}
            raw = b"old = 1\n" if params["ref"] == OLDER else b"new = 2\n"
            return ApiResponse({"type": "file", "size": len(raw), "encoding": "base64",
                                "content": base64.b64encode(raw).decode()})
        response = original(path, params)
        if path.endswith("/commits/" + SHA):
            response.data["parents"] = [{"sha": OLDER}]
        return response

    api.get_json = content
    request = req()
    request.limits.max_text_file_bytes = 1
    result = GitHubPublicProvider(api).collect_source(request, None)
    assert result.cursor.head == SHA and not result.cursor.pending
    assert "-old = 1" in result.evidence[0].payload
    assert "+new = 2" in result.evidence[0].payload


def test_binary_missing_patch_is_a_gap():
    api = FakeGitHub()
    api.binary = True
    original = api.get_json

    def binary_content(path, params=None):
        if "/contents/" in path:
            return ApiResponse({"type": "file", "size": 3, "encoding": "base64",
                                "content": base64.b64encode(b"a\x00b").decode()})
        return original(path, params)

    api.get_json = binary_content
    result = GitHubPublicProvider(api).collect_source(req(), None)
    assert result.coverage.state == "partial" and result.cursor.head is None


@pytest.mark.parametrize("locator", ["https://evil.invalid/repo", "example/demo?token=x",
                                    "example/../secret", "example/demo:443"])
def test_invalid_repository_rejected(locator):
    request = req()
    request.locator = locator
    with pytest.raises(TracefolioError, match="invalid_repository"):
        GitHubPublicProvider(FakeGitHub()).collect_source(request, None)


def test_github_http_client_parses_headers_and_rejects_invalid_paths(monkeypatch):
    with pytest.raises(TracefolioError, match="invalid_repository"):
        GitHubHttpClient().get_json("https://evil.invalid/secret", {})
    with pytest.raises(TracefolioError, match="invalid_repository"):
        GitHubHttpClient().get_json("/repos/example/../secret", {})

    class _FakeResp:
        def __init__(self):
            self.headers = {"Link": '<https://api.github.com/next>; rel="next"'}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self, n=-1):
            return b'[{"sha":"abc"}]'

    def ok_urlopen(request, timeout=30):
        assert request.full_url.endswith("/repos/example/demo/commits?page=1")
        assert request.headers["Authorization"] == "Bearer gho_test"
        return _FakeResp()

    monkeypatch.setattr(urllib.request, "urlopen", ok_urlopen)
    response = GitHubHttpClient(token="gho_test").get_json("/repos/example/demo/commits", {"page": "1"})
    assert response.data == [{"sha": "abc"}]
    assert 'rel="next"' in response.headers["link"]

    def failing_urlopen(request, timeout=30):
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(urllib.request, "urlopen", failing_urlopen)
    with pytest.raises(TracefolioError, match="github_unavailable"):
        GitHubHttpClient(token="gho_test").get_json("/repos/example/demo", {})


def test_private_repo_requires_explicit_opt_in():
    api = FakeGitHub()
    api.private = True
    # Public-first default rejects private repositories
    public_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github", visibility="public",
                    repository="example/demo", include_paths=["**/*.py"]),
        "example/demo", Limits(), PrivacyPolicy(),
    )
    with pytest.raises(TracefolioError, match="github_not_public"):
        GitHubApiProvider(api).collect_source(public_req, None)

    # Explicit private opt-in succeeds
    private_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github", visibility="private",
                    repository="example/demo", include_paths=["**/*.py"]),
        "example/demo", Limits(), PrivacyPolicy(),
    )
    res = GitHubApiProvider(api).collect_source(private_req, None)
    assert res.coverage.state == "complete"
    assert res.cursor.head == SHA


def test_rate_limit_stops_requests_and_preserves_remaining_queue():
    api = FakeGitHub()
    api.history_pages = [[{"sha": SHA}, {"sha": OLDER}]]
    api.fail_detail = True
    result = GitHubPublicProvider(api).collect_source(req(), None)
    details = [p for p, _ in api.calls if p.endswith((SHA, OLDER))]
    assert len(details) == 1
    assert set(result.cursor.pending) == {SHA, OLDER}


def test_inaccessible_comparison_base_reconciles_from_pinned_history():
    from tracefolio.contracts.evidence import SourceCursor
    api = FakeGitHub()
    original = api.get_json

    def read(path, params=None):
        if "/compare/" in path:
            raise TracefolioError("github_not_found", exit_code=3)
        return original(path, params)

    api.get_json = read
    result = GitHubPublicProvider(api).collect_source(req(), SourceCursor(head=OLDER))
    assert "history_reconciled" in result.warnings
    assert result.cursor.head == SHA


def test_github_shared_head_and_snapshot_delta_after_commits():
    from tracefolio.contracts.evidence import SourceCursor

    api = FakeGitHub()
    provider = GitHubPublicProvider(api)
    request = req()
    request.source.collection_mode = "snapshot"
    at_head = provider.collect_source(request, SourceCursor(head=SHA, collection_mode="commits"))
    assert at_head.fast_path and not at_head.evidence
    assert not any("/git/trees/" in path for path, _ in api.calls)

    original = api.get_json

    def trees(path, params=None):
        response = original(path, params)
        if path.endswith("/git/trees/" + OLDER):
            response.data["tree"].append({"path": "removed.py", "type": "blob", "sha": "old-blob"})
        return response

    api.get_json = trees
    delta = provider.collect_source(request, SourceCursor(head=OLDER, collection_mode="commits"))
    assert [e.source_relative_path for e in delta.evidence] == ["removed.py"]
    assert not any("/git/blobs/" in path for path, _ in api.calls)
    request.source.collection_mode = "commits"
    same = provider.collect_source(request, delta.cursor)
    assert same.fast_path and not same.evidence


def test_github_snapshot_mode_uses_tree_and_blobs_without_commit_patches():
    api = FakeGitHub()
    api.binary = True  # Even if commit patches were missing, snapshot mode never queries commit patches
    snap_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github_public", collection_mode="snapshot",
                    repository_env="TRACEFOLIO_DEMO_REPO", include_paths=["**/*.py"]),
        "example/demo", Limits(), PrivacyPolicy(),
    )
    provider = GitHubPublicProvider(api)
    original = api.get_json

    def with_external(path, params=None):
        response = original(path, params)
        if "/git/trees/" in path:
            response.data["tree"].append({"path": "external/generated.py", "type": "blob",
                                          "sha": "blob-generated", "size": 60})
        return response

    api.get_json = with_external
    assert provider.scan_paths(snap_req) == ["external/generated.py", "main.py"]
    assert not any("/git/blobs/" in p or "/contents/" in p for p, _ in api.calls)
    snap_req.snapshot_scope.exclude_dirs = ["external"]
    snap_req.limits.max_text_file_bytes = 8
    snap_req.limits.max_total_source_bytes = 10
    first = provider.collect_source(snap_req, None)
    assert first.coverage.state == "complete"
    assert len(first.evidence) == 1
    assert first.evidence[0].source_relative_path == "main.py"
    assert first.evidence[0].origin == "snapshot"
    assert "def run_pipeline" in first.evidence[0].payload
    assert not any(p.endswith("/commits/" + SHA) for p, _ in api.calls)

    # Second run at same HEAD makes no tree/blob requests
    api.calls.clear()
    second = provider.collect_source(snap_req, first.cursor)
    assert second.coverage.state == "complete"
    assert second.evidence == []
    assert not any("/git/blobs/" in p for p, _ in api.calls)


def test_github_captures_and_backfills_activity_window():
    from tracefolio.contracts.evidence import SourceCursor

    api = FakeGitHub()
    orig = api.get_json

    def dated_get(path, params=None):
        resp = orig(path, params)
        if path == "/repos/example/demo":
            resp.data["created_at"] = "2025-09-10T08:00:00Z"
        elif path == "/repos/example/demo/commits/main":
            resp.data["commit"] = {"author": {"date": "2026-03-01T15:45:00Z"}}
        return resp

    api.get_json = dated_get
    snap_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github_public", collection_mode="snapshot",
                    repository_env="TRACEFOLIO_DEMO_REPO", include_paths=["**/*.py"]),
        "example/demo", Limits(), PrivacyPolicy(),
    )
    provider = GitHubPublicProvider(api)
    # Legacy cursor at same HEAD backfills timestamps with zero new evidence and zero blob reads
    legacy = SourceCursor(head=SHA, inventory={"main.py": "blob-main-1"})
    res = provider.collect_source(snap_req, legacy)
    assert res.evidence == []
    assert res.cursor.first_activity_at == "2025-09-10T08:00:00Z"
    assert res.cursor.last_activity_at == "2026-03-01T15:45:00Z"
    assert res.cursor.activity_source == "github_repo_and_head_dates"
    assert res.fast_path is True


def test_github_snapshot_permanent_binary_skip_advances_head_and_hits_fast_path():
    sha1 = "1" * 40
    sha2 = "2" * 40

    class BinaryTreeGitHub:
        def __init__(self):
            self.head = sha1
            self.main_blob = "blob-main-1"
            self.calls = []

        def get_json(self, path, params=None):
            params = params or {}
            self.calls.append((path, dict(params)))
            if path == "/repos/example/demo":
                return ApiResponse({"private": False, "default_branch": "main", "full_name": "example/demo"})
            if path == "/repos/example/demo/commits/main":
                return ApiResponse({"sha": self.head})
            if "/compare/" in path:
                return ApiResponse({"status": "ahead", "files": [
                    {"filename": "main.py", "status": "modified", "sha": self.main_blob}]})
            if path == f"/repos/example/demo/git/trees/{self.head}":
                return ApiResponse({
                    "sha": self.head,
                    "truncated": False,
                    "tree": [
                        {"path": "main.py", "mode": "100644", "type": "blob", "sha": self.main_blob, "size": 24},
                        {"path": "assets/data.custombin", "mode": "100644", "type": "blob", "sha": "blob-bin-1", "size": 16},
                    ],
                })
            if path.endswith(f"/git/blobs/{self.main_blob}"):
                body = f"value = {self.main_blob!r}\n".encode()
                return ApiResponse({"sha": self.main_blob, "size": len(body), "encoding": "base64",
                                    "content": base64.b64encode(body).decode()})
            if path.endswith("/git/blobs/blob-bin-1"):
                body = b"\x00\x01\x02BINARY_PAYLOAD"
                return ApiResponse({"sha": "blob-bin-1", "size": len(body), "encoding": "base64",
                                    "content": base64.b64encode(body).decode()})
            raise AssertionError(f"Unexpected call: {path} {params}")

    api = BinaryTreeGitHub()
    snap_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github_public", collection_mode="snapshot",
                    repository_env="TRACEFOLIO_DEMO_REPO", include_paths=["**"]),
        "example/demo", Limits(), PrivacyPolicy(),
    )
    provider = GitHubPublicProvider(api)

    # Run 1: binary file is permanently skipped; cursor head advances and pending stays empty.
    first = provider.collect_source(snap_req, None)
    assert first.cursor.head == sha1
    assert first.cursor.target is None
    assert first.cursor.pending == []
    assert first.cursor.skipped == {"assets/data.custombin": "content_budget_or_binary"}
    assert [e.source_relative_path for e in first.evidence] == ["main.py"]
    assert first.coverage.state == "partial"

    # Run 2 at same HEAD: hits fast-path with zero tree/blob requests.
    api.calls.clear()
    second = provider.collect_source(snap_req, first.cursor)
    assert second.fast_path is True
    assert second.evidence == []
    assert not any("/git/trees/" in p or "/git/blobs/" in p for p, _ in api.calls)

    # Run 3 at new HEAD changing only main.py: never re-fetches skipped binary blob.
    api.head = sha2
    api.main_blob = "blob-main-2"
    api.calls.clear()
    third = provider.collect_source(snap_req, second.cursor)
    assert third.cursor.head == sha2
    assert third.cursor.pending == []
    assert third.cursor.skipped == {"assets/data.custombin": "content_budget_or_binary"}
    assert [e.source_relative_path for e in third.evidence] == ["main.py"]
    assert not any("blob-bin-1" in p for p, _ in api.calls)


def test_github_snapshot_authorship_cache_uses_single_compare_on_incremental_update():
    sha1 = "a" * 40
    sha2 = "b" * 40
    sha3 = "c" * 40
    owner_id = 777
    peer_id = 888

    class IncrementalAuthorshipGitHub:
        def __init__(self):
            self.head = sha1
            self.main_blob = "blob-main-1"
            self.calls = []

        def get_json(self, path, params=None):
            params = params or {}
            self.calls.append((path, dict(params)))
            if path == "/repos/example/demo":
                return ApiResponse({"private": False, "default_branch": "main", "full_name": "example/demo"})
            if path == "/repos/example/demo/commits/main":
                return ApiResponse({"sha": self.head})
            if path == f"/repos/example/demo/git/trees/{self.head}":
                return ApiResponse({
                    "sha": self.head,
                    "truncated": False,
                    "tree": [
                        {"path": "main.py", "mode": "100644", "type": "blob", "sha": self.main_blob, "size": 24},
                        {"path": "other/util.py", "mode": "100644", "type": "blob", "sha": "blob-util-1", "size": 24},
                    ],
                })
            if "/git/blobs/" in path:
                body = f"blob = {path.rsplit('/', 1)[1]!r}\n".encode()
                return ApiResponse({"sha": path.rsplit("/", 1)[1], "size": len(body), "encoding": "base64",
                                    "content": base64.b64encode(body).decode()})
            if path == "/repos/example/demo/commits":
                return ApiResponse([{
                    "sha": sha1,
                    "author": {"id": owner_id},
                    "commit": {"message": "initial owner commit", "author": {"email": "owner@example.invalid"}},
                    "parents": [],
                }])
            if path == f"/repos/example/demo/compare/{sha1}...{sha2}":
                return ApiResponse({
                    "status": "ahead",
                    "total_commits": 1,
                    "commits": [{
                        "sha": sha2,
                        "author": {"id": owner_id},
                        "commit": {"message": "owner follow-up", "author": {"email": "owner@example.invalid"}},
                        "parents": [{"sha": sha1}],
                    }],
                })
            if path == f"/repos/example/demo/compare/{sha2}...{sha3}":
                return ApiResponse({
                    "status": "ahead",
                    "total_commits": 1,
                    "commits": [{
                        "sha": sha3,
                        "author": {"id": peer_id},
                        "commit": {"message": "peer edits main", "author": {"email": "peer@example.invalid"}},
                        "parents": [{"sha": sha2}],
                    }],
                })
            if path == f"/repos/example/demo/commits/{sha3}":
                return ApiResponse({
                    "sha": sha3,
                    "author": {"id": peer_id},
                    "commit": {"message": "peer edits main", "author": {"email": "peer@example.invalid"}},
                    "parents": [{"sha": sha2}],
                    "files": [{"filename": "main.py", "status": "modified"}],
                })
            raise AssertionError(f"Unexpected call: {path} {params}")

    api = IncrementalAuthorshipGitHub()
    snap_req = SourceRequest(
        "demo",
        SourceRoute(source_id="code", kind="github_public", collection_mode="snapshot",
                    repository_env="TRACEFOLIO_DEMO_REPO", include_paths=["**/*.py"]),
        "example/demo", Limits(), PrivacyPolicy(),
        owner_github_id=owner_id,
        owner_github_login="synthetic-owner",
    )
    provider = GitHubPublicProvider(api)

    # Run 1: initial full authorship index caches solo_owner mode.
    first = provider.collect_source(snap_req, None)
    assert first.cursor.authorship_head == sha1
    assert first.cursor.authorship_mode == "solo_owner"
    assert all(e.attribution == "self" for e in first.evidence)

    # Run 2: owner pushes 1 commit -> uses /compare only, zero /commits history pagination!
    api.head = sha2
    api.main_blob = "blob-main-2"
    api.calls.clear()
    second = provider.collect_source(snap_req, first.cursor)
    assert second.cursor.authorship_head == sha2
    assert second.cursor.authorship_mode == "solo_owner"
    assert [e.source_relative_path for e in second.evidence] == ["main.py"]
    assert second.evidence[0].attribution == "self"
    assert any(f"/compare/{sha1}...{sha2}" in p for p, _ in api.calls)
    assert not any(p == "/repos/example/demo/commits" for p, _ in api.calls)

    # Run 3: peer pushes 1 commit editing main.py -> transitions main.py to shared incrementally.
    api.head = sha3
    api.main_blob = "blob-main-3"
    api.calls.clear()
    third = provider.collect_source(snap_req, second.cursor)
    assert third.cursor.authorship_head == sha3
    assert third.cursor.authorship_mode == "mixed"
    assert third.evidence[0].attribution == "shared"
    assert not any(p == "/repos/example/demo/commits" for p, _ in api.calls)


