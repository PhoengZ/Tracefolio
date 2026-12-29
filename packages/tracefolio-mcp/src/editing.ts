import { randomUUID } from "node:crypto";
import { compareCodePoints, digest, evidenceDigestBody } from "./canonical.js";
import { utcNow } from "./contracts/common.js";
import { EvidenceRecordSchema, type EvidenceRecord } from "./contracts/evidence.js";
import {
  ClaimSchema,
  ProvenanceSchema,
  SkillSchema,
  type Claim,
  type ProjectRecord,
  type Skill,
  type WorkRecord,
} from "./contracts/knowledge.js";
import type { ProjectRoute } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { createLogger } from "./logger.js";
import { sanitizeText, type PrivacyPolicy } from "./privacy.js";
import { logicalId, workEvidenceRefs, type StateStore } from "./state.js";

const logger = createLogger("editing");

export type UserEvidenceType = "user_note" | "measurement" | "deployment";
export type ContributionLevel = "self_authored" | "collaborative" | "unverified";
export type ImplementationStatus = "unknown" | "prototype" | "implemented" | "deployed";
export type AnalysisStatus = "ready" | "partial" | "pending";
export type ReviewStatus = "unreviewed" | "user_reviewed";

const USER_EVIDENCE_TYPES = new Set<string>(["user_note", "measurement", "deployment"]);
const QUALIFYING_METRIC_TYPES = new Set<string>(["measurement", "user_note"]);
const CONTRIBUTION_LEVELS = new Set<string>(["self_authored", "collaborative", "unverified"]);
const IMPLEMENTATION_STATUSES = new Set<string>(["unknown", "prototype", "implemented", "deployed"]);
const ANALYSIS_STATUSES = new Set<string>(["ready", "partial", "pending"]);
const REVIEW_STATUSES = new Set<string>(["unreviewed", "user_reviewed"]);

export interface AddEvidenceOptions {
  payload: string;
  evidenceType?: UserEvidenceType;
  sourceId?: string | null;
  relativePath?: string | null;
  supersedesEvidenceId?: string | null;
  reason?: string;
}

export interface AddEvidenceResult {
  status: "added" | "updated";
  project_id: string;
  evidence_id: string;
  supersedes_evidence_id: string | null;
  evidence_type: string;
  affected_work_ids: string[];
  generation_id: string | null;
}

export interface UpdateEvidenceOptions {
  payload: string;
  evidenceType?: UserEvidenceType | null;
  reason?: string;
}

export interface RetractEvidenceOptions {
  reason?: string;
}

export interface RetractEvidenceResult {
  status: "retracted";
  project_id: string;
  evidence_id: string;
  affected_work_ids: string[];
  generation_id: string | null;
}

export interface AmendWorkOptions {
  title?: string | null;
  problem?: string | null;
  actions?: string[] | null;
  skills?: Array<Record<string, unknown>> | null;
  claims?: Array<Record<string, unknown>> | null;
  contribution?: ContributionLevel | null;
  implementationStatus?: ImplementationStatus | null;
  analysisStatus?: AnalysisStatus | null;
  unknowns?: string[] | null;
  projectSummary?: string | null;
  reviewStatus?: ReviewStatus;
  reason?: string;
}

export interface AmendWorkResult {
  status: "amended";
  project_id: string;
  work_id: string;
  record_revision: number;
  review_status: ReviewStatus;
  previous_generation_id: string;
  generation_id: string;
}

export interface ReviewWorkOptions {
  reviewStatus?: ReviewStatus;
  reason?: string;
}

export interface ReviewWorkResult {
  status: "reviewed" | "noop";
  project_id: string;
  work_id: string;
  record_revision: number;
  review_status: ReviewStatus;
  generation_id: string;
}

export interface ReopenWorkOptions {
  reason?: string;
}

export interface ReopenWorkResult {
  status: "reopened";
  project_id: string;
  work_id: string;
  record_revision: number;
  review_status: "unreviewed";
  generation_id: string;
}

export interface RemoveWorkOptions {
  reason?: string;
}

export interface RemoveWorkResult {
  status: "removed";
  project_id: string;
  work_id: string;
  previous_generation_id: string;
  generation_id: string;
}

function requireProject(store: StateStore, projectId: string): ProjectRoute {
  logicalId(projectId);
  const project = store.config.registry.projects.find(
    (p) => p.project_id === projectId && p.enabled,
  );
  if (!project) {
    throw new TracefolioError("unknown_project", `Enabled project '${projectId}' not found.`);
  }
  return project;
}

function sanitizeRecursive(value: unknown, policy: PrivacyPolicy): unknown {
  if (typeof value === "string") {
    return sanitizeText(value, policy).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRecursive(item, policy));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeRecursive(v, policy);
    }
    return out;
  }
  return value;
}

function buildUserEvidence(params: {
  projectId: string;
  sourceId: string;
  payload: string;
  evidenceType: UserEvidenceType;
  policy: PrivacyPolicy;
  relativePath?: string | null;
  supersedesEvidenceId?: string | null;
}): EvidenceRecord {
  const cleanPayload = sanitizeText(params.payload.trim(), params.policy);
  if (!cleanPayload.text) {
    throw new TracefolioError("invalid_evidence", "Evidence payload must be non-empty.");
  }

  let safePath: string | null = null;
  if (params.relativePath) {
    const rawRel = params.relativePath.trim();
    if (
      rawRel.startsWith("/") ||
      rawRel.startsWith("\\") ||
      rawRel.includes("\\") ||
      rawRel.includes(":") ||
      rawRel.split("/").includes("..") ||
      rawRel.includes("\0")
    ) {
      throw new TracefolioError(
        "invalid_evidence",
        "relative_path must be a safe relative POSIX path.",
      );
    }
    safePath = sanitizeText(rawRel, params.policy).text;
  }

  const revision = `user-note-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const record = EvidenceRecordSchema.parse({
    evidence_id: "pending",
    content_digest: "pending",
    project_id: params.projectId,
    source_id: params.sourceId,
    origin: "user_note",
    revision,
    source_relative_path: safePath,
    payload: cleanPayload.text,
    attribution: "self",
    evidence_type: params.evidenceType,
    completeness: "complete",
    redactions: cleanPayload.redactions,
    normalization: null,
    cells: [],
    supersedes_evidence_id: params.supersedesEvidenceId ?? null,
  });

  const hashed = digest(evidenceDigestBody(record));
  record.evidence_id = `ev-${hashed}`;
  record.content_digest = hashed;
  return record;
}

function rewriteWorkEvidenceRef(
  work: WorkRecord,
  oldId: string,
  newId: string,
): [WorkRecord, boolean] {
  let changed = false;

  const swap = (refs: readonly string[]): string[] => {
    const out: string[] = [];
    for (const ref of refs) {
      if (ref === oldId) {
        changed = true;
        if (!out.includes(newId)) {
          out.push(newId);
        }
      } else if (!out.includes(ref)) {
        out.push(ref);
      }
    }
    return out;
  };

  const claims: Claim[] = work.claims.map((claim) => {
    const metric = claim.metric
      ? { ...claim.metric, evidence_refs: swap(claim.metric.evidence_refs) }
      : null;
    return {
      ...claim,
      evidence_refs: swap(claim.evidence_refs),
      metric,
    };
  });

  const skills: Skill[] = work.skills.map((skill) => ({
    ...skill,
    evidence_refs: swap(skill.evidence_refs),
  }));

  const prov = {
    ...structuredClone(work.provenance),
    evidence_refs: swap(work.provenance.evidence_refs).sort(compareCodePoints),
  };

  if (!changed) {
    return [work, false];
  }

  const updated: WorkRecord = {
    ...structuredClone(work),
    claims,
    skills,
    provenance: prov,
    record_revision: work.record_revision + 1,
    generated_at: utcNow(),
  };
  return [updated, true];
}

function stripRetractedFromWork(
  store: StateStore,
  work: WorkRecord,
  retractedId: string,
  reason: string,
): [WorkRecord, boolean] {
  if (!workEvidenceRefs(work).has(retractedId)) {
    return [work, false];
  }

  const droppedMetricClaims: string[] = [];
  const claims: Claim[] = [];

  for (const claim of work.claims) {
    const keptRefs = claim.evidence_refs.filter((r) => r !== retractedId);
    if (keptRefs.length === 0) {
      continue;
    }
    let metric = claim.metric;
    if (metric !== null) {
      const keptMetricRefs = metric.evidence_refs.filter((r) => r !== retractedId);
      const hasQualifying = keptMetricRefs.some((r) =>
        QUALIFYING_METRIC_TYPES.has(store.readEvidence(r).evidence_type),
      );
      if (keptMetricRefs.length > 0 && hasQualifying) {
        metric = { ...metric, evidence_refs: keptMetricRefs };
      } else {
        metric = null;
        droppedMetricClaims.push(claim.claim_id);
      }
    }
    claims.push({
      ...claim,
      evidence_refs: keptRefs,
      metric,
    });
  }

  const skills: Skill[] = [];
  for (const skill of work.skills) {
    const kept = skill.evidence_refs.filter((r) => r !== retractedId);
    if (kept.length > 0) {
      skills.push({ ...skill, evidence_refs: kept });
    }
  }

  const provRefSet = new Set(work.provenance.evidence_refs.filter((r) => r !== retractedId));
  for (const c of claims) {
    for (const r of c.evidence_refs) provRefSet.add(r);
    if (c.metric) {
      for (const r of c.metric.evidence_refs) provRefSet.add(r);
    }
  }
  for (const s of skills) {
    for (const r of s.evidence_refs) provRefSet.add(r);
  }
  const provRefs = [...provRefSet].sort(compareCodePoints);

  const unknowns = [...work.unknowns];
  const note = `Evidence ${retractedId} was retracted (${reason}); verify remaining claims.`;
  if (!unknowns.includes(note)) {
    unknowns.push(note);
  }
  if (droppedMetricClaims.length > 0) {
    const sortedDropped = [...droppedMetricClaims].sort(compareCodePoints);
    const mNote =
      `Metric removed from claim(s) ${sortedDropped.join(", ")} because no ` +
      "measurement/user_note evidence remained after retraction.";
    if (!unknowns.includes(mNote)) {
      unknowns.push(mNote);
    }
  }

  const updated: WorkRecord = {
    ...structuredClone(work),
    claims,
    skills,
    provenance: {
      ...structuredClone(work.provenance),
      evidence_refs: provRefs,
    },
    review_status: "unreviewed",
    analysis_status: "partial",
    unknowns,
    record_revision: work.record_revision + 1,
    generated_at: utcNow(),
  };
  return [updated, true];
}

function projectReviewStatus(works: readonly WorkRecord[]): ReviewStatus {
  if (works.length > 0 && works.every((w) => w.review_status === "user_reviewed")) {
    return "user_reviewed";
  }
  return "unreviewed";
}

function logAndRethrow(action: string, err: unknown): never {
  if (err instanceof TracefolioError) {
    logger.warn(action, err.code);
  } else {
    logger.error(action, "unexpected_error");
  }
  throw err;
}

export function addEvidence(
  store: StateStore,
  projectId: string,
  options: AddEvidenceOptions,
): AddEvidenceResult {
  const actionLabel = options.supersedesEvidenceId ? "update_evidence" : "add_evidence";
  try {
    const project = requireProject(store, projectId);
    const evidenceType = options.evidenceType ?? "user_note";
    if (!USER_EVIDENCE_TYPES.has(evidenceType)) {
      throw new TracefolioError(
        "invalid_evidence_type",
        "User-supplied evidence must have evidence_type in {'user_note', 'measurement', 'deployment'}.",
      );
    }

    const activeSourceIds = new Set(project.sources.map((s) => s.source_id));
    const resolvedSourceId = options.sourceId || project.sources[0]?.source_id;
    if (!resolvedSourceId || !activeSourceIds.has(resolvedSourceId)) {
      throw new TracefolioError(
        "unknown_source",
        `Source '${resolvedSourceId ?? ""}' is not configured on '${projectId}'.`,
      );
    }

    const supersedesEvidenceId = options.supersedesEvidenceId ?? null;
    const reason = options.reason ?? "";

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      if (supersedesEvidenceId) {
        const old = store.readEvidence(supersedesEvidenceId);
        if (old.project_id !== projectId) {
          throw new TracefolioError(
            "foreign_evidence",
            "Superseded evidence belongs to another project.",
          );
        }
        if (old.origin !== "user_note") {
          throw new TracefolioError(
            "immutable_source_evidence",
            "Only user_note evidence can be superseded directly; add a new user_note alongside code evidence instead.",
          );
        }
        if (Object.hasOwn(ledger.retracted_evidence, supersedesEvidenceId)) {
          throw new TracefolioError(
            "evidence_retracted",
            "Cannot supersede already retracted evidence.",
          );
        }
        if (Object.hasOwn(ledger.superseded_evidence, supersedesEvidenceId)) {
          throw new TracefolioError(
            "evidence_superseded",
            "Evidence was already superseded; update the latest superseding evidence_id instead.",
          );
        }
      }

      const record = buildUserEvidence({
        projectId,
        sourceId: resolvedSourceId,
        payload: options.payload,
        evidenceType,
        policy: store.config.policy,
        relativePath: options.relativePath ?? null,
        supersedesEvidenceId,
      });
      store.putEvidence(record);
      if (!ledger.evidence_ids.includes(record.evidence_id)) {
        ledger.evidence_ids.push(record.evidence_id);
      }

      const generation = store.current(projectId, ledger);
      let newGenerationId: string | null = generation ? generation.generation_id : null;
      const rewrittenWorkIds: string[] = [];

      if (supersedesEvidenceId) {
        ledger.superseded_evidence[supersedesEvidenceId] = record.evidence_id;
        ledger.pending_analysis = ledger.pending_analysis.filter(
          (eid) => eid !== supersedesEvidenceId,
        );
        for (const [wk, refs] of Object.entries(ledger.review_evidence_by_work)) {
          if (refs.includes(supersedesEvidenceId)) {
            ledger.review_evidence_by_work[wk] = Array.from(
              new Set(refs.map((r) => (r === supersedesEvidenceId ? record.evidence_id : r))),
            );
          }
        }

        if (generation !== null) {
          const nextWorks: WorkRecord[] = [];
          for (const work of generation.works) {
            const [rewritten, didChange] = rewriteWorkEvidenceRef(
              work,
              supersedesEvidenceId,
              record.evidence_id,
            );
            if (didChange) {
              rewrittenWorkIds.push(work.work_id);
            }
            nextWorks.push(rewritten);
          }
          if (rewrittenWorkIds.length > 0) {
            const nextProject: ProjectRecord = {
              ...structuredClone(generation.project),
              record_revision: generation.project.record_revision + 1,
              evidence_ids: [...ledger.evidence_ids],
              review_status: projectReviewStatus(nextWorks),
              generated_at: utcNow(),
            };
            ledger.edit_history.push({
              timestamp: utcNow(),
              action: "update_evidence",
              evidence_id: record.evidence_id,
              supersedes_evidence_id: supersedesEvidenceId,
              affected_work_ids: rewrittenWorkIds,
              reason: reason ? sanitizeText(reason, store.config.policy).text : "",
            });
            const pub = store.publishLocked(
              projectId,
              generation.generation_id,
              nextProject,
              nextWorks,
              ledger,
            );
            newGenerationId = pub.generation_id;
            logger.info("update_evidence");
            return {
              status: "updated",
              project_id: projectId,
              evidence_id: record.evidence_id,
              supersedes_evidence_id: supersedesEvidenceId,
              evidence_type: record.evidence_type,
              affected_work_ids: rewrittenWorkIds,
              generation_id: newGenerationId,
            };
          }
        }
      }

      ledger.edit_history.push({
        timestamp: utcNow(),
        action: supersedesEvidenceId ? "update_evidence" : "add_evidence",
        evidence_id: record.evidence_id,
        supersedes_evidence_id: supersedesEvidenceId,
        reason: reason ? sanitizeText(reason, store.config.policy).text : "",
      });
      store.saveState(projectId, ledger);
      logger.info(actionLabel);
      return {
        status: supersedesEvidenceId ? "updated" : "added",
        project_id: projectId,
        evidence_id: record.evidence_id,
        supersedes_evidence_id: supersedesEvidenceId,
        evidence_type: record.evidence_type,
        affected_work_ids: rewrittenWorkIds,
        generation_id: newGenerationId,
      };
    });
  } catch (err) {
    logAndRethrow(actionLabel, err);
  }
}

export function updateEvidence(
  store: StateStore,
  projectId: string,
  evidenceId: string,
  options: UpdateEvidenceOptions,
): AddEvidenceResult {
  try {
    requireProject(store, projectId);
    const old = store.readEvidence(evidenceId);
    if (old.project_id !== projectId) {
      throw new TracefolioError("foreign_evidence", "Evidence belongs to another project.");
    }
    if (old.origin !== "user_note") {
      throw new TracefolioError(
        "immutable_source_evidence",
        "Collected code/snapshot evidence is immutable; only user_note evidence can be updated directly.",
      );
    }
    const targetType = (options.evidenceType ||
      (USER_EVIDENCE_TYPES.has(old.evidence_type)
        ? old.evidence_type
        : "user_note")) as UserEvidenceType;

    return addEvidence(store, projectId, {
      payload: options.payload,
      evidenceType: targetType,
      sourceId: old.source_id,
      relativePath: old.source_relative_path,
      supersedesEvidenceId: evidenceId,
      reason: options.reason ?? "",
    });
  } catch (err) {
    logAndRethrow("update_evidence", err);
  }
}

export function retractEvidence(
  store: StateStore,
  projectId: string,
  evidenceId: string,
  options: RetractEvidenceOptions = {},
): RetractEvidenceResult {
  try {
    requireProject(store, projectId);
    const rec = store.readEvidence(evidenceId);
    if (rec.project_id !== projectId) {
      throw new TracefolioError("foreign_evidence", "Evidence belongs to another project.");
    }
    const safeReason = sanitizeText(options.reason || "user_retracted", store.config.policy).text;

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      ledger.retracted_evidence[evidenceId] = safeReason;
      ledger.pending_analysis = ledger.pending_analysis.filter((eid) => eid !== evidenceId);

      for (const wk of Object.keys(ledger.review_evidence_by_work)) {
        const kept = ledger.review_evidence_by_work[wk].filter((r) => r !== evidenceId);
        if (kept.length > 0) {
          ledger.review_evidence_by_work[wk] = kept;
        } else {
          delete ledger.review_evidence_by_work[wk];
        }
      }

      const generation = store.current(projectId, ledger);
      const affected: string[] = [];
      let newGenerationId: string | null = generation ? generation.generation_id : null;

      if (generation !== null) {
        const nextWorks: WorkRecord[] = [];
        for (const work of generation.works) {
          const [cleaned, didChange] = stripRetractedFromWork(store, work, evidenceId, safeReason);
          if (didChange) {
            affected.push(work.work_id);
          }
          nextWorks.push(cleaned);
        }
        if (affected.length > 0) {
          const nextProject: ProjectRecord = {
            ...structuredClone(generation.project),
            record_revision: generation.project.record_revision + 1,
            review_status: projectReviewStatus(nextWorks),
            generated_at: utcNow(),
          };
          ledger.edit_history.push({
            timestamp: utcNow(),
            action: "retract_evidence",
            evidence_id: evidenceId,
            affected_work_ids: affected,
            reason: safeReason,
          });
          const pub = store.publishLocked(
            projectId,
            generation.generation_id,
            nextProject,
            nextWorks,
            ledger,
          );
          newGenerationId = pub.generation_id;
          logger.info("retract_evidence");
          return {
            status: "retracted",
            project_id: projectId,
            evidence_id: evidenceId,
            affected_work_ids: affected,
            generation_id: newGenerationId,
          };
        }
      }

      ledger.edit_history.push({
        timestamp: utcNow(),
        action: "retract_evidence",
        evidence_id: evidenceId,
        affected_work_ids: affected,
        reason: safeReason,
      });
      store.saveState(projectId, ledger);
      logger.info("retract_evidence");
      return {
        status: "retracted",
        project_id: projectId,
        evidence_id: evidenceId,
        affected_work_ids: affected,
        generation_id: newGenerationId,
      };
    });
  } catch (err) {
    logAndRethrow("retract_evidence", err);
  }
}

export function amendWork(
  store: StateStore,
  projectId: string,
  workId: string,
  options: AmendWorkOptions = {},
): AmendWorkResult {
  try {
    const project = requireProject(store, projectId);
    logicalId(workId);
    const policy = store.config.policy;
    const activeSources = new Set(project.sources.map((s) => s.source_id));
    const reviewStatus = options.reviewStatus ?? "user_reviewed";
    if (!REVIEW_STATUSES.has(reviewStatus)) {
      throw new TracefolioError("invalid_arguments", "Invalid review_status.");
    }
    const reason = options.reason ?? "";

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      const generation = store.current(projectId, ledger);
      if (generation === null) {
        throw new TracefolioError(
          "no_generation",
          `Project '${projectId}' has no published generation yet.`,
        );
      }

      const worksById = new Map<string, WorkRecord>();
      for (const w of generation.works) {
        worksById.set(w.work_id, structuredClone(w));
      }
      const old = worksById.get(workId);
      if (!old) {
        throw new TracefolioError(
          "unknown_work",
          `Work '${workId}' not found in project '${projectId}'.`,
        );
      }

      const updates: Partial<WorkRecord> = {};
      if (options.title !== undefined && options.title !== null) {
        const cleanTitle = sanitizeText(options.title.trim(), policy).text;
        if (!cleanTitle) {
          throw new TracefolioError("invalid_arguments", "title must be non-empty.");
        }
        updates.title = cleanTitle;
      }
      if (options.problem !== undefined && options.problem !== null) {
        updates.problem = sanitizeText(options.problem, policy).text;
      }
      if (options.actions !== undefined && options.actions !== null) {
        updates.actions = options.actions.map((a) => sanitizeText(a, policy).text);
      }
      if (options.unknowns !== undefined && options.unknowns !== null) {
        updates.unknowns = options.unknowns.map((u) => sanitizeText(u, policy).text);
      }
      if (options.contribution !== undefined && options.contribution !== null) {
        if (!CONTRIBUTION_LEVELS.has(options.contribution)) {
          throw new TracefolioError("invalid_arguments", "Invalid contribution.");
        }
        updates.contribution = options.contribution;
      }
      if (options.implementationStatus !== undefined && options.implementationStatus !== null) {
        if (!IMPLEMENTATION_STATUSES.has(options.implementationStatus)) {
          throw new TracefolioError("invalid_arguments", "Invalid implementation_status.");
        }
        updates.implementation_status = options.implementationStatus;
      }
      if (options.analysisStatus !== undefined && options.analysisStatus !== null) {
        if (!ANALYSIS_STATUSES.has(options.analysisStatus)) {
          throw new TracefolioError("invalid_arguments", "Invalid analysis_status.");
        }
        updates.analysis_status = options.analysisStatus;
      }

      const skillsProvided = options.skills !== undefined && options.skills !== null;
      if (skillsProvided) {
        const sanitizedSkills = sanitizeRecursive(options.skills, policy);
        if (!Array.isArray(sanitizedSkills)) {
          throw new TracefolioError("invalid_arguments", "Invalid skills payload.");
        }
        try {
          updates.skills = sanitizedSkills.map((s) => SkillSchema.parse(s));
        } catch {
          throw new TracefolioError("invalid_arguments", "Invalid skills payload.");
        }
      }

      const claimsProvided = options.claims !== undefined && options.claims !== null;
      if (claimsProvided) {
        const sanitizedClaims = sanitizeRecursive(options.claims, policy);
        if (!Array.isArray(sanitizedClaims)) {
          throw new TracefolioError("invalid_arguments", "Invalid claims payload.");
        }
        try {
          const parsedClaims = sanitizedClaims.map((c) => ClaimSchema.parse(c));
          const claimIds = parsedClaims.map((c) => c.claim_id);
          if (claimIds.length !== new Set(claimIds).size) {
            throw new Error("Duplicate claim");
          }
          updates.claims = parsedClaims;
        } catch {
          throw new TracefolioError("invalid_arguments", "Invalid claims payload.");
        }
      }

      const candidate: WorkRecord = {
        ...old,
        ...updates,
        review_status: reviewStatus,
      };

      const explicitRefs = new Set<string>();
      for (const claim of candidate.claims) {
        for (const r of claim.evidence_refs) explicitRefs.add(r);
        if (claim.metric) {
          for (const r of claim.metric.evidence_refs) explicitRefs.add(r);
        }
      }
      for (const skill of candidate.skills) {
        for (const r of skill.evidence_refs) explicitRefs.add(r);
      }

      let allRefs: Set<string>;
      if (claimsProvided || skillsProvided) {
        allRefs = explicitRefs;
      } else {
        allRefs = new Set<string>(explicitRefs);
        for (const r of candidate.provenance.evidence_refs) {
          if (!Object.hasOwn(ledger.retracted_evidence, r)) {
            allRefs.add(r);
          }
        }
      }

      const loadedEvidence = new Map<string, EvidenceRecord>();
      for (const ref of allRefs) {
        if (Object.hasOwn(ledger.retracted_evidence, ref)) {
          throw new TracefolioError("evidence_retracted", `Evidence '${ref}' has been retracted.`);
        }
        const ev = store.readEvidence(ref);
        if (ev.project_id !== projectId) {
          throw new TracefolioError(
            "foreign_evidence",
            `Evidence '${ref}' belongs to another project.`,
          );
        }
        loadedEvidence.set(ref, ev);
      }

      for (const claim of candidate.claims) {
        if (
          claim.metric &&
          !claim.metric.evidence_refs.some((r) => {
            const ev = loadedEvidence.get(r);
            return ev !== undefined && QUALIFYING_METRIC_TYPES.has(ev.evidence_type);
          })
        ) {
          throw new TracefolioError(
            "measurement_unverified",
            "Metric must reference at least one 'measurement' or 'user_note' evidence record.",
          );
        }
      }

      const sourceIdSet = new Set<string>();
      for (const r of allRefs) {
        const sid = loadedEvidence.get(r)!.source_id;
        if (activeSources.has(sid)) {
          sourceIdSet.add(sid);
        }
      }
      const nextProv = ProvenanceSchema.parse({
        source_ids: [...sourceIdSet].sort(compareCodePoints),
        evidence_refs: [...allRefs].sort(compareCodePoints),
        collection_ids: [...old.provenance.collection_ids],
        packet_ids: [...old.provenance.packet_ids],
      });

      const amended: WorkRecord = {
        ...candidate,
        provenance: nextProv,
        record_revision: old.record_revision + 1,
        generated_at: utcNow(),
      };
      worksById.set(workId, amended);

      if (reviewStatus === "user_reviewed" && ledger.invalidated_work_ids.includes(workId)) {
        ledger.invalidated_work_ids = ledger.invalidated_work_ids.filter((w) => w !== workId);
        delete ledger.review_evidence_by_work[workId];
      }

      const orderedWorks = [...worksById.keys()]
        .sort(compareCodePoints)
        .map((k) => worksById.get(k)!);

      const nextSummary =
        options.projectSummary !== undefined &&
        options.projectSummary !== null &&
        options.projectSummary.trim()
          ? sanitizeText(options.projectSummary.trim(), policy).text
          : generation.project.summary;

      const nextProject: ProjectRecord = {
        ...structuredClone(generation.project),
        summary: nextSummary,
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
        new_revision: amended.record_revision,
        review_status: reviewStatus,
        reason: reason ? sanitizeText(reason, policy).text : "",
      });

      const pub = store.publishLocked(
        projectId,
        generation.generation_id,
        nextProject,
        orderedWorks,
        ledger,
      );
      logger.info("amend_work");
      return {
        status: "amended",
        project_id: projectId,
        work_id: workId,
        record_revision: amended.record_revision,
        review_status: amended.review_status,
        previous_generation_id: generation.generation_id,
        generation_id: pub.generation_id,
      };
    });
  } catch (err) {
    logAndRethrow("amend_work", err);
  }
}

export function reviewWork(
  store: StateStore,
  projectId: string,
  workId: string,
  options: ReviewWorkOptions = {},
): ReviewWorkResult {
  try {
    requireProject(store, projectId);
    logicalId(workId);
    const reviewStatus = options.reviewStatus ?? "user_reviewed";
    if (!REVIEW_STATUSES.has(reviewStatus)) {
      throw new TracefolioError("invalid_arguments", "Invalid review_status.");
    }
    const reason = options.reason ?? "";

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      const generation = store.current(projectId, ledger);
      if (generation === null) {
        throw new TracefolioError(
          "no_generation",
          `Project '${projectId}' has no published generation yet.`,
        );
      }
      if (reviewStatus === "user_reviewed" && ledger.invalidated_work_ids.includes(workId)) {
        throw new TracefolioError(
          "work_invalidated",
          `Work '${workId}' is invalidated after source changes; re-analyze or amend before confirming.`,
        );
      }

      const worksById = new Map<string, WorkRecord>();
      for (const w of generation.works) {
        worksById.set(w.work_id, structuredClone(w));
      }
      const work = worksById.get(workId);
      if (!work) {
        throw new TracefolioError(
          "unknown_work",
          `Work '${workId}' not found in project '${projectId}'.`,
        );
      }
      if (work.review_status === reviewStatus) {
        logger.info("review_work_noop");
        return {
          status: "noop",
          project_id: projectId,
          work_id: workId,
          record_revision: work.record_revision,
          review_status: work.review_status,
          generation_id: generation.generation_id,
        };
      }

      work.review_status = reviewStatus;
      work.record_revision += 1;
      work.generated_at = utcNow();

      const ordered = [...worksById.keys()].sort(compareCodePoints).map((k) => worksById.get(k)!);
      const nextProject: ProjectRecord = {
        ...structuredClone(generation.project),
        record_revision: generation.project.record_revision + 1,
        review_status: projectReviewStatus(ordered),
        generated_at: utcNow(),
      };

      ledger.edit_history.push({
        timestamp: utcNow(),
        action: "review_work",
        work_id: workId,
        review_status: reviewStatus,
        reason: reason ? sanitizeText(reason, store.config.policy).text : "",
      });

      const pub = store.publishLocked(
        projectId,
        generation.generation_id,
        nextProject,
        ordered,
        ledger,
      );
      logger.info("review_work");
      return {
        status: "reviewed",
        project_id: projectId,
        work_id: workId,
        record_revision: work.record_revision,
        review_status: work.review_status,
        generation_id: pub.generation_id,
      };
    });
  } catch (err) {
    logAndRethrow("review_work", err);
  }
}

export function reopenWork(
  store: StateStore,
  projectId: string,
  workId: string,
  options: ReopenWorkOptions = {},
): ReopenWorkResult {
  try {
    requireProject(store, projectId);
    logicalId(workId);
    const reason = options.reason ?? "";

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      const generation = store.current(projectId, ledger);
      if (generation === null) {
        throw new TracefolioError(
          "no_generation",
          `Project '${projectId}' has no published generation yet.`,
        );
      }

      const worksById = new Map<string, WorkRecord>();
      for (const w of generation.works) {
        worksById.set(w.work_id, structuredClone(w));
      }
      const work = worksById.get(workId);
      if (!work) {
        throw new TracefolioError(
          "unknown_work",
          `Work '${workId}' not found in project '${projectId}'.`,
        );
      }

      work.review_status = "unreviewed";
      work.analysis_status = "partial";
      work.record_revision += 1;
      work.generated_at = utcNow();

      if (!ledger.invalidated_work_ids.includes(workId)) {
        ledger.invalidated_work_ids = Array.from(
          new Set([...ledger.invalidated_work_ids, workId]),
        ).sort(compareCodePoints);
      }

      const ordered = [...worksById.keys()].sort(compareCodePoints).map((k) => worksById.get(k)!);
      const nextProject: ProjectRecord = {
        ...structuredClone(generation.project),
        record_revision: generation.project.record_revision + 1,
        review_status: projectReviewStatus(ordered),
        generated_at: utcNow(),
      };

      ledger.edit_history.push({
        timestamp: utcNow(),
        action: "reopen_work",
        work_id: workId,
        reason: reason ? sanitizeText(reason, store.config.policy).text : "",
      });

      const pub = store.publishLocked(
        projectId,
        generation.generation_id,
        nextProject,
        ordered,
        ledger,
      );
      logger.info("reopen_work");
      return {
        status: "reopened",
        project_id: projectId,
        work_id: workId,
        record_revision: work.record_revision,
        review_status: "unreviewed",
        generation_id: pub.generation_id,
      };
    });
  } catch (err) {
    logAndRethrow("reopen_work", err);
  }
}

export function removeWork(
  store: StateStore,
  projectId: string,
  workId: string,
  options: RemoveWorkOptions = {},
): RemoveWorkResult {
  try {
    requireProject(store, projectId);
    logicalId(workId);
    const reason = options.reason ?? "";

    return store.withLock(projectId, () => {
      const ledger = store.readState(projectId);
      const generation = store.current(projectId, ledger);
      if (generation === null) {
        throw new TracefolioError(
          "no_generation",
          `Project '${projectId}' has no published generation yet.`,
        );
      }

      const worksById = new Map<string, WorkRecord>();
      for (const w of generation.works) {
        worksById.set(w.work_id, structuredClone(w));
      }
      if (!worksById.has(workId)) {
        throw new TracefolioError(
          "unknown_work",
          `Work '${workId}' not found in project '${projectId}'.`,
        );
      }

      worksById.delete(workId);
      ledger.invalidated_work_ids = ledger.invalidated_work_ids.filter((w) => w !== workId);
      delete ledger.review_evidence_by_work[workId];

      const ordered = [...worksById.keys()].sort(compareCodePoints).map((k) => worksById.get(k)!);
      const nextProject: ProjectRecord = {
        ...structuredClone(generation.project),
        work_ids: ordered.map((w) => w.work_id),
        record_revision: generation.project.record_revision + 1,
        review_status: projectReviewStatus(ordered),
        generated_at: utcNow(),
      };

      ledger.edit_history.push({
        timestamp: utcNow(),
        action: "remove_work",
        work_id: workId,
        reason: reason ? sanitizeText(reason, store.config.policy).text : "",
      });

      const pub = store.publishLocked(
        projectId,
        generation.generation_id,
        nextProject,
        ordered,
        ledger,
      );
      logger.info("remove_work");
      return {
        status: "removed",
        project_id: projectId,
        work_id: workId,
        previous_generation_id: generation.generation_id,
        generation_id: pub.generation_id,
      };
    });
  } catch (err) {
    logAndRethrow("remove_work", err);
  }
}
