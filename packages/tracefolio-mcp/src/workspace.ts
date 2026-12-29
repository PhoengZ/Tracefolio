import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJsonPretty, parseJsonLossless } from "./canonical.js";
import {
  isGitHubSource,
  REPOSITORY_RE,
  RouteRegistrySchema,
  type RouteRegistry,
} from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { computePolicyEpoch, locatorKey, type ResolvedConfig } from "./fingerprints.js";
import {
  createPrivacyPolicy,
  isRelativeTo,
  rejectLinks,
  resolvePathPermissive,
  securePrivateRoot,
} from "./privacy.js";

export const WORKSPACE_FILENAME = "workspace.json";
export const DEFAULT_INCLUDE_PATHS: readonly string[] = ["**"];

function pathsEqual(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function validateAbsoluteDir(
  rawPath: string,
  options: { allowMissing?: boolean } = {},
): string {
  const allowMissing = options.allowMissing ?? false;
  if (!rawPath || !path.isAbsolute(rawPath)) {
    throw new TracefolioError("unsafe_root", "Path must be an absolute path.");
  }
  rejectLinks(rawPath);
  let resolved: string;
  try {
    resolved = resolvePathPermissive(rawPath);
  } catch {
    throw new TracefolioError("unsafe_root", "Could not resolve path safely.");
  }
  const anchor = path.parse(resolved).root;
  const home = resolvePathPermissive(os.homedir());
  if (pathsEqual(resolved, anchor) || pathsEqual(resolved, home)) {
    throw new TracefolioError(
      "unsafe_root",
      "System root or user home root cannot be linked directly.",
    );
  }
  if (!allowMissing) {
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new TracefolioError("unsafe_root", "Target directory does not exist.");
    }
  }
  return resolved;
}

export function resolveTracefolioHome(explicitHome?: string | null): string {
  const raw = explicitHome || process.env.TRACEFOLIO_HOME;
  if (raw) {
    return validateAbsoluteDir(raw, { allowMissing: true });
  }
  const home = path.join(resolvePathPermissive(os.homedir()), ".tracefolio");
  rejectLinks(home);
  return home;
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const temp = path.join(parent, `${path.basename(filePath)}.tmp-${randomUUID().replace(/-/g, "")}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(
      temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    const content = `${canonicalJsonPretty(data, 2)}\n`;
    fs.writeSync(fd, content, null, "utf8");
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

export class Workspace {
  readonly home: string;
  readonly configPath: string;
  readonly stateRoot: string;
  readonly profilePath: string;
  readonly resumesDir: string;

  constructor(home: string) {
    this.home = home;
    this.configPath = path.join(home, WORKSPACE_FILENAME);
    this.stateRoot = path.join(home, "state");
    this.profilePath = path.join(home, "profile.yaml");
    this.resumesDir = path.join(home, "resumes");
  }

  static open(
    home?: string | null,
    options: { readOnly?: boolean } = {},
  ): Workspace {
    const readOnly = options.readOnly ?? false;
    const resolved = resolveTracefolioHome(home);
    if (!readOnly) {
      securePrivateRoot(resolved);
    }
    const ws = new Workspace(resolved);
    if (!readOnly && !fs.existsSync(ws.configPath)) {
      ws.save(RouteRegistrySchema.parse({ state_dir_env: null, projects: [] }));
    }
    return ws;
  }

  withLock<T>(fn: () => T): T {
    const lockDir = path.join(this.home, ".workspace.lock");
    fs.mkdirSync(this.home, { recursive: true });
    try {
      fs.mkdirSync(lockDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new TracefolioError(
          "workspace_locked",
          "Another operation is modifying workspace configuration.",
          3,
        );
      }
      throw err;
    }
    try {
      return fn();
    } finally {
      if (fs.existsSync(lockDir)) {
        fs.rmdirSync(lockDir);
      }
    }
  }

  load(): RouteRegistry {
    if (!fs.existsSync(this.configPath)) {
      return RouteRegistrySchema.parse({ state_dir_env: null, projects: [] });
    }
    try {
      const raw = fs.readFileSync(this.configPath, "utf8");
      return RouteRegistrySchema.parse(parseJsonLossless(raw));
    } catch {
      throw new TracefolioError("invalid_config", "Workspace configuration is invalid.");
    }
  }

  save(registry: RouteRegistry): void {
    const validated = RouteRegistrySchema.parse(registry);
    securePrivateRoot(this.home);
    atomicWriteJson(this.configPath, validated);
  }

  resolveConfig(
    options: { projectIds?: readonly string[] | null; requireLocalDirs?: boolean } = {},
  ): ResolvedConfig {
    const requireLocalDirs = options.requireLocalDirs ?? true;
    const targetIds =
      options.projectIds !== undefined && options.projectIds !== null
        ? new Set(options.projectIds)
        : null;

    const registry = this.load();
    const state = resolvePathPermissive(this.stateRoot);
    rejectLinks(this.stateRoot);
    const homeResolved = resolvePathPermissive(this.home);

    const locators = new Map<string, string>();
    const privateValues: string[] = [this.home, state, this.configPath];
    const identities = registry.owner.author_emails
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
    privateValues.push(...identities);
    const extraRedactions = registry.privacy.redact_values.filter((v) => v.length >= 4);
    privateValues.push(...extraRedactions);

    const sourceRoots: string[] = [];
    for (const project of registry.projects) {
      if (!project.enabled) continue;
      const mustExist =
        requireLocalDirs && (targetIds === null || targetIds.has(project.project_id));
      for (const source of project.sources) {
        let value: string;
        if (isGitHubSource(source)) {
          value = source.repository ?? "";
          if (
            !REPOSITORY_RE.test(value) ||
            value.split("/")[1] === "." ||
            value.split("/")[1] === ".."
          ) {
            throw new TracefolioError("invalid_repository");
          }
        } else {
          if (!source.root_path) {
            throw new TracefolioError("missing_binding");
          }
          const root = validateAbsoluteDir(source.root_path, { allowMissing: !mustExist });
          sourceRoots.push(root);
          value = root;
        }
        locators.set(locatorKey(project.project_id, source.source_id), value);
        privateValues.push(
          value,
          value.replace(/\\/g, "/"),
          value.replace(/\//g, "\\"),
        );
      }
    }

    for (const root of sourceRoots) {
      if (
        isRelativeTo(state, root) ||
        isRelativeTo(root, state) ||
        isRelativeTo(homeResolved, root) ||
        isRelativeTo(root, homeResolved)
      ) {
        throw new TracefolioError(
          "unsafe_root",
          "Linked source directory must not overlap with Tracefolio workspace/state.",
        );
      }
    }

    const epoch = computePolicyEpoch(extraRedactions);
    const policy = createPrivacyPolicy(
      privateValues.filter((v) => v.length > 0),
      epoch,
    );

    return {
      registry,
      state_root: state,
      config_paths: [this.configPath],
      locators,
      policy,
      author_emails: new Set(identities.map((v) => v.toLowerCase())),
      local_state_checkout: null,
      github_user_id: registry.owner.github_user_id,
      github_login: registry.owner.github_login,
    };
  }
}
