import { createHash } from "node:crypto";
import path from "node:path";
import {
  compareCodePoints,
  digest,
  pythonDefaultJsonDumps,
  TracefolioError,
} from "./canonical.js";
import type { PrivacyPolicy } from "./privacy.js";

export interface WorkUnit {
  work_id: string;
  context: string;
  include_paths: string[];
}

export interface SourceRoute {
  source_id: string;
  kind: "local_git" | "local_directory" | "github" | "github_public";
  collection_mode: "commits" | "snapshot";
  visibility: "public" | "private";
  root_env: string | null;
  root_path: string | null;
  repository_env: string | null;
  repository: string | null;
  ref: string | null;
  include_paths: string[];
  exclude_paths: string[];
  measurement_paths: string[];
  work_units: WorkUnit[];
}

export interface ProjectRoute {
  project_id: string;
  title: string;
  context: string;
  enabled: boolean;
  sources: SourceRoute[];
}

export interface RouteRegistry {
  schema_version: "1.0.0";
  language: "en";
  state_dir_env: string | null;
  owner: {
    author_emails_env: string | null;
    github_user_id_env: string | null;
    author_emails: string[];
    github_user_id: number | null;
    github_login: string | null;
  };
  privacy: {
    redact_values_env: string | null;
    redact_values: string[];
  };
  limits: {
    max_commits_per_run: number;
    max_diff_bytes_per_commit: number;
    max_text_file_bytes: number;
    max_notebook_bytes: number;
    max_packet_bytes: number;
    max_files_per_source: number;
    max_total_source_bytes: number;
  };
  projects: ProjectRoute[];
}

export interface ResolvedConfig {
  home: string;
  configPath: string;
  stateRoot: string;
  registry: RouteRegistry;
  locators: Map<string, string>;
  policy: PrivacyPolicy;
  authorEmails: Set<string>;
  githubUserId: number | null;
  githubLogin: string | null;
}

export function normalizeSourceRoute(raw: Record<string, unknown>): SourceRoute {
  return {
    source_id: String(raw.source_id),
    kind: raw.kind as SourceRoute["kind"],
    collection_mode: (raw.collection_mode as SourceRoute["collection_mode"]) ?? "commits",
    visibility: (raw.visibility as SourceRoute["visibility"]) ?? "public",
    root_env: (raw.root_env as string | null) ?? null,
    root_path: (raw.root_path as string | null) ?? null,
    repository_env: (raw.repository_env as string | null) ?? null,
    repository: (raw.repository as string | null) ?? null,
    ref: (raw.ref as string | null) ?? null,
    include_paths: Array.isArray(raw.include_paths) ? (raw.include_paths as string[]) : ["README.md"],
    exclude_paths: Array.isArray(raw.exclude_paths) ? (raw.exclude_paths as string[]) : [],
    measurement_paths: Array.isArray(raw.measurement_paths) ? (raw.measurement_paths as string[]) : [],
    work_units: Array.isArray(raw.work_units) ? (raw.work_units as WorkUnit[]) : [],
  };
}

export function normalizeProjectRoute(raw: Record<string, unknown>): ProjectRoute {
  const rawSources = Array.isArray(raw.sources)
    ? (raw.sources as Array<Record<string, unknown>>)
    : [];
  return {
    project_id: String(raw.project_id),
    title: String(raw.title),
    context: String(raw.context),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    sources: rawSources.map(normalizeSourceRoute),
  };
}

export function normalizeRegistry(raw: Record<string, unknown>): RouteRegistry {
  const rawOwner = (raw.owner as Record<string, unknown> | undefined) ?? {};
  const rawPrivacy = (raw.privacy as Record<string, unknown> | undefined) ?? {};
  const rawLimits = (raw.limits as Record<string, unknown> | undefined) ?? {};
  const rawProjects = Array.isArray(raw.projects)
    ? (raw.projects as Array<Record<string, unknown>>)
    : [];
  return {
    schema_version: (raw.schema_version as "1.0.0") ?? "1.0.0",
    language: (raw.language as "en") ?? "en",
    state_dir_env: raw.state_dir_env === undefined ? "TRACEFOLIO_STATE_DIR" : (raw.state_dir_env as string | null),
    owner: {
      author_emails_env: (rawOwner.author_emails_env as string | null) ?? null,
      github_user_id_env: (rawOwner.github_user_id_env as string | null) ?? null,
      author_emails: Array.isArray(rawOwner.author_emails) ? (rawOwner.author_emails as string[]) : [],
      github_user_id: (rawOwner.github_user_id as number | null) ?? null,
      github_login: (rawOwner.github_login as string | null) ?? null,
    },
    privacy: {
      redact_values_env: (rawPrivacy.redact_values_env as string | null) ?? null,
      redact_values: Array.isArray(rawPrivacy.redact_values) ? (rawPrivacy.redact_values as string[]) : [],
    },
    limits: {
      max_commits_per_run: Number(rawLimits.max_commits_per_run ?? 200),
      max_diff_bytes_per_commit: Number(rawLimits.max_diff_bytes_per_commit ?? 524288),
      max_text_file_bytes: Number(rawLimits.max_text_file_bytes ?? 131072),
      max_notebook_bytes: Number(rawLimits.max_notebook_bytes ?? 8388608),
      max_packet_bytes: Number(rawLimits.max_packet_bytes ?? 2097152),
      max_files_per_source: Number(rawLimits.max_files_per_source ?? 2000),
      max_total_source_bytes: Number(rawLimits.max_total_source_bytes ?? 16777216),
    },
    projects: rawProjects.map(normalizeProjectRoute),
  };
}

/**
 * Exact match for `workspace.py:183`:
 *   "redaction-v2-" + hashlib.sha256(json.dumps(sorted(extra_redactions)).encode()).hexdigest()
 */
export function computePolicyEpoch(extraRedactions: string[]): string {
  const sorted = [...extraRedactions].sort(compareCodePoints);
  const serialized = pythonDefaultJsonDumps(sorted);
  return "redaction-v2-" + createHash("sha256").update(Buffer.from(serialized, "utf8")).digest("hex");
}

export function locatorKey(projectId: string, sourceId: string): string {
  return `${projectId}\0${sourceId}`;
}

export function sourceFingerprint(
  config: ResolvedConfig,
  project: ProjectRoute,
  source: SourceRoute,
  includeDefaultMode = true
): string {
  const srcData: Record<string, unknown> = { ...source };
  if (!includeDefaultMode && srcData.collection_mode === "commits") {
    delete srcData.collection_mode;
  }
  const mp = srcData.measurement_paths as string[] | undefined;
  if (!mp || mp.length === 0) {
    delete srcData.measurement_paths;
  }
  const locator = config.locators.get(locatorKey(project.project_id, source.source_id));
  if (locator === undefined) {
    throw new TracefolioError("missing_binding", `No locator for ${project.project_id}/${source.source_id}`);
  }
  const payload: Record<string, unknown> = {
    source: srcData,
    project_context: project.context,
    locator,
    authors: Array.from(config.authorEmails).sort(compareCodePoints),
    privacy: config.policy.epoch,
  };
  if (config.githubUserId !== null && config.githubUserId !== undefined) {
    payload.github_user_id = config.githubUserId;
  }
  return digest(payload);
}

export function projectFingerprint(
  config: ResolvedConfig,
  project: ProjectRoute,
  includeDefaultMode = true
): string {
  const projData: Record<string, unknown> = {
    ...project,
    sources: project.sources.map((src) => {
      const copy: Record<string, unknown> = { ...src };
      if (!includeDefaultMode && copy.collection_mode === "commits") {
        delete copy.collection_mode;
      }
      const mp = copy.measurement_paths as string[] | undefined;
      if (!mp || mp.length === 0) {
        delete copy.measurement_paths;
      }
      return copy;
    }),
  };
  return digest({
    project: projData,
    sources: project.sources.map((s) => sourceFingerprint(config, project, s, includeDefaultMode)),
  });
}

export function validProjectFingerprints(config: ResolvedConfig, project: ProjectRoute): Set<string> {
  return new Set([
    projectFingerprint(config, project, true),
    projectFingerprint(config, project, false),
  ]);
}

export function resolveLocalPath(rawPath: string): string {
  return path.resolve(rawPath);
}
