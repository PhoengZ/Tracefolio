import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  compareCodePoints,
  parseJsonLossless,
  pythonDefaultJsonDumps,
  TracefolioError,
} from "./canonical.js";
import { normalizeRegistry } from "./fingerprints.js";
import { createPlatformKeyring, type KeyringBackend } from "./keyring.js";

const KEYRING_SERVICE_BASE = "tracefolio-github-oauth";
const TOKEN_KEY = "access_token";
const SCOPES_KEY = "token_scopes";

export function keyringService(homeNamespace?: string | null): string {
  const ns = homeNamespace || process.env.TRACEFOLIO_HOME || "";
  if (!ns) {
    return KEYRING_SERVICE_BASE;
  }
  const digest = createHash("sha256").update(Buffer.from(ns, "utf8")).digest("hex").slice(0, 12);
  return `${KEYRING_SERVICE_BASE}-${digest}`;
}

export function saveToken(
  token: string,
  scopes: string[],
  opts: { keyring?: KeyringBackend; homeNamespace?: string | null } = {}
): void {
  const kr = opts.keyring ?? createPlatformKeyring();
  const service = keyringService(opts.homeNamespace);
  const sortedScopes = Array.from(new Set(scopes)).sort(compareCodePoints);
  // Match Python `json.dumps(sorted(set(scopes)))`
  const serializedScopes = pythonDefaultJsonDumps(sortedScopes);
  kr.setPassword(service, TOKEN_KEY, token);
  kr.setPassword(service, SCOPES_KEY, serializedScopes);
}

export function deleteToken(
  opts: { keyring?: KeyringBackend; homeNamespace?: string | null } = {}
): boolean {
  const kr = opts.keyring ?? createPlatformKeyring();
  const service = keyringService(opts.homeNamespace);
  let removed = false;
  for (const key of [TOKEN_KEY, SCOPES_KEY]) {
    try {
      const existing = kr.getPassword(service, key);
      if (existing !== null) {
        if (kr.deletePassword(service, key)) {
          removed = true;
        }
      }
    } catch {
      // ignore missing/unavailable during delete
    }
  }
  return removed;
}

export function getGithubToken(
  opts: { keyring?: KeyringBackend; homeNamespace?: string | null } = {}
): { token: string | null; source: "env" | "keyring" | "none" } {
  for (const envName of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const val = (process.env[envName] ?? "").trim();
    if (val) {
      return { token: val, source: "env" };
    }
  }
  const kr = opts.keyring ?? createPlatformKeyring();
  const service = keyringService(opts.homeNamespace);
  try {
    const stored = kr.getPassword(service, TOKEN_KEY);
    if (stored && stored.trim()) {
      return { token: stored.trim(), source: "keyring" };
    }
  } catch {
    // Graceful fallback matching Python `github_oauth.py:185`
  }
  return { token: null, source: "none" };
}

export function getStoredScopes(
  opts: { keyring?: KeyringBackend; homeNamespace?: string | null } = {}
): string[] {
  const kr = opts.keyring ?? createPlatformKeyring();
  const service = keyringService(opts.homeNamespace);
  try {
    const raw = kr.getPassword(service, SCOPES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((s): s is string => typeof s === "string");
    }
  } catch {
    // ignore
  }
  return [];
}

function updateWorkspaceOwnerIdentity(
  homeDir: string,
  identity: {
    github_user_id: number;
    github_login: string | null;
    author_emails: string[];
  }
): { github_user_id: number; github_login: string | null; author_email_count: number } {
  const configPath = path.join(homeDir, "workspace.json");
  if (!fs.existsSync(configPath)) {
    throw new TracefolioError("invalid_config", `workspace.json not found at ${configPath}`);
  }
  const lockDir = path.join(homeDir, ".workspace.lock");
  try {
    fs.mkdirSync(lockDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new TracefolioError("workspace_locked", "Workspace is locked.", 3);
    }
    throw err;
  }
  try {
    const raw = parseJsonLossless<Record<string, unknown>>(fs.readFileSync(configPath, "utf8"));
    const reg = normalizeRegistry(raw);
    reg.owner.github_user_id = identity.github_user_id;
    reg.owner.github_login = identity.github_login;
    const merged = Array.from(
      new Set([
        ...reg.owner.author_emails.map((e) => e.trim().toLowerCase()).filter(Boolean),
        ...identity.author_emails.map((e) => e.trim().toLowerCase()).filter(Boolean),
      ])
    ).sort(compareCodePoints);
    reg.owner.author_emails = merged;

    // Atomic write matching Workspace._atomic_write_json
    const tmp = `${configPath}.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeSync(fd, canonicalJson(reg) + "\n", undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, configPath);

    return {
      github_user_id: reg.owner.github_user_id,
      github_login: reg.owner.github_login,
      author_email_count: reg.owner.author_emails.length,
    };
  } finally {
    if (fs.existsSync(lockDir)) {
      fs.rmdirSync(lockDir);
    }
  }
}

export function authStatus(opts: {
  homeDir?: string;
  homeNamespace?: string | null;
  logout?: boolean;
  keyring?: KeyringBackend;
}): Record<string, unknown> {
  if (opts.logout) {
    const removed = deleteToken({ keyring: opts.keyring, homeNamespace: opts.homeNamespace });
    return {
      authenticated: false,
      logged_out: true,
      keyring_token_removed: removed,
    };
  }
  const { token, source } = getGithubToken({
    keyring: opts.keyring,
    homeNamespace: opts.homeNamespace,
  });
  if (!token) {
    return {
      authenticated: false,
      token_source: "none",
      scopes: [],
      private_repos_enabled: false,
      github_user_id: null,
      github_login: null,
    };
  }
  const scopes = getStoredScopes({ keyring: opts.keyring, homeNamespace: opts.homeNamespace });
  let userId: number | null = null;
  let login: string | null = null;
  let emailCount = 0;
  if (opts.homeDir) {
    const configPath = path.join(opts.homeDir, "workspace.json");
    if (fs.existsSync(configPath)) {
      const raw = parseJsonLossless<Record<string, unknown>>(fs.readFileSync(configPath, "utf8"));
      const reg = normalizeRegistry(raw);
      userId = reg.owner.github_user_id;
      login = reg.owner.github_login;
      emailCount = reg.owner.author_emails.length;
    }
  }
  // NEVER return the raw token!
  return {
    authenticated: true,
    token_source: source,
    scopes,
    scopes_verified: source === "keyring",
    private_repos_enabled: scopes.includes("repo"),
    github_user_id: userId,
    github_login: login,
    author_email_count: emailCount,
  };
}

/**
 * Offline/mocked end-to-end Device Flow completion for K6:
 * saves token + scopes to OS Keyring and syncs owner identity into workspace.json,
 * strictly never returning the raw access token.
 */
export function completeMockDeviceFlow(opts: {
  homeDir: string;
  homeNamespace: string;
  accessToken: string;
  scopes: string[];
  githubUserId: number;
  githubLogin: string;
  emails: string[];
  keyring?: KeyringBackend;
}): Record<string, unknown> {
  const effectiveScopes = Array.from(new Set(opts.scopes)).sort(compareCodePoints);
  saveToken(opts.accessToken, effectiveScopes, {
    keyring: opts.keyring,
    homeNamespace: opts.homeNamespace,
  });
  const allEmails = Array.from(
    new Set([
      `${opts.githubUserId}+${opts.githubLogin}@users.noreply.github.com`.toLowerCase(),
      ...opts.emails.map((e) => e.trim().toLowerCase()).filter(Boolean),
    ])
  ).sort(compareCodePoints);

  const synced = updateWorkspaceOwnerIdentity(opts.homeDir, {
    github_user_id: opts.githubUserId,
    github_login: opts.githubLogin,
    author_emails: allEmails,
  });

  return {
    status: "authenticated",
    token_storage: "keyring",
    github_user_id: synced.github_user_id,
    github_login: synced.github_login,
    scopes: effectiveScopes,
    private_repos_enabled: effectiveScopes.includes("repo"),
    author_email_count: synced.author_email_count,
  };
}
