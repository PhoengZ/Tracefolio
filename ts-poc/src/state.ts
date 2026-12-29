import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  digest,
  evidenceDigestBody,
  evidenceStorageDict,
  LEGACY_EVIDENCE_OMITTABLE_DEFAULTS,
  normalizeEvidenceRecord,
  parseJsonLossless,
  TracefolioError,
  type EvidenceRecord,
} from "./canonical.js";
import {
  computePolicyEpoch,
  locatorKey,
  normalizeRegistry,
  type ResolvedConfig,
} from "./fingerprints.js";

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function logicalId(value: unknown): string {
  if (typeof value !== "string" || value.length > 100 || !ID_RE.test(value)) {
    throw new TracefolioError("invalid_identifier");
  }
  return value;
}

export function utcNow(): string {
  // Microsecond-like ISO UTC timestamp ending in Z matching Python `utc_now()`
  const d = new Date();
  const ms = d.getUTCMilliseconds().toString().padStart(3, "0");
  return d.toISOString().replace(/\.\d{3}Z$/, `.${ms}000Z`);
}

export interface SourceCoverage {
  source_id: string;
  revision: string | null;
  collection_state: "complete" | "partial" | "unavailable";
  analysis_state: "complete" | "partial" | "unavailable";
  limitations: string[];
}

export interface Coverage {
  state: "complete" | "partial" | "unavailable";
  pending_evidence_count: number;
  sources: SourceCoverage[];
}

export interface SourceCursor {
  schema_version: "1.0.0";
  language: "en";
  seen_pulls: number[];
  snapshot_scope: { include_dirs: string[]; exclude_dirs: string[] };
  collection_mode: "commits" | "snapshot" | null;
  fingerprint: string;
  head: string | null;
  target: string | null;
  pending: string[];
  verification_pending: string[];
  processed: string[];
  inventory: Record<string, string>;
  baseline: Record<string, string>;
  skipped: Record<string, string>;
  file_stats: Record<string, Array<number | bigint>>;
  authorship_head: string | null;
  authorship_mode: "solo_owner" | "other_only" | "mixed" | null;
  path_attributions: Record<string, string>;
  page: number;
  listed_complete: boolean;
  base_head: string | null;
  observed_at: string | null;
  first_activity_at: string | null;
  last_activity_at: string | null;
  activity_source: string | null;
}

export interface SourceState {
  cursor: SourceCursor;
  coverage: Coverage;
  fingerprint: string;
  errors: string[];
}

export interface AnalysisLedger {
  current_generation_id: string | null;
  collection_revision: number;
  route_fingerprint: string;
  sources: Record<string, SourceState>;
  evidence_ids: string[];
  pending_analysis: string[];
  invalidated_work_ids: string[];
  accepted_proposals: Record<string, string>;
  analysis_exclusions: Record<string, string>;
  reconciliation_sources: string[];
  review_evidence_by_work: Record<string, string[]>;
  superseded_evidence: Record<string, string>;
  retracted_evidence: Record<string, string>;
  edit_history: Array<Record<string, unknown>>;
}

export interface Metric {
  value: string;
  unit: string;
  scope: string;
  period_start: string | null;
  period_end: string | null;
  evidence_refs: string[];
}

export interface Claim {
  claim_id: string;
  statement: string;
  status: "observed" | "inferred" | "user_asserted" | "needs_review";
  evidence_refs: string[];
  metric: Metric | null;
}

export interface Skill {
  name: string;
  evidence_refs: string[];
}

export interface Provenance {
  source_ids: string[];
  evidence_refs: string[];
  collection_ids: string[];
  packet_ids: string[];
}

export interface WorkRecord {
  schema_version: "1.0.0";
  language: "en";
  project_id: string;
  work_id: string;
  title: string;
  problem: string | null;
  actions: string[];
  skills: Skill[];
  claims: Claim[];
  contribution: "self_authored" | "collaborative" | "unverified";
  implementation_status: "unknown" | "prototype" | "implemented" | "deployed";
  analysis_status: "ready" | "partial" | "pending";
  review_status: "unreviewed" | "user_reviewed";
  unknowns: string[];
  provenance: Provenance;
  record_revision: number;
  generated_at: string;
}

export interface ProjectRecord {
  schema_version: "1.0.0";
  language: "en";
  project_id: string;
  record_revision: number;
  title: string;
  summary: string;
  review_status: "unreviewed" | "user_reviewed";
  source_ids: string[];
  work_ids: string[];
  evidence_ids: string[];
  coverage: Coverage;
  unknowns: string[];
  generated_at: string;
}

export interface Generation {
  generation_id: string;
  project: ProjectRecord;
  works: WorkRecord[];
}

export function resolveWorkspaceConfig(homeDir: string): ResolvedConfig {
  const home = fs.existsSync(homeDir) ? fs.realpathSync.native(homeDir) : path.resolve(homeDir);
  const configPath = path.join(home, "workspace.json");
  const stateRoot = fs.existsSync(path.join(home, "state"))
    ? fs.realpathSync.native(path.join(home, "state"))
    : path.join(home, "state");

  if (!fs.existsSync(configPath)) {
    throw new TracefolioError("invalid_config", `workspace.json not found at ${configPath}`);
  }
  const raw = parseJsonLossless<Record<string, unknown>>(fs.readFileSync(configPath, "utf8"));
  const registry = normalizeRegistry(raw);

  const locators = new Map<string, string>();
  const privateValues: string[] = [home, stateRoot, configPath];
  const identities = registry.owner.author_emails
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  privateValues.push(...identities);
  const extraRedactions = registry.privacy.redact_values.filter((v) => v.length >= 4);
  privateValues.push(...extraRedactions);

  for (const project of registry.projects) {
    if (!project.enabled) continue;
    for (const source of project.sources) {
      let value: string;
      if (source.kind === "github" || source.kind === "github_public") {
        value = source.repository ?? "";
      } else {
        if (!source.root_path) {
          throw new TracefolioError("missing_binding");
        }
        value = fs.existsSync(source.root_path)
          ? fs.realpathSync.native(source.root_path)
          : path.resolve(source.root_path);
      }
      locators.set(locatorKey(project.project_id, source.source_id), value);
      privateValues.push(value, value.replace(/\\/g, "/"), value.replace(/\//g, "\\"));
    }
  }

  const epoch = computePolicyEpoch(extraRedactions);
  return {
    home,
    configPath,
    stateRoot,
    registry,
    locators,
    policy: { literals: privateValues.filter(Boolean), epoch },
    authorEmails: new Set(identities.map((e) => e.toLowerCase())),
    githubUserId: registry.owner.github_user_id,
    githubLogin: registry.owner.github_login,
  };
}

export class StateStore {
  readonly config: ResolvedConfig;
  readonly root: string;

  constructor(config: ResolvedConfig) {
    this.config = config;
    this.root = config.stateRoot;
  }

  static open(config: ResolvedConfig, readOnly = false): StateStore {
    const store = new StateStore(config);
    const policyPath = store.safePath("policy.json");
    const expected = { privacy_policy: config.policy.epoch };
    if (fs.existsSync(policyPath)) {
      const actual = store.readJson<{ privacy_policy?: string }>(policyPath);
      if (actual.privacy_policy !== expected.privacy_policy) {
        throw new TracefolioError(
          "privacy_policy_changed",
          `Policy mismatch: expected ${expected.privacy_policy}, got ${actual.privacy_policy}`
        );
      }
    } else if (!readOnly) {
      store.atomicJson(policyPath, expected);
    }
    return store;
  }

  safePath(...parts: string[]): string {
    for (const p of parts) {
      if (!p || p === "." || p === ".." || p.includes("/") || p.includes("\\") || p.includes(":")) {
        throw new TracefolioError("unsafe_state_path");
      }
    }
    const resolvedRoot = path.resolve(this.root);
    const target = path.resolve(resolvedRoot, ...parts);
    const rel = path.relative(resolvedRoot, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new TracefolioError("unsafe_state_path");
    }
    return target;
  }

  readJson<T = unknown>(filePath: string, maxBytes: number | null = 33554432): T {
    try {
      const stat = fs.statSync(filePath);
      if (maxBytes !== null && stat.size > maxBytes) {
        throw new TracefolioError("state_read_budget", "State file exceeds budget", 4);
      }
      const text = fs.readFileSync(filePath, "utf8");
      return parseJsonLossless<T>(text);
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      throw new TracefolioError("state_read_failed", "Failed to read state JSON", 4);
    }
  }

  atomicJson(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temp = `${filePath}.tmp-${randomUUID().replace(/-/g, "")}`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      const serialized = canonicalJson(data) + "\n";
      fs.writeSync(fd, serialized, undefined, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temp, filePath);
    } catch {
      throw new TracefolioError("state_write_failed", "Failed to write atomic state JSON", 4);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(temp)) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // ignore
        }
      }
    }
  }

  acquireLock(projectId: string): () => void {
    logicalId(projectId);
    const lockPath = this.safePath("locks", projectId);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      fs.mkdirSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new TracefolioError("project_locked", "Another writer owns this project lock.", 3);
      }
      throw err;
    }
    let released = false;
    return () => {
      if (!released) {
        released = true;
        if (fs.existsSync(lockPath)) {
          fs.rmdirSync(lockPath);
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
      return {
        current_generation_id: null,
        collection_revision: 0,
        route_fingerprint: "",
        sources: {},
        evidence_ids: [],
        pending_analysis: [],
        invalidated_work_ids: [],
        accepted_proposals: {},
        analysis_exclusions: {},
        reconciliation_sources: [],
        review_evidence_by_work: {},
        superseded_evidence: {},
        retracted_evidence: {},
        edit_history: [],
      };
    }
    const ptrData = this.readJson<{ revision_id: string }>(pointer);
    const rev = logicalId(ptrData.revision_id);
    const raw = this.readJson<Partial<AnalysisLedger>>(
      this.safePath("projects", projectId, "revisions", rev, "state.json")
    );
    return {
      current_generation_id: raw.current_generation_id ?? null,
      collection_revision: raw.collection_revision ?? 0,
      route_fingerprint: raw.route_fingerprint ?? "",
      sources: raw.sources ?? {},
      evidence_ids: raw.evidence_ids ?? [],
      pending_analysis: raw.pending_analysis ?? [],
      invalidated_work_ids: raw.invalidated_work_ids ?? [],
      accepted_proposals: raw.accepted_proposals ?? {},
      analysis_exclusions: raw.analysis_exclusions ?? {},
      reconciliation_sources: raw.reconciliation_sources ?? [],
      review_evidence_by_work: raw.review_evidence_by_work ?? {},
      superseded_evidence: raw.superseded_evidence ?? {},
      retracted_evidence: raw.retracted_evidence ?? {},
      edit_history: raw.edit_history ?? [],
    };
  }

  saveState(projectId: string, ledger: AnalysisLedger): void {
    logicalId(projectId);
    const rev = "revision-" + randomUUID().replace(/-/g, "");
    this.atomicJson(this.safePath("projects", projectId, "revisions", rev, "state.json"), ledger);
    this.atomicJson(this.safePath("projects", projectId, "CURRENT"), { revision_id: rev });
  }

  current(projectId: string, ledger?: AnalysisLedger): Generation | null {
    const state = ledger ?? this.readState(projectId);
    if (!state.current_generation_id) {
      return null;
    }
    const genId = logicalId(state.current_generation_id);
    const base = ["projects", logicalId(projectId), "generations", genId];
    const project = this.readJson<ProjectRecord>(this.safePath(...base, "project.json"));
    const works = project.work_ids.map((wid) =>
      this.readJson<WorkRecord>(this.safePath(...base, "works", logicalId(wid) + ".json"))
    );
    return { generation_id: genId, project, works };
  }

  readEvidence(evidenceId: string): EvidenceRecord {
    const filePath = this.safePath("evidence", logicalId(evidenceId) + ".json");
    const raw = this.readJson<Record<string, unknown>>(filePath, null);
    const record = normalizeEvidenceRecord(raw);

    const full: Record<string, unknown> = { ...record };
    delete full.evidence_id;
    delete full.content_digest;

    const missingKeys = Object.keys(full).filter((k) => !(k in raw));
    let expected: string;
    if (
      missingKeys.length > 0 &&
      missingKeys.every(
        (k) =>
          k in LEGACY_EVIDENCE_OMITTABLE_DEFAULTS &&
          full[k] === LEGACY_EVIDENCE_OMITTABLE_DEFAULTS[k]
      )
    ) {
      const legacyBody: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(full)) {
        if (k in raw) {
          legacyBody[k] = v;
        }
      }
      expected = digest(legacyBody);
    } else {
      expected = digest(full);
    }

    if (
      record.evidence_id !== evidenceId ||
      record.content_digest !== expected ||
      evidenceId !== "ev-" + expected
    ) {
      throw new TracefolioError(
        "evidence_integrity",
        `Digest mismatch for ${evidenceId}: computed ev-${expected}`,
        4
      );
    }
    return record;
  }

  putEvidence(record: EvidenceRecord): void {
    const data = evidenceStorageDict(record);
    const expected = digest(evidenceDigestBody(record));
    if (record.evidence_id !== "ev-" + expected || record.content_digest !== expected) {
      throw new TracefolioError("evidence_integrity");
    }
    const filePath = this.safePath("evidence", logicalId(record.evidence_id) + ".json");
    if (fs.existsSync(filePath)) {
      const existing = this.readJson<Record<string, unknown>>(filePath, null);
      if (canonicalJson(existing) !== canonicalJson(data)) {
        throw new TracefolioError("evidence_collision", "Evidence hash collision", 4);
      }
      return;
    }
    this.atomicJson(filePath, data);
  }

  publishLocked(
    projectId: string,
    expectedBase: string | null,
    project: ProjectRecord,
    works: WorkRecord[],
    ledger: AnalysisLedger
  ): { status: string; generation_id: string } {
    const current = this.readState(projectId);
    if (
      current.current_generation_id !== expectedBase ||
      current.collection_revision !== ledger.collection_revision
    ) {
      throw new TracefolioError("stale_proposal");
    }
    const generationId = "gen-" + randomUUID().replace(/-/g, "");
    const base = ["projects", logicalId(projectId), "generations", generationId];
    this.atomicJson(this.safePath(...base, "project.json"), project);
    for (const work of works) {
      this.atomicJson(this.safePath(...base, "works", work.work_id + ".json"), work);
    }
    ledger.current_generation_id = generationId;
    this.saveState(projectId, ledger);
    return { status: "published", generation_id: generationId };
  }
}
