from dataclasses import dataclass

from .contracts.common import Coverage, SourceCoverage
from .contracts.evidence import CollectionManifest, SourceCursor
from .errors import TracefolioError
from .privacy import path_allowed
from .sources.base import digest
from .sources.github_api import GitHubApiProvider
from .sources.local_directory import LocalDirectoryProvider
from .sources.local_git import LocalGitProvider
from .state import SourceState, StateStore, source_is_settled, work_evidence_refs


def provider_for(kind):
    return {
        "local_git": LocalGitProvider,
        "local_directory": LocalDirectoryProvider,
        "github": GitHubApiProvider,
        "github_public": GitHubApiProvider,
    }[kind]()


def source_fingerprint(config, project, source, *, include_default_mode=True):
    src_data = source.model_dump()
    if not include_default_mode and src_data.get("collection_mode") == "commits":
        src_data.pop("collection_mode", None)
    if not src_data.get("measurement_paths"):
        src_data.pop("measurement_paths", None)
    payload = {"source": src_data, "project_context": project.context,
               "locator": config.locators[(project.project_id, source.source_id)],
               "authors": sorted(config.author_emails), "privacy": config.policy.epoch}
    if config.github_user_id is not None:
        payload["github_user_id"] = config.github_user_id
    return digest(payload)


def project_fingerprint(config, project, *, include_default_mode=True):
    proj_data = project.model_dump()
    for src in proj_data.get("sources", []):
        if not include_default_mode and src.get("collection_mode") == "commits":
            src.pop("collection_mode", None)
        if not src.get("measurement_paths"):
            src.pop("measurement_paths", None)
    return digest({"project": proj_data,
                   "sources": [source_fingerprint(config, project, s,
                                                  include_default_mode=include_default_mode)
                               for s in project.sources]})


def valid_project_fingerprints(config, project) -> set[str]:
    return {
        project_fingerprint(config, project, include_default_mode=True),
        project_fingerprint(config, project, include_default_mode=False),
    }


@dataclass
class CollectionReport:
    projects: list[dict]

    @property
    def partial(self):
        return any(p["status"] in {"partial", "error"} for p in self.projects)

    def as_dict(self):
        return {"projects": self.projects, "partial": self.partial}


def _meaningful(state):
    data = state.model_dump(mode="json")
    for source in data["sources"].values():
        source["cursor"].pop("observed_at", None)
    return data


def collect_projects(config, project_ids, *, providers=None, mode=None):
    lookup = {p.project_id: p for p in config.registry.projects}
    if any(p not in lookup for p in project_ids):
        raise TracefolioError("unknown_project")
    store = StateStore.open(config)
    reports = []
    for project_id in project_ids:
        project = lookup[project_id]
        if not project.enabled:
            reports.append({"project_id": project_id, "status": "disabled", "new_evidence": 0})
            continue
        try:
            with store.lock(project_id):
                ledger = store.read_state(project_id)
                pending_before = len(ledger.pending_analysis)
                before = _meaningful(ledger)
                generation = store.current(project_id, ledger)
                invalidated = set(ledger.invalidated_work_ids)
                changed_paths, changed_sources, count = set(), set(), 0
                revisited_count = 0
                source_reports = []
                all_fast_path = bool(project.sources)
                for source in project.sources:
                    req = store.source_request(project_id, source.source_id)
                    fingerprint = source_fingerprint(config, project, source)
                    old = ledger.sources.get(source.source_id)
                    previous = old.cursor if old and old.fingerprint == fingerprint else None
                    remembered = (previous.collection_mode or
                                  ('snapshot' if previous.inventory or previous.baseline else None)
                                  if previous else None)
                    effective_mode = mode or remembered or source.collection_mode
                    req.source = req.source.model_copy(update={'collection_mode': effective_mode})
                    if remembered and effective_mode != remembered:
                        previous = None
                    if old and previous is None:
                        changed_sources.add(source.source_id)
                    try:
                        provider = (providers or {}).get(source.kind) or provider_for(source.kind)
                        result = provider.collect_source(req, previous)
                        if not result.fast_path:
                            all_fast_path = False
                        if (req.source.collection_mode == "snapshot"
                                and (old is None or not old.cursor.inventory)):
                            ledger.pending_analysis = [
                                eid for eid in ledger.pending_analysis
                                if not (store.read_evidence(eid).source_id == source.source_id
                                        and store.read_evidence(eid).origin == "git_commit")
                            ]
                        result.cursor.fingerprint = fingerprint
                        result.cursor.collection_mode = effective_mode
                        ledger.sources[source.source_id] = SourceState(
                            cursor=result.cursor, coverage=result.coverage, fingerprint=fingerprint)
                        source_reports.append({
                            "source_id": source.source_id,
                            "collection_mode": effective_mode,
                            "head": result.cursor.head,
                            "fast_path": result.fast_path,
                            "pending_count": len(result.cursor.pending),
                            "skipped_count": len(result.cursor.skipped),
                        })
                        changed_paths.update((source.source_id, path)
                                             for path in result.invalidated_paths)
                        if "history_reconciled" in result.warnings:
                            changed_sources.add(source.source_id)
                            if source.source_id not in ledger.reconciliation_sources:
                                ledger.reconciliation_sources.append(source.source_id)
                        for record in result.evidence:
                            store.put_evidence(record)
                            is_new = record.evidence_id not in ledger.evidence_ids
                            revisited = source.source_id in changed_sources or (
                                record.origin == "snapshot" and old is not None and
                                old.cursor.inventory.get(record.source_relative_path) !=
                                result.cursor.inventory.get(record.source_relative_path))
                            if is_new:
                                ledger.evidence_ids.append(record.evidence_id)
                                count += 1
                            elif revisited:
                                revisited_count += 1
                            if is_new or revisited:
                                if record.evidence_id not in ledger.pending_analysis:
                                    ledger.pending_analysis.append(record.evidence_id)
                                changed_paths.add((source.source_id, record.source_relative_path))
                    except Exception as error:  # noqa: BLE001 - isolate unsafe provider errors
                        all_fast_path = False
                        code = error.code if isinstance(error, TracefolioError) else "source_failed"
                        ledger.sources[source.source_id] = SourceState(
                            cursor=previous or SourceCursor(), fingerprint=fingerprint,
                            errors=[code], coverage=Coverage(state="unavailable",
                                sources=[SourceCoverage(source_id=source.source_id,
                                    collection_state="unavailable", limitations=[code])]))
                        source_reports.append({
                            "source_id": source.source_id,
                            "collection_mode": effective_mode,
                            "head": previous.head if previous else None,
                            "fast_path": False,
                            "error": code,
                        })
                active_sources = {s.source_id for s in project.sources}
                removed_sources = ledger.sources.keys() - active_sources
                changed_sources.update(removed_sources)
                ledger.sources = {k: v for k, v in ledger.sources.items() if k in active_sources}
                ledger.reconciliation_sources = [s for s in ledger.reconciliation_sources
                                                 if s in active_sources]
                if generation:
                    if ledger.route_fingerprint not in valid_project_fingerprints(config, project):
                        invalidated.update(w.work_id for w in generation.works)
                    for work in generation.works:
                        relevant = set()
                        for ref in work_evidence_refs(work):
                            old_record = store.read_evidence(ref)
                            relevant.add((old_record.source_id, old_record.source_relative_path))
                            if (old_record.source_id in changed_sources
                                    or (old_record.source_id, old_record.source_relative_path)
                                    in changed_paths):
                                invalidated.add(work.work_id)
                        for source_id, path in changed_paths:
                            if any(source.source_id == source_id and
                                   any(unit.work_id == work.work_id and path_allowed(
                                       path, unit.include_paths, []) for unit in source.work_units)
                                   for source in project.sources):
                                relevant.add((source_id, path))
                                invalidated.add(work.work_id)
                        if work.work_id in invalidated:
                            refs = ledger.review_evidence_by_work.setdefault(work.work_id, [])
                            for eid in ledger.pending_analysis:
                                rec = store.read_evidence(eid)
                                if (rec.source_id, rec.source_relative_path) in relevant and eid not in refs:
                                    refs.append(eid)
                ledger.invalidated_work_ids = sorted(invalidated)
                ledger.route_fingerprint = project_fingerprint(config, project)
                if _meaningful(ledger) != before:
                    ledger.collection_revision += 1
                    manifest = CollectionManifest(
                        collection_id=f"collection-{project_id}-{ledger.collection_revision}",
                        project_id=project_id, collection_revision=ledger.collection_revision,
                        evidence_ids=ledger.evidence_ids, coverage=ledger.coverage())
                    store._atomic_json(store._path("collections", manifest.collection_id + ".json"),
                                       manifest.model_dump(mode="json"))
                    store.save_state(project_id, ledger)
                collection_complete = all(s.coverage.state == "complete"
                                          for s in ledger.sources.values())
                settled = bool(ledger.sources) and all(
                    source_is_settled(s) for s in ledger.sources.values()
                )
                changed = bool(count or revisited_count or changed_paths)
                needs_analysis = bool(
                    ledger.pending_analysis
                    or ledger.invalidated_work_ids
                    or ledger.reconciliation_sources
                    or generation is None
                )
                skipped_count = sum(len(s.cursor.skipped) for s in ledger.sources.values())
                reports.append({"project_id": project_id,
                                "status": "complete" if collection_complete else "partial",
                                "settled": settled,
                                "changed": changed,
                                "fast_path_hit": all_fast_path and not changed,
                                "needs_analysis": needs_analysis,
                                "skipped_count": skipped_count,
                                "new_evidence": count, "revisited_evidence": revisited_count,
                                "pending_before": pending_before,
                                "pending_after": len(ledger.pending_analysis),
                                "invalidated_work_ids": ledger.invalidated_work_ids,
                                "reconciliation_source_ids": ledger.reconciliation_sources,
                                "sources": source_reports,
                                "limitations": sorted({v for s in ledger.sources.values()
                                                       for v in [*s.errors, *(v for c in
                                                           s.coverage.sources
                                                           for v in c.limitations)]})})
        except TracefolioError as error:
            reports.append({"project_id": project_id, "status": "error",
                            "code": error.code, "new_evidence": 0})
    return CollectionReport(reports)

