import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareCodePoints } from "./canonical.js";
import {
  DEFAULT_EXCLUDE_PATHS,
  isGitHubSource,
  OwnerSchema,
  ProjectRouteSchema,
  REPOSITORY_RE,
  SourceRouteSchema,
  type ProjectRoute,
  type SourceKind,
  type SourceRoute,
} from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { createLogger } from "./logger.js";
import { isRelativeTo, rejectLinks, resolvePathPermissive } from "./privacy.js";
import { logicalId } from "./state.js";
import { DEFAULT_INCLUDE_PATHS, validateAbsoluteDir, type Workspace } from "./workspace.js";

const logger = createLogger("workspace_ops");

export type CollectionMode = "snapshot" | "commits";
export type ManageProjectAction = "list" | "enable" | "disable" | "update" | "remove";

export interface UpdateOwnerIdentityOptions {
  readonly githubUserId?: number | null;
  readonly githubLogin?: string | null;
  readonly authorEmails?: readonly string[] | null;
  readonly mergeEmails?: boolean;
}

export interface UpdateOwnerIdentityResult {
  readonly github_user_id: number | null;
  readonly github_login: string | null;
  readonly author_email_count: number;
}

export interface ConnectDirectoryOptions {
  readonly path: string;
  readonly projectId: string;
  readonly title: string;
  readonly context?: string;
  readonly sourceId?: string;
  readonly collectionMode?: CollectionMode;
  readonly includePaths?: readonly string[] | null;
  readonly excludePaths?: readonly string[] | null;
  readonly measurementPaths?: readonly string[] | null;
}

export interface ConnectGithubOptions {
  readonly repository: string;
  readonly projectId: string;
  readonly title: string;
  readonly context?: string;
  readonly sourceId?: string;
  readonly allowPrivate?: boolean;
  readonly collectionMode?: CollectionMode;
  readonly ref?: string | null;
  readonly includePaths?: readonly string[] | null;
  readonly excludePaths?: readonly string[] | null;
  readonly measurementPaths?: readonly string[] | null;
}

export interface ConnectSourceResult {
  readonly status: "created" | "updated";
  readonly project_id: string;
  readonly source_id: string;
  readonly kind: SourceKind;
  readonly visibility: "public" | "private" | null;
  readonly collection_mode: CollectionMode;
}

export interface ManageProjectOptions {
  readonly projectId?: string | null;
  readonly sourceId?: string | null;
  readonly title?: string | null;
  readonly context?: string | null;
  readonly includePaths?: readonly string[] | null;
  readonly excludePaths?: readonly string[] | null;
  readonly measurementPaths?: readonly string[] | null;
  readonly redactValues?: readonly unknown[] | null;
  readonly resetStateOnPolicyChange?: boolean;
}

export interface ManagedSourceSummary {
  readonly source_id: string;
  readonly kind: SourceKind;
  readonly collection_mode: CollectionMode;
  readonly visibility: "public" | "private" | null;
  readonly include_paths: string[];
  readonly exclude_paths: string[];
  readonly measurement_paths: string[];
  readonly ref: string | null;
}

export interface ManagedProjectSummary {
  readonly project_id: string;
  readonly title: string;
  readonly context: string;
  readonly enabled: boolean;
  readonly sources: ManagedSourceSummary[];
}

export interface ManageProjectListResult {
  readonly project_count: number;
  readonly github_connected: boolean;
  readonly github_login: string | null;
  readonly author_email_count: number;
  readonly projects: ManagedProjectSummary[];
}

export interface ManageProjectRemoveResult {
  readonly status: "removed";
  readonly project_id: string;
}

export interface ManageProjectMutateResult {
  readonly status: "enable" | "disable" | "update";
  readonly project_id: string;
  readonly enabled: boolean;
  readonly title: string;
  readonly updated_source?: ManagedSourceSummary;
}

export interface ManageProjectPrivacyResult {
  readonly status: "updated";
  readonly redact_value_count: number;
  readonly archived_state_dir?: string;
}

export type ManageProjectResult =
  | ManageProjectListResult
  | ManageProjectRemoveResult
  | ManageProjectMutateResult
  | ManageProjectPrivacyResult;

function casefold(value: string): string {
  return value.toLowerCase().replace(/ß/g, "ss");
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) {
    count++;
  }
  return count;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function parseSourceRouteOrThrow(input: Record<string, unknown>): SourceRoute {
  const parsed = SourceRouteSchema.safeParse(input);
  if (!parsed.success) {
    throw new TracefolioError(
      "invalid_arguments",
      parsed.error.issues[0]?.message ?? "Invalid source configuration.",
    );
  }
  return parsed.data;
}

function parseProjectRouteOrThrow(input: Record<string, unknown>): ProjectRoute {
  const parsed = ProjectRouteSchema.safeParse(input);
  if (!parsed.success) {
    throw new TracefolioError(
      "invalid_arguments",
      parsed.error.issues[0]?.message ?? "Invalid project configuration.",
    );
  }
  return parsed.data;
}

function upsertProjectSource(
  ws: Workspace,
  params: {
    readonly projectId: string;
    readonly title: string;
    readonly context: string;
    readonly defaultContext: string;
    readonly source: SourceRoute;
  },
): ConnectSourceResult {
  return ws.withLock(() => {
    const registry = ws.load();
    const projects: ProjectRoute[] = registry.projects.map((p) => ({
      ...p,
      sources: [...p.sources],
    }));

    const existing = projects.find((p) => p.project_id === params.projectId);
    let action: "created" | "updated";
    if (!existing) {
      const project = parseProjectRouteOrThrow({
        project_id: params.projectId,
        title: params.title,
        context: params.context || params.defaultContext,
        enabled: true,
        sources: [params.source],
      });
      projects.push(project);
      action = "created";
    } else {
      existing.title = params.title || existing.title;
      if (params.context) {
        existing.context = params.context;
      }
      const idx = existing.sources.findIndex(
        (oldSrc) => oldSrc.source_id === params.source.source_id,
      );
      if (idx >= 0) {
        existing.sources[idx] = params.source;
      } else {
        existing.sources.push(params.source);
      }
      action = "updated";
    }

    ws.save({ ...registry, projects });
    return {
      status: action,
      project_id: params.projectId,
      source_id: params.source.source_id,
      kind: params.source.kind,
      visibility: isGitHubSource(params.source) ? params.source.visibility : null,
      collection_mode: params.source.collection_mode,
    };
  });
}

export function updateOwnerIdentity(
  ws: Workspace,
  options: UpdateOwnerIdentityOptions = {},
): UpdateOwnerIdentityResult {
  const mergeEmails = options.mergeEmails ?? true;
  try {
    const result = ws.withLock(() => {
      const registry = ws.load();
      const ownerDraft = {
        ...registry.owner,
        author_emails: [...registry.owner.author_emails],
      };

      if (options.githubUserId !== undefined && options.githubUserId !== null) {
        ownerDraft.github_user_id = options.githubUserId;
      }
      if (options.githubLogin !== undefined && options.githubLogin !== null) {
        ownerDraft.github_login = options.githubLogin;
      }
      if (options.authorEmails !== undefined && options.authorEmails !== null) {
        const clean = options.authorEmails
          .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
          .map((e) => casefold(e.trim()));
        if (mergeEmails) {
          const existing = ownerDraft.author_emails
            .filter((e) => e.trim().length > 0)
            .map((e) => casefold(e.trim()));
          ownerDraft.author_emails = [...new Set([...existing, ...clean])].sort(compareCodePoints);
        } else {
          ownerDraft.author_emails = [...new Set(clean)].sort(compareCodePoints);
        }
      }

      const parsedOwner = OwnerSchema.safeParse(ownerDraft);
      if (!parsedOwner.success) {
        throw new TracefolioError(
          "invalid_arguments",
          parsedOwner.error.issues[0]?.message ?? "Invalid owner identity.",
        );
      }

      ws.save({ ...registry, owner: parsedOwner.data });
      return {
        github_user_id: parsedOwner.data.github_user_id,
        github_login: parsedOwner.data.github_login,
        author_email_count: parsedOwner.data.author_emails.length,
      };
    });
    logger.info("update_owner_identity");
    return result;
  } catch (err) {
    logger.warn("update_owner_identity", err instanceof TracefolioError ? err.code : "unexpected");
    throw err;
  }
}

export function connectDirectory(
  ws: Workspace,
  options: ConnectDirectoryOptions,
): ConnectSourceResult {
  const sourceId = options.sourceId ?? "main";
  const collectionMode = options.collectionMode ?? "snapshot";
  try {
    logicalId(options.projectId);
    logicalId(sourceId);
    const cleanTitle = options.title.trim();
    if (!cleanTitle) {
      throw new TracefolioError("invalid_arguments", "title must be non-empty.");
    }
    const root = validateAbsoluteDir(options.path);
    const homeResolved = resolvePathPermissive(ws.home);
    if (isRelativeTo(root, homeResolved) || isRelativeTo(homeResolved, root)) {
      throw new TracefolioError(
        "unsafe_root",
        "Cannot link a directory that overlaps with Tracefolio home.",
      );
    }

    const isGit = fs.existsSync(path.join(root, ".git"));
    const kind: "local_git" | "local_directory" = isGit ? "local_git" : "local_directory";
    const effectiveMode: CollectionMode = isGit ? collectionMode : "snapshot";

    const routeSource = parseSourceRouteOrThrow({
      source_id: sourceId,
      kind,
      collection_mode: effectiveMode,
      root_path: root,
      include_paths:
        options.includePaths && options.includePaths.length > 0
          ? [...options.includePaths]
          : [...DEFAULT_INCLUDE_PATHS],
      exclude_paths:
        options.excludePaths !== undefined && options.excludePaths !== null
          ? [...options.excludePaths]
          : [...DEFAULT_EXCLUDE_PATHS],
      measurement_paths:
        options.measurementPaths && options.measurementPaths.length > 0
          ? [...options.measurementPaths]
          : [],
    });

    const result = upsertProjectSource(ws, {
      projectId: options.projectId,
      title: cleanTitle,
      context: (options.context ?? "").trim(),
      defaultContext: `Work from local directory for ${cleanTitle}.`,
      source: routeSource,
    });
    logger.info("connect_directory");
    return result;
  } catch (err) {
    logger.warn("connect_directory", err instanceof TracefolioError ? err.code : "unexpected");
    throw err;
  }
}

export function connectGithub(
  ws: Workspace,
  options: ConnectGithubOptions,
): ConnectSourceResult {
  const sourceId = options.sourceId ?? "main";
  const allowPrivate = options.allowPrivate ?? false;
  const collectionMode = options.collectionMode ?? "snapshot";
  try {
    logicalId(options.projectId);
    logicalId(sourceId);
    const cleanTitle = options.title.trim();
    if (!cleanTitle) {
      throw new TracefolioError("invalid_arguments", "title must be non-empty.");
    }
    const repo = options.repository.trim();
    const repoParts = repo.split("/");
    if (
      !REPOSITORY_RE.test(repo) ||
      repoParts.length !== 2 ||
      repoParts[1] === "." ||
      repoParts[1] === ".."
    ) {
      throw new TracefolioError(
        "invalid_repository",
        "Expected GitHub repository in owner/repo format.",
      );
    }

    const visibility: "public" | "private" = allowPrivate ? "private" : "public";
    const routeSource = parseSourceRouteOrThrow({
      source_id: sourceId,
      kind: "github",
      collection_mode: collectionMode,
      visibility,
      repository: repo,
      ref: options.ref ?? null,
      include_paths:
        options.includePaths && options.includePaths.length > 0
          ? [...options.includePaths]
          : [...DEFAULT_INCLUDE_PATHS],
      exclude_paths:
        options.excludePaths !== undefined && options.excludePaths !== null
          ? [...options.excludePaths]
          : [...DEFAULT_EXCLUDE_PATHS],
      measurement_paths:
        options.measurementPaths && options.measurementPaths.length > 0
          ? [...options.measurementPaths]
          : [],
    });

    const result = upsertProjectSource(ws, {
      projectId: options.projectId,
      title: cleanTitle,
      context: (options.context ?? "").trim(),
      defaultContext: `Work from GitHub repository ${repo}.`,
      source: routeSource,
    });
    logger.info("connect_github");
    return result;
  } catch (err) {
    logger.warn("connect_github", err instanceof TracefolioError ? err.code : "unexpected");
    throw err;
  }
}

export function manageProject(
  ws: Workspace,
  action: "list",
  options?: ManageProjectOptions,
): ManageProjectListResult;
export function manageProject(
  ws: Workspace,
  action: "remove",
  options?: ManageProjectOptions,
): ManageProjectRemoveResult;
export function manageProject(
  ws: Workspace,
  action: "enable" | "disable",
  options?: ManageProjectOptions,
): ManageProjectMutateResult;
export function manageProject(
  ws: Workspace,
  action: "update",
  options: ManageProjectOptions & { readonly projectId: string },
): ManageProjectMutateResult;
export function manageProject(
  ws: Workspace,
  action: "update",
  options: ManageProjectOptions & {
    readonly projectId?: null | undefined;
    readonly redactValues: readonly unknown[];
  },
): ManageProjectPrivacyResult;
export function manageProject(
  ws: Workspace,
  action: ManageProjectAction,
  options?: ManageProjectOptions,
): ManageProjectResult;
export function manageProject(
  ws: Workspace,
  action: ManageProjectAction,
  options: ManageProjectOptions = {},
): ManageProjectResult {
  const logAction = `manage_project:${action}`;
  try {
    if (action === "list") {
      const registry = ws.load();
      const items: ManagedProjectSummary[] = registry.projects.map((p) => ({
        project_id: p.project_id,
        title: p.title,
        context: p.context,
        enabled: p.enabled,
        sources: p.sources.map((s) => ({
          source_id: s.source_id,
          kind: s.kind,
          collection_mode: s.collection_mode,
          visibility: isGitHubSource(s) ? s.visibility : null,
          include_paths: [...s.include_paths],
          exclude_paths: [...s.exclude_paths],
          measurement_paths: [...s.measurement_paths],
          ref: s.ref,
        })),
      }));
      logger.info(logAction);
      return {
        project_count: items.length,
        github_connected: registry.owner.github_user_id !== null,
        github_login: registry.owner.github_login,
        author_email_count: registry.owner.author_emails.length,
        projects: items,
      };
    }

    if (action !== "enable" && action !== "disable" && action !== "update" && action !== "remove") {
      throw new TracefolioError("invalid_arguments", "Unsupported project management action.");
    }

    const result = ws.withLock((): ManageProjectResult => {
      let registry = ws.load();
      let pendingArchive = false;

      if (options.redactValues !== undefined && options.redactValues !== null) {
        const cleanRedacts = options.redactValues.filter(
          (v): v is string => typeof v === "string" && codePointLength(v) >= 4,
        );
        const currentSorted = [...new Set(registry.privacy.redact_values)].sort(compareCodePoints);
        const nextRedacts = [
          ...new Set([...registry.privacy.redact_values, ...cleanRedacts]),
        ].sort(compareCodePoints);

        if (!arraysEqual(nextRedacts, currentSorted)) {
          const policyFile = path.join(ws.stateRoot, "policy.json");
          if (fs.existsSync(policyFile)) {
            if (!options.resetStateOnPolicyChange) {
              throw new TracefolioError(
                "privacy_policy_changed",
                "State already exists under a previous redaction policy. Pass " +
                  "reset_state_on_policy_change=True to archive old state and start fresh " +
                  "under the updated redaction policy.",
              );
            }
            rejectLinks(ws.stateRoot);
            pendingArchive = true;
          }
          registry = {
            ...registry,
            privacy: {
              ...registry.privacy,
              redact_values: nextRedacts,
            },
          };
        }

        if (
          (options.projectId === undefined || options.projectId === null) &&
          action === "update"
        ) {
          const archivedStateDir = pendingArchive ? archiveStateRoot(ws) : null;
          saveWithArchiveRollback(ws, registry, archivedStateDir);
          const resp: ManageProjectPrivacyResult = archivedStateDir
            ? {
                status: "updated",
                redact_value_count: registry.privacy.redact_values.length,
                archived_state_dir: archivedStateDir,
              }
            : {
                status: "updated",
                redact_value_count: registry.privacy.redact_values.length,
              };
          return resp;
        }
      }

      if (!options.projectId) {
        throw new TracefolioError("invalid_arguments", "project_id is required.");
      }
      logicalId(options.projectId);

      const projects: ProjectRoute[] = registry.projects.map((p) => ({
        ...p,
        sources: [...p.sources],
      }));
      const idx = projects.findIndex((p) => p.project_id === options.projectId);
      if (idx === -1) {
        throw new TracefolioError("unknown_project", `Project '${options.projectId}' not found.`);
      }

      if (action === "remove") {
        projects.splice(idx, 1);
        const archivedStateDir = pendingArchive ? archiveStateRoot(ws) : null;
        saveWithArchiveRollback(ws, { ...registry, projects }, archivedStateDir);
        return {
          status: "removed",
          project_id: options.projectId,
        };
      }

      const target = projects[idx];
      let updatedSource: ManagedSourceSummary | undefined;
      if (action === "enable") {
        target.enabled = true;
      } else if (action === "disable") {
        target.enabled = false;
      } else if (action === "update") {
        if (options.title !== undefined && options.title !== null) {
          if (!options.title.trim()) {
            throw new TracefolioError("invalid_arguments", "title must be non-empty.");
          }
          target.title = options.title.trim();
        }
        if (options.context !== undefined && options.context !== null) {
          if (!options.context.trim()) {
            throw new TracefolioError("invalid_arguments", "context must be non-empty.");
          }
          target.context = options.context.trim();
        }
        const hasScopeUpdate =
          (options.includePaths !== undefined && options.includePaths !== null) ||
          (options.excludePaths !== undefined && options.excludePaths !== null) ||
          (options.measurementPaths !== undefined && options.measurementPaths !== null);
        if (hasScopeUpdate || (options.sourceId !== undefined && options.sourceId !== null)) {
          let srcIdx = -1;
          if (options.sourceId !== undefined && options.sourceId !== null) {
            logicalId(options.sourceId);
            srcIdx = target.sources.findIndex((s) => s.source_id === options.sourceId);
            if (srcIdx === -1) {
              throw new TracefolioError(
                "unknown_source",
                `Source '${options.sourceId}' not found in project '${options.projectId}'.`,
              );
            }
          } else if (target.sources.length === 1) {
            srcIdx = 0;
          } else {
            throw new TracefolioError(
              "invalid_arguments",
              "source_id is required when updating source paths on a multi-source project.",
            );
          }

          const existingSrc = target.sources[srcIdx];
          if (options.includePaths !== undefined && options.includePaths !== null) {
            const cleanIncludes = options.includePaths
              .map((p) => (typeof p === "string" ? p.trim() : ""))
              .filter(Boolean);
            if (cleanIncludes.length === 0) {
              throw new TracefolioError(
                "invalid_arguments",
                'include_paths must be non-empty (use ["**"] to allow all paths).',
              );
            }
          }
          const nextIncludePaths =
            options.includePaths !== undefined && options.includePaths !== null
              ? options.includePaths.map((p) => p.trim()).filter(Boolean)
              : [...existingSrc.include_paths];
          const nextExcludePaths =
            options.excludePaths !== undefined && options.excludePaths !== null
              ? options.excludePaths.map((p) => p.trim()).filter(Boolean)
              : [...existingSrc.exclude_paths];
          const nextMeasurementPaths =
            options.measurementPaths !== undefined && options.measurementPaths !== null
              ? options.measurementPaths.map((p) => p.trim()).filter(Boolean)
              : [...existingSrc.measurement_paths];

          const nextSrc = parseSourceRouteOrThrow({
            ...existingSrc,
            include_paths: nextIncludePaths,
            exclude_paths: nextExcludePaths,
            measurement_paths: nextMeasurementPaths,
          });
          target.sources[srcIdx] = nextSrc;
          updatedSource = {
            source_id: nextSrc.source_id,
            kind: nextSrc.kind,
            collection_mode: nextSrc.collection_mode,
            visibility: isGitHubSource(nextSrc) ? nextSrc.visibility : null,
            include_paths: [...nextSrc.include_paths],
            exclude_paths: [...nextSrc.exclude_paths],
            measurement_paths: [...nextSrc.measurement_paths],
            ref: nextSrc.ref,
          };
        }
      }

      const archivedStateDir = pendingArchive ? archiveStateRoot(ws) : null;
      saveWithArchiveRollback(ws, { ...registry, projects }, archivedStateDir);
      const mutateResult: ManageProjectMutateResult = updatedSource
        ? {
            status: action,
            project_id: options.projectId,
            enabled: target.enabled,
            title: target.title,
            updated_source: updatedSource,
          }
        : {
            status: action,
            project_id: options.projectId,
            enabled: target.enabled,
            title: target.title,
          };
      return mutateResult;
    });

    logger.info(logAction);
    return result;
  } catch (err) {
    logger.warn(logAction, err instanceof TracefolioError ? err.code : "unexpected");
    throw err;
  }
}

function archiveStateRoot(ws: Workspace): string {
  const archiveName = `state-archived-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const archivePath = path.join(ws.home, archiveName);
  try {
    fs.renameSync(ws.stateRoot, archivePath);
  } catch {
    throw new TracefolioError("state_write_failed", "Operation could not be completed.", 4);
  }
  return archivePath;
}

function saveWithArchiveRollback(
  ws: Workspace,
  registry: Parameters<Workspace["save"]>[0],
  archivedStateDir: string | null,
): void {
  try {
    ws.save(registry);
  } catch (err) {
    if (archivedStateDir && !fs.existsSync(ws.stateRoot)) {
      try {
        fs.renameSync(archivedStateDir, ws.stateRoot);
      } catch {
        // Best-effort rollback; preserve original save failure.
      }
    }
    throw err;
  }
}
