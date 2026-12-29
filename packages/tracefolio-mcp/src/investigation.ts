import { canonicalJson, compareCodePoints, digest } from "./canonical.js";
import { snapshotScopeAllows, type EvidenceRecord } from "./contracts/evidence.js";
import type { WorkRecord } from "./contracts/knowledge.js";
import {
  InvestigationPacketSchema,
  PacketWorkRouteSchema,
  type InvestigationPacket,
  type SemanticFileEntry,
} from "./contracts/packets.js";
import type { SourceKind } from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { validProjectFingerprints } from "./fingerprints.js";
import { createLogger } from "./logger.js";
import { pathAllowed, sanitizeText } from "./privacy.js";
import { buildSemanticMap } from "./semantic.js";
import type { ContextRequest, SourceProvider } from "./sources/base.js";
import {
  computeLedgerCoverage,
  effectiveWorks,
  workEvidenceRefs,
  type StateStore,
} from "./state.js";

const logger = createLogger("investigation");

export class PacketResult {
  readonly status: string;
  readonly packet_id: string | null;
  readonly evidence_count: number;

  constructor(status: string, packet_id: string | null = null, evidence_count = 0) {
    this.status = status;
    this.packet_id = packet_id;
    this.evidence_count = evidence_count;
  }

  asDict(): Record<string, unknown> {
    const result: Record<string, unknown> = {
      status: this.status,
      packet_id: this.packet_id,
      evidence_count: this.evidence_count,
    };
    if (this.packet_id) {
      result.relative_path = `packets/${this.packet_id}/packet.json`;
    }
    return result;
  }
}

export function packetHash(packet: InvestigationPacket): string {
  const validated = InvestigationPacketSchema.parse(packet);
  const { packet_id: _pid, packet_digest: _pdig, ...rest } = validated;
  return digest(rest);
}

export function validatePacket(packet: InvestigationPacket): void {
  const computed = packetHash(packet);
  if (
    computed !== packet.packet_digest ||
    packet.packet_id !== `packet-${packet.packet_digest.slice(0, 24)}`
  ) {
    logger.warn("validate_packet_failed", "packet_integrity");
    throw new TracefolioError("packet_integrity");
  }
}

function finishPacket(packet: InvestigationPacket): InvestigationPacket {
  const hashed = packetHash(packet);
  return InvestigationPacketSchema.parse({
    ...packet,
    packet_id: `packet-${hashed.slice(0, 24)}`,
    packet_digest: hashed,
  });
}

function packetByteSize(packet: InvestigationPacket): number {
  return Buffer.byteLength(canonicalJson(packet), "utf8") + 1;
}

function buildAliases(
  items: ReadonlyMap<string, EvidenceRecord>,
  works: ReadonlyMap<string, WorkRecord>,
): Record<string, string> {
  const mapping: Record<string, string> = {};
  let idx = 1;
  for (const eid of items.keys()) {
    mapping[`e${idx}`] = eid;
    idx += 1;
  }
  const priorSet = new Set<string>();
  for (const work of works.values()) {
    for (const ref of workEvidenceRefs(work)) {
      if (!items.has(ref)) {
        priorSet.add(ref);
      }
    }
  }
  const priorRefs = [...priorSet].sort(compareCodePoints);
  for (let i = 0; i < priorRefs.length; i++) {
    mapping[`p${i + 1}`] = priorRefs[i];
  }
  return mapping;
}

function sourcePathKey(sourceId: string, relPath: string | null): string {
  return `${sourceId}\0${relPath === null ? "\u0001NULL" : relPath}`;
}

export interface CreatePacketOptions {
  workId?: string | null;
}

export function createPacket(
  store: StateStore,
  projectId: string,
  options: CreatePacketOptions = {},
): PacketResult {
  const workId = options.workId ?? null;
  const project = store.config.registry.projects.find(
    (p) => p.project_id === projectId && p.enabled,
  );
  if (!project) {
    logger.warn("create_packet_failed", "unknown_project");
    throw new TracefolioError("unknown_project");
  }

  return store.withLock(projectId, () => {
    const ledger = store.readState(projectId);
    if (!validProjectFingerprints(store.config, project).has(ledger.route_fingerprint)) {
      logger.warn("create_packet_failed", "collection_required");
      throw new TracefolioError("collection_required");
    }

    const generation = store.current(projectId, ledger);
    const previous = new Map<string, WorkRecord>(
      effectiveWorks(generation, ledger).map((w) => [w.work_id, w]),
    );
    const configured = [
      ...new Set(project.sources.flatMap((s) => s.work_units.map((u) => u.work_id))),
    ].sort(compareCodePoints);

    if (
      ledger.pending_analysis.length === 0 &&
      ledger.invalidated_work_ids.length === 0 &&
      ledger.reconciliation_sources.length === 0 &&
      generation !== null &&
      !workId
    ) {
      logger.info("create_packet_noop");
      return new PacketResult("noop");
    }

    if (ledger.evidence_ids.length === 0 && configured.length === 0) {
      logger.info("create_packet_no_evidence");
      return new PacketResult("no_evidence");
    }

    let candidates = [...ledger.pending_analysis];
    const candidateKeys = workId ? [workId] : ledger.invalidated_work_ids;
    for (const key of candidateKeys) {
      const reviewRefs = Object.hasOwn(ledger.review_evidence_by_work, key)
        ? ledger.review_evidence_by_work[key]
        : [];
      for (const ref of reviewRefs) {
        if (!candidates.includes(ref)) {
          candidates.push(ref);
        }
      }
    }

    let selected = new Map<string, EvidenceRecord>();
    let selectedWorks = new Map<string, WorkRecord>();
    const workRefs = new Map<string, Set<string>>();
    for (const [key, work] of previous.entries()) {
      workRefs.set(key, workEvidenceRefs(work));
    }

    if (workId) {
      if (!previous.has(workId)) {
        logger.warn("create_packet_failed", "unknown_work");
        throw new TracefolioError("unknown_work");
      }
      const paths = new Set<string>();
      for (const ref of workRefs.get(workId)!) {
        const ev = store.readEvidence(ref);
        paths.add(sourcePathKey(ev.source_id, ev.source_relative_path));
      }
      const associated = (ref: string): boolean => {
        const record = store.readEvidence(ref);
        if (paths.has(sourcePathKey(record.source_id, record.source_relative_path))) {
          return true;
        }
        if (!record.source_relative_path) {
          return false;
        }
        for (const source of project.sources) {
          if (source.source_id !== record.source_id) continue;
          for (const unit of source.work_units) {
            if (
              unit.work_id === workId &&
              pathAllowed(record.source_relative_path, unit.include_paths, [])
            ) {
              return true;
            }
          }
        }
        return false;
      };
      candidates = candidates.filter(associated);
    }

    const includeWork = (
      workKey: string,
      targetEvidence: Map<string, EvidenceRecord>,
      targetWorks: Map<string, WorkRecord>,
      includePriorEvidence = false,
    ): void => {
      const work = previous.get(workKey);
      if (!work) return;
      targetWorks.set(workKey, work);
      if (includePriorEvidence) {
        for (const ref of workRefs.get(workKey) ?? []) {
          targetEvidence.set(ref, store.readEvidence(ref));
        }
      }
    };

    if (workId) {
      if (!previous.has(workId)) {
        logger.warn("create_packet_failed", "unknown_work");
        throw new TracefolioError("unknown_work");
      }
      includeWork(workId, selected, selectedWorks, candidates.length === 0);
    } else if (candidates.length === 0 && ledger.invalidated_work_ids.length > 0) {
      includeWork(ledger.invalidated_work_ids[0], selected, selectedWorks, true);
    }

    const semCache = new Map<string, SemanticFileEntry | null>();

    const cachedSemMap = (items: ReadonlyMap<string, EvidenceRecord>): SemanticFileEntry[] => {
      for (const [eid, rec] of items.entries()) {
        if (!semCache.has(eid)) {
          const entries = buildSemanticMap(project, [rec], store.config.policy);
          semCache.set(eid, entries[0] ?? null);
        }
      }
      const byKey = new Map<string, SemanticFileEntry>();
      for (const eid of items.keys()) {
        const entry = semCache.get(eid) ?? null;
        if (entry !== null) {
          byKey.set(`${entry.source_id}\0${entry.path}`, entry);
        }
      }
      return [...byKey.values()].sort(
        (a, b) =>
          compareCodePoints(a.source_id, b.source_id) || compareCodePoints(a.path, b.path),
      );
    };

    const sanitizedTitle = sanitizeText(project.title, store.config.policy).text;
    const sanitizedContext = sanitizeText(project.context, store.config.policy).text;
    const workRoutes = project.sources.flatMap((source) =>
      source.work_units.map((unit) =>
        PacketWorkRouteSchema.parse({
          work_id: unit.work_id,
          source_id: source.source_id,
          context: sanitizeText(unit.context, store.config.policy).text,
          include_paths: unit.include_paths.map((p) => sanitizeText(p, store.config.policy).text),
        }),
      ),
    );
    const knownWorkIds = [...previous.keys()].sort(compareCodePoints);
    const coverage = computeLedgerCoverage(ledger);
    const maxPacketBytes = store.config.registry.limits.max_packet_bytes;

    const build = (
      items: ReadonlyMap<string, EvidenceRecord>,
      works: ReadonlyMap<string, WorkRecord>,
      pending: string[],
      finalize = true,
    ): InvestigationPacket => {
      const semMap = cachedSemMap(items);
      let pkt = InvestigationPacketSchema.parse({
        packet_id: `packet-${"0".repeat(24)}`,
        packet_digest: "0".repeat(64),
        project_id: projectId,
        project_title: sanitizedTitle,
        project_context: sanitizedContext,
        base_generation_id: ledger.current_generation_id,
        collection_revision: ledger.collection_revision,
        allowed_evidence_ids: [...items.keys()],
        pending_evidence_ids: pending,
        evidence_aliases: buildAliases(items, works),
        semantic_map: semMap,
        evidence: [...items.values()],
        prior_works: [...works.values()],
        configured_work_ids: configured,
        work_routes: workRoutes,
        known_work_ids: knownWorkIds,
        coverage,
      });
      if (finalize) {
        pkt = finishPacket(pkt);
      }
      if (semMap.length > 0 && packetByteSize(pkt) > maxPacketBytes) {
        pkt = InvestigationPacketSchema.parse({
          ...pkt,
          semantic_map: [],
        });
        if (finalize) {
          pkt = finishPacket(pkt);
        }
      }
      return pkt;
    };

    const consumed: string[] = [];
    const workPaths = new Map<string, Set<string>>();
    for (const [key, refs] of workRefs.entries()) {
      const pathSet = new Set<string>();
      for (const r of refs) {
        const old = store.readEvidence(r);
        pathSet.add(sourcePathKey(old.source_id, old.source_relative_path));
      }
      workPaths.set(key, pathSet);
    }

    for (const ref of candidates) {
      const record = store.readEvidence(ref);
      const trial = new Map(selected);
      const trialWorks = new Map(selectedWorks);
      trial.set(ref, record);
      const recKey = sourcePathKey(record.source_id, record.source_relative_path);
      for (const [key, pathsSet] of workPaths.entries()) {
        if (pathsSet.has(recKey) && (!workId || key === workId)) {
          includeWork(key, trial, trialWorks);
        }
      }
      for (const source of project.sources) {
        if (source.source_id === record.source_id && record.source_relative_path) {
          for (const unit of source.work_units) {
            if (
              (!workId || unit.work_id === workId) &&
              previous.has(unit.work_id) &&
              pathAllowed(record.source_relative_path, unit.include_paths, [])
            ) {
              includeWork(unit.work_id, trial, trialWorks);
            }
          }
        }
      }
      const trialPacket = build(trial, trialWorks, [...consumed, ref], false);
      if (packetByteSize(trialPacket) > maxPacketBytes) {
        if (consumed.length === 0) {
          logger.warn("create_packet_blocked_budget");
          return new PacketResult("blocked_budget");
        }
        break;
      }
      selected = trial;
      selectedWorks = trialWorks;
      consumed.push(ref);
    }

    const packet = build(selected, selectedWorks, consumed, true);
    if (packetByteSize(packet) > maxPacketBytes) {
      logger.warn("create_packet_blocked_budget");
      return new PacketResult("blocked_budget");
    }
    store.writePacket(packet);
    logger.info("create_packet_created");
    return new PacketResult("created", packet.packet_id, packet.evidence.length);
  });
}

export interface ExtendPacketOptions {
  providers?: Partial<Record<SourceKind, SourceProvider>>;
}

export async function extendPacket(
  store: StateStore,
  request: ContextRequest,
  options: ExtendPacketOptions = {},
): Promise<PacketResult> {
  const packet = store.readPacket(request.packet_id ?? "");
  validatePacket(packet);

  const release = store.acquireLock(packet.project_id);
  try {
    const ledger = store.readState(packet.project_id);
    if (
      packet.collection_revision !== ledger.collection_revision ||
      packet.base_generation_id !== ledger.current_generation_id
    ) {
      logger.warn("extend_packet_failed", "stale_packet");
      throw new TracefolioError("stale_packet");
    }

    const req = store.sourceRequest(packet.project_id, request.source_request.source.source_id);
    const state = Object.hasOwn(ledger.sources, req.source.source_id)
      ? ledger.sources[req.source.source_id]
      : undefined;

    if (
      state &&
      state.cursor.collection_mode === "snapshot" &&
      !snapshotScopeAllows(state.cursor.snapshot_scope, request.path)
    ) {
      logger.warn("extend_packet_failed", "context_out_of_scope");
      throw new TracefolioError("context_out_of_scope");
    }
    if (!pathAllowed(request.path, req.source.include_paths, req.source.exclude_paths)) {
      logger.warn("extend_packet_failed", "context_out_of_scope");
      throw new TracefolioError("context_out_of_scope");
    }

    const revisions = new Set<string>();
    for (const ev of packet.evidence) {
      if (ev.source_id === req.source.source_id) {
        revisions.add(ev.revision);
      }
    }
    for (const src of packet.coverage.sources) {
      if (src.source_id === req.source.source_id && src.revision !== null) {
        revisions.add(src.revision);
      }
    }
    if (!revisions.has(request.revision)) {
      logger.warn("extend_packet_failed", "context_revision");
      throw new TracefolioError("context_revision");
    }

    let revision = request.revision;
    if (req.source.kind === "local_directory") {
      const cursor = state?.cursor;
      const expected =
        cursor && Object.hasOwn(cursor.inventory, request.path)
          ? cursor.inventory[request.path]
          : undefined;
      if (expected === undefined) {
        logger.warn("extend_packet_failed", "context_revision");
        throw new TracefolioError("context_revision");
      }
      revision = `sha256:${expected}`;
    }

    const provider =
      options.providers && Object.hasOwn(options.providers, req.source.kind)
        ? options.providers[req.source.kind]
        : undefined;
    if (!provider) {
      logger.warn("extend_packet_failed", "unsupported_source");
      throw new TracefolioError("unsupported_source");
    }

    let result;
    try {
      result = await provider.readContext({
        source_request: req,
        revision,
        path: request.path,
        packet_id: packet.packet_id,
      });
    } catch (err) {
      if (!(err instanceof TracefolioError)) {
        logger.error("extend_packet_provider_error", "provider_failure");
      }
      throw err;
    }

    const items = new Map<string, EvidenceRecord>(
      packet.evidence.map((e) => [e.evidence_id, e]),
    );
    const fresh: EvidenceRecord[] = [];
    for (const record of result.evidence) {
      if (!items.has(record.evidence_id)) {
        items.set(record.evidence_id, record);
        fresh.push(record);
      }
    }
    if (fresh.length === 0) {
      logger.info("extend_packet_noop");
      return new PacketResult("noop", packet.packet_id, packet.evidence.length);
    }

    const priorMap = new Map<string, WorkRecord>(
      packet.prior_works.map((w) => [w.work_id, w]),
    );
    const project = store.config.registry.projects.find(
      (p) => p.project_id === packet.project_id,
    );
    if (!project) {
      throw new TracefolioError("unknown_project");
    }

    const pendingMerged = [
      ...new Set([...packet.pending_evidence_ids, ...fresh.map((e) => e.evidence_id)]),
    ];
    let updated = InvestigationPacketSchema.parse({
      ...packet,
      evidence: [...items.values()],
      allowed_evidence_ids: [...items.keys()],
      pending_evidence_ids: pendingMerged,
      evidence_aliases: buildAliases(items, priorMap),
      semantic_map: buildSemanticMap(project, [...items.values()], store.config.policy),
      collection_revision: ledger.collection_revision + 1,
    });
    updated = finishPacket(updated);

    if (packetByteSize(updated) > store.config.registry.limits.max_packet_bytes) {
      logger.warn("extend_packet_blocked_budget");
      return new PacketResult("blocked_budget");
    }

    for (const record of fresh) {
      store.putEvidence(record);
      if (!ledger.evidence_ids.includes(record.evidence_id)) {
        ledger.evidence_ids.push(record.evidence_id);
      }
      if (!ledger.pending_analysis.includes(record.evidence_id)) {
        ledger.pending_analysis.push(record.evidence_id);
      }
    }
    ledger.collection_revision += 1;
    store.writePacket(updated);
    store.saveState(packet.project_id, ledger);
    logger.info("extend_packet_created");
    return new PacketResult("created", updated.packet_id, updated.evidence.length);
  } finally {
    release();
  }
}
