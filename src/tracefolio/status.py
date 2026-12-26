"""Read-only scheduling decisions, independent of portfolio completeness labels."""

from .collection import provider_for, source_fingerprint, valid_project_fingerprints
from .contracts.evidence import SourceCursor
from .errors import TracefolioError
from .state import source_is_settled


def _source_update(store, route, source, state, providers):
    cursor = state.cursor if state else SourceCursor()
    if state and state.fingerprint != source_fingerprint(store.config, route, source):
        return {"status": "configuration_changed"}
    try:
        req = store.source_request(route.project_id, source.source_id)
        req.snapshot_scope = cursor.snapshot_scope
        req.source = source.model_copy(update={
            "collection_mode": cursor.collection_mode or source.collection_mode})
        provider = (providers or {}).get(source.kind) or provider_for(source.kind)
        update = provider.check_updates(req, cursor)
        if state and not source_is_settled(state):
            update["resume_required"] = True
        return update
    except TracefolioError as error:
        return {"status": "unknown", "error": error.code}
    except Exception:  # noqa: BLE001 - a failed connection must never look unchanged
        return {"status": "unknown", "error": "source_failed"}


def inspect_project(store, route, *, check_updates=False, providers=None) -> dict:
    result = {'project_id': route.project_id, 'generation_id': None, 'coverage_state': None,
                  'pending_evidence_count': 0, 'invalidated_work_ids': [],
                  'reconciliation_source_ids': [], 'missing_work_ids': [], 'limitations': [],
                  'sources': [],
                  'analysis_action': 'disabled' if not route.enabled else 'missing', 'reasons': []}
    if not route.enabled:
        return result
    try:
        ledger = store.read_state(route.project_id)
        generation = store.current(route.project_id, ledger)
        coverage = ledger.coverage()
        works = generation.works if generation else []
        configured = {w.work_id for s in route.sources for w in s.work_units}
        missing = sorted(configured - {w.work_id for w in works})
        incomplete = any(not source_is_settled(s) for s in ledger.sources.values())
        limitations = sorted({v for s in ledger.sources.values()
                              for v in [*s.errors, *(v for c in s.coverage.sources
                                                     for v in c.limitations)]})
        sources_summary = []
        for src_route in route.sources:
            s_state = ledger.sources.get(src_route.source_id)
            cursor = s_state.cursor if s_state else None
            sources_summary.append({
                'source_id': src_route.source_id,
                'kind': src_route.kind,
                'snapshot_scope': cursor.snapshot_scope.model_dump() if cursor else {},
                'collection_mode': (
                    cursor.collection_mode if cursor and cursor.collection_mode
                    else src_route.collection_mode
                ),
                'head': cursor.head if cursor else None,
                'inventory_count': len(cursor.inventory) if cursor else 0,
                'pending_count': len(cursor.pending) if cursor else 0,
                'skipped_count': len(cursor.skipped) if cursor else 0,
                'authorship_cached': bool(cursor and cursor.authorship_head),
                'settled': source_is_settled(s_state) if s_state else False,
                'last_observed_at': cursor.observed_at if cursor else None,
            })
            if check_updates:
                sources_summary[-1]["update"] = _source_update(
                    store, route, src_route, s_state, providers)
        if check_updates:
            updates = [source["update"] for source in sources_summary]
            statuses = {item["status"] for item in updates}
            result["has_updates"] = (
                True if statuses - {"unchanged", "unknown"}
                else None if "unknown" in statuses or not updates else False
            )
            result["resume_required"] = any(item.get("resume_required") for item in updates)
        result.update(generation_id=generation.generation_id if generation else None,
                      coverage_state=coverage.state,
                      pending_evidence_count=len(ledger.pending_analysis),
                      invalidated_work_ids=ledger.invalidated_work_ids,
                      reconciliation_source_ids=ledger.reconciliation_sources,
                      missing_work_ids=missing, limitations=limitations,
                      sources=sources_summary)
        decisions = []
        if ledger.route_fingerprint and ledger.route_fingerprint not in (
                valid_project_fingerprints(store.config, route)):
            decisions.append(('blocked', 'collection_required'))
        if ledger.pending_analysis:
            decisions.append(('analyze', 'pending_evidence'))
        if ledger.invalidated_work_ids or ledger.reconciliation_sources:
            affected = set(ledger.reconciliation_sources)
            for work in works:
                if work.work_id in ledger.invalidated_work_ids:
                    affected.update(work.provenance.source_ids)
            blocked = any(s not in ledger.sources or
                          not source_is_settled(ledger.sources[s]) for s in affected)
            decisions.append(('blocked', 'source_incomplete') if blocked else
                             ('analyze', 'review_required'))
        elif incomplete:
            decisions.append(('blocked', 'source_incomplete'))
        if not generation:
            decisions.append(('missing', 'no_generation'))
        if missing:
            decisions.append(('missing', 'configured_work_missing'))
        if any(w.analysis_status != 'ready' or any(c.status == 'needs_review' for c in w.claims)
               for w in works):
            decisions.append(('blocked', 'explicit_review_required'))
        result['analysis_action'] = decisions[0][0] if decisions else 'reuse'
        result['reasons'] = list(dict.fromkeys(reason for _, reason in decisions))
    except TracefolioError as error:
        result.update(analysis_action='blocked', reasons=[error.code])
    except Exception:  # noqa: BLE001 - same privacy boundary as portfolio aggregation
        result.update(analysis_action='blocked', reasons=['state_integrity'])
    return result
