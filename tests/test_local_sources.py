import json
import subprocess

import pytest

from tracefolio.contracts.routes import Limits, SourceRoute
from tracefolio.privacy import PrivacyPolicy
from tracefolio.sources.base import SourceRequest
from tracefolio.sources.local_directory import LocalDirectoryProvider
from tracefolio.sources.local_git import LocalGitProvider
from tracefolio.sources.notebooks import normalize_notebook


def git(root, *args):
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=True)
    return result.stdout.decode().strip()


def commit(root, content, message="update", filename="main.py"):
    (root / filename).write_text(content, encoding="utf-8")
    git(root, "add", filename)
    git(root, "commit", "-qm", message)
    return git(root, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Synthetic Author")
    git(root, "config", "user.email", "synthetic@example.invalid")
    commit(root, "value = 1\n", "initial")
    return root


def request(root, kind="local_git", **limits):
    return SourceRequest(
        project_id="demo",
        source=SourceRoute(source_id="code", kind=kind, root_env="TRACEFOLIO_TEST_ROOT",
                           include_paths=["**/*.py", "*.ipynb", "README.md"]),
        locator=str(root), limits=Limits(**limits), policy=PrivacyPolicy((str(root),)),
        owner_emails=frozenset({"synthetic@example.invalid"}),
    )


def test_history_reads_only_endpoints_and_keeps_intermediate_intent(repo, monkeypatch):
    import tracefolio.sources.local_git as local
    from tracefolio.contracts.evidence import SourceCursor

    base = git(repo, "rev-parse", "HEAD")
    commit(repo, "intermediate = 1\n", "add temporary path")
    commit(repo, "intermediate = 2\n", "correct initial change")
    target = commit(repo, "final_value = 3\n", "finish feature")
    provider = LocalGitProvider()
    reads = []
    original = provider._blob

    def track(req, revision, path):
        reads.append((revision, path))
        return original(req, revision, path)

    monkeypatch.setattr(provider, "_blob", track)
    result = provider.collect_source(request(repo), SourceCursor(head=base))
    assert result.cursor.head == target
    assert reads == [(base, "main.py"), (target, "main.py")]
    payloads = [r.payload for r in result.evidence]
    assert len([text for text in payloads if "@@" in text]) == 1
    assert "add temporary path" in payloads[0] and "correct initial change" in payloads[1]
    assert "final_value = 3" in payloads[-1]
    assert "intermediate =" not in "".join(payloads)
    assert local.git(request(repo), "rev-parse", "HEAD").decode().strip() == target


def test_reverted_path_retains_messages_and_no_net_patch(repo):
    from tracefolio.contracts.evidence import SourceCursor

    base = git(repo, "rev-parse", "HEAD")
    original = (repo / "main.py").read_text()
    commit(repo, "trial = 7\n", "introduce experiment")
    commit(repo, original, "revert after evaluation")
    result = LocalGitProvider().collect_source(request(repo), SourceCursor(head=base))
    payload = "\n".join(record.payload for record in result.evidence)
    assert len(result.evidence) == 2
    assert "introduce experiment" in payload and "revert after evaluation" in payload
    assert "trial = 7" not in payload and "@@" not in payload


def test_snapshot_delta_skips_reverts_and_unchanged_blobs(repo, monkeypatch):
    source = request(repo)
    source.source.collection_mode = "snapshot"
    provider = LocalGitProvider()
    original = provider.collect_source(source, None)
    commit(repo, "value = 2\n", "temporary edit")
    commit(repo, "value = 1\n", "revert")
    commit(repo, "feature = 1\n", "first", "feature.py")
    commit(repo, "feature = 2\n", "second", "feature.py")
    reads = []
    read = provider._snapshot_blob

    def observed(req, revision, path):
        reads.append(path)
        return read(req, revision, path)

    monkeypatch.setattr(provider, "_snapshot_blob", observed)
    monkeypatch.setattr(provider, "_snapshot_tree", lambda *_: pytest.fail("scanned full Git tree"))
    delta = provider.collect_source(source, original.cursor)
    assert reads == ["feature.py"]
    assert len(delta.evidence) == 1 and "feature = 2" in delta.evidence[0].payload
    assert provider.collect_source(source, delta.cursor).fast_path


def test_snapshot_deletion_records_the_pinned_message(repo):
    source = request(repo)
    source.source.collection_mode = "snapshot"
    provider = LocalGitProvider()
    original = provider.collect_source(source, None)
    git(repo, "rm", "-q", "main.py")
    git(repo, "commit", "-qm", "removed after replacing old entry point")
    target = git(repo, "rev-parse", "HEAD")
    result = provider.collect_source(source, original.cursor)
    assert len(result.evidence) == 1
    deleted = result.evidence[0]
    assert deleted.revision == target
    assert "removed after replacing old entry point" in deleted.payload


def test_message_and_actual_diff_are_collected(repo):
    commit(repo, "checkpoint = 10\n", "vague update")
    result = LocalGitProvider().collect_source(request(repo), None)
    assert any("vague update" in e.payload and "checkpoint = 10" in e.payload
               for e in result.evidence)
    assert result.coverage.state == "complete"


def test_uncommitted_edits_not_in_git_evidence(repo):
    (repo / "main.py").write_text("uncommitted_secret_marker = True\n")
    before = git(repo, "status", "--porcelain")
    result = LocalGitProvider().collect_source(request(repo), None)
    assert all("uncommitted_secret_marker" not in e.payload for e in result.evidence)
    assert git(repo, "status", "--porcelain") == before


def test_authorship_is_not_inferred(repo):
    req = request(repo)
    req.owner_emails = frozenset()
    result = LocalGitProvider().collect_source(req, None)
    assert all(e.attribution == "unverified" for e in result.evidence)


def test_resume_after_commit_budget_and_noop(repo):
    commit(repo, "checkpoint = 1\n")
    commit(repo, "checkpoint = 2\n")
    provider = LocalGitProvider()
    req = request(repo, max_commits_per_run=1)
    first = provider.collect_source(req, None)
    assert first.coverage.state == "partial" and first.cursor.head is None
    second = provider.collect_source(req, first.cursor)
    third = provider.collect_source(req, second.cursor)
    assert third.coverage.state == "complete"
    assert provider.collect_source(req, third.cursor).evidence == []


def test_revert_retained_and_context_pinned(repo):
    original = git(repo, "rev-parse", "HEAD")
    commit(repo, "checkpoint = 42\n")
    git(repo, "revert", "--no-edit", "HEAD")
    result = LocalGitProvider().collect_source(request(repo), None)
    assert any("Revert" in e.payload for e in result.evidence)
    context = LocalGitProvider().text_at(request(repo), original, "main.py")
    assert "value = 1" in context


def test_rewritten_head_requires_reconciliation(repo):
    provider = LocalGitProvider()
    old = provider.collect_source(request(repo), None)
    git(repo, "checkout", "--orphan", "replacement")
    commit(repo, "replacement = True\n")
    result = provider.collect_source(request(repo), old.cursor)
    assert "history_reconciled" in result.warnings


def test_merge_resolution_delta_is_retained_as_context(repo):
    git(repo, "checkout", "-qb", "feature")
    commit(repo, "value = 2\n", "feature")
    git(repo, "checkout", "-q", "main")
    commit(repo, "value = 3\n", "main")
    subprocess.run(["git", "-C", str(repo), "merge", "feature"], capture_output=True, check=False)
    commit(repo, "resolved_checkpoint = 4\n", "merge resolution")
    result = LocalGitProvider().collect_source(request(repo), None)
    assert any("merge_context" in e.payload and "resolved_checkpoint" in e.payload
               for e in result.evidence)


def notebook(source="checkpoint = 1", output="FAKE_OUTPUT_SECRET"):
    return json.dumps({"cells": [
        {"cell_type": "code", "source": [source], "outputs": [{"text": output}],
         "execution_count": 7, "metadata": {"secret": "FAKE_METADATA_SECRET"}},
        {"cell_type": "markdown", "source": ["Notebook context"],
         "attachments": {"private": "FAKE_ATTACHMENT_SECRET"}},
    ], "metadata": {"secret": "ROOT_SECRET"}})


def test_notebook_sources_exclude_outputs_metadata_and_attachments():
    result = normalize_notebook(notebook())
    assert "checkpoint = 1" in result.text and "Notebook context" in result.text
    assert "SECRET" not in result.text
    assert len(result.cells) == 2


def test_notebook_changes_never_execute(tmp_path):
    marker = tmp_path / "executed"
    code = f"open({str(marker)!r}, 'w').write('bad')"
    normalize_notebook(notebook(code))
    assert not marker.exists()


def test_notebook_diff_uses_parent_and_commit_cell_sources(repo):
    commit(repo, notebook("checkpoint = 1"), filename="work.ipynb")
    commit(repo, notebook("checkpoint = 2", "OTHER_OUTPUT"), filename="work.ipynb")
    result = LocalGitProvider().collect_source(request(repo), None)
    payload = "\n".join(e.payload for e in result.evidence)
    assert "checkpoint = 2" in payload and "checkpoint = 1" in payload
    assert "FAKE_OUTPUT" not in payload and "OTHER_OUTPUT" not in payload


def test_malformed_or_oversized_notebook_is_partial(tmp_path):
    (tmp_path / "work.ipynb").write_text("{malformed")
    req = request(tmp_path, kind="local_directory")
    result = LocalDirectoryProvider().collect_source(req, None)
    assert result.coverage.state == "partial"
    (tmp_path / "work.ipynb").write_text(notebook(output="x" * 1100000))
    result = LocalDirectoryProvider().collect_source(req, None)
    assert result.coverage.state == "complete"
    assert "checkpoint" in result.evidence[0].payload
    req.limits.max_notebook_bytes = 100
    assert LocalDirectoryProvider().collect_source(req, None).coverage.state == "partial"


def test_snapshot_new_changed_deleted_and_unverified(tmp_path):
    provider = LocalDirectoryProvider()
    req = request(tmp_path, kind="local_directory")
    (tmp_path / "one.py").write_text("one = 1")
    first = provider.collect_source(req, None)
    assert first.evidence[0].attribution == "unverified"
    assert provider.collect_source(req, first.cursor).evidence == []
    (tmp_path / "one.py").unlink()
    result = provider.collect_source(req, first.cursor)
    assert any("deleted" in e.payload.lower() for e in result.evidence)


def test_snapshot_file_budget_resume_and_denied_paths(tmp_path):
    (tmp_path / "one.py").write_text("one = 1")
    (tmp_path / "two.py").write_text("two = 2")
    (tmp_path / ".env").write_text("DO_NOT_READ")
    provider = LocalDirectoryProvider()
    req = request(tmp_path, kind="local_directory", max_files_per_source=1)
    first = provider.collect_source(req, None)
    assert first.coverage.state == "partial"
    second = provider.collect_source(req, first.cursor)
    for _ in range(4):
        if second.coverage.state == "complete":
            break
        second = provider.collect_source(req, second.cursor)
    assert second.coverage.state == "complete"
    assert "DO_NOT_READ" not in str(second.evidence)


def test_context_scope_is_checked_before_reading_git(repo, monkeypatch):
    import tracefolio.sources.local_git as module
    from tracefolio.errors import TracefolioError
    from tracefolio.sources.base import ContextRequest
    calls = []
    original = module.git

    def record(req, *args, **kwargs):
        calls.append(args)
        return original(req, *args, **kwargs)

    monkeypatch.setattr(module, "git", record)
    with pytest.raises(TracefolioError, match="context_out_of_scope"):
        LocalGitProvider().read_context(ContextRequest(
            request(repo), git(repo, "rev-parse", "HEAD"), ".env"))
    assert calls == []


def test_snapshot_detects_changes_to_an_earlier_file_during_scan(tmp_path, monkeypatch):
    (tmp_path / "one.py").write_text("one = 1")
    (tmp_path / "two.py").write_text("two = 2")
    provider = LocalDirectoryProvider()
    original = provider._read

    def mutate(req, path, **kwargs):
        result = original(req, path, **kwargs)
        if path == "two.py":
            (tmp_path / "one.py").write_text("one = changed_after_read")
        return result

    monkeypatch.setattr(provider, "_read", mutate)
    result = provider.collect_source(request(tmp_path, kind="local_directory"), None)
    assert result.coverage.state == "partial"
    assert "one.py" in result.cursor.pending


def test_snapshot_stops_reading_when_raw_byte_budget_is_spent(tmp_path, monkeypatch):
    for name in ("one.py", "two.py", "three.py"):
        (tmp_path / name).write_text("x" * 20)
    provider = LocalDirectoryProvider()
    calls = []
    original = provider._read

    def tracked(req, path, **kwargs):
        result = original(req, path, **kwargs)
        calls.append(result[2])
        return result

    monkeypatch.setattr(provider, "_read", tracked)
    result = provider.collect_source(request(tmp_path, kind="local_directory",
                                            max_total_source_bytes=25), None)
    assert result.coverage.state == "partial"
    assert sum(calls) <= 25


def test_git_collects_large_blob_message_and_diff_and_resumes(repo):
    from tracefolio.contracts.evidence import SourceCursor

    base = git(repo, "rev-parse", "HEAD")
    message = repo / "message.txt"
    message.write_text("big change\n\n" + "long message " * 11000 + "message-end\n")
    (repo / "main.py").write_text("value = '" + "x" * 540000 + "'\nlast_line = 1\n")
    git(repo, "add", "main.py")
    git(repo, "commit", "-qF", "message.txt")
    sha = git(repo, "rev-parse", "HEAD")
    source = request(repo, max_total_source_bytes=10)
    provider = LocalGitProvider()
    # A prior release parked the oversized commit in the retry queue.
    result = provider.collect_source(source, SourceCursor(head=base, target=sha, pending=[sha]))
    assert result.coverage.state == "complete"
    assert result.cursor.head == sha and not result.cursor.pending
    assert len(result.evidence) == 1
    payload = result.evidence[0].payload
    assert "message-end" in payload and "+last_line = 1" in payload
    assert "x" * 540000 in payload
    again = provider.collect_source(source, result.cursor)
    assert again.fast_path and not again.evidence and not again.invalidated_paths


def test_git_rename_and_multi_file_commit_deduplicate_message_and_filter_noise(repo):
    from tracefolio.privacy import mandatory_allowed
    assert not mandatory_allowed("poetry.lock")
    assert not mandatory_allowed("frontend/bundle.min.js")
    base_head = git(repo, "rev-parse", "HEAD")
    (repo / "alpha.py").write_text("alpha = 1\n", encoding="utf-8")
    (repo / "beta.py").write_text("beta = 2\n", encoding="utf-8")
    (repo / "poetry.lock").write_text("lock = 999\n", encoding="utf-8")
    git(repo, "add", "alpha.py", "beta.py", "poetry.lock")
    git(repo, "commit", "-qm", "multi file feature\n\nDetailed body paragraph only needed once.")
    git(repo, "mv", "alpha.py", "renamed_alpha.py")
    git(repo, "commit", "-qm", "rename alpha")
    from tracefolio.contracts.evidence import SourceCursor
    result = LocalGitProvider().collect_source(request(repo), SourceCursor(head=base_head))
    assert all(e.source_relative_path != "poetry.lock" for e in result.evidence)
    multi = [e for e in result.evidence if "multi file feature" in e.payload]
    assert len(multi) == 2
    assert sum("Detailed body paragraph only needed once." in e.payload for e in multi) == 1
    renamed = next(e for e in result.evidence if e.source_relative_path == "renamed_alpha.py")
    assert "change: R100 alpha.py -> renamed_alpha.py" in renamed.payload
    assert "alpha = 1" not in renamed.payload


def test_git_snapshot_mode_reads_net_head_and_updates_incrementally(repo):
    commit(repo, "def old_retired():\n    return 0\n", "intermediate churn", "main.py")
    commit(repo, "class ActiveService:\n    def run(self, x):\n        return x + 1\n",
           "final net state", "main.py")
    commit(repo, "big = " + repr("Z" * 400) + "\n", "add oversized file", "large.py")
    snap_req = SourceRequest(
        project_id="demo",
        source=SourceRoute(source_id="code", kind="local_git", collection_mode="snapshot",
                           root_env="TRACEFOLIO_TEST_ROOT", include_paths=["**/*.py"]),
        locator=str(repo), limits=Limits(max_text_file_bytes=200),
        policy=PrivacyPolicy((str(repo),)),
        owner_emails=frozenset({"synthetic@example.invalid"}),
    )
    (repo / "external").mkdir()
    commit(repo, "downloaded = True", "add dependency", "external/third_party.py")
    snap_req.snapshot_scope.exclude_dirs = ["external"]
    snap_req.limits.max_files_per_source = 1
    snap_req.limits.max_total_source_bytes = 10
    provider = LocalGitProvider()
    assert provider.scan_paths(snap_req) == ["large.py", "main.py"]
    first = provider.collect_source(snap_req, None)
    assert first.coverage.state == "complete"
    by_path = {e.source_relative_path: e for e in first.evidence}
    assert set(by_path) == {"main.py", "large.py"}
    assert "old_retired" not in by_path["main.py"].payload
    assert "class ActiveService" in by_path["main.py"].payload
    assert by_path["main.py"].origin == "snapshot"
    assert by_path["main.py"].attribution == "self"
    assert by_path["large.py"].completeness == "complete"
    assert "Z" * 400 in by_path["large.py"].payload

    # Unchanged second run is a noop
    second = provider.collect_source(snap_req, first.cursor)
    assert second.coverage.state == "complete"
    assert second.evidence == []

    # Incremental update reads only the changed file
    commit(repo, "class ActiveService:\n    def run(self, x):\n        return x + 2\n",
           "modify main only", "main.py")
    third = provider.collect_source(snap_req, second.cursor)
    assert third.coverage.state == "complete"
    assert [e.source_relative_path for e in third.evidence] == ["main.py"]


def test_local_git_captures_and_backfills_activity_window(tmp_path):
    import os

    from tracefolio.contracts.evidence import SourceCursor

    root = tmp_path / "dated_repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Synthetic Author")
    git(root, "config", "user.email", "synthetic@example.invalid")

    def dated_commit(content, iso_date, filename="main.py"):
        (root / filename).write_text(content, encoding="utf-8")
        git(root, "add", filename)
        env = {**os.environ, "GIT_AUTHOR_DATE": iso_date, "GIT_COMMITTER_DATE": iso_date}
        subprocess.run(["git", "-C", str(root), "commit", "-qm", "dated"],
                       env=env, capture_output=True, check=True)
        return git(root, "rev-parse", "HEAD")

    dated_commit("v = 1\n", "2025-11-05T10:00:00+07:00")
    head = dated_commit("v = 2\n", "2026-02-14T18:30:00+07:00")

    provider = LocalGitProvider()
    req = request(root)
    res = provider.collect_source(req, None)
    assert res.cursor.first_activity_at == "2025-11-05T03:00:00Z"
    assert res.cursor.last_activity_at == "2026-02-14T11:30:00Z"
    assert res.cursor.activity_source == "git_commit_dates"

    # Legacy cursor at same HEAD without timestamps backfills with zero new evidence
    legacy = SourceCursor(head=head)
    backfill = provider.collect_source(req, legacy)
    assert backfill.evidence == []
    assert backfill.cursor.first_activity_at == "2025-11-05T03:00:00Z"
    assert backfill.cursor.last_activity_at == "2026-02-14T11:30:00Z"
    assert backfill.cursor.activity_source == "git_commit_dates"


def test_local_directory_captures_mtime_and_portfolio_summarizes_activity_window(tmp_path):
    import os

    from tracefolio.collection import collect_projects
    from tracefolio.contracts.routes import ProjectRoute, RouteRegistry
    from tracefolio.portfolio import brief_portfolio, summarize_portfolio
    from tracefolio.private_config import ResolvedConfig
    from tracefolio.state import StateStore

    src = tmp_path / "notes"
    src.mkdir()
    f1 = src / "a.py"
    f2 = src / "b.py"
    f1.write_text("a = 1\n", encoding="utf-8")
    f2.write_text("b = 2\n", encoding="utf-8")
    os.utime(f1, (1762000000, 1762000000))  # 2025-11-01T12:26:40Z
    os.utime(f2, (1766000000, 1766000000))  # 2025-12-17T19:33:20Z

    state_root = tmp_path / "state"
    registry = RouteRegistry(
        state_dir_env="TRACEFOLIO_STATE_DIR",
        projects=[ProjectRoute(
            project_id="demo-dir",
            title="Demo Dir",
            context="Synthetic directory project",
            sources=[SourceRoute(
                source_id="files", kind="local_directory",
                root_env="TRACEFOLIO_TEST_ROOT", include_paths=["**/*.py"],
            )],
        )],
    )
    config = ResolvedConfig(
        registry=registry, state_root=state_root, config_paths=[],
        locators={("demo-dir", "files"): str(src)},
        policy=PrivacyPolicy((str(src),)),
    )
    report = collect_projects(config, ["demo-dir"])
    assert not report.partial

    store = StateStore.open(config)
    snap = summarize_portfolio(store, registry)
    entry = snap.entries[0]
    assert entry.activity_window is not None
    assert entry.activity_window.first_activity_at == "2025-11-01T12:26:40Z"
    assert entry.activity_window.last_activity_at == "2025-12-17T19:33:20Z"
    assert entry.activity_window.sources == ["filesystem_mtime"]

    brief = brief_portfolio(snap)
    assert brief["entries"][0]["activity_window"] == {
        "first_activity_at": "2025-11-01T12:26:40Z",
        "last_activity_at": "2025-12-17T19:33:20Z",
        "sources": ["filesystem_mtime"],
    }


def test_local_git_snapshot_permanent_skip_and_incremental_authorship_cache(tmp_path):
    import os

    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Synthetic Owner")
    git(root, "config", "user.email", "owner@example.invalid")
    (root / "main.py").write_text("v = 1\n", encoding="utf-8")
    (root / "blob.custombin").write_bytes(b"\x00\x01\x02BINARY")
    git(root, "add", ".")
    git(root, "commit", "-qm", "initial")
    head1 = git(root, "rev-parse", "HEAD")

    snap_req = SourceRequest(
        project_id="demo",
        source=SourceRoute(
            source_id="code", kind="local_git", collection_mode="snapshot",
            root_env="TRACEFOLIO_TEST_ROOT", include_paths=["**"],
        ),
        locator=str(root), limits=Limits(), policy=PrivacyPolicy((str(root),)),
        owner_emails=frozenset({"owner@example.invalid"}),
    )
    provider = LocalGitProvider()

    first = provider.collect_source(snap_req, None)
    assert first.cursor.head == head1
    assert first.cursor.pending == []
    assert first.cursor.skipped == {"blob.custombin": "content_budget_or_binary"}
    assert first.cursor.authorship_head == head1
    assert first.cursor.authorship_mode == "solo_owner"
    assert [e.source_relative_path for e in first.evidence] == ["main.py"]
    assert first.evidence[0].attribution == "self"

    # Unchanged run hits fast-path immediately.
    second = provider.collect_source(snap_req, first.cursor)
    assert second.fast_path is True
    assert second.evidence == []

    # Peer edits main.py: incremental log upgrades main.py to shared; binary remains skipped.
    (root / "main.py").write_text("v = 2\n", encoding="utf-8")
    git(root, "add", "main.py")
    env = {**os.environ, "GIT_AUTHOR_EMAIL": "peer@example.invalid", "GIT_COMMITTER_EMAIL": "peer@example.invalid"}
    subprocess.run(["git", "-C", str(root), "commit", "-qm", "peer edit"], env=env, capture_output=True, check=True)
    head2 = git(root, "rev-parse", "HEAD")

    third = provider.collect_source(snap_req, second.cursor)
    assert third.cursor.head == head2
    assert third.cursor.pending == []
    assert third.cursor.skipped == {"blob.custombin": "content_budget_or_binary"}
    assert third.cursor.authorship_mode == "mixed"
    assert [e.source_relative_path for e in third.evidence] == ["main.py"]
    assert third.evidence[0].attribution == "shared"


def test_local_directory_mtime_fast_path_skips_unchanged_and_permanent_skips(tmp_path, monkeypatch):
    import os
    import time

    src = tmp_path / "dir"
    src.mkdir()
    a = src / "a.py"
    b = src / "b.py"
    bad = src / "data.custombin"
    a.write_text("a = 1\n", encoding="utf-8")
    b.write_text("b = 1\n", encoding="utf-8")
    bad.write_bytes(b"\x00\x01\x02BINARY")
    old_ts = time.time() - 60
    for p in (a, b, bad):
        os.utime(p, (old_ts, old_ts))

    req = SourceRequest(
        project_id="demo",
        source=SourceRoute(
            source_id="files", kind="local_directory", collection_mode="snapshot",
            root_env="TRACEFOLIO_TEST_ROOT", include_paths=["**"],
        ),
        locator=str(src), limits=Limits(), policy=PrivacyPolicy((str(src),)),
    )
    provider = LocalDirectoryProvider()

    first = provider.collect_source(req, None)
    assert first.cursor.pending == []
    assert first.cursor.target is None
    assert first.cursor.skipped == {"data.custombin": "content_budget_or_binary"}
    assert {e.source_relative_path for e in first.evidence} == {"a.py", "b.py"}

    # Second run with unchanged mtimes (>2s older than observed_at) makes ZERO _read calls.
    read_paths = []
    original_read = provider._read

    def tracked_read(r, path, remaining=None):
        read_paths.append(path)
        return original_read(r, path, remaining=remaining)

    monkeypatch.setattr(provider, "_read", tracked_read)
    second = provider.collect_source(req, first.cursor)
    assert second.fast_path is True
    assert second.evidence == []
    assert read_paths == []

    # Modifying only a.py reads ONLY a.py (not b.py or skipped data.custombin).
    a.write_text("a = 2\n", encoding="utf-8")
    new_ts = time.time() - 10
    os.utime(a, (new_ts, new_ts))
    read_paths.clear()
    third = provider.collect_source(req, second.cursor)
    assert [e.source_relative_path for e in third.evidence] == ["a.py"]
    assert set(read_paths) == {"a.py"}

