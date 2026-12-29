import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  canonicalJson,
  digest,
  evidenceDigestBody,
  evidenceStorageDict,
  LEGACY_EVIDENCE_OMITTABLE_DEFAULTS,
  parseJsonLossless,
} from "./canonical.js";
import { CoverageSchema, ID_PATTERN, type Coverage } from "./contracts/common.js";
import {
  EvidenceRecordSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  type EvidenceRecord,
} from "./contracts/evidence.js";
import {
  ProjectRecordSchema,
  WorkRecordSchema,
  type ProjectRecord,
  type WorkContent,
  type WorkRecord,
} from "./contracts/knowledge.js";
import {
  InvestigationPacketSchema,
  type InvestigationPacket,
} from "./contracts/packets.js";
import { TracefolioError } from "./errors.js";
import { getLocator, type ResolvedConfig } from "./fingerprints.js";
import { isRelativeTo, resolvePathPermissive, securePrivateRoot } from "./privacy.js";
import { PERMANENT_CONTENT_ERRORS, type SourceRequest } from "./sources/base.js";

export function logicalId(value: unknown): string {
  if (typeof value !== "string" || value.length > 100 || !ID_PATTERN.test(value)) {
    throw new TracefolioError("invalid_identifier");
  }
  return value;
}

export const SourceStateSchema = z
  .object({
    cursor: SourceCursorSchema,
    coverage: CoverageSchema,
    fingerprint: z.string(),
    errors: z.array(z.string()).default([]),
  })
  .strict();

export type SourceState = z.infer<typeof SourceStateSchema>;

export function sourceIsSettled(state: SourceState): boolean {
  if (state.errors.length > 0) return false;
  if (state.coverage.state === "complete") return true;
  const cursor = state.cursor;
  if (
    cursor.pending.length > 0 ||
    cursor.verification_pending.length > 0 ||
    cursor.target !== null
  ) {
    return false;
  }
  const lims = state.coverage.sources.flatMap((src) => src.limitations);
  return lims.length > 0 && lims.every((lim) => PERMANENT_CONTENT_ERRORS.has(lim));
}

export const AnalysisLedgerSchema = z
  .object({
    current_generation_id: z.string().nullable().default(null),
    collection_revision: z.number().int().default(0),
    route_fingerprint: z.string().default(""),
    sources: z.record(z.string(), SourceStateSchema).default({}),
    evidence_ids: z.array(z.string()).default([]),
    pending_analysis: z.array(z.string()).default([]),
    invalidated_work_ids: z.array(z.string()).default([]),
    accepted_proposals: z.record(z.string(), z.string()).default({}),
    analysis_exclusions: z.record(z.string(), z.string()).default({}),
    reconciliation_sources: z.array(z.string()).default([]),
    review_evidence_by_work: z.record(z.string(), z.array(z.string())).default({}),
    superseded_evidence: z.record(z.string(), z.string()).default({}),
    retracted_evidence: z.record(z.string(), z.string()).default({}),
    edit_history: z.array(z.record(z.string(), z.unknown())).default([]),
  })
  .strict();

export type AnalysisLedger = z.infer<typeof AnalysisLedgerSchema>;

export function computeLedgerCoverage(ledger: AnalysisLedger): Coverage {
  const sources = Object.values(ledger.sources).flatMap((state) =>
    state.coverage.sources.map((s) => ({
      ...s,
      limitations: [...s.limitations],
    })),
  );
  const unavailable = Object.values(ledger.analysis_exclusions).includes("unavailable_content");
  for (const source of sources) {
    if (ledger.reconciliation_sources.includes(source.source_id)) {
      source.limitations.push("history_reconciliation_required");
    }
    source.analysis_state =
      ledger.pending_analysis.length > 0 ||
      unavailable ||
      ledger.invalidated_work_ids.length > 0 ||
      ledger.reconciliation_sources.includes(source.source_id)
        ? "partial"
        : "complete";
  }
  const complete =
    sources.length > 0 &&
    sources.every((s) => s.collection_state === "complete") &&
    ledger.pending_analysis.length === 0 &&
    ledger.invalidated_work_ids.length === 0 &&
    ledger.reconciliation_sources.length === 0 &&
    !unavailable;

  return CoverageSchema.parse({
    state: complete ? "complete" : "partial",
    sources,
    pending_evidence_count: ledger.pending_analysis.length,
  });
}

export interface Generation {
  readonly generation_id: string;
  readonly project: ProjectRecord;
  readonly works: WorkRecord[];
  work(workId: string): WorkRecord;
}

export interface PublicationResult {
  readonly status: "published" | "noop";
  readonly generation_id: string;
}

export function workEvidenceRefs(work: WorkRecord | WorkContent): Set<string> {
  const refs = new Set<string>(work.provenance.evidence_refs);
  for (const claim of work.claims) {
    for (const ref of claim.evidence_refs) refs.add(ref);
    if (claim.metric) {
      for (const ref of claim.metric.evidence_refs) refs.add(ref);
    }
  }
  for (const skill of work.skills) {
    for (const ref of skill.evidence_refs) refs.add(ref);
  }
  return refs;
}

const INVALIDATION_MESSAGE =
  "Source or history changed; compare prior evidence with current pinned source revisions.";

export function effectiveWorks(
  generation: Generation | null,
  ledger: AnalysisLedger,
): WorkRecord[] {
  if (!generation) return [];
  const invalidated = new Set(ledger.invalidated_work_ids);
  return generation.works.map((original) => {
    const work: WorkRecord = structuredClone(original);
    if (invalidated.has(work.work_id)) {
      work.review_status = "unreviewed";
      work.analysis_status = "partial";
      if (!work.unknowns.includes(INVALIDATION_MESSAGE)) {
        work.unknowns.push(INVALIDATION_MESSAGE);
      }
      for (const claim of work.claims) {
        claim.status = "needs_review";
      }
    }
    return work;
  });
}

export class StateStore {
  readonly config: ResolvedConfig;
  readonly root: string;

  constructor(config: ResolvedConfig) {
    this.config = config;
    this.root = config.state_root;
  }

  static open(
    config: ResolvedConfig,
    options: { readOnly?: boolean } = {},
  ): StateStore {
    const readOnly = options.readOnly ?? false;
    if (!readOnly) {
      securePrivateRoot(config.state_root);
    }
    const store = new StateStore(config);
    const policyPath = store.safePath("policy.json");
    const expected = { privacy_policy: config.policy.epoch };
    if (fs.existsSync(policyPath)) {
      const actual = store.readJson(policyPath);
      if (canonicalJson(actual) !== canonicalJson(expected)) {
        throw new TracefolioError(
          "privacy_policy_changed",
          "Use a new private state directory for the changed policy.",
        );
      }
    } else if (!readOnly) {
      store.atomicJson(policyPath, expected);
    }
    return store;
  }

  safePath(...parts: string[]): string {
    for (const p of parts) {
      if (
        typeof p !== "string" ||
        p === "" ||
        p === "." ||
        p === ".." ||
        p.includes("/") ||
        p.includes("\\") ||
        p.includes(":") ||
        p.includes("\0")
      ) {
        throw new TracefolioError("unsafe_state_path");
      }
    }
    const target = path.join(this.root, ...parts);
    const resolvedRoot = resolvePathPermissive(this.root);
    const resolvedTarget = resolvePathPermissive(target);
    if (!isRelativeTo(resolvedTarget, resolvedRoot)) {
      throw new TracefolioError("unsafe_state_path");
    }
    return target;
  }

  readJson(filePath: string, maxBytes: number | null = 33554432): unknown {
    try {
      if (maxBytes !== null) {
        const size = fs.statSync(filePath).size;
        if (size > maxBytes) {
          throw new TracefolioError("state_read_budget", "Operation could not be completed.", 4);
        }
      }
      const text = fs.readFileSync(filePath, "utf8");
      return parseJsonLossless(text);
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      throw new TracefolioError("state_read_failed", "Operation could not be completed.", 4);
    }
  }

  atomicJson(filePath: string, data: unknown): void {
    const parent = path.dirname(filePath);
    const temp = path.join(
      parent,
      `${path.basename(filePath)}.tmp-${randomUUID().replace(/-/g, "")}`,
    );
    let fd: number | null = null;
    try {
      fs.mkdirSync(parent, { recursive: true });
      fd = fs.openSync(
        temp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      fs.writeSync(fd, `${canonicalJson(data)}\n`, null, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temp, filePath);
    } catch {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
      throw new TracefolioError("state_write_failed", "Operation could not be completed.", 4);
    } finally {
      if (fs.existsSync(temp)) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  acquireLock(projectId: string): () => void {
    logicalId(projectId);
    const lockPath = this.safePath("locks", projectId);
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.mkdirSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new TracefolioError(
          "project_locked",
          "Another writer owns this project lock.",
          3,
        );
      }
      throw new TracefolioError("state_write_failed", "Operation could not be completed.", 4);
    }
    let released = false;
    return () => {
      if (!released) {
        released = true;
        try {
          fs.rmdirSync(lockPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            // Best-effort lock release; never mask an inner exception.
          }
        }
      }
    };
  }

  withLock<T>(projectId: string, fn: () => T): T {
    const release = this.acquireLock(projectId);
    try {
      return fn();
    } finally {
      release();
    }
  }

  readState(projectId: string): AnalysisLedger {
    logicalId(projectId);
    const pointer = this.safePath("projects", projectId, "CURRENT");
    if (!fs.existsSync(pointer)) {
      return AnalysisLedgerSchema.parse({});
    }
    const pointerObj = this.readJson(pointer) as Record<string, unknown>;
    const revision = logicalId(pointerObj?.revision_id);
    const data = this.readJson(
      this.safePath("projects", projectId, "revisions", revision, "state.json"),
    );
    try {
      return AnalysisLedgerSchema.parse(data);
    } catch {
      throw new TracefolioError("state_integrity", "Operation could not be completed.", 4);
    }
  }

  saveState(projectId: string, ledger: AnalysisLedger): void {
    logicalId(projectId);
    const validated = AnalysisLedgerSchema.parse(ledger);
    const revision = `revision-${randomUUID().replace(/-/g, "")}`;
    this.atomicJson(
      this.safePath("projects", projectId, "revisions", revision, "state.json"),
      validated,
    );
    this.atomicJson(this.safePath("projects", projectId, "CURRENT"), { revision_id: revision });
  }

  current(projectId: string, ledger?: AnalysisLedger | null): Generation | null {
    const resolvedLedger = ledger ?? this.readState(projectId);
    if (!resolvedLedger.current_generation_id) {
      return null;
    }
    const generationId = logicalId(resolvedLedger.current_generation_id);
    const safeProjectId = logicalId(projectId);
    try {
      const project = ProjectRecordSchema.parse(
        this.readJson(
          this.safePath("projects", safeProjectId, "generations", generationId, "project.json"),
        ),
      );
      const works = project.work_ids.map((w) =>
        WorkRecordSchema.parse(
          this.readJson(
            this.safePath(
              "projects",
              safeProjectId,
              "generations",
              generationId,
              "works",
              `${logicalId(w)}.json`,
            ),
          ),
        ),
      );
      return {
        generation_id: generationId,
        project,
        works,
        work(workId: string): WorkRecord {
          const found = works.find((w) => w.work_id === workId);
          if (!found) {
            throw new Error(`Work '${workId}' not found in generation '${generationId}'`);
          }
          return found;
        },
      };
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      throw new TracefolioError("state_integrity", "Operation could not be completed.", 4);
    }
  }

  putEvidence(record: EvidenceRecord): void {
    const validated = EvidenceRecordSchema.parse(record);
    const data = evidenceStorageDict(validated);
    const expected = digest(evidenceDigestBody(validated));
    if (validated.evidence_id !== `ev-${expected}` || validated.content_digest !== expected) {
      throw new TracefolioError("evidence_integrity");
    }
    const filePath = this.safePath("evidence", `${logicalId(validated.evidence_id)}.json`);
    if (fs.existsSync(filePath)) {
      const existingRaw = this.readJson(filePath, null);
      if (
        canonicalJson(existingRaw) !== canonicalJson(data) &&
        canonicalJson(this.readEvidence(validated.evidence_id)) !== canonicalJson(validated)
      ) {
        throw new TracefolioError("evidence_collision", "Operation could not be completed.", 4);
      }
      return;
    }
    this.atomicJson(filePath, data);
  }

  readEvidence(evidenceId: string): EvidenceRecord {
    const filePath = this.safePath("evidence", `${logicalId(evidenceId)}.json`);
    const raw = this.readJson(filePath, null);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new TracefolioError("evidence_integrity", "Operation could not be completed.", 4);
    }
    const data = raw as Record<string, unknown>;
    let record: EvidenceRecord;
    try {
      record = EvidenceRecordSchema.parse(data);
    } catch {
      throw new TracefolioError("evidence_integrity", "Operation could not be completed.", 4);
    }

    const full: Record<string, unknown> = { ...record };
    delete full.evidence_id;
    delete full.content_digest;

    const missingKeys = Object.keys(full).filter((k) => !Object.hasOwn(data, k));
    let expected: string;
    if (
      missingKeys.length > 0 &&
      missingKeys.every(
        (k) =>
          Object.hasOwn(LEGACY_EVIDENCE_OMITTABLE_DEFAULTS, k) &&
          full[k] ===
            LEGACY_EVIDENCE_OMITTABLE_DEFAULTS[
              k as keyof typeof LEGACY_EVIDENCE_OMITTABLE_DEFAULTS
            ],
      )
    ) {
      const presentOnly: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(full)) {
        if (Object.hasOwn(data, k)) presentOnly[k] = v;
      }
      expected = digest(presentOnly);
    } else {
      expected = digest(full);
    }

    if (
      record.evidence_id !== evidenceId ||
      record.content_digest !== expected ||
      evidenceId !== `ev-${expected}`
    ) {
      throw new TracefolioError("evidence_integrity", "Operation could not be completed.", 4);
    }
    return record;
  }

  readPacket(packetId: string): InvestigationPacket {
    const raw = this.readJson(
      this.safePath("packets", logicalId(packetId), "packet.json"),
      this.config.registry.limits.max_packet_bytes,
    );
    try {
      return InvestigationPacketSchema.parse(raw);
    } catch {
      throw new TracefolioError("packet_integrity");
    }
  }

  writePacket(packet: InvestigationPacket): void {
    const validated = InvestigationPacketSchema.parse(packet);
    this.atomicJson(
      this.safePath("packets", logicalId(validated.packet_id), "packet.json"),
      validated,
    );
  }

  sourceRequest(projectId: string, sourceId: string): SourceRequest {
    const project = this.config.registry.projects.find(
      (p) => p.project_id === projectId && p.enabled,
    );
    if (!project) {
      throw new TracefolioError("unknown_project");
    }
    const source = project.sources.find((s) => s.source_id === sourceId);
    if (!source) {
      throw new TracefolioError("unknown_source");
    }
    return {
      project_id: projectId,
      source,
      locator: getLocator(this.config, projectId, sourceId),
      limits: this.config.registry.limits,
      policy: this.config.policy,
      owner_emails: this.config.author_emails,
      owner_github_id: this.config.github_user_id,
      owner_github_login: this.config.github_login,
      snapshot_scope: SnapshotScopeSchema.parse({}),
    };
  }

  publish(
    projectId: string,
    expectedBase: string | null,
    project: ProjectRecord,
    works: WorkRecord[],
    ledger: AnalysisLedger,
    options: { proposalDigest?: string | null } = {},
  ): PublicationResult {
    return this.withLock(projectId, () =>
      this.publishLocked(projectId, expectedBase, project, works, ledger, options),
    );
  }

  publishLocked(
    projectId: string,
    expectedBase: string | null,
    project: ProjectRecord,
    works: WorkRecord[],
    ledger: AnalysisLedger,
    options: { proposalDigest?: string | null } = {},
  ): PublicationResult {
    const proposalDigest = options.proposalDigest ?? null;
    const workIds = works.map((w) => w.work_id);
    const workIdSet = new Set(workIds);
    const projectWorkIdSet = new Set(project.work_ids);
    if (
      project.project_id !== projectId ||
      works.some((w) => w.project_id !== projectId) ||
      workIds.length !== workIdSet.size ||
      project.work_ids.length !== projectWorkIdSet.size ||
      projectWorkIdSet.size !== workIdSet.size ||
      [...projectWorkIdSet].some((id) => !workIdSet.has(id))
    ) {
      throw new TracefolioError("publication_integrity");
    }
    const validatedProject = ProjectRecordSchema.parse(project);
    const validatedWorks = works.map((w) => WorkRecordSchema.parse(w));

    const current = this.readState(projectId);
    if (proposalDigest && Object.hasOwn(current.accepted_proposals, proposalDigest)) {
      return {
        status: "noop",
        generation_id: current.accepted_proposals[proposalDigest],
      };
    }
    if (
      current.current_generation_id !== expectedBase ||
      current.collection_revision !== ledger.collection_revision
    ) {
      throw new TracefolioError("stale_proposal");
    }

    const generation = `gen-${randomUUID().replace(/-/g, "")}`;
    const safeProjectId = logicalId(projectId);
    this.atomicJson(
      this.safePath("projects", safeProjectId, "generations", generation, "project.json"),
      validatedProject,
    );
    for (const work of validatedWorks) {
      this.atomicJson(
        this.safePath(
          "projects",
          safeProjectId,
          "generations",
          generation,
          "works",
          `${logicalId(work.work_id)}.json`,
        ),
        work,
      );
    }
    ledger.current_generation_id = generation;
    if (proposalDigest) {
      ledger.accepted_proposals[proposalDigest] = generation;
    }
    this.saveState(projectId, ledger);
    return { status: "published", generation_id: generation };
  }
}
