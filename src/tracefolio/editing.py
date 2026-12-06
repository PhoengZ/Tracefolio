"""Editable evidence and confirmed-work amendment engine (immutable generations + audit trail).

Supports Round 2+ user edits even after works were confirmed (`user_reviewed`):
- User-supplied evidence management: `add_evidence`, `update_evidence`, `retract_evidence`
- Confirmed/unreviewed work edits: `amend_work`, `review_work`, `reopen_work`, `remove_work`

Every state mutation writes a brand-new immutable generation (`record_revision + 1`),
preserves prior generations untouched, enforces privacy redaction, and guarantees zero
dangling or retracted `evidence_refs`.
"""

from __future__ import annotations

import uuid
from typing import Literal

from pydantic import ValidationError

from .contracts.common import utc_now
from .contracts.evidence import EvidenceRecord
from .contracts.knowledge import Claim, Provenance, Skill, WorkRecord
from .errors import TracefolioError
from .privacy import sanitize_text
from .sources.base import digest
from .state import StateStore, logical_id, work_evidence_refs


def _require_project(store: StateStore, project_id: str):
    logical_id(project_id)
    project = next(
        (p for p in store.config.registry.projects if p.project_id == project_id and p.enabled),
        None,
    )
    if project is None:
        raise TracefolioError("unknown_project", f"Enabled project '{project_id}' not found.")
    return project


def _sanitize_recursive(value, policy):
    if isinstance(value, str):
        return sanitize_text(value, policy).text
    if isinstance(value, list):
        return [_sanitize_recursive(item, policy) for item in value]
    if isinstance(value, dict):
        return {k: _sanitize_recursive(v, policy) for k, v in value.items()}
    return value


def _build_user_evidence(
    *,
    project_id: str,
    source_id: str,
    payload: str,
    evidence_type: Literal["user_note", "measurement", "deployment"],
    policy,
    relative_path: str | None = None,
    supersedes_evidence_id: str | None = None,
) -> EvidenceRecord:
    clean_payload = sanitize_text(payload.strip(), policy)
    if not clean_payload.text:
        raise TracefolioError("invalid_evidence", "Evidence payload must be non-empty.")
    safe_path = None
    if relative_path:
        raw_rel = relative_path.strip()
        if (
            raw_rel.startswith(("/", "\\"))
            or "\\" in raw_rel
            or ":" in raw_rel
            or ".." in raw_rel.split("/")
            or "\0" in raw_rel
        ):
            raise TracefolioError("invalid_evidence", "relative_path must be a safe relative POSIX path.")
        safe_path = sanitize_text(raw_rel, policy).text
    revision = f"user-note-{uuid.uuid4().hex[:12]}"
    body = {
        "project_id": project_id,
        "source_id": source_id,
        "origin": "user_note",
        "revision": revision,
        "source_relative_path": safe_path,
        "payload": clean_payload.text,
        "attribution": "self",
        "evidence_type": evidence_type,
        "completeness": "complete",
        "redactions": clean_payload.redactions,
        "normalization": None,
        "cells": [],
        "supersedes_evidence_id": supersedes_evidence_id,
    }
    record = EvidenceRecord(evidence_id="pending", content_digest="pending", **body)
    hashed = digest(record.model_dump(mode="json", exclude={"evidence_id", "content_digest"}))
    record.evidence_id = "ev-" + hashed
    record.content_digest = hashed
    return record


def _rewrite_work_evidence_ref(work: WorkRecord, old_id: str, new_id: str) -> tuple[WorkRecord, bool]:
    changed = False

    def swap(refs: list[str]) -> list[str]:
        nonlocal changed
        out = []
        for ref in refs:
            if ref == old_id:
                changed = True
                if new_id not in out:
                    out.append(new_id)
            elif ref not in out:
                out.append(ref)
        return out

    claims = []
    for claim in work.claims:
        metric = None
        if claim.metric is not None:
            metric = claim.metric.model_copy(update={"evidence_refs": swap(claim.metric.evidence_refs)})
        claims.append(claim.model_copy(update={"evidence_refs": swap(claim.evidence_refs), "metric": metric}))
    skills = [s.model_copy(update={"evidence_refs": swap(s.evidence_refs)}) for s in work.skills]
    prov = work.provenance.model_copy(update={"evidence_refs": sorted(swap(work.provenance.evidence_refs))})
    if not changed:
        return work, False
    updated = work.model_copy(
        update={
            "claims": claims,
            "skills": skills,
            "provenance": prov,
            "record_revision": work.record_revision + 1,
            "generated_at": utc_now(),
        }
    )
    return updated, True


def _strip_retracted_from_work(
    store: StateStore, work: WorkRecord, retracted_id: str, reason: str
) -> tuple[WorkRecord, bool]:
    if retracted_id not in work_evidence_refs(work):
        return work, False

    dropped_metric_claims: list[str] = []
    claims: list[Claim] = []
    for claim in work.claims:
        kept_refs = [r for r in claim.evidence_refs if r != retracted_id]
        if not kept_refs:
            continue
        metric = claim.metric
        if metric is not None:
            kept_metric_refs = [r for r in metric.evidence_refs if r != retracted_id]
            has_qualifying = any(
                store.read_evidence(r).evidence_type in {"measurement", "user_note"}
                for r in kept_metric_refs
            )
            if kept_metric_refs and has_qualifying:
                metric = metric.model_copy(update={"evidence_refs": kept_metric_refs})
            else:
                metric = None
                dropped_metric_claims.append(claim.claim_id)
        claims.append(claim.model_copy(update={"evidence_refs": kept_refs, "metric": metric}))

    skills: list[Skill] = []
    for skill in work.skills:
        kept = [r for r in skill.evidence_refs if r != retracted_id]
        if kept:
            skills.append(skill.model_copy(update={"evidence_refs": kept}))

    prov_refs = sorted({r for r in work.provenance.evidence_refs if r != retracted_id})
    for c in claims:
        prov_refs = sorted(set(prov_refs) | set(c.evidence_refs) | (set(c.metric.evidence_refs) if c.metric else set()))
    for s in skills:
        prov_refs = sorted(set(prov_refs) | set(s.evidence_refs))

    unknowns = list(work.unknowns)
    note = f"Evidence {retracted_id} was retracted ({reason}); verify remaining claims."
    if note not in unknowns:
        unknowns.append(note)
    if dropped_metric_claims:
        m_note = (
            f"Metric removed from claim(s) {', '.join(sorted(dropped_metric_claims))} because no "
            "measurement/user_note evidence remained after retraction."
        )
        if m_note not in unknowns:
            unknowns.append(m_note)

    updated = work.model_copy(
        update={
            "claims": claims,
            "skills": skills,
            "provenance": work.provenance.model_copy(update={"evidence_refs": prov_refs}),
            "review_status": "unreviewed",
            "analysis_status": "partial",
            "unknowns": unknowns,
            "record_revision": work.record_revision + 1,
            "generated_at": utc_now(),
        }
    )
    return updated, True


def _project_review_status(works: list[WorkRecord]) -> Literal["unreviewed", "user_reviewed"]:
    if works and all(w.review_status == "user_reviewed" for w in works):
        return "user_reviewed"
    return "unreviewed"


def add_evidence(
    store: StateStore,
    project_id: str,
    *,
    payload: str,
    evidence_type: Literal["user_note", "measurement", "deployment"] = "user_note",
    source_id: str | None = None,
    relative_path: str | None = None,
    supersedes_evidence_id: str | None = None,
    reason: str = "",
) -> dict:
    """Add a user-supplied evidence record (e.g. external benchmark or architectural decision)."""
    project = _require_project(store, project_id)
    if evidence_type not in {"user_note", "measurement", "deployment"}:
        raise TracefolioError(
            "invalid_evidence_type",
            "User-supplied evidence must have evidence_type in {'user_note', 'measurement', 'deployment'}.",
        )
    active_source_ids = {s.source_id for s in project.sources}
    resolved_source_id = source_id or project.sources[0].source_id
    if resolved_source_id not in active_source_ids:
        raise TracefolioError("unknown_source", f"Source '{resolved_source_id}' is not configured on '{project_id}'.")

    with store.lock(project_id):
        ledger = store.read_state(project_id)
        if supersedes_evidence_id:
            old = store.read_evidence(supersedes_evidence_id)
            if old.project_id != project_id:
                raise TracefolioError("foreign_evidence", "Superseded evidence belongs to another project.")
            if old.origin != "user_note":
                raise TracefolioError(
                    "immutable_source_evidence",
                    "Only user_note evidence can be superseded directly; add a new user_note alongside code evidence instead.",
                )
            if supersedes_evidence_id in ledger.retracted_evidence:
                raise TracefolioError("evidence_retracted", "Cannot supersede already retracted evidence.")
            if supersedes_evidence_id in ledger.superseded_evidence:
                raise TracefolioError(
                    "evidence_superseded",
                    "Evidence was already superseded; update the latest superseding evidence_id instead.",
                )

        record = _build_user_evidence(
            project_id=project_id,
            source_id=resolved_source_id,
            payload=payload,
            evidence_type=evidence_type,
            policy=store.config.policy,
            relative_path=relative_path,
            supersedes_evidence_id=supersedes_evidence_id,
        )
        store.put_evidence(record)
        if record.evidence_id not in ledger.evidence_ids:
            ledger.evidence_ids.append(record.evidence_id)

        generation = store.current(project_id, ledger)
        new_generation_id = generation.generation_id if generation else None
        rewritten_work_ids: list[str] = []

        if supersedes_evidence_id:
            ledger.superseded_evidence[supersedes_evidence_id] = record.evidence_id
            ledger.pending_analysis = [
                eid for eid in ledger.pending_analysis if eid != supersedes_evidence_id
            ]
            for wk, refs in list(ledger.review_evidence_by_work.items()):
                if supersedes_evidence_id in refs:
                    ledger.review_evidence_by_work[wk] = list(
                        dict.fromkeys(
                            record.evidence_id if r == supersedes_evidence_id else r for r in refs
                        )
                    )
            if generation is not None:
                next_works: list[WorkRecord] = []
                for work in generation.works:
                    rewritten, did_change = _rewrite_work_evidence_ref(
                        work, supersedes_evidence_id, record.evidence_id
                    )
                    if did_change:
                        rewritten_work_ids.append(work.work_id)
                    next_works.append(rewritten)
                if rewritten_work_ids:
                    next_project = generation.project.model_copy(
                        update={
                            "record_revision": generation.project.record_revision + 1,
                            "evidence_ids": list(ledger.evidence_ids),
                            "review_status": _project_review_status(next_works),
                            "generated_at": utc_now(),
                        }
                    )
                    ledger.edit_history.append({
                        "timestamp": utc_now(),
                        "action": "update_evidence",
                        "evidence_id": record.evidence_id,
                        "supersedes_evidence_id": supersedes_evidence_id,
                        "affected_work_ids": rewritten_work_ids,
                        "reason": sanitize_text(reason, store.config.policy).text if reason else "",
                    })
                    pub = store.publish_locked(
                        project_id, generation.generation_id, next_project, next_works, ledger
                    )
                    new_generation_id = pub.generation_id
                    return {
                        "status": "updated",
                        "project_id": project_id,
                        "evidence_id": record.evidence_id,
                        "supersedes_evidence_id": supersedes_evidence_id,
                        "evidence_type": record.evidence_type,
                        "affected_work_ids": rewritten_work_ids,
                        "generation_id": new_generation_id,
                    }

        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "update_evidence" if supersedes_evidence_id else "add_evidence",
            "evidence_id": record.evidence_id,
            "supersedes_evidence_id": supersedes_evidence_id,
            "reason": sanitize_text(reason, store.config.policy).text if reason else "",
        })
        store.save_state(project_id, ledger)
        return {
            "status": "updated" if supersedes_evidence_id else "added",
            "project_id": project_id,
            "evidence_id": record.evidence_id,
            "supersedes_evidence_id": supersedes_evidence_id,
            "evidence_type": record.evidence_type,
            "affected_work_ids": rewritten_work_ids,
            "generation_id": new_generation_id,
        }


def update_evidence(
    store: StateStore,
    project_id: str,
    evidence_id: str,
    *,
    payload: str,
    evidence_type: Literal["user_note", "measurement", "deployment"] | None = None,
    reason: str = "",
) -> dict:
    """Create a superseding version of an existing user_note evidence record and rewrite references."""
    _require_project(store, project_id)
    old = store.read_evidence(evidence_id)
    if old.project_id != project_id:
        raise TracefolioError("foreign_evidence", "Evidence belongs to another project.")
    if old.origin != "user_note":
        raise TracefolioError(
            "immutable_source_evidence",
            "Collected code/snapshot evidence is immutable; only user_note evidence can be updated directly.",
        )
    target_type = evidence_type or (
        old.evidence_type if old.evidence_type in {"user_note", "measurement", "deployment"} else "user_note"
    )
    return add_evidence(
        store,
        project_id,
        payload=payload,
        evidence_type=target_type,
        source_id=old.source_id,
        relative_path=old.source_relative_path,
        supersedes_evidence_id=evidence_id,
        reason=reason,
    )


def retract_evidence(
    store: StateStore,
    project_id: str,
    evidence_id: str,
    *,
    reason: str = "",
) -> dict:
    """Retract an evidence record and cleanly remove references from current generation works."""
    _require_project(store, project_id)
    rec = store.read_evidence(evidence_id)
    if rec.project_id != project_id:
        raise TracefolioError("foreign_evidence", "Evidence belongs to another project.")
    safe_reason = sanitize_text(reason or "user_retracted", store.config.policy).text

    with store.lock(project_id):
        ledger = store.read_state(project_id)
        ledger.retracted_evidence[evidence_id] = safe_reason
        ledger.pending_analysis = [eid for eid in ledger.pending_analysis if eid != evidence_id]
        for wk in list(ledger.review_evidence_by_work):
            kept = [r for r in ledger.review_evidence_by_work[wk] if r != evidence_id]
            if kept:
                ledger.review_evidence_by_work[wk] = kept
            else:
                ledger.review_evidence_by_work.pop(wk, None)
        generation = store.current(project_id, ledger)
        affected: list[str] = []
        new_generation_id = generation.generation_id if generation else None

        if generation is not None:
            next_works: list[WorkRecord] = []
            for work in generation.works:
                cleaned, did_change = _strip_retracted_from_work(store, work, evidence_id, safe_reason)
                if did_change:
                    affected.append(work.work_id)
                next_works.append(cleaned)
            if affected:
                next_project = generation.project.model_copy(
                    update={
                        "record_revision": generation.project.record_revision + 1,
                        "review_status": _project_review_status(next_works),
                        "generated_at": utc_now(),
                    }
                )
                ledger.edit_history.append({
                    "timestamp": utc_now(),
                    "action": "retract_evidence",
                    "evidence_id": evidence_id,
                    "affected_work_ids": affected,
                    "reason": safe_reason,
                })
                pub = store.publish_locked(
                    project_id, generation.generation_id, next_project, next_works, ledger
                )
                new_generation_id = pub.generation_id
                return {
                    "status": "retracted",
                    "project_id": project_id,
                    "evidence_id": evidence_id,
                    "affected_work_ids": affected,
                    "generation_id": new_generation_id,
                }

        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "retract_evidence",
            "evidence_id": evidence_id,
            "affected_work_ids": affected,
            "reason": safe_reason,
        })
        store.save_state(project_id, ledger)
        return {
            "status": "retracted",
            "project_id": project_id,
            "evidence_id": evidence_id,
            "affected_work_ids": affected,
            "generation_id": new_generation_id,
        }


def amend_work(
    store: StateStore,
    project_id: str,
    work_id: str,
    *,
    title: str | None = None,
    problem: str | None = None,
    actions: list[str] | None = None,
    skills: list[dict] | None = None,
    claims: list[dict] | None = None,
    contribution: Literal["self_authored", "collaborative", "unverified"] | None = None,
    implementation_status: Literal["unknown", "prototype", "implemented", "deployed"] | None = None,
    analysis_status: Literal["ready", "partial", "pending"] | None = None,
    unknowns: list[str] | None = None,
    project_summary: str | None = None,
    review_status: Literal["unreviewed", "user_reviewed"] = "user_reviewed",
    reason: str = "",
) -> dict:
    """Amend any saved work (including already confirmed `user_reviewed` works) in a new generation."""
    project = _require_project(store, project_id)
    logical_id(work_id)
    policy = store.config.policy
    active_sources = {s.source_id for s in project.sources}

    with store.lock(project_id):
        ledger = store.read_state(project_id)
        generation = store.current(project_id, ledger)
        if generation is None:
            raise TracefolioError("no_generation", f"Project '{project_id}' has no published generation yet.")

        works_by_id = {w.work_id: w.model_copy(deep=True) for w in generation.works}
        old = works_by_id.get(work_id)
        if old is None:
            raise TracefolioError("unknown_work", f"Work '{work_id}' not found in project '{project_id}'.")

        updates: dict = {}
        if title is not None:
            clean_title = sanitize_text(title.strip(), policy).text
            if not clean_title:
                raise TracefolioError("invalid_arguments", "title must be non-empty.")
            updates["title"] = clean_title
        if problem is not None:
            updates["problem"] = sanitize_text(problem, policy).text
        if actions is not None:
            updates["actions"] = [sanitize_text(a, policy).text for a in actions]
        if unknowns is not None:
            updates["unknowns"] = [sanitize_text(u, policy).text for u in unknowns]
        if contribution is not None:
            updates["contribution"] = contribution
        if implementation_status is not None:
            updates["implementation_status"] = implementation_status
        if analysis_status is not None:
            updates["analysis_status"] = analysis_status

        if skills is not None:
            sanitized_skills = _sanitize_recursive(skills, policy)
            try:
                updates["skills"] = [Skill.model_validate(s) for s in sanitized_skills]
            except ValidationError:
                raise TracefolioError("invalid_arguments", "Invalid skills payload.") from None

        if claims is not None:
            sanitized_claims = _sanitize_recursive(claims, policy)
            try:
                updates["claims"] = [Claim.model_validate(c) for c in sanitized_claims]
            except ValidationError:
                raise TracefolioError("invalid_arguments", "Invalid claims payload.") from None

        candidate = old.model_copy(update={**updates, "review_status": review_status})

        # Recompute active evidence references cleanly when claims/skills are explicitly replaced.
        explicit_refs: set[str] = set()
        for claim in candidate.claims:
            explicit_refs.update(claim.evidence_refs)
            if claim.metric:
                explicit_refs.update(claim.metric.evidence_refs)
        for skill in candidate.skills:
            explicit_refs.update(skill.evidence_refs)
        if claims is not None or skills is not None:
            all_refs = explicit_refs
        else:
            all_refs = explicit_refs | {
                r for r in candidate.provenance.evidence_refs if r not in ledger.retracted_evidence
            }

        # Validate every referenced evidence ID exists, belongs to project, and is not retracted.
        loaded_evidence: dict[str, EvidenceRecord] = {}
        for ref in all_refs:
            if ref in ledger.retracted_evidence:
                raise TracefolioError("evidence_retracted", f"Evidence '{ref}' has been retracted.")
            ev = store.read_evidence(ref)
            if ev.project_id != project_id:
                raise TracefolioError("foreign_evidence", f"Evidence '{ref}' belongs to another project.")
            loaded_evidence[ref] = ev

        for claim in candidate.claims:
            if claim.metric and not any(
                loaded_evidence[r].evidence_type in {"measurement", "user_note"}
                for r in claim.metric.evidence_refs
            ):
                raise TracefolioError(
                    "measurement_unverified",
                    "Metric must reference at least one 'measurement' or 'user_note' evidence record.",
                )

        source_ids = sorted(
            {loaded_evidence[r].source_id for r in all_refs if loaded_evidence[r].source_id in active_sources}
        )
        next_prov = Provenance(
            source_ids=source_ids,
            evidence_refs=sorted(all_refs),
            collection_ids=list(old.provenance.collection_ids),
            packet_ids=list(old.provenance.packet_ids),
        )
        amended = candidate.model_copy(
            update={
                "provenance": next_prov,
                "record_revision": old.record_revision + 1,
                "generated_at": utc_now(),
            }
        )
        works_by_id[work_id] = amended
        if review_status == "user_reviewed" and work_id in ledger.invalidated_work_ids:
            ledger.invalidated_work_ids = [w for w in ledger.invalidated_work_ids if w != work_id]
            ledger.review_evidence_by_work.pop(work_id, None)

        ordered_works = [works_by_id[k] for k in sorted(works_by_id)]
        next_summary = (
            sanitize_text(project_summary.strip(), policy).text
            if project_summary is not None and project_summary.strip()
            else generation.project.summary
        )
        next_project = generation.project.model_copy(
            update={
                "summary": next_summary,
                "record_revision": generation.project.record_revision + 1,
                "review_status": _project_review_status(ordered_works),
                "evidence_ids": list(ledger.evidence_ids),
                "generated_at": utc_now(),
            }
        )
        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "amend_work",
            "work_id": work_id,
            "previous_revision": old.record_revision,
            "new_revision": amended.record_revision,
            "review_status": review_status,
            "reason": sanitize_text(reason, policy).text if reason else "",
        })
        pub = store.publish_locked(project_id, generation.generation_id, next_project, ordered_works, ledger)
        return {
            "status": "amended",
            "project_id": project_id,
            "work_id": work_id,
            "record_revision": amended.record_revision,
            "review_status": amended.review_status,
            "previous_generation_id": generation.generation_id,
            "generation_id": pub.generation_id,
        }


def review_work(
    store: StateStore,
    project_id: str,
    work_id: str,
    *,
    review_status: Literal["user_reviewed", "unreviewed"] = "user_reviewed",
    reason: str = "",
) -> dict:
    """Confirm (`user_reviewed`) or reset (`unreviewed`) a saved work directly via MCP."""
    _require_project(store, project_id)
    logical_id(work_id)
    with store.lock(project_id):
        ledger = store.read_state(project_id)
        generation = store.current(project_id, ledger)
        if generation is None:
            raise TracefolioError("no_generation", f"Project '{project_id}' has no published generation yet.")
        if review_status == "user_reviewed" and work_id in ledger.invalidated_work_ids:
            raise TracefolioError(
                "work_invalidated",
                f"Work '{work_id}' is invalidated after source changes; re-analyze or amend before confirming.",
            )
        works_by_id = {w.work_id: w.model_copy(deep=True) for w in generation.works}
        work = works_by_id.get(work_id)
        if work is None:
            raise TracefolioError("unknown_work", f"Work '{work_id}' not found in project '{project_id}'.")
        if work.review_status == review_status:
            return {
                "status": "noop",
                "project_id": project_id,
                "work_id": work_id,
                "record_revision": work.record_revision,
                "review_status": work.review_status,
                "generation_id": generation.generation_id,
            }
        work.review_status = review_status
        work.record_revision += 1
        work.generated_at = utc_now()
        ordered = [works_by_id[k] for k in sorted(works_by_id)]
        next_project = generation.project.model_copy(
            update={
                "record_revision": generation.project.record_revision + 1,
                "review_status": _project_review_status(ordered),
                "generated_at": utc_now(),
            }
        )
        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "review_work",
            "work_id": work_id,
            "review_status": review_status,
            "reason": sanitize_text(reason, store.config.policy).text if reason else "",
        })
        pub = store.publish_locked(project_id, generation.generation_id, next_project, ordered, ledger)
        return {
            "status": "reviewed",
            "project_id": project_id,
            "work_id": work_id,
            "record_revision": work.record_revision,
            "review_status": work.review_status,
            "generation_id": pub.generation_id,
        }


def reopen_work(
    store: StateStore,
    project_id: str,
    work_id: str,
    *,
    reason: str = "",
) -> dict:
    """Reopen a saved (even confirmed) work so it can be re-analyzed from fresh evidence."""
    _require_project(store, project_id)
    logical_id(work_id)
    with store.lock(project_id):
        ledger = store.read_state(project_id)
        generation = store.current(project_id, ledger)
        if generation is None:
            raise TracefolioError("no_generation", f"Project '{project_id}' has no published generation yet.")
        works_by_id = {w.work_id: w.model_copy(deep=True) for w in generation.works}
        work = works_by_id.get(work_id)
        if work is None:
            raise TracefolioError("unknown_work", f"Work '{work_id}' not found in project '{project_id}'.")
        work.review_status = "unreviewed"
        work.analysis_status = "partial"
        work.record_revision += 1
        work.generated_at = utc_now()
        if work_id not in ledger.invalidated_work_ids:
            ledger.invalidated_work_ids = sorted(set(ledger.invalidated_work_ids) | {work_id})
        ordered = [works_by_id[k] for k in sorted(works_by_id)]
        next_project = generation.project.model_copy(
            update={
                "record_revision": generation.project.record_revision + 1,
                "review_status": _project_review_status(ordered),
                "generated_at": utc_now(),
            }
        )
        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "reopen_work",
            "work_id": work_id,
            "reason": sanitize_text(reason, store.config.policy).text if reason else "",
        })
        pub = store.publish_locked(project_id, generation.generation_id, next_project, ordered, ledger)
        return {
            "status": "reopened",
            "project_id": project_id,
            "work_id": work_id,
            "record_revision": work.record_revision,
            "review_status": "unreviewed",
            "generation_id": pub.generation_id,
        }


def remove_work(
    store: StateStore,
    project_id: str,
    work_id: str,
    *,
    reason: str = "",
) -> dict:
    """Remove a work from the current generation while keeping historical generations immutable."""
    _require_project(store, project_id)
    logical_id(work_id)
    with store.lock(project_id):
        ledger = store.read_state(project_id)
        generation = store.current(project_id, ledger)
        if generation is None:
            raise TracefolioError("no_generation", f"Project '{project_id}' has no published generation yet.")
        works_by_id = {w.work_id: w.model_copy(deep=True) for w in generation.works}
        if work_id not in works_by_id:
            raise TracefolioError("unknown_work", f"Work '{work_id}' not found in project '{project_id}'.")
        works_by_id.pop(work_id)
        ledger.invalidated_work_ids = [w for w in ledger.invalidated_work_ids if w != work_id]
        ledger.review_evidence_by_work.pop(work_id, None)
        ordered = [works_by_id[k] for k in sorted(works_by_id)]
        next_project = generation.project.model_copy(
            update={
                "work_ids": [w.work_id for w in ordered],
                "record_revision": generation.project.record_revision + 1,
                "review_status": _project_review_status(ordered),
                "generated_at": utc_now(),
            }
        )
        ledger.edit_history.append({
            "timestamp": utc_now(),
            "action": "remove_work",
            "work_id": work_id,
            "reason": sanitize_text(reason, store.config.policy).text if reason else "",
        })
        pub = store.publish_locked(project_id, generation.generation_id, next_project, ordered, ledger)
        return {
            "status": "removed",
            "project_id": project_id,
            "work_id": work_id,
            "previous_generation_id": generation.generation_id,
            "generation_id": pub.generation_id,
        }
