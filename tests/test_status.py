import json

from test_portfolio_summary import publish_demo

from tracefolio.collection import collect_projects
from tracefolio.contracts.routes import WorkUnit
from tracefolio.portfolio import brief_portfolio, export_portfolio, summarize_portfolio
from tracefolio.status import inspect_project


def test_saved_summary_is_reused_without_verified_authorship(knowledge_workspace):
    cfg, _, path = knowledge_workspace
    store = publish_demo(cfg, path.parent)
    result = inspect_project(store, cfg.registry.projects[0])
    assert result['analysis_action'] == 'reuse'
    assert result['pending_evidence_count'] == 0
    assert result['reasons'] == []


def test_pending_and_route_drift_have_explicit_priority(knowledge_workspace):
    cfg, source, path = knowledge_workspace
    store = publish_demo(cfg, path.parent)
    source.joinpath('one.py').write_text('checkpoint = 2\n')
    collect_projects(cfg, ['demo'])
    result = inspect_project(store, cfg.registry.projects[0])
    assert result['analysis_action'] == 'analyze'
    assert 'pending_evidence' in result['reasons']
    cfg.registry.projects[0].context = 'Changed interpretation scope.'
    result = inspect_project(store, cfg.registry.projects[0])
    assert result['analysis_action'] == 'blocked'
    assert result['reasons'][0] == 'collection_required'
    assert 'pending_evidence' in result['reasons']


def test_gap_with_no_backlog_does_not_schedule_reanalysis(knowledge_workspace):
    cfg, _, path = knowledge_workspace
    store = publish_demo(cfg, path.parent)
    ledger = store.read_state('demo')
    ledger.sources['code'].coverage.state = 'partial'
    ledger.sources['code'].coverage.sources[0].collection_state = 'partial'
    ledger.sources['code'].coverage.sources[0].limitations = ['github_rate_limited']
    with store.lock('demo'):
        store.save_state('demo', ledger)
    result = inspect_project(store, cfg.registry.projects[0])
    assert result['analysis_action'] == 'blocked'
    assert result['pending_evidence_count'] == 0
    assert result['reasons'] == ['source_incomplete']
    assert result['generation_id'] is not None


def test_missing_disabled_and_missing_work(knowledge_workspace):
    cfg, _, path = knowledge_workspace
    from tracefolio.state import StateStore
    store = StateStore.open(cfg)
    route = cfg.registry.projects[0]
    assert inspect_project(store, route)['analysis_action'] == 'missing'
    assert inspect_project(store, route.model_copy(update={'enabled': False}))[
        'analysis_action'] == 'disabled'
    store = publish_demo(cfg, path.parent)
    route.sources[0].work_units = [WorkUnit(work_id='missing-work', context='Missing',
                                          include_paths=['missing.py'])]
    result = inspect_project(store, route)
    assert result['missing_work_ids'] == ['missing-work']
    assert 'configured_work_missing' in result['reasons']


def test_read_operations_do_not_collect_or_write(knowledge_workspace):
    cfg, _, path = knowledge_workspace
    store = publish_demo(cfg, path.parent)
    before = {p.relative_to(store.root): p.read_bytes()
              for p in store.root.rglob('*') if p.is_file()}
    status = inspect_project(store, cfg.registry.projects[0])
    assert status['project_id'] == 'demo'
    brief = brief_portfolio(summarize_portfolio(store, cfg.registry))
    assert brief['entries'][0]['project_id'] == 'demo'
    after = {p.relative_to(store.root): p.read_bytes()
             for p in store.root.rglob('*') if p.is_file()}
    assert before == after


def test_brief_omits_provenance_but_export_stays_full(knowledge_workspace):
    cfg, _, path = knowledge_workspace
    store = publish_demo(cfg, path.parent)
    target = store.root / 'exports' / 'full.json'
    snapshot = summarize_portfolio(store, cfg.registry)
    export_portfolio(store, snapshot, target)
    brief = brief_portfolio(snapshot)
    text = json.dumps(brief)
    for forbidden in ['evidence_refs', 'evidence_ids', 'packet_ids', 'collection_ids', 'payload']:
        assert forbidden not in text
    full = json.loads(target.read_text())
    assert full['entries'][0]['works'][0]['claims'][0]['evidence_refs']
    assert brief['entries'][0]['works'][0]['actions']


def test_brief_portfolio_exposes_compact_skills_without_evidence_refs():
    from tracefolio.contracts.knowledge import Skill, WorkRecord
    from tracefolio.contracts.portfolio import PortfolioEntry, PortfolioSnapshot
    from tracefolio.portfolio import brief_portfolio

    snap = PortfolioSnapshot(
        configured_project_count=1,
        entries=[PortfolioEntry(
            project_id='demo',
            status='ready',
            works=[
                WorkRecord(
                    project_id='demo', work_id='api', title='API', record_revision=1,
                    skills=[
                        Skill(name='Go', evidence_refs=['ev-1']),
                        Skill(name='gRPC', evidence_refs=['ev-2']),
                    ],
                ),
                WorkRecord(
                    project_id='demo', work_id='infra', title='Infra', record_revision=1,
                    skills=[
                        Skill(name='Docker', evidence_refs=['ev-3']),
                        Skill(name='gRPC', evidence_refs=['ev-4']),
                    ],
                ),
            ],
        )],
    )
    brief = brief_portfolio(snap)
    entry = brief['entries'][0]
    assert entry['skills'] == ['Docker', 'Go', 'gRPC']
    assert entry['works'][0]['skills'] == ['Go', 'gRPC']
    assert entry['works'][1]['skills'] == ['Docker', 'gRPC']
    assert 'evidence_refs' not in json.dumps(brief)


def test_status_exposes_cursors_and_permanent_skips_do_not_block_invalidation_clear(knowledge_workspace):
    import os
    import time

    from test_proposals import proposal_for, write_proposal

    from tracefolio.investigation import create_packet
    from tracefolio.proposals import apply_proposal
    from tracefolio.state import StateStore

    cfg, source, path = knowledge_workspace
    cfg.registry.projects[0].sources[0].include_paths = ['**']
    old_ts = time.time() - 60
    os.utime(source / 'one.py', (old_ts, old_ts))
    bad = source / 'blob.custombin'
    bad.write_bytes(b'\x00\x01\x02BINARY')
    os.utime(bad, (old_ts, old_ts))

    first_report = collect_projects(cfg, ['demo']).projects[0]
    assert first_report['settled'] is True
    assert first_report['skipped_count'] == 1
    assert first_report['needs_analysis'] is True

    store = StateStore.open(cfg)
    pkt = store.read_packet(create_packet(store, 'demo').packet_id)
    prop_path = path.parent / 'proposal.json'
    write_proposal(prop_path, proposal_for(pkt))
    apply_proposal(store, prop_path)

    status = inspect_project(store, cfg.registry.projects[0])
    assert status['analysis_action'] == 'reuse'
    assert len(status['sources']) == 1
    src_info = status['sources'][0]
    assert src_info['source_id'] == 'code'
    assert src_info['head'] is not None
    assert src_info['pending_count'] == 0
    assert src_info['skipped_count'] == 1
    assert src_info['settled'] is True

    # Unchanged re-collect reports fast_path_hit=True and needs_analysis=False
    noop_report = collect_projects(cfg, ['demo']).projects[0]
    assert noop_report['fast_path_hit'] is True
    assert noop_report['changed'] is False
    assert noop_report['needs_analysis'] is False

    # Updating one.py invalidates work-a; applying updated proposal clears invalidated_work_ids
    (source / 'one.py').write_text('checkpoint = 2\n', encoding='utf-8')
    os.utime(source / 'one.py', (time.time() - 10, time.time() - 10))
    upd_report = collect_projects(cfg, ['demo']).projects[0]
    assert upd_report['changed'] is True
    assert upd_report['needs_analysis'] is True
    assert upd_report['invalidated_work_ids'] == ['work-a']

    pkt2 = store.read_packet(create_packet(store, 'demo').packet_id)
    write_proposal(prop_path, proposal_for(pkt2))
    apply_proposal(store, prop_path)
    assert store.read_state('demo').invalidated_work_ids == []
    assert inspect_project(store, cfg.registry.projects[0])['analysis_action'] == 'reuse'
