import { canonicalJson, compareCodePoints, digest } from "./canonical.js";
import type { EvidenceRecord } from "./contracts/evidence.js";
import {
  ProjectRecordSchema,
  ProvenanceSchema,
  WorkRecordSchema,
  type WorkRecord,
} from "./contracts/knowledge.js";
import {
  AnalysisProposalSchema,
  type AnalysisProposal,
  type InvestigationPacket,
} from "./contracts/packets.js";
import type { ProjectRoute } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { projectFingerprint } from "./fingerprints.js";
import { validatePacket } from "./investigation.js";
import { createLogger } from "./logger.js";
import { sanitizeText, type PrivacyPolicy } from "./privacy.js";
import {
  computeLedgerCoverage,
  logicalId,
  sourceIsSettled,
  workEvidenceRefs,
  type PublicationResult,
  type StateStore,
} from "./state.js";

const logger = createLogger("proposals");

function safeStrings(value: unknown, policy: PrivacyPolicy): void {
  if (typeof value === "string") {
    if (sanitizeText(value, policy).text !== value) {
      logger.warn("apply_proposal_failed", "unsafe_proposal_content");
      throw new TracefolioError("unsafe_proposal_content");
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      safeStrings(item, policy);
    }
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      safeStrings(item, policy);
    }
  }
}

function resolveProposal(
  proposal: AnalysisProposal,
  packet: InvestigationPacket,
): AnalysisProposal {
  const aliases = packet.evidence_aliases ?? {};
  const resolve = (ref: string): string => (Object.hasOwn(aliases, ref) ? aliases[ref] : ref);

  const excluded = proposal.excluded_evidence.map((item) => ({
    ...item,
    evidence_id: resolve(item.evidence_id),
  }));
  const excludedIds = new Set(excluded.map((item) => item.evidence_id));

  const isWildcard =
    proposal.analyzed_evidence_ids.length === 1 && proposal.analyzed_evidence_ids[0] === "*";
  const analyzed = isWildcard
    ? packet.allowed_evidence_ids.filter((eid) => !excludedIds.has(eid))
    : proposal.analyzed_evidence_ids.map(resolve);

  const updates = proposal.work_updates.map((update) => {
    const claims = update.claims.map((claim) => ({
      ...claim,
      evidence_refs: claim.evidence_refs.map(resolve),
      metric: claim.metric
        ? {
            ...claim.metric,
            evidence_refs: claim.metric.evidence_refs.map(resolve),
          }
        : null,
    }));
    const skills = update.skills.map((skill) => ({
      ...skill,
      evidence_refs: skill.evidence_refs.map(resolve),
    }));
    const provenance = {
      ...update.provenance,
      evidence_refs: update.provenance.evidence_refs.map(resolve),
    };
    return {
      ...update,
      claims,
      skills,
      provenance,
    };
  });

  return AnalysisProposalSchema.parse({
    ...proposal,
    analyzed_evidence_ids: analyzed,
    excluded_evidence: excluded,
    work_updates: updates,
  });
}

function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function sourcePathKey(sourceId: string, relPath: string | null): string {
  return `${sourceId}\0${relPath === null ? "\u0001NULL" : relPath}`;
}

export function applyProposalData(
  store: StateStore,
  proposalInput: AnalysisProposal | Record<string, unknown>,
): PublicationResult {
  const parsed = AnalysisProposalSchema.safeParse(proposalInput);
  if (!parsed.success) {
    logger.warn("apply_proposal_failed", "invalid_proposal");
    throw new TracefolioError("invalid_proposal");
  }
  const proposal = parsed.data;
  safeStrings(proposal, store.config.policy);

  const project = store.config.registry.projects.find(
    (p) => p.project_id === proposal.project_id && p.enabled,
  );
  if (!project) {
    logger.warn("apply_proposal_failed", "unknown_project");
    throw new TracefolioError("unknown_project");
  }

  return store.withLock(project.project_id, () =>
    applyProposalLocked(store, project, proposal),
  );
}

function applyProposalLocked(
  store: StateStore,
  project: ProjectRoute,
  rawProposal: AnalysisProposal,
): PublicationResult {
  const ledger = store.readState(project.project_id);
  const proposalDigest = digest(rawProposal);
  if (Object.hasOwn(ledger.accepted_proposals, proposalDigest)) {
    logger.info("apply_proposal_noop");
    return {
      status: "noop",
      generation_id: ledger.accepted_proposals[proposalDigest],
    };
  }

  const packet = store.readPacket(rawProposal.packet_id);
  validatePacket(packet);

  if (
    packet.project_id !== rawProposal.project_id ||
    packet.packet_digest !== rawProposal.packet_digest ||
    packet.base_generation_id !== rawProposal.base_generation_id
  ) {
    logger.warn("apply_proposal_failed", "packet_mismatch");
    throw new TracefolioError("packet_mismatch");
  }

  if (
    ledger.collection_revision !== packet.collection_revision ||
    rawProposal.collection_revision !== ledger.collection_revision ||
    ledger.current_generation_id !== rawProposal.base_generation_id ||
    ledger.route_fingerprint !== projectFingerprint(store.config, project)
  ) {
    logger.warn("apply_proposal_failed", "stale_proposal");
    throw new TracefolioError("stale_proposal");
  }

  const allowed = new Set<string>(packet.allowed_evidence_ids);
  const packetEvidenceIds = new Set<string>(packet.evidence.map((e) => e.evidence_id));
  if (
    allowed.size !== packet.allowed_evidence_ids.length ||
    !setsEqual(packetEvidenceIds, allowed)
  ) {
    logger.warn("apply_proposal_failed", "packet_integrity");
    throw new TracefolioError("packet_integrity");
  }

  const evidence = new Map<string, EvidenceRecord>();
  for (const item of packet.evidence) {
    const original = store.readEvidence(item.evidence_id);
    if (
      canonicalJson(original) !== canonicalJson(item) ||
      item.project_id !== rawProposal.project_id
    ) {
      logger.warn("apply_proposal_failed", "packet_integrity");
      throw new TracefolioError("packet_integrity");
    }
    evidence.set(item.evidence_id, item);
  }

  for (const priorWork of packet.prior_works) {
    for (const ref of workEvidenceRefs(priorWork)) {
      if (!evidence.has(ref)) {
        const original = store.readEvidence(ref);
        if (original.project_id !== rawProposal.project_id) {
          logger.warn("apply_proposal_failed", "packet_integrity");
          throw new TracefolioError("packet_integrity");
        }
        evidence.set(ref, original);
      }
    }
  }

  const proposal = resolveProposal(rawProposal, packet);
  const accounted = [
    ...proposal.analyzed_evidence_ids,
    ...proposal.excluded_evidence.map((item) => item.evidence_id),
  ];
  const accountedSet = new Set<string>(accounted);
  if (accounted.length !== accountedSet.size || !setsEqual(accountedSet, allowed)) {
    logger.warn("apply_proposal_failed", "evidence_accounting");
    throw new TracefolioError("evidence_accounting");
  }

  const workIds = proposal.work_updates.map((w) => w.work_id);
  if (workIds.length !== new Set(workIds).size) {
    logger.warn("apply_proposal_failed", "duplicate_work");
    throw new TracefolioError("duplicate_work");
  }

  const generation = store.current(project.project_id, ledger);
  const works = new Map<string, WorkRecord>(
    generation ? generation.works.map((w) => [w.work_id, w]) : [],
  );
  const excluded = new Set<string>(proposal.excluded_evidence.map((item) => item.evidence_id));
  const prior = new Map<string, WorkRecord>(
    packet.prior_works.map((w) => [w.work_id, w]),
  );
  const activeSources = new Set<string>(project.sources.map((s) => s.source_id));
  const retracted = new Set<string>(Object.keys(ledger.retracted_evidence));
  const hasIdentity =
    store.config.author_emails.size > 0 || store.config.github_user_id !== null;

  for (const update of proposal.work_updates) {
    if (update.review_status !== "unreviewed") {
      logger.warn("apply_proposal_failed", "machine_review_forbidden");
      throw new TracefolioError("machine_review_forbidden");
    }

    const old = works.get(update.work_id);
    const priorRefs = old ? workEvidenceRefs(old) : new Set<string>();
    if (old) {
      const priorWork = prior.get(update.work_id);
      if (!priorWork || !setsEqual(workEvidenceRefs(priorWork), priorRefs)) {
        logger.warn("apply_proposal_failed", "prior_context_required");
        throw new TracefolioError("prior_context_required");
      }
    }

    const refs = workEvidenceRefs(update);
    for (const ref of refs) {
      if (!allowed.has(ref) && !priorRefs.has(ref)) {
        logger.warn("apply_proposal_failed", "foreign_evidence");
        throw new TracefolioError("foreign_evidence");
      }
    }
    for (const ref of refs) {
      if (excluded.has(ref)) {
        logger.warn("apply_proposal_failed", "excluded_evidence_reference");
        throw new TracefolioError("excluded_evidence_reference");
      }
    }
    for (const ref of refs) {
      if (retracted.has(ref)) {
        logger.warn("apply_proposal_failed", "evidence_retracted");
        throw new TracefolioError("evidence_retracted");
      }
    }

    if (
      update.analysis_status === "ready" &&
      update.claims.some((claim) => claim.status === "needs_review")
    ) {
      logger.warn("apply_proposal_failed", "unresolved_claim");
      throw new TracefolioError("unresolved_claim");
    }
    if (update.analysis_status === "ready" && refs.size === 0) {
      logger.warn("apply_proposal_failed", "ready_requires_evidence");
      throw new TracefolioError("ready_requires_evidence");
    }
    if (
      (update.implementation_status === "prototype" ||
        update.implementation_status === "implemented" ||
        update.implementation_status === "deployed") &&
      refs.size === 0
    ) {
      logger.warn("apply_proposal_failed", "implementation_requires_evidence");
      throw new TracefolioError("implementation_requires_evidence");
    }

    const reconciling = Boolean(
      old &&
        old.provenance.source_ids.some((sid) => ledger.reconciliation_sources.includes(sid)),
    );
    const mergedRefs =
      !old || reconciling ? new Set<string>(refs) : new Set<string>([...refs, ...priorRefs]);

    if (
      update.contribution === "self_authored" &&
      (!hasIdentity || ![...mergedRefs].some((ref) => evidence.get(ref)?.attribution === "self"))
    ) {
      logger.warn("apply_proposal_failed", "ownership_unverified");
      throw new TracefolioError("ownership_unverified");
    }
    if (
      update.contribution === "collaborative" &&
      (!hasIdentity ||
        ![...mergedRefs].some((ref) => {
          const attr = evidence.get(ref)?.attribution;
          return attr === "self" || attr === "shared";
        }))
    ) {
      logger.warn("apply_proposal_failed", "ownership_unverified");
      throw new TracefolioError("ownership_unverified");
    }
    if (
      update.implementation_status === "deployed" &&
      ![...mergedRefs].some((ref) => {
        const etype = evidence.get(ref)?.evidence_type;
        return etype === "deployment" || etype === "user_note";
      })
    ) {
      logger.warn("apply_proposal_failed", "deployment_unverified");
      throw new TracefolioError("deployment_unverified");
    }

    for (const claim of update.claims) {
      if (
        claim.status === "user_asserted" &&
        !claim.evidence_refs.some((ref) => evidence.get(ref)?.origin === "user_note")
      ) {
        logger.warn("apply_proposal_failed", "assertion_unverified");
        throw new TracefolioError("assertion_unverified");
      }
      if (
        claim.metric &&
        !claim.metric.evidence_refs.some((ref) => {
          const etype = evidence.get(ref)?.evidence_type;
          return etype === "measurement" || etype === "user_note";
        })
      ) {
        logger.warn("apply_proposal_failed", "measurement_unverified");
        throw new TracefolioError("measurement_unverified");
      }
    }

    const sourceIds = new Set<string>();
    for (const ref of mergedRefs) {
      const ev = evidence.get(ref);
      if (ev) {
        sourceIds.add(ev.source_id);
      }
    }
    if (
      [...sourceIds].some((sid) => !activeSources.has(sid)) ||
      update.provenance.source_ids.some((sid) => !sourceIds.has(sid))
    ) {
      logger.warn("apply_proposal_failed", "evidence_source_out_of_scope");
      throw new TracefolioError("evidence_source_out_of_scope");
    }

    const oldPackets = new Set<string>(old ? old.provenance.packet_ids : []);
    const allowedPackets = new Set<string>([...oldPackets, packet.packet_id]);
    if (update.provenance.packet_ids.some((pid) => !allowedPackets.has(pid))) {
      logger.warn("apply_proposal_failed", "foreign_packet_reference");
      throw new TracefolioError("foreign_packet_reference");
    }

    for (const collectionId of update.provenance.collection_ids) {
      const data = store.readJson(
        store.safePath("collections", `${logicalId(collectionId)}.json`),
      );
      if (
        typeof data !== "object" ||
        data === null ||
        Array.isArray(data) ||
        !Object.hasOwn(data, "project_id") ||
        (data as Record<string, unknown>).project_id !== project.project_id
      ) {
        logger.warn("apply_proposal_failed", "foreign_collection_reference");
        throw new TracefolioError("foreign_collection_reference");
      }
    }

    const record = WorkRecordSchema.parse({
      ...update,
      project_id: project.project_id,
      record_revision: old ? old.record_revision + 1 : 1,
      review_status: "unreviewed",
      provenance: ProvenanceSchema.parse({
        source_ids: [...sourceIds].sort(compareCodePoints),
        evidence_refs: [...mergedRefs].sort(compareCodePoints),
        collection_ids: update.provenance.collection_ids,
        packet_ids: [...allowedPackets].sort(compareCodePoints),
      }),
    });
    works.set(update.work_id, record);
  }

  ledger.pending_analysis = ledger.pending_analysis.filter((ref) => !allowed.has(ref));
  for (const ref of proposal.analyzed_evidence_ids) {
    if (Object.hasOwn(ledger.analysis_exclusions, ref)) {
      delete ledger.analysis_exclusions[ref];
    }
  }
  for (const item of proposal.excluded_evidence) {
    ledger.analysis_exclusions[item.evidence_id] = item.reason;
  }

  for (const workId of workIds) {
    if (!ledger.invalidated_work_ids.includes(workId)) {
      continue;
    }
    const refs = new Set<string>(workEvidenceRefs(works.get(workId)!));
    const priorWork = prior.get(workId);
    if (priorWork) {
      for (const ref of workEvidenceRefs(priorWork)) {
        refs.add(ref);
      }
    }
    const affectedPaths = new Set<string>();
    const affectedSourceIds = new Set<string>();
    for (const ref of refs) {
      const ev = evidence.get(ref);
      if (ev) {
        affectedPaths.add(sourcePathKey(ev.source_id, ev.source_relative_path));
        affectedSourceIds.add(ev.source_id);
      }
    }
    const pendingRelated = ledger.pending_analysis.some((r) => {
      const ev = store.readEvidence(r);
      return affectedPaths.has(sourcePathKey(ev.source_id, ev.source_relative_path));
    });
    const settledSources = [...affectedSourceIds].every(
      (sid) => !Object.hasOwn(ledger.sources, sid) || sourceIsSettled(ledger.sources[sid]),
    );
    if (!pendingRelated && settledSources) {
      ledger.invalidated_work_ids = ledger.invalidated_work_ids.filter((id) => id !== workId);
      if (Object.hasOwn(ledger.review_evidence_by_work, workId)) {
        delete ledger.review_evidence_by_work[workId];
      }
    }
  }

  const pendingSources = new Set<string>(
    ledger.pending_analysis.map((ref) => store.readEvidence(ref).source_id),
  );
  const invalidatedSources = new Set<string>();
  for (const wid of ledger.invalidated_work_ids) {
    const w = works.get(wid);
    if (w) {
      for (const sid of w.provenance.source_ids) {
        invalidatedSources.add(sid);
      }
    }
  }
  ledger.reconciliation_sources = ledger.reconciliation_sources.filter(
    (sid) => pendingSources.has(sid) || invalidatedSources.has(sid),
  );

  const coverage = computeLedgerCoverage(ledger);
  const configured = new Set<string>(
    project.sources.flatMap((s) => s.work_units.map((u) => u.work_id)),
  );
  const unknowns: string[] = [];
  if (
    [...configured].some((wid) => !works.has(wid)) ||
    [...works.values()].some((w) => w.analysis_status !== "ready")
  ) {
    coverage.state = "partial";
    unknowns.push("Some configured or existing work items are not fully analyzed.");
  }

  const sortedWorkIds = [...works.keys()].sort(compareCodePoints);
  const projectRecord = ProjectRecordSchema.parse({
    project_id: project.project_id,
    record_revision: generation ? generation.project.record_revision + 1 : 1,
    title: sanitizeText(project.title, store.config.policy).text,
    summary: proposal.project_summary,
    source_ids: [...activeSources].sort(compareCodePoints),
    work_ids: sortedWorkIds,
    evidence_ids: ledger.evidence_ids,
    coverage,
    unknowns,
  });

  const result = store.publishLocked(
    project.project_id,
    packet.base_generation_id,
    projectRecord,
    sortedWorkIds.map((key) => works.get(key)!),
    ledger,
    { proposalDigest },
  );
  logger.info("apply_proposal_published");
  return result;
}
