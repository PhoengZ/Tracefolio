import { createHash } from "node:crypto";
import { compareCodePoints, digest, pythonDefaultJsonDumps } from "./canonical.js";
import type { ProjectRoute, RouteRegistry, SourceRoute } from "./contracts/routes.js";
import type { PrivacyPolicy } from "./privacy.js";

export interface ResolvedConfig {
  readonly registry: RouteRegistry;
  readonly state_root: string;
  readonly config_paths: readonly string[];
  readonly locators: ReadonlyMap<string, string>;
  readonly policy: PrivacyPolicy;
  readonly author_emails: ReadonlySet<string>;
  readonly local_state_checkout: string | null;
  readonly github_user_id: number | null;
  readonly github_login: string | null;
}

export function locatorKey(projectId: string, sourceId: string): string {
  return `${projectId}\0${sourceId}`;
}

export function getLocator(
  config: ResolvedConfig,
  projectId: string,
  sourceId: string,
): string {
  const value = config.locators.get(locatorKey(projectId, sourceId));
  if (value === undefined) {
    throw new Error(`Missing locator for ${projectId}/${sourceId}`);
  }
  return value;
}

/**
 * Matches Python workspace.py:183-185:
 * "redaction-v2-" + sha256(json.dumps(sorted(extra_redactions)).encode()).hexdigest()
 */
export function computePolicyEpoch(extraRedactions: readonly string[]): string {
  const sorted = [...extraRedactions].sort(compareCodePoints);
  const encoded = Buffer.from(pythonDefaultJsonDumps(sorted), "utf8");
  return `redaction-v2-${createHash("sha256").update(encoded).digest("hex")}`;
}

function normalizedSourceDict(
  source: SourceRoute,
  includeDefaultMode: boolean,
): Record<string, unknown> {
  const srcData: Record<string, unknown> = { ...source };
  if (!includeDefaultMode && srcData.collection_mode === "commits") {
    delete srcData.collection_mode;
  }
  if (!Array.isArray(srcData.measurement_paths) || srcData.measurement_paths.length === 0) {
    delete srcData.measurement_paths;
  }
  return srcData;
}

export function sourceFingerprint(
  config: ResolvedConfig,
  project: ProjectRoute,
  source: SourceRoute,
  options: { includeDefaultMode?: boolean } = {},
): string {
  const includeDefaultMode = options.includeDefaultMode ?? true;
  const srcData = normalizedSourceDict(source, includeDefaultMode);
  const payload: Record<string, unknown> = {
    source: srcData,
    project_context: project.context,
    locator: getLocator(config, project.project_id, source.source_id),
    authors: [...config.author_emails].sort(compareCodePoints),
    privacy: config.policy.epoch,
  };
  if (config.github_user_id !== null) {
    payload.github_user_id = config.github_user_id;
  }
  return digest(payload);
}

export function projectFingerprint(
  config: ResolvedConfig,
  project: ProjectRoute,
  options: { includeDefaultMode?: boolean } = {},
): string {
  const includeDefaultMode = options.includeDefaultMode ?? true;
  const projData: Record<string, unknown> = {
    ...project,
    sources: project.sources.map((s) => normalizedSourceDict(s, includeDefaultMode)),
  };
  return digest({
    project: projData,
    sources: project.sources.map((s) =>
      sourceFingerprint(config, project, s, { includeDefaultMode }),
    ),
  });
}

export function validProjectFingerprints(
  config: ResolvedConfig,
  project: ProjectRoute,
): Set<string> {
  return new Set([
    projectFingerprint(config, project, { includeDefaultMode: true }),
    projectFingerprint(config, project, { includeDefaultMode: false }),
  ]);
}
