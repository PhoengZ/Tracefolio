import copy
import json

import pytest

from tracefolio.collection import collect_projects, scan_snapshot
from tracefolio.contracts.knowledge import Claim, ProjectRecord, Provenance, WorkRecord
from tracefolio.errors import TracefolioError
from tracefolio.investigation import create_packet, extend_packet
from tracefolio.private_config import load_config
from tracefolio.sources.base import ContextRequest
from tracefolio.state import StateStore


@pytest.fixture
def workspace(tmp_path, monkeypatch, route_payload):
    source = tmp_path / "source"
    source.mkdir()
    (source / "one.py").write_text("checkpoint = 1\n")
    private = tmp_path / "private"
    private.mkdir()
    path = private / "routes.json"
    path.write_text(json.dumps(route_payload), encoding="utf-8")
    monkeypatch.setenv("TRACEFOLIO_DEMO_ROOT", str(source))
    monkeypatch.setenv("TRACEFOLIO_STATE_DIR", str(tmp_path / "state"))
    return load_config(path), source, path


def test_snapshot_scan_and_scope_changes_do_not_read_excluded_content(workspace, monkeypatch):
    from tracefolio.sources.local_directory import LocalDirectoryProvider

    cfg, root, _ = workspace
    for folder in ("lib", "src/lib", "src/cache", "library", ".gemini", ".venv"):
        (root / folder).mkdir(parents=True)
        (root / folder / "module.py").write_text("value = 1")
    read = []
    original = LocalDirectoryProvider._read

    def observe(self, req, path, **kwargs):
        read.append(path)
        return original(self, req, path, **kwargs)

    monkeypatch.setattr(LocalDirectoryProvider, "_read", observe)
    scan = scan_snapshot(cfg, ["demo"])
    assert scan["paths"]["code"] == [
        "lib/module.py", "library/module.py", "one.py", "src/cache/module.py", "src/lib/module.py"
    ]
    assert not read
    result = collect_projects(cfg, ["demo"], exclude_dirs={"code": ["lib/", "src/cache"]})
    assert not result.partial
    assert set(read) == {"one.py", "src/lib/module.py", "library/module.py"}
    store = StateStore.open(cfg)
    initial = store.read_state("demo")
    (root / "lib" / "module.py").write_text("value = 2")
    read.clear()
    collect_projects(cfg, ["demo"])
    assert "lib/module.py" not in read
    assert store.read_state("demo").collection_revision == initial.collection_revision
    collect_projects(cfg, ["demo"], include_dirs={"code": ["src"]},
                     exclude_dirs={"code": ["src/cache"]})
    narrowed = store.read_state("demo")
    assert set(narrowed.sources["code"].cursor.inventory) == {"src/lib/module.py"}
    assert narrowed.evidence_ids == initial.evidence_ids
    assert all(store.read_evidence(ref).source_relative_path == "src/lib/module.py"
               for ref in narrowed.pending_analysis)
    collect_projects(cfg, ["demo"], exclude_dirs={"code": []})
    assert len(store.read_state("demo").sources["code"].cursor.inventory) == 5


@pytest.mark.parametrize("value", ["../other", "/root", "src/../other", "src/**", ".", ""])
def test_unsafe_snapshot_scope_rejected_before_collection(workspace, value):
    cfg, _, _ = workspace
    with pytest.raises(TracefolioError):
        collect_projects(cfg, ["demo"], exclude_dirs={"code": [value]})


def test_snapshot_collects_full_selected_text_despite_small_batch_limits(workspace):
    cfg, root, _ = workspace
    (root / "large.py").write_text("x = 1\n" * 30000 + "last_line = True\n")
    cfg.registry.limits.max_files_per_source = 1
    cfg.registry.limits.max_total_source_bytes = 25
    result = collect_projects(cfg, ["demo"], mode="snapshot")
    assert not result.partial
    store = StateStore.open(cfg)
    ledger = store.read_state("demo")
    assert len(ledger.sources["code"].cursor.inventory) == 2
    assert any("last_line = True" in store.read_evidence(eid).payload
               for eid in ledger.evidence_ids)


def test_unchanged_collection_is_noop(workspace):
    cfg, _, _ = workspace
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    first = store.read_state("demo")
    collect_projects(cfg, ["demo"])
    after = store.read_state("demo")
    assert after.collection_revision == first.collection_revision
    assert after.pending_analysis == first.pending_analysis
    assert len(after.evidence_ids) == 1


def test_collection_report_separates_existing_backlog(workspace):
    cfg, _, _ = workspace
    first = collect_projects(cfg, ['demo']).projects[0]
    assert first['pending_before'] == 0
    assert first['pending_after'] == 1
    second = collect_projects(cfg, ['demo']).projects[0]
    assert second['new_evidence'] == second['revisited_evidence'] == 0
    assert second['pending_before'] == second['pending_after'] == 1


def test_target_work_does_not_consume_unrelated_pending(workspace):
    from test_proposals import proposal_for, write_proposal

    from tracefolio.proposals import apply_proposal
    cfg, source, path = workspace
    collect_projects(cfg, ['demo'])
    store = StateStore.open(cfg)
    seed_generation(store)
    source.joinpath('one.py').write_text('checkpoint = 2\n')
    source.joinpath('unrelated.py').write_text('unrelated = 3\n')
    collect_projects(cfg, ['demo'])
    packet = store.read_packet(create_packet(store, 'demo', work_id='work-a').packet_id)
    assert {e.source_relative_path for e in packet.evidence} == {'one.py'}
    proposal_path = path.parent / 'proposal.json'
    write_proposal(proposal_path, proposal_for(packet))
    apply_proposal(store, proposal_path)
    pending = store.read_state('demo').pending_analysis
    assert [store.read_evidence(e).source_relative_path for e in pending] == ['unrelated.py']
    review = store.read_packet(create_packet(store, 'demo', work_id='work-a').packet_id)
    assert not review.pending_evidence_ids
    assert {e.source_relative_path for e in review.evidence} == {'one.py'}


@pytest.fixture
def git_workspace(workspace):
    from test_local_sources import git

    cfg, root, _ = workspace
    cfg.registry.projects[0].sources[0].kind = "local_git"
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Synthetic Author")
    git(root, "config", "user.email", "synthetic@example.invalid")
    git(root, "add", "one.py")
    git(root, "commit", "-qm", "initial")
    return cfg, root, StateStore.open(cfg)


def test_check_updates_separates_history_from_pending_without_advancing(git_workspace):
    from test_local_sources import git

    from tracefolio.status import inspect_project

    cfg, root, store = git_workspace
    route = cfg.registry.projects[0]
    assert inspect_project(store, route, check_updates=True)["sources"][0]["update"]["status"] == "initial"
    collect_projects(cfg, ["demo"], mode="commits")
    saved = store.read_state("demo")
    assert saved.pending_analysis
    assert "update" not in inspect_project(store, route)["sources"][0]
    idle = inspect_project(store, route, check_updates=True)
    assert idle["has_updates"] is False and idle["pending_evidence_count"] > 0
    (root / "one.py").write_text("checkpoint = 2\n")
    git(root, "add", "one.py")
    git(root, "commit", "-qm", "changed checkpoint")
    git(root, "rm", "-q", "one.py")
    git(root, "commit", "-qm", "remove obsolete checkpoint")
    for _ in range(2):
        report = inspect_project(store, route, check_updates=True)
        assert report["has_updates"] is True
        update = report["sources"][0]["update"]
        assert update["paths"] == ["one.py"]
        assert update["commit_count"] == 2
        assert store.read_state("demo") == saved


def test_directory_update_check_is_metadata_only_and_preserves_reviews(workspace, monkeypatch):
    from tracefolio.sources.local_directory import LocalDirectoryProvider
    from tracefolio.status import inspect_project

    cfg, root, _ = workspace
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    seed_generation(store, reviewed=True)
    before = store.read_state("demo")
    (root / "new.py").write_text("new = True")

    def forbidden(*args, **kwargs):
        pytest.fail("read-only check opened a source file or wrote state")

    monkeypatch.setattr(LocalDirectoryProvider, "_read", forbidden)
    monkeypatch.setattr(store, "save_state", forbidden)
    project = cfg.registry.projects[0]
    report = inspect_project(store, project, check_updates=True)
    assert report["sources"][0]["update"]["paths"] == ["new.py"]
    assert report["invalidated_work_ids"] == []
    assert store.read_state("demo") == before
    (root / "new.py").unlink()
    assert inspect_project(store, project, check_updates=True)["has_updates"] is False


def test_check_unknown_is_never_current(workspace):
    from tracefolio.status import inspect_project

    class Unavailable:
        def check_updates(self, req, cursor):
            raise TracefolioError("source_missing", exit_code=3)

    cfg, _, _ = workspace
    report = inspect_project(StateStore.open(cfg, read_only=True), cfg.registry.projects[0],
                             check_updates=True, providers={"local_directory": Unavailable()})
    assert report["has_updates"] is None
    assert report["sources"][0]["update"] == {"status": "unknown", "error": "source_missing"}


@pytest.mark.parametrize(("initial", "alternate"), [("snapshot", "commits"), ("commits", "snapshot")])
def test_switch_modes_at_same_head_keeps_review_and_pending(git_workspace, initial, alternate):
    from tracefolio.state import effective_works

    cfg, _, store = git_workspace
    collect_projects(cfg, ["demo"], mode=initial)
    seed_generation(store, reviewed=True)
    state = store.read_state("demo")
    head = state.sources["code"].cursor.head
    for mode in (alternate, None, initial):
        report = collect_projects(cfg, ["demo"], mode=mode).projects[0]
        assert report["sources"][0]["head"] == head
        assert report["new_evidence"] == report["revisited_evidence"] == 0
        assert not report["invalidated_work_ids"]
        assert not report["needs_analysis"]
        state = store.read_state("demo")
        assert effective_works(store.current("demo"), state)[0].review_status == "user_reviewed"


@pytest.mark.parametrize(("initial", "alternate"), [("snapshot", "commits"), ("commits", "snapshot")])
def test_switch_mode_only_processes_delta_since_completed_head(git_workspace, initial, alternate):
    from test_local_sources import git

    cfg, root, store = git_workspace
    (root / "gone.py").write_text("old = 1")
    git(root, "add", "gone.py")
    git(root, "commit", "-qm", "add old file")
    first = collect_projects(cfg, ["demo"], mode=initial)
    assert not first.partial
    pending = store.read_state("demo").pending_analysis
    (root / "gone.py").unlink()
    (root / "new.py").write_text("new = 2")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "replace file")
    target = git(root, "rev-parse", "HEAD")
    report = collect_projects(cfg, ["demo"], mode=alternate).projects[0]
    assert report["status"] == "complete"
    state = store.read_state("demo")
    assert state.sources["code"].cursor.head == target
    assert set(pending) <= set(state.pending_analysis)
    delta = [store.read_evidence(eid) for eid in state.pending_analysis if eid not in pending]
    assert {r.source_relative_path for r in delta} == {"new.py", "gone.py"}
    assert report["new_evidence"] == 2
    assert collect_projects(cfg, ["demo"], mode=initial).projects[0]["new_evidence"] == 0


def test_changing_only_git_default_mode_preserves_checkpoint(git_workspace):
    cfg, _, store = git_workspace
    collect_projects(cfg, ["demo"], mode="commits")
    seed_generation(store, reviewed=True)
    route = cfg.registry.projects[0].sources[0]
    route.collection_mode = "snapshot"
    result = collect_projects(cfg, ["demo"]).projects[0]
    assert result["sources"][0]["collection_mode"] == "snapshot"
    assert not result["invalidated_work_ids"]
    assert not result["needs_analysis"]


def test_switch_during_incomplete_collection_uses_only_completed_head(git_workspace):
    from test_local_sources import git

    cfg, root, store = git_workspace
    collect_projects(cfg, ["demo"], mode="snapshot")
    base = store.read_state("demo").sources["code"].cursor.head
    cfg.registry.limits.max_commits_per_run = 1
    (root / "one.py").write_text("checkpoint = 2\n")
    git(root, "add", "one.py")
    git(root, "commit", "-qm", "oversized change")
    (root / "one.py").write_text("checkpoint = 3\n")
    git(root, "add", "one.py")
    git(root, "commit", "-qm", "second change")
    target = git(root, "rev-parse", "HEAD")
    assert collect_projects(cfg, ["demo"], mode="commits").partial
    partial = store.read_state("demo").sources["code"].cursor
    assert partial.head == base and partial.pending == [target]
    report = collect_projects(cfg, ["demo"], mode="snapshot").projects[0]
    assert report["sources"][0]["head"] == target
    assert report["new_evidence"] == 1
    assert not collect_projects(cfg, ["demo"], mode="commits").partial


def test_switch_preserves_scope_and_avoids_replaying_oversized_history(git_workspace):
    cfg, root, store = git_workspace
    (root / "external").mkdir()
    (root / "external" / "generated.py").write_text("downloaded = 1")
    collect_projects(cfg, ["demo"], mode="snapshot", exclude_dirs={"code": ["external"]})
    cfg.registry.limits.max_diff_bytes_per_commit = 1
    for mode in ("commits", "snapshot"):
        report = collect_projects(cfg, ["demo"], mode=mode).projects[0]
        assert report["status"] == "complete"
        assert report["sources"][0]["pending_count"] == 0
        assert store.read_state("demo").sources["code"].cursor.snapshot_scope.exclude_dirs == [
            "external"]


def test_snapshot_override_continues_in_persisted_mode(workspace):
    cfg, _, _ = workspace
    seen = []
    from tracefolio.sources.local_directory import LocalDirectoryProvider
    class Provider:
        def collect_source(self, req, previous):
            seen.append(req.source.collection_mode)
            return LocalDirectoryProvider().collect_source(req, previous)
    collect_projects(cfg, ['demo'], mode='snapshot', providers={'local_directory': Provider()})
    collect_projects(cfg, ['demo'], providers={'local_directory': Provider()})
    assert seen == ['snapshot', 'snapshot']


def test_shared_new_file_requires_each_affected_work_review(workspace):
    from test_proposals import proposal_for, write_proposal

    from tracefolio.contracts.routes import WorkUnit
    from tracefolio.proposals import apply_proposal
    cfg, source, config_path = workspace
    source.joinpath('two.py').write_text('other = 1\n')
    cfg.registry.projects[0].sources[0].work_units = [
        WorkUnit(work_id='work-a', context='A', include_paths=['one.py', 'shared.py']),
        WorkUnit(work_id='work-b', context='B', include_paths=['two.py', 'shared.py'])]
    collect_projects(cfg, ['demo'])
    store = StateStore.open(cfg)
    state = store.read_state('demo')
    by_path = {store.read_evidence(e).source_relative_path: e for e in state.evidence_ids}
    works = [WorkRecord(project_id='demo', work_id=wid, record_revision=1, title=wid,
                        analysis_status='ready', provenance=Provenance(
                            source_ids=['code'], evidence_refs=[by_path[path]]))
             for wid, path in [('work-a', 'one.py'), ('work-b', 'two.py')]]
    state.pending_analysis = []
    project = ProjectRecord(project_id='demo', record_revision=1, title='Demo', summary='Two works',
                            work_ids=['work-a', 'work-b'], evidence_ids=state.evidence_ids,
                            coverage=state.coverage())
    store.publish('demo', None, project, works, state)
    source.joinpath('shared.py').write_text('shared = True\n')
    collect_projects(cfg, ['demo'])
    assert store.read_state('demo').invalidated_work_ids == ['work-a', 'work-b']
    packet = store.read_packet(create_packet(store, 'demo', work_id='work-a').packet_id)
    path = config_path.parent / 'proposal.json'
    write_proposal(path, proposal_for(packet))
    apply_proposal(store, path)
    assert store.read_state('demo').invalidated_work_ids == ['work-b']
    packet = store.read_packet(create_packet(store, 'demo', work_id='work-b').packet_id)
    assert 'shared.py' in {e.source_relative_path for e in packet.evidence}


def test_add_route_without_code_change_and_source_isolation(workspace, monkeypatch):
    cfg, _source, path = workspace
    collect_projects(cfg, ["demo"])
    payload = json.loads(path.read_text())
    other = copy.deepcopy(payload["projects"][0])
    other["project_id"] = "second"
    payload["projects"].append(other)
    path.write_text(json.dumps(payload))
    new = load_config(path)
    collect_projects(new, ["second"])
    store = StateStore.open(new)
    assert store.read_state("demo").evidence_ids != store.read_state("second").evidence_ids
    assert len(store.read_state("demo").evidence_ids) == 1


def test_changed_source_binding_requires_reconciliation(workspace, tmp_path, monkeypatch):
    cfg, _, path = workspace
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    before = store.read_state("demo")
    newroot = tmp_path / "another"
    newroot.mkdir()
    (newroot / "one.py").write_text("other = 2\n")
    monkeypatch.setenv("TRACEFOLIO_DEMO_ROOT", str(newroot))
    collect_projects(load_config(path), ["demo"])
    after = store.read_state("demo")
    assert after.sources["code"].fingerprint != before.sources["code"].fingerprint
    assert len(after.evidence_ids) == 2


def test_one_source_failure_keeps_other_projects(workspace):
    cfg, source, path = workspace
    payload = json.loads(path.read_text())
    other = copy.deepcopy(payload["projects"][0])
    other["project_id"] = "second"
    payload["projects"].append(other)
    path.write_text(json.dumps(payload))
    cfg = load_config(path)
    collect_projects(cfg, ["demo", "second"])
    (source / "one.py").write_text("other = 2\n")

    from tracefolio.sources.local_directory import LocalDirectoryProvider
    original = LocalDirectoryProvider()

    class Selective:
        def collect_source(self, req, previous):
            if req.project_id == "demo":
                raise TracefolioError("synthetic_source_failure", exit_code=3)
            return original.collect_source(req, previous)

    report = collect_projects(cfg, ["demo", "second"],
                              providers={"local_directory": Selective()})
    store = StateStore.open(cfg)
    assert store.read_state("demo").sources["code"].errors == ["synthetic_source_failure"]
    assert len(store.read_state("second").evidence_ids) == 2
    assert report.partial


def test_packet_budget_tracks_unanalyzed_backlog(workspace):
    cfg, source, _ = workspace
    (source / "one.py").write_text("x = " + repr("A" * 650))
    (source / "two.py").write_text("x = " + repr("B" * 650))
    cfg.registry.limits.max_packet_bytes = 2400
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    result = create_packet(store, "demo")
    assert result.status == "created"
    packet = store.read_packet(result.packet_id)
    assert len(packet.pending_evidence_ids) == 1
    assert len(store.read_state("demo").pending_analysis) == 2
    assert len(packet.model_dump_json().encode()) <= 2400


def test_shared_work_across_sources_has_one_identity(workspace):
    cfg, _, path = workspace
    payload = json.loads(path.read_text())
    source = payload["projects"][0]["sources"][0]
    source["work_units"] = [{"work_id": "shared", "context": "Investigate work.",
                             "include_paths": ["**/*.py"]}]
    other = copy.deepcopy(source)
    other["source_id"] = "second"
    payload["projects"][0]["sources"].append(other)
    path.write_text(json.dumps(payload))
    cfg = load_config(path)
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    packet = store.read_packet(create_packet(store, "demo").packet_id)
    assert packet.configured_work_ids == ["shared"]


def seed_generation(store, project_id="demo", *, reviewed=False):
    state = store.read_state(project_id)
    ev = state.evidence_ids[0]
    work = WorkRecord(
        project_id=project_id, work_id="work-a", record_revision=1, title="Checkpoint work",
        claims=[Claim(claim_id="checkpoint", statement="Adds a checkpoint.",
                      status="observed", evidence_refs=[ev])],
        provenance=Provenance(source_ids=["code"], evidence_refs=[ev]),
        analysis_status="ready",
    )
    if reviewed:
        work.review_status = "user_reviewed"
    project = ProjectRecord(project_id=project_id, record_revision=1, title="Demo",
                            summary="Checkpoint work.", source_ids=["code"],
                            work_ids=["work-a"], evidence_ids=[ev],
                            coverage=state.coverage())
    state.pending_analysis = []
    store.publish(project_id, None, project, [work], state)


def test_invalidation_overlay_does_not_rewrite_history(workspace):
    cfg, source, _ = workspace
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    seed_generation(store)
    old = store.current("demo")
    (source / "one.py").write_text("checkpoint = 2\n")
    collect_projects(cfg, ["demo"])
    result = create_packet(store, "demo")
    packet = store.read_packet(result.packet_id)
    assert packet.prior_works[0].claims[0].status == "needs_review"
    assert store.current("demo").generation_id == old.generation_id
    assert store.current("demo").works[0].claims[0].status == "observed"


def test_required_prior_work_context_cannot_be_silently_dropped(workspace):
    cfg, source, _ = workspace
    (source / "one.py").write_text("x = " + repr("A" * 3000))
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    seed_generation(store)
    (source / "one.py").write_text("x = 2")
    collect_projects(cfg, ["demo"])
    cfg.registry.limits.max_packet_bytes = 1500
    result = create_packet(store, "demo")
    assert result.status == "blocked_budget" and result.packet_id is None


def test_context_request_is_bound_to_revision_and_scope(workspace):
    cfg, _, _ = workspace
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    packet = store.read_packet(create_packet(store, "demo").packet_id)
    req = store.source_request("demo", "code")
    with pytest.raises(TracefolioError, match="context_revision"):
        extend_packet(store, ContextRequest(req, "unseen-revision", "one.py", packet.packet_id))
    with pytest.raises(TracefolioError, match="context_out_of_scope"):
        extend_packet(store, ContextRequest(req, packet.evidence[0].revision,
                                           ".env", packet.packet_id))


def test_lock_conflict_and_interrupted_state_pointer_preserve_previous(workspace, monkeypatch):
    cfg, _, _ = workspace
    store = StateStore.open(cfg)
    with store.lock("demo"), pytest.raises(TracefolioError, match="project_locked"), store.lock("demo"):
        pass
    state = store.read_state("demo")
    state.collection_revision = 1
    with store.lock("demo"):
        store.save_state("demo", state)
    original = store._atomic_json

    def fail_pointer(path, data):
        if path.name == "CURRENT":
            raise TracefolioError("synthetic_crash", exit_code=4)
        return original(path, data)

    monkeypatch.setattr(store, "_atomic_json", fail_pointer)
    state.collection_revision = 2
    with pytest.raises(TracefolioError, match="synthetic_crash"), store.lock("demo"):
        store.save_state("demo", state)
    assert store.read_state("demo").collection_revision == 1


def test_collect_and_packet_emit_only_safe_json(workspace):
    cfg, _, config_path = workspace
    report = collect_projects(cfg, ["demo"]).as_dict()
    assert report["projects"][0]["status"] == "complete"
    store = StateStore.open(cfg)
    result = create_packet(store, "demo").as_dict()
    output = json.dumps(result)
    assert result["packet_id"].startswith("packet-")
    assert str(config_path.parent.parent) not in output


def test_changed_explicit_redaction_policy_requires_new_state(workspace, monkeypatch):
    cfg, _, path = workspace
    StateStore.open(cfg)
    payload = json.loads(path.read_text())
    payload["privacy"] = {"redact_values_env": "TRACEFOLIO_EXTRA_REDACTIONS"}
    path.write_text(json.dumps(payload))
    monkeypatch.setenv("TRACEFOLIO_EXTRA_REDACTIONS", '["https://private.invalid/"]')
    changed = load_config(path)
    with pytest.raises(TracefolioError, match="privacy_policy_changed"):
        StateStore.open(changed)


def test_revisited_snapshot_content_returns_to_analysis_backlog(workspace):
    cfg, source, _ = workspace
    store = StateStore.open(cfg)
    collect_projects(cfg, ["demo"])
    initial = store.read_state("demo")
    original_id = initial.evidence_ids[0]
    initial.pending_analysis = []
    with store.lock("demo"):
        store.save_state("demo", initial)
    (source / "one.py").write_text("checkpoint = 2\n")
    collect_projects(cfg, ["demo"])
    middle = store.read_state("demo")
    middle.pending_analysis = []
    with store.lock("demo"):
        store.save_state("demo", middle)
    (source / "one.py").write_text("checkpoint = 1\n")
    collect_projects(cfg, ["demo"])
    assert store.read_state("demo").pending_analysis == [original_id]


def test_incremental_work_update_omits_prior_raw_evidence_and_provides_aliases(workspace):
    cfg, source, _ = workspace
    (source / "one.py").write_text("x = " + repr("A" * 3000))
    collect_projects(cfg, ["demo"])
    store = StateStore.open(cfg)
    prior_ev = store.read_state("demo").evidence_ids[0]
    seed_generation(store)
    (source / "one.py").write_text("x = 2\n")
    collect_projects(cfg, ["demo"])
    cfg.registry.limits.max_packet_bytes = 2500
    result = create_packet(store, "demo")
    assert result.status == "created"
    packet = store.read_packet(result.packet_id)
    assert len(packet.evidence) == 1
    assert packet.evidence[0].evidence_id != prior_ev
    assert len(packet.prior_works) == 1
    assert packet.evidence_aliases["e1"] == packet.evidence[0].evidence_id
    assert packet.evidence_aliases["p1"] == prior_ev


def test_packet_embeds_semantic_map_and_supports_snapshot_mode_override(workspace):
    from tracefolio.contracts.routes import WorkUnit
    from tracefolio.semantic import extract_semantic_symbols
    cfg, source, _ = workspace
    cfg.registry.projects[0].sources[0].work_units = [
        WorkUnit(work_id="checkpoint-handling", context="Checkpoints", include_paths=["*.py"])
    ]
    (source / "one.py").write_text(
        "class Engine:\n    def execute(self, payload):\n        return payload\n\n"
        "async def serve_http(port):\n    return port\n"
    )
    collect_projects(cfg, ["demo"], mode="snapshot")
    store = StateStore.open(cfg)
    result = create_packet(store, "demo")
    assert result.status == "created"
    packet = store.read_packet(result.packet_id)
    assert len(packet.semantic_map) == 1
    entry = packet.semantic_map[0]
    assert entry.path == "one.py"
    assert entry.kind == "python"
    assert entry.work_ids == ["checkpoint-handling"]
    assert "class Engine (execute)" in entry.symbols
    assert "async def serve_http(port)" in entry.symbols

    go_kind, go_syms = extract_semantic_symbols(
        "service/handler.go",
        "package handler\ntype OrderStore interface {\n}\nfunc (h *Handler) CreateOrder(ctx Context) {}\n",
    )
    assert go_kind == "go"
    assert "package handler" in go_syms
    assert "type OrderStore interface" in go_syms
    assert "func CreateOrder" in go_syms

