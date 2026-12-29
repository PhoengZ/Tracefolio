import { randomUUID } from "node:crypto";
import {
  compareCodePoints,
  digest,
  evidenceDigestBody,
  TracefolioError,
  type EvidenceRecord,
} from "./canonical.js";
import { sanitizeText } from "./privacy.js";
import {
  logicalId,
  utcNow,
  type Claim,
  type Skill,
  type StateStore,
  type WorkRecord,
} from "./state.js";

function projectReviewStatus(works: WorkRecord[]): "unreviewed" | "user_reviewed" {
  return works.length > 0 && works.every((w) => w.review_status === "user_reviewed")
    ? "user_reviewed"
    : "unreviewed";
}

export function addEvidence(
  store: StateStore,
  projectId: string,
  opts: {
    payload: string;
    evidence_type?: "user_note" | "measurement" | "deployment";
    source_id?: string | null;
    relative_path?: string | null;
    reason?: string;
  }
) {
  logicalId(projectId);
  const project = store.config.registry.projects.find(
    (p) => p.project_id === projectId && p.enabled
  );
  if (!project) {
    throw new TracefolioError("unknown_project");
  }
  const evType = opts.evidence_type ?? "user_note";
  const sourceId = opts.source_id ?? project.sources[0].source_id;
  const policy = store.config.policy;

  const clean = sanitizeText(opts.payload.trim(), policy);
  if (!clean.text) {
    throw new TracefolioError("invalid_evidence");
  }
  const safePath = opts.relative_path ? sanitizeText(opts.relative_path.trim(), policy).text : null;

  return store.withLock(projectId, () => {
    const ledger = store.readState(projectId);
    const revision = "user-note-" + randomUUID().replace(/-/g, "").slice(0, 12);
    const record: EvidenceRecord = {
      schema_version: "1.0.0",
      language: "en",
      evidence_id: "pending",
      project_id: projectId,
      source_id: sourceId,
      origin: "user_note",
      revision,
      source_relative_path: safePath,
      content_digest: "pending",
      payload: clean.text,
      attribution: "self",
      evidence_type: evType,
      completeness: "complete",
      redactions: clean.redactions,
      normalization: null,
      cells: [],
      supersedes_evidence_id: null,
    };
    const hashed = digest(evidenceDigestBody(record));
    record.evidence_id = "ev-" + hashed;
    record.content_digest = hashed;

    store.putEvidence(record);
    if (!ledger.evidence_ids.includes(record.evidence_id)) {
      ledger.evidence_ids.push(record.evidence_id);
    }
    ledger.edit_history.push({
      timestamp: utcNow(),
      action: "add_evidence",
      evidence_id: record.evidence_id,
      supersedes_evidence_id: null,
      reason: opts.reason ? sanitizeText(opts.reason, policy).text : "",
    });
    store.saveState(projectId, ledger);
    return {
      status: "added",
      project_id: projectId,
      evidence_id: record.evidence_id,
      evidence_type: record.evidence_type,
      redactions: record.redactions,
    };
  });
}

export function amendWork(
  store: StateStore,
  projectId: string,
  workId: string,
  opts: {
    title?: string;
    problem?: string;
    claims?: Claim[];
    skills?: Skill[];
    review_status?: "unreviewed" | "user_reviewed";
    reason?: string;
  }
) {
  logicalId(projectId);
  logicalId(workId);
  const project = store.config.registry.projects.find(
    (p) => p.project_id === projectId && p.enabled
  );
  if (!project) {
    throw new TracefolioError("unknown_project");
  }
  const activeSources = new Set(project.sources.map((s) => s.source_id));
  const policy = store.config.policy;

  return store.withLock(projectId, () => {
    const ledger = store.readState(projectId);
    const generation = store.current(projectId, ledger);
    if (!generation) {
      throw new TracefolioError("no_generation");
    }
    const worksById = new Map<string, WorkRecord>(
      generation.works.map((w) => [w.work_id, structuredClone(w)])
    );
    const old = worksById.get(workId);
    if (!old) {
      throw new TracefolioError("unknown_work");
    }

    const reviewStatus = opts.review_status ?? "user_reviewed";
    const candidate: WorkRecord = structuredClone(old);
    if (opts.title !== undefined) {
      candidate.title = sanitizeText(opts.title.trim(), policy).text;
    }
    if (opts.problem !== undefined) {
      candidate.problem = sanitizeText(opts.problem, policy).text;
    }
    if (opts.claims !== undefined) {
      candidate.claims = opts.claims.map((c) => ({
        ...c,
        statement: sanitizeText(c.statement, policy).text,
        metric: c.metric
          ? {
              ...c.metric,
              scope: sanitizeText(c.metric.scope, policy).text,
              period_start: c.metric.period_start ?? null,
              period_end: c.metric.period_end ?? null,
            }
          : null,
      }));
    }
    if (opts.skills !== undefined) {
      candidate.skills = opts.skills.map((s) => ({
        ...s,
        name: sanitizeText(s.name, policy).text,
      }));
    }
    candidate.review_status = reviewStatus;

    const explicitRefs = new Set<string>();
    for (const c of candidate.claims) {
      for (const r of c.evidence_refs) explicitRefs.add(r);
      if (c.metric) {
        for (const r of c.metric.evidence_refs) explicitRefs.add(r);
      }
    }
    for (const s of candidate.skills) {
      for (const r of s.evidence_refs) explicitRefs.add(r);
    }
    const allRefs =
      opts.claims !== undefined || opts.skills !== undefined
        ? explicitRefs
        : new Set([
            ...explicitRefs,
            ...candidate.provenance.evidence_refs.filter((r) => !(r in ledger.retracted_evidence)),
          ]);

    const loaded = new Map<string, EvidenceRecord>();
    for (const ref of allRefs) {
      if (ref in ledger.retracted_evidence) {
        throw new TracefolioError("evidence_retracted");
      }
      const ev = store.readEvidence(ref);
      if (ev.project_id !== projectId) {
        throw new TracefolioError("foreign_evidence");
      }
      loaded.set(ref, ev);
    }

    for (const c of candidate.claims) {
      if (
        c.metric &&
        !c.metric.evidence_refs.some((r) => {
          const t = loaded.get(r)?.evidence_type;
          return t === "measurement" || t === "user_note";
        })
      ) {
        throw new TracefolioError("measurement_unverified");
      }
    }

    const sourceIds = Array.from(
      new Set(
        Array.from(allRefs)
          .map((r) => loaded.get(r)!.source_id)
          .filter((sid) => activeSources.has(sid))
      )
    ).sort(compareCodePoints);

    candidate.provenance = {
      source_ids: sourceIds,
      evidence_refs: Array.from(allRefs).sort(compareCodePoints),
      collection_ids: [...old.provenance.collection_ids],
      packet_ids: [...old.provenance.packet_ids],
    };
    candidate.record_revision = old.record_revision + 1;
    candidate.generated_at = utcNow();

    worksById.set(workId, candidate);
    const orderedWorks = Array.from(worksById.keys())
      .sort(compareCodePoints)
      .map((k) => worksById.get(k)!);

    const nextProject = {
      ...structuredClone(generation.project),
      record_revision: generation.project.record_revision + 1,
      review_status: projectReviewStatus(orderedWorks),
      evidence_ids: [...ledger.evidence_ids],
      generated_at: utcNow(),
    };

    ledger.edit_history.push({
      timestamp: utcNow(),
      action: "amend_work",
      work_id: workId,
      previous_revision: old.record_revision,
      new_revision: candidate.record_revision,
      review_status: reviewStatus,
      reason: opts.reason ? sanitizeText(opts.reason, policy).text : "",
    });

    const pub = store.publishLocked(
      projectId,
      generation.generation_id,
      nextProject,
      orderedWorks,
      ledger
    );
    return {
      status: "amended",
      project_id: projectId,
      work_id: workId,
      record_revision: candidate.record_revision,
      review_status: candidate.review_status,
      previous_generation_id: generation.generation_id,
      generation_id: pub.generation_id,
    };
  });
}
