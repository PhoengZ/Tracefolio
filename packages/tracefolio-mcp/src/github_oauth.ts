/**
 * GitHub OAuth Device Flow (RFC 8628) + OS Keyring storage.
 * Exact TypeScript port of src/tracefolio/auth/github_oauth.py.
 *
 * Security invariants:
 * - Zero client_secret (public GitHub OAuth App Client ID only).
 * - Public-first default scopes: `read:user user:email public_repo`.
 * - Private repository access is strictly opt-in (`includePrivate: true` -> `repo`).
 * - Raw access tokens NEVER appear in MCP responses, error messages, workspace files, or logs.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { compareCodePoints, pythonDefaultJsonDumps } from "./canonical.js";
import { TracefolioError } from "./errors.js";
import {
  createCachedPlatformKeyring,
  type CachedKeyringBackend,
  type KeyringBackend,
} from "./keyring.js";
import { createLogger } from "./logger.js";

const logger = createLogger("auth");

export const DEFAULT_GITHUB_CLIENT_ID = "Ov23ctyN3T5eCdLuyvfR";
export const PUBLIC_SCOPES = ["read:user", "user:email", "public_repo"] as const;
export const PRIVATE_SCOPES = ["read:user", "user:email", "repo"] as const;

export const DEVICE_CODE_URL = "https://github.com/login/device/code";
export const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_API_BASE = "https://api.github.com";

const KEYRING_SERVICE_BASE = "tracefolio-github-oauth";
const TOKEN_KEY = "access_token";
const SCOPES_KEY = "token_scopes";
const HTTP_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 1_048_576;

export type TokenSource = "env" | "keyring" | "none";

export type HttpPostFn = (
  url: string,
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export type HttpGetFn = (
  url: string,
  token: string,
) => Promise<[unknown, Record<string, string>]> | [unknown, Record<string, string>];

export type SleepFn = (seconds: number) => Promise<void> | void;

export interface WorkspaceOwnerReader {
  load(): {
    owner: {
      github_user_id: number | null;
      github_login: string | null;
      author_emails: string[];
    };
  };
}

export interface WorkspaceOwnerUpdater {
  updateOwnerIdentity(options: {
    github_user_id?: number | null;
    github_login?: string | null;
    author_emails?: string[] | null;
    merge_emails?: boolean;
  }): unknown;
}

export interface KeyringOptions {
  readonly keyring?: KeyringBackend | null;
  readonly homeNamespace?: string | null;
}

export interface StartDeviceFlowOptions {
  readonly includePrivate?: boolean;
  readonly clientId?: string | null;
  readonly openBrowser?: boolean;
  readonly httpPost?: HttpPostFn;
  readonly openBrowserFn?: (url: string) => boolean;
}

export interface StartDeviceFlowResult {
  readonly status: "authorization_required";
  readonly flow_id: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly expires_in: number;
  readonly interval: number;
  readonly requested_scopes: string[];
  readonly include_private: boolean;
  readonly browser_opened: boolean;
  readonly next_step: string;
}

export interface CompleteDeviceFlowOptions extends KeyringOptions {
  readonly waitSeconds?: number;
  readonly httpPost?: HttpPostFn;
  readonly httpGet?: HttpGetFn;
  readonly sleepFn?: SleepFn;
  readonly workspaceUpdater?: WorkspaceOwnerUpdater | null;
}

export type CompleteDeviceFlowResult =
  | {
      readonly status: "pending";
      readonly flow_id: string;
      readonly user_code: string;
      readonly verification_uri: string;
      readonly message: string;
    }
  | {
      readonly status: "authenticated";
      readonly token_storage: "keyring";
      readonly github_user_id: number;
      readonly github_login: string | null;
      readonly scopes: string[];
      readonly private_repos_enabled: boolean;
      readonly author_email_count: number;
    };

export interface AuthStatusOptions extends KeyringOptions {
  readonly logout?: boolean;
  readonly verifyRemote?: boolean;
  readonly httpGet?: HttpGetFn;
  readonly workspace?: WorkspaceOwnerReader | null;
  readonly workspaceUpdater?: WorkspaceOwnerUpdater | null;
}

export type AuthStatusResult =
  | {
      readonly authenticated: false;
      readonly logged_out: true;
      readonly keyring_token_removed: boolean;
    }
  | {
      readonly authenticated: false;
      readonly token_source: "none";
      readonly scopes: string[];
      readonly private_repos_enabled: false;
      readonly github_user_id: null;
      readonly github_login: null;
    }
  | {
      readonly authenticated: true;
      readonly token_source: "env" | "keyring";
      readonly scopes: string[];
      readonly scopes_verified: boolean;
      readonly private_repos_enabled: boolean;
      readonly github_user_id: number | null;
      readonly github_login: string | null;
      readonly author_email_count: number;
    };

interface PendingDeviceFlow {
  readonly flowId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  interval: number;
  readonly expiresAt: number;
  readonly requestedScopes: readonly string[];
  readonly includePrivate: boolean;
  readonly clientId: string;
}

const _PENDING_FLOWS = new Map<string, PendingDeviceFlow>();
let _defaultKeyring: CachedKeyringBackend | null | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWorkspaceOwnerUpdater(value: unknown): value is WorkspaceOwnerUpdater {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).updateOwnerIdentity === "function"
  );
}

function monotonicSeconds(): number {
  return performance.now() / 1000;
}

function defaultSleep(seconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, seconds) * 1000);
  });
}

function getDefaultKeyring(): KeyringBackend | null {
  if (_defaultKeyring !== undefined) {
    return _defaultKeyring;
  }
  try {
    _defaultKeyring = createCachedPlatformKeyring();
  } catch {
    _defaultKeyring = null;
  }
  return _defaultKeyring;
}

function resolveKeyring(explicit?: KeyringBackend | null): KeyringBackend | null {
  if (explicit !== undefined) {
    return explicit;
  }
  return getDefaultKeyring();
}

export function clearTokenCache(keyring?: KeyringBackend | null): void {
  if (keyring !== undefined) {
    keyring?.clearCache?.();
    return;
  }
  _defaultKeyring?.clearCache();
}

export function keyringService(homeNamespace?: string | null): string {
  const ns = homeNamespace || process.env.TRACEFOLIO_HOME || "";
  if (!ns) {
    return KEYRING_SERVICE_BASE;
  }
  const digest = createHash("sha256").update(Buffer.from(ns, "utf8")).digest("hex").slice(0, 12);
  return `${KEYRING_SERVICE_BASE}-${digest}`;
}

export function resolveClientId(explicit?: string | null): string {
  const cid = (
    explicit ||
    process.env.TRACEFOLIO_GITHUB_CLIENT_ID ||
    DEFAULT_GITHUB_CLIENT_ID
  ).trim();
  if (!cid || cid.startsWith("PLACEHOLDER_")) {
    throw new TracefolioError(
      "github_oauth_not_configured",
      "Set TRACEFOLIO_GITHUB_CLIENT_ID (a public GitHub OAuth App Client ID with Device Flow enabled) " +
        "or set GITHUB_TOKEN for token-based access. See README.md for the 2-minute OAuth App setup.",
    );
  }
  return cid;
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string> {
  const contentLength = resp.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new TracefolioError("github_response_budget", "Operation could not be completed.", 3);
    }
  }
  if (!resp.body) {
    return "";
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new TracefolioError(
            "github_response_budget",
            "Operation could not be completed.",
            3,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function defaultHttpPost(
  url: string,
  payload: Record<string, unknown>,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "tracefolio-mcp/0.2.0",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }

  let text: string;
  try {
    text = await readBoundedResponseText(resp, MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof TracefolioError) throw err;
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }
  if (!resp.ok) {
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (isPlainObject(parsed) && parsed.error) {
        return parsed;
      }
    } catch {
      // ignore invalid error JSON
    }
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed)) {
      return parsed;
    }
  } catch {
    // handled below
  }
  throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
}

export async function defaultHttpGet(
  url: string,
  token: string,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<[unknown, Record<string, string>]> {
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tracefolio-mcp/0.2.0",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    if (resp.status === 401 || resp.status === 403) {
      throw new TracefolioError("github_auth_failed", "Operation could not be completed.", 3);
    }
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }

  let text: string;
  try {
    text = await readBoundedResponseText(resp, MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof TracefolioError) throw err;
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }
  const headers: Record<string, string> = {};
  resp.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  try {
    return [JSON.parse(text), headers];
  } catch {
    throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
  }
}

export function saveToken(
  token: string,
  scopes: readonly string[],
  options: KeyringOptions = {},
): void {
  const kr = resolveKeyring(options.keyring);
  if (kr === null) {
    throw new TracefolioError(
      "keyring_unavailable",
      "OS Keyring is unavailable. Install keyring or set GITHUB_TOKEN in your environment.",
    );
  }
  const service = keyringService(options.homeNamespace);
  const sortedUniqueScopes = Array.from(new Set(scopes)).sort(compareCodePoints);
  const serializedScopes = pythonDefaultJsonDumps(sortedUniqueScopes);
  try {
    kr.setPassword(service, TOKEN_KEY, token);
    kr.setPassword(service, SCOPES_KEY, serializedScopes);
  } catch {
    logger.debug("keyring_save_failed", "keyring_unavailable");
    throw new TracefolioError(
      "keyring_unavailable",
      "Could not store GitHub token in OS Keyring. Set GITHUB_TOKEN as a fallback.",
    );
  }
}

export function deleteToken(options: KeyringOptions = {}): boolean {
  const kr = resolveKeyring(options.keyring);
  if (kr === null) {
    return false;
  }
  const service = keyringService(options.homeNamespace);
  let removed = false;
  for (const key of [TOKEN_KEY, SCOPES_KEY]) {
    try {
      const deleted = kr.deletePassword(service, key);
      if (deleted) {
        removed = true;
      }
    } catch (err) {
      logger.debug(
        "keyring_delete_skipped",
        err instanceof TracefolioError ? err.code : "keyring_error",
      );
    }
  }
  return removed;
}

/**
 * Return `[token, source]` where source is `"env"`, `"keyring"`, or `"none"`.
 * Internal helper only — NEVER pass the returned token into MCP responses, logs, or state files.
 */
export function getGithubToken(options: KeyringOptions = {}): [string | null, TokenSource] {
  for (const envName of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
    const val = (process.env[envName] ?? "").trim();
    if (val) {
      return [val, "env"];
    }
  }
  const kr = resolveKeyring(options.keyring);
  if (kr === null) {
    return [null, "none"];
  }
  const service = keyringService(options.homeNamespace);
  try {
    const stored = kr.getMultiple
      ? kr.getMultiple(service, [TOKEN_KEY, SCOPES_KEY])[TOKEN_KEY]
      : kr.getPassword(service, TOKEN_KEY);
    if (stored && stored.trim()) {
      return [stored.trim(), "keyring"];
    }
  } catch (err) {
    logger.debug(
      "keyring_read_unavailable",
      err instanceof TracefolioError ? err.code : "keyring_error",
    );
  }
  return [null, "none"];
}

export function getStoredScopes(options: KeyringOptions = {}): string[] {
  const kr = resolveKeyring(options.keyring);
  if (kr === null) {
    return [];
  }
  const service = keyringService(options.homeNamespace);
  try {
    const raw = kr.getPassword(service, SCOPES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((s): s is string => typeof s === "string");
    }
  } catch (err) {
    logger.debug(
      "keyring_scope_read_unavailable",
      err instanceof TracefolioError ? err.code : "keyring_error",
    );
  }
  return [];
}

function parseScopes(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    ).sort(compareCodePoints);
  }
  const parts = String(raw)
    .split(",")
    .flatMap((chunk) => chunk.split(/\s+/))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return Array.from(new Set(parts)).sort(compareCodePoints);
}

const UNSAFE_VERIFICATION_URI_RE = /[\s"'\\`\x00-\x1f\x7f]/;

/**
 * Validate that a GitHub Device Flow verification URI is a clean, shell-safe
 * `https://github.com/...` URL before passing it to an OS browser launcher.
 */
export function validateGitHubVerificationUri(rawUrl: string): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return null;
  }
  if (UNSAFE_VERIFICATION_URI_RE.test(rawUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.pathname.startsWith("/")
  ) {
    return null;
  }
  return parsed.href;
}

function defaultOpenBrowser(url: string): boolean {
  const safeUrl = validateGitHubVerificationUri(url);
  if (!safeUrl) {
    return false;
  }
  try {
    let command: string;
    let args: string[];
    if (process.platform === "win32") {
      command = "rundll32.exe";
      args = ["url.dll,FileProtocolHandler", safeUrl];
    } else if (process.platform === "darwin") {
      command = "/usr/bin/open";
      args = [safeUrl];
    } else {
      command = "xdg-open";
      args = [safeUrl];
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
    });
    child.on("error", () => {
      // ignore headless / missing launcher failures
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function startDeviceFlow(
  options: StartDeviceFlowOptions = {},
): Promise<StartDeviceFlowResult> {
  const includePrivate = options.includePrivate ?? false;
  const openBrowser = options.openBrowser ?? true;
  const cid = resolveClientId(options.clientId);
  const scopes = includePrivate ? PRIVATE_SCOPES : PUBLIC_SCOPES;
  const postFn = options.httpPost ?? defaultHttpPost;

  const data = await postFn(DEVICE_CODE_URL, {
    client_id: cid,
    scope: scopes.join(" "),
  });
  if (!isPlainObject(data) || data.error) {
    const err = isPlainObject(data) && data.error ? String(data.error) : "invalid_response";
    throw new TracefolioError(
      "github_oauth_failed",
      `GitHub device flow start failed (${err}). Ensure Device Flow is enabled on the OAuth App.`,
    );
  }

  const deviceCode = data.device_code;
  const userCode = data.user_code;
  const verificationUri = String(data.verification_uri || "https://github.com/login/device");
  if (!deviceCode || !userCode) {
    throw new TracefolioError(
      "github_oauth_failed",
      "Incomplete response from GitHub device endpoint.",
    );
  }

  const rawInterval = Number(data.interval) || 5;
  const interval = Math.max(1, Number.isFinite(rawInterval) ? Math.trunc(rawInterval) : 5);
  const rawExpires = Number(data.expires_in) || 900;
  const expiresIn = Math.max(60, Number.isFinite(rawExpires) ? Math.trunc(rawExpires) : 900);
  const flowId = `ghflow-${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const now = monotonicSeconds();
  for (const [id, pending] of _PENDING_FLOWS) {
    if (pending.expiresAt <= now) {
      _PENDING_FLOWS.delete(id);
    }
  }

  _PENDING_FLOWS.set(flowId, {
    flowId,
    deviceCode: String(deviceCode),
    userCode: String(userCode),
    verificationUri,
    interval,
    expiresAt: now + expiresIn,
    requestedScopes: [...scopes],
    includePrivate,
    clientId: cid,
  });

  logger.info("device_flow_started");

  let browserOpened = false;
  if (openBrowser) {
    try {
      const opener = options.openBrowserFn ?? defaultOpenBrowser;
      browserOpened = Boolean(opener(verificationUri));
    } catch {
      browserOpened = false;
    }
  }

  return {
    status: "authorization_required",
    flow_id: flowId,
    user_code: String(userCode),
    verification_uri: verificationUri,
    expires_in: expiresIn,
    interval,
    requested_scopes: [...scopes],
    include_private: includePrivate,
    browser_opened: browserOpened,
    next_step:
      `Open ${verificationUri}, enter code ${String(userCode)}, approve access, ` +
      `then call github_auth_complete(flow_id='${flowId}').`,
  };
}

interface FetchedIdentity {
  readonly userId: number;
  readonly login: string | null;
  readonly emails: string[];
  readonly headerScopes: string[];
}

async function fetchIdentity(token: string, httpGet: HttpGetFn): Promise<FetchedIdentity> {
  const [userData, headers] = await httpGet(`${GITHUB_API_BASE}/user`, token);
  if (
    !isPlainObject(userData) ||
    typeof userData.id !== "number" ||
    !Number.isInteger(userData.id)
  ) {
    throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
  }
  const userId = userData.id;
  const login = typeof userData.login === "string" ? userData.login : null;
  const headerScopes = parseScopes(
    headers["x-oauth-scopes"] ??
      Object.entries(headers).find(([k]) => k.toLowerCase() === "x-oauth-scopes")?.[1],
  );
  const emails = new Set<string>();
  if (login) {
    emails.add(`${userId}+${login}@users.noreply.github.com`.toLowerCase());
  }
  if (typeof userData.email === "string" && userData.email.trim()) {
    emails.add(userData.email.trim().toLowerCase());
  }
  try {
    const [emailsData] = await httpGet(`${GITHUB_API_BASE}/user/emails`, token);
    if (Array.isArray(emailsData)) {
      for (const entry of emailsData) {
        if (
          isPlainObject(entry) &&
          entry.verified === true &&
          typeof entry.email === "string" &&
          entry.email.trim()
        ) {
          emails.add(entry.email.trim().toLowerCase());
        }
      }
    }
  } catch (err) {
    if (!(err instanceof TracefolioError)) {
      throw err;
    }
  }
  return {
    userId,
    login,
    emails: Array.from(emails).sort(compareCodePoints),
    headerScopes,
  };
}

export async function completeDeviceFlow(
  flowId: string,
  options: CompleteDeviceFlowOptions = {},
): Promise<CompleteDeviceFlowResult> {
  const flow = _PENDING_FLOWS.get(flowId);
  if (!flow) {
    throw new TracefolioError(
      "invalid_flow",
      "Unknown or expired device flow ID. Call github_auth_start() to begin login.",
    );
  }
  const waitSeconds = options.waitSeconds ?? 25;
  const postFn = options.httpPost ?? defaultHttpPost;
  const getFn = options.httpGet ?? defaultHttpGet;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const deadline = Math.min(flow.expiresAt, monotonicSeconds() + Math.max(0, Math.min(waitSeconds, 90)));
  let interval = flow.interval;
  let accessToken: string | null = null;
  let grantedScopes: string[] = [...flow.requestedScopes];

  while (true) {
    if (monotonicSeconds() >= flow.expiresAt) {
      _PENDING_FLOWS.delete(flowId);
      throw new TracefolioError("github_oauth_expired", "Device code expired. Start login again.");
    }
    const resp = await postFn(ACCESS_TOKEN_URL, {
      client_id: flow.clientId,
      device_code: flow.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (isPlainObject(resp) && resp.access_token) {
      accessToken = String(resp.access_token);
      if (resp.scope) {
        grantedScopes = parseScopes(resp.scope);
      }
      break;
    }
    const error = isPlainObject(resp) && resp.error ? String(resp.error) : "unknown_error";
    if (error === "authorization_pending") {
      if (monotonicSeconds() + interval > deadline) {
        return {
          status: "pending",
          flow_id: flowId,
          user_code: flow.userCode,
          verification_uri: flow.verificationUri,
          message:
            "Authorization still pending in browser. Complete approval and call github_auth_complete again.",
        };
      }
      await sleepFn(interval);
      continue;
    }
    if (error === "slow_down") {
      interval += 5;
      flow.interval = interval;
      if (monotonicSeconds() + interval > deadline) {
        return {
          status: "pending",
          flow_id: flowId,
          user_code: flow.userCode,
          verification_uri: flow.verificationUri,
          message: "Rate-limited polling; try github_auth_complete again in a few seconds.",
        };
      }
      await sleepFn(interval);
      continue;
    }
    _PENDING_FLOWS.delete(flowId);
    if (error === "expired_token") {
      throw new TracefolioError("github_oauth_expired", "Device code expired. Start login again.");
    }
    if (error === "access_denied") {
      throw new TracefolioError("github_oauth_denied", "User cancelled GitHub authorization.");
    }
    throw new TracefolioError("github_oauth_failed", `GitHub OAuth failed (${error}).`);
  }

  _PENDING_FLOWS.delete(flowId);

  const { userId, login, emails, headerScopes } = await fetchIdentity(accessToken, getFn);
  const effectiveScopes = headerScopes.length > 0 ? headerScopes : grantedScopes;
  saveToken(accessToken, effectiveScopes, {
    keyring: options.keyring,
    homeNamespace: options.homeNamespace,
  });

  if (options.workspaceUpdater) {
    options.workspaceUpdater.updateOwnerIdentity({
      github_user_id: userId,
      github_login: login,
      author_emails: emails,
      merge_emails: true,
    });
  }

  logger.info("device_flow_authenticated");

  return {
    status: "authenticated",
    token_storage: "keyring",
    github_user_id: userId,
    github_login: login,
    scopes: effectiveScopes,
    private_repos_enabled: effectiveScopes.includes("repo"),
    author_email_count: emails.length,
  };
}

export async function authStatus(options: AuthStatusOptions = {}): Promise<AuthStatusResult> {
  if (options.logout) {
    const removed = deleteToken({
      keyring: options.keyring,
      homeNamespace: options.homeNamespace,
    });
    logger.info("auth_logout");
    return {
      authenticated: false,
      logged_out: true,
      keyring_token_removed: removed,
    };
  }

  let token: string | null = null;
  let source: TokenSource = "none";
  let scopes: string[] = [];

  for (const envName of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
    const val = (process.env[envName] ?? "").trim();
    if (val) {
      token = val;
      source = "env";
      break;
    }
  }

  if (source === "env") {
    scopes = getStoredScopes({
      keyring: options.keyring,
      homeNamespace: options.homeNamespace,
    });
  } else {
    const kr = resolveKeyring(options.keyring);
    if (kr !== null) {
      const service = keyringService(options.homeNamespace);
      try {
        if (kr.getMultiple) {
          const values = kr.getMultiple(service, [TOKEN_KEY, SCOPES_KEY]);
          const storedTok = values[TOKEN_KEY];
          if (storedTok && storedTok.trim()) {
            token = storedTok.trim();
            source = "keyring";
          }
          const rawScopes = values[SCOPES_KEY];
          if (rawScopes) {
            try {
              const parsed: unknown = JSON.parse(rawScopes);
              if (Array.isArray(parsed)) {
                scopes = parsed.filter((s): s is string => typeof s === "string");
              }
            } catch {
              scopes = [];
            }
          }
        } else {
          const [tok, src] = getGithubToken({
            keyring: kr,
            homeNamespace: options.homeNamespace,
          });
          token = tok;
          source = src;
          if (token) {
            scopes = getStoredScopes({
              keyring: kr,
              homeNamespace: options.homeNamespace,
            });
          }
        }
      } catch (err) {
        logger.debug(
          "keyring_read_unavailable",
          err instanceof TracefolioError ? err.code : "keyring_error",
        );
      }
    }
  }

  if (!token || source === "none") {
    return {
      authenticated: false,
      token_source: "none",
      scopes: [],
      private_repos_enabled: false,
      github_user_id: null,
      github_login: null,
    };
  }
  let userId: number | null = null;
  let login: string | null = null;
  let emailCount = 0;

  if (options.workspace) {
    const reg = options.workspace.load();
    userId = reg.owner.github_user_id;
    login = reg.owner.github_login;
    emailCount = reg.owner.author_emails.length;
  }

  const updater =
    options.workspaceUpdater ??
    (isWorkspaceOwnerUpdater(options.workspace) ? options.workspace : null);

  if (options.verifyRemote) {
    const getFn = options.httpGet ?? defaultHttpGet;
    const identity = await fetchIdentity(token, getFn);
    userId = identity.userId;
    login = identity.login;
    if (identity.headerScopes.length > 0) {
      scopes = identity.headerScopes;
    }
    emailCount = Math.max(emailCount, identity.emails.length);
    if (updater) {
      updater.updateOwnerIdentity({
        github_user_id: userId,
        github_login: login,
        author_emails: identity.emails,
        merge_emails: true,
      });
    }
  }

  const scopesVerified = Boolean(options.verifyRemote || source === "keyring");
  return {
    authenticated: true,
    token_source: source,
    scopes,
    scopes_verified: scopesVerified,
    private_repos_enabled: scopes.includes("repo"),
    github_user_id: userId,
    github_login: login,
    author_email_count: emailCount,
  };
}
