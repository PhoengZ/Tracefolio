/**
 * Native GitHub REST API client and provider (OAuth token via OS Keyring / env).
 * Exact TypeScript port of src/tracefolio/sources/github_api.py.
 *
 * Security invariants:
 * - Public-first by default: refuses private repositories with `github_not_public`
 *   unless explicitly opted in (`source.kind === "github"` and `source.visibility === "private"`).
 * - Strict URL/path hardening: only talks to `https://api.github.com` (default transport),
 *   rejects path traversal (`..`, `%2e%2e`), query/fragment smuggling (`?`, `#`), backslashes,
 *   whitespace, control characters, and refuses redirects (`redirect: "error"`).
 * - Bounded HTTP I/O: enforces `MAX_RESPONSE_BYTES` (16 MiB) streaming cap and request timeout,
 *   canceling unread response streams cleanly on error or overflow.
 * - Zero stdout writes; structured diagnostics go to stderr via `createLogger("github_api")`
 *   and never log OAuth tokens, authorization headers, emails, or user paths.
 */

import {
  classifyCommitAttribution,
  updateGithubPublicPathsIncremental,
  type GitHubApiResponse,
  type GitHubAuthorshipProvider,
} from "../authorship.js";
import { compareCodePoints } from "../canonical.js";
import { toUtc } from "../contracts/common.js";
import {
  CollectionResultSchema,
  ContextResultSchema,
  SourceCursorSchema,
  snapshotScopeAllows,
  type ActivitySource,
  type CellProvenance,
  type CollectionResult,
  type ContextResult,
  type EvidenceRecord,
  type SnapshotScope,
  type SourceCursor,
} from "../contracts/evidence.js";
import { REPOSITORY_RE } from "../contracts/routes.js";
import { TracefolioError } from "../errors.js";
import { GITHUB_API_BASE, getGithubToken } from "../github_oauth.js";
import type { KeyringBackend } from "../keyring.js";
import { createLogger } from "../logger.js";
import { pathAllowed } from "../privacy.js";
import {
  computeOutOfScopeBoundaryDirs,
  evaluateScopeDrift,
  explicitlyExcluded,
  hasAllowlistScope,
  isPermanentContentError,
  unscopedPrivacyAllowed,
  type ScanPathsOptions,
  makeCoverage,
  makeEvidence,
  snapshotPathAllowed,
  type ContextRequest,
  type MakeEvidenceOptions,
  type SourceProvider,
  type SourceRequest,
} from "./base.js";
import { collectDeltas, type FileChange } from "./changes.js";
import { normalizeText } from "./notebooks.js";

const logger = createLogger("github_api");

export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB (16,777,216)
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_PULL_CONTEXT_PAGES = 10;
export const MAX_COMMIT_FILE_PAGES = 35;
const MAX_ERROR_SNIPPET_BYTES = 65_536;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ApiResponse {
  readonly data: unknown;
  readonly headers: Record<string, string>;
  readonly byte_count: number;
}

export type TracefolioRateLimitError = TracefolioError & {
  retryAfter: number | null;
  retry_after: number | null;
};

export interface ListedRepository {
  readonly repository: string;
  readonly private: boolean;
  readonly default_branch: string | null;
  readonly description: string;
  readonly language: string | null;
  readonly updated_at: string | null;
  readonly archived: boolean;
  readonly fork: boolean;
}

export interface ListRepositoriesOptions {
  readonly includePrivate?: boolean;
  readonly includeContributed?: boolean;
  readonly perPage?: number;
}

export interface GitHubTransport {
  getJson(
    reqPath: string,
    params?: Record<string, string>,
    options?: { fullContent?: boolean },
  ): Promise<GitHubApiResponse> | GitHubApiResponse;
  getAuthenticatedUser?(): Promise<{ id: number; login: string | null }> | { id: number; login: string | null };
  listRepositories?(
    options?: ListRepositoriesOptions,
  ): Promise<ListedRepository[]> | ListedRepository[];
}

export interface GitHubHttpClientOptions {
  readonly token?: string | null;
  readonly timeoutMs?: number;
  readonly responseLimit?: number;
  readonly apiBase?: string;
  readonly keyring?: KeyringBackend | null;
  readonly homeNamespace?: string | null;
  readonly fetchFn?: FetchFn;
  readonly nowSeconds?: () => number;
}

export interface StandaloneListRepositoriesOptions
  extends ListRepositoriesOptions,
    GitHubHttpClientOptions {
  readonly transport?: GitHubTransport | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareCodePoints);
}

function snapshotScopeEqual(a: SnapshotScope, b: SnapshotScope): boolean {
  return (
    a.include_dirs.length === b.include_dirs.length &&
    a.exclude_dirs.length === b.exclude_dirs.length &&
    a.include_dirs.every((v, i) => v === b.include_dirs[i]) &&
    a.exclude_dirs.every((v, i) => v === b.exclude_dirs[i])
  );
}

function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function getOwn<T>(obj: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function copyRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    setOwn(out, k, v);
  }
  return out;
}

/**
 * Zod's `z.record` assigns keys via `obj[key] = val`, which silently drops `"__proto__"`
 * when the value is a string. Restore validated own `"__proto__"` via `Object.defineProperty`.
 */
function preserveProtoKey(
  parsed: Record<string, string>,
  original: Readonly<Record<string, string>>,
): void {
  if (Object.hasOwn(original, "__proto__") && !Object.hasOwn(parsed, "__proto__")) {
    setOwn(parsed, "__proto__", original["__proto__"]);
  }
}

function filterRecord(
  record: Readonly<Record<string, string>>,
  predicate: (key: string, value: string) => boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (predicate(k, v)) {
      setOwn(out, k, v);
    }
  }
  return out;
}

function normalizeApiResponse(resp: GitHubApiResponse): ApiResponse {
  const headers: Record<string, string> = {};
  if (resp.headers) {
    for (const [k, v] of Object.entries(resp.headers)) {
      headers[k.toLowerCase()] = v;
    }
  }
  return {
    data: resp.data,
    headers,
    byte_count: resp.byte_count ?? 0,
  };
}

function extractEvidenceMeta(metadata: Record<string, unknown>): Partial<MakeEvidenceOptions> {
  const opts: Partial<MakeEvidenceOptions> = {};
  if (metadata.normalization !== undefined) {
    opts.normalization = metadata.normalization as EvidenceRecord["normalization"];
  }
  if (metadata.cells !== undefined) {
    opts.cells = metadata.cells as CellProvenance[];
  }
  return opts;
}

function getRetryAfterFromError(error: TracefolioError): number | null {
  const candidate = error as TracefolioError & {
    retryAfter?: number | null;
    retry_after?: number | null;
  };
  const value = candidate.retryAfter ?? candidate.retry_after;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function makeRateLimitError(retryAfter: number | null): TracefolioRateLimitError {
  const err = new TracefolioError(
    "github_rate_limited",
    "Operation could not be completed.",
    3,
  ) as TracefolioRateLimitError;
  err.retryAfter = retryAfter;
  err.retry_after = retryAfter;
  return err;
}

function computeRetryAfter(
  headers: Readonly<Record<string, string>>,
  nowSeconds: () => number,
): number | null {
  const raw = (headers["retry-after"] ?? "").trim();
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  const reset = (headers["x-ratelimit-reset"] ?? "").trim();
  if (/^\d+$/.test(reset)) {
    const parsed = Number.parseInt(reset, 10);
    if (Number.isSafeInteger(parsed)) {
      return Math.max(0, parsed - Math.floor(nowSeconds()));
    }
  }
  return null;
}

function isRateLimited(
  status: number | null,
  headers: Readonly<Record<string, string>>,
  body: string,
): boolean {
  return (
    status === 429 ||
    (status === 403 &&
      (headers["x-ratelimit-remaining"] === "0" || body.toLowerCase().includes("rate limit")))
  );
}

/**
 * Match Python `urllib.parse.quote(value, safe="")` for single path segments.
 */
function quoteSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Match Python `urllib.parse.quote(value, safe="/")` for POSIX repo paths.
 */
function quotePath(value: string): string {
  return value.split("/").map(quoteSegment).join("/");
}

const RAW_UNSAFE_PATH_RE = /[\s?#\\\x00-\x1f\x7f]/;
const DECODED_CONTROL_OR_SLASH_SMUGGLE_RE = /[\\\x00-\x1f\x7f]/;
const ENCODED_DOT_SMUGGLE_RE = /(?:^|\/)(?:%2e|\.){1,2}(?:\/|$)/i;

function validateApiBase(apiBase: string): string {
  const stripped = apiBase.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    throw new TracefolioError("invalid_repository");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "api.github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== "/"
  ) {
    throw new TracefolioError("invalid_repository");
  }
  return stripped;
}

function validateGitHubApiPath(reqPath: string, requireReposPrefix: boolean): void {
  if (typeof reqPath !== "string" || reqPath.length === 0) {
    throw new TracefolioError("invalid_repository");
  }
  if (requireReposPrefix) {
    if (!reqPath.startsWith("/repos/")) {
      throw new TracefolioError("invalid_repository");
    }
  } else if (!reqPath.startsWith("/") || reqPath.startsWith("//")) {
    throw new TracefolioError("invalid_repository");
  }
  if (RAW_UNSAFE_PATH_RE.test(reqPath) || ENCODED_DOT_SMUGGLE_RE.test(reqPath)) {
    throw new TracefolioError("invalid_repository");
  }

  for (const segment of reqPath.split("/")) {
    if (segment === "." || segment === "..") {
      throw new TracefolioError("invalid_repository");
    }
    let decoded = segment;
    for (let pass = 0; pass < 4; pass++) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        if (pass === 0) {
          throw new TracefolioError("invalid_repository");
        }
        break;
      }
      if (DECODED_CONTROL_OR_SLASH_SMUGGLE_RE.test(next)) {
        throw new TracefolioError("invalid_repository");
      }
      for (const sub of next.split("/")) {
        if (sub === "." || sub === "..") {
          throw new TracefolioError("invalid_repository");
        }
      }
      if (next === decoded) break;
      decoded = next;
      if (pass === 3) {
        // Still changing after 4 decode passes -> nested percent-encoding smuggling.
        throw new TracefolioError("invalid_repository");
      }
    }
  }
}

function assertSafePathSegment(value: string, errorCode = "invalid_repository"): string {
  const exitCode = errorCode === "invalid_repository" ? 2 : 3;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("%") ||
    RAW_UNSAFE_PATH_RE.test(value) ||
    value.includes("..")
  ) {
    throw new TracefolioError(errorCode, "Operation could not be completed.", exitCode);
  }
  return value;
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeBase64Strict(content: unknown): Buffer {
  if (typeof content !== "string") {
    throw new TracefolioError("github_content_unavailable", "Operation could not be completed.", 3);
  }
  const compact = content.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !STRICT_BASE64_RE.test(compact)) {
    throw new TracefolioError("github_content_unavailable", "Operation could not be completed.", 3);
  }
  return Buffer.from(compact, "base64");
}

async function readBoundedBytes(resp: Response, maxBytes: number): Promise<Buffer> {
  const declared = resp.headers.get("content-length");
  if (declared) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) {
      await resp.body?.cancel().catch(() => undefined);
      logger.warn("github_response_budget_exceeded", "github_response_budget");
      throw new TracefolioError("github_response_budget", "Operation could not be completed.", 3);
    }
  }
  if (!resp.body) {
    return Buffer.alloc(0);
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
          logger.warn("github_response_budget_exceeded", "github_response_budget");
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
  return Buffer.concat(chunks, total);
}

async function readBoundedErrorSnippet(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    return "";
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
    if (total >= maxBytes) {
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function formatListedRepositories(data: unknown, includePrivate: boolean): ListedRepository[] {
  const items = Array.isArray(data) ? data : [];
  const results: ListedRepository[] = [];
  for (const repo of items) {
    if (!isPlainObject(repo)) continue;
    const isPrivate = Boolean(repo.private);
    if (isPrivate && !includePrivate) continue;
    const fullName = repo.full_name;
    if (typeof fullName !== "string" || !REPOSITORY_RE.test(fullName)) continue;
    const desc = typeof repo.description === "string" ? repo.description : "";
    results.push({
      repository: fullName,
      private: isPrivate,
      default_branch: typeof repo.default_branch === "string" ? repo.default_branch : null,
      description: desc.slice(0, 200),
      language: typeof repo.language === "string" ? repo.language : null,
      updated_at: typeof repo.updated_at === "string" ? repo.updated_at : null,
      archived: Boolean(repo.archived),
      fork: Boolean(repo.fork),
    });
  }
  return results;
}

/**
 * HTTPS client for `api.github.com` backed by OAuth Keyring / env tokens.
 */
export class GitHubHttpClient implements GitHubTransport {
  private readonly explicitToken: string | null;
  readonly timeoutMs: number;
  readonly responseLimit: number;
  readonly apiBase: string;
  private readonly keyring: KeyringBackend | null | undefined;
  private readonly homeNamespace: string | null | undefined;
  private readonly fetchFn: FetchFn;
  private readonly nowSeconds: () => number;

  constructor(options: GitHubHttpClientOptions = {}) {
    this.explicitToken = options.token ?? null;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.responseLimit = options.responseLimit ?? MAX_RESPONSE_BYTES;
    this.apiBase = validateApiBase(options.apiBase ?? GITHUB_API_BASE);
    this.keyring = options.keyring;
    this.homeNamespace = options.homeNamespace;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.nowSeconds = options.nowSeconds ?? (() => Date.now() / 1000);
  }

  private resolveToken(): string | null {
    if (this.explicitToken) {
      return this.explicitToken;
    }
    const [token] = getGithubToken({
      keyring: this.keyring,
      homeNamespace: this.homeNamespace,
    });
    return token;
  }

  private async requestJson(
    reqPath: string,
    params?: Record<string, string>,
    options: { fullContent?: boolean } = {},
  ): Promise<ApiResponse> {
    validateGitHubApiPath(reqPath, false);
    const qs =
      params && Object.keys(params).length > 0
        ? `?${new URLSearchParams(params).toString()}`
        : "";
    const endpoint = `${this.apiBase}${reqPath}${qs}`;

    // Defense-in-depth URL origin check after concatenation.
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
    } catch {
      throw new TracefolioError("invalid_repository");
    }
    if (
      parsedUrl.protocol !== "https:" ||
      parsedUrl.hostname !== "api.github.com" ||
      parsedUrl.origin !== this.apiBase ||
      parsedUrl.hash !== ""
    ) {
      throw new TracefolioError("invalid_repository");
    }

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "tracefolio-mcp/0.2.0",
    };
    const token = this.resolveToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let resp: Response;
    try {
      resp = await this.fetchFn(endpoint, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      logger.warn("github_http_failed", "github_unavailable");
      throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
    }

    const respHeaders: Record<string, string> = {};
    resp.headers.forEach((value, key) => {
      respHeaders[key.toLowerCase()] = value;
    });

    if (!resp.ok) {
      let errBody = "";
      if (resp.status === 429 || resp.status === 403) {
        errBody = await readBoundedErrorSnippet(
          resp,
          Math.min(this.responseLimit, MAX_ERROR_SNIPPET_BYTES),
        );
      } else {
        await resp.body?.cancel().catch(() => undefined);
      }
      if (isRateLimited(resp.status, respHeaders, errBody)) {
        const retryAfter = computeRetryAfter(respHeaders, this.nowSeconds);
        logger.warn("github_rate_limited", "github_rate_limited");
        throw makeRateLimitError(retryAfter);
      }
      if (resp.status === 404) {
        throw new TracefolioError("github_not_found", "Operation could not be completed.", 3);
      }
      if (resp.status === 401 || resp.status === 403) {
        logger.warn("github_http_not_public", "github_not_public");
        throw new TracefolioError("github_not_public", "Operation could not be completed.", 3);
      }
      throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
    }

    const fullContent = options.fullContent ?? false;
    const byteLimit = fullContent
      ? Math.max(this.responseLimit, MAX_RESPONSE_BYTES)
      : this.responseLimit;

    let raw: Buffer;
    try {
      raw = await readBoundedBytes(resp, byteLimit);
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
    }

    let data: unknown;
    try {
      data = JSON.parse(raw.toString("utf8"));
    } catch {
      logger.warn("github_invalid_json", "github_invalid_json");
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return { data, headers: respHeaders, byte_count: raw.byteLength };
  }

  async getJson(
    reqPath: string,
    params?: Record<string, string>,
    options: { fullContent?: boolean } = {},
  ): Promise<ApiResponse> {
    validateGitHubApiPath(reqPath, true);
    return this.requestJson(reqPath, params, options);
  }

  async getAuthenticatedUser(): Promise<{ id: number; login: string | null }> {
    const token = this.resolveToken();
    if (!token) {
      throw new TracefolioError(
        "github_auth_required",
        "Authenticate with GitHub OAuth first.",
        3,
      );
    }
    const resp = await this.requestJson("/user");
    const data = resp.data;
    if (!isPlainObject(data) || typeof data.id !== "number" || !Number.isInteger(data.id)) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return {
      id: data.id,
      login: typeof data.login === "string" ? data.login : null,
    };
  }

  /**
   * List the authenticated user's repositories (public-first; private strictly opt-in).
   */
  async listRepositories(options: ListRepositoriesOptions = {}): Promise<ListedRepository[]> {
    const token = this.resolveToken();
    if (!token) {
      throw new TracefolioError(
        "github_auth_required",
        "Authenticate with GitHub OAuth (github_auth_start) before listing repositories.",
        3,
      );
    }
    const includePrivate = options.includePrivate ?? false;
    const includeContributed = options.includeContributed ?? true;
    const perPage = options.perPage ?? 50;
    const safePerPage = Number.isFinite(perPage) ? Math.trunc(perPage) : 50;
    const visibility = includePrivate ? "all" : "public";
    const affiliation = includeContributed
      ? "owner,collaborator,organization_member"
      : "owner";
    const clampedPerPage = String(Math.max(1, Math.min(safePerPage, 100)));

    const resp = await this.requestJson("/user/repos", {
      visibility,
      affiliation,
      sort: "updated",
      per_page: clampedPerPage,
    });
    return formatListedRepositories(resp.data, includePrivate);
  }
}

/**
 * Standalone helper for listing the authenticated user's repositories,
 * supporting an injectable `transport` or `GitHubHttpClientOptions`.
 */
export async function listRepositories(
  options: StandaloneListRepositoriesOptions = {},
): Promise<ListedRepository[]> {
  const includePrivate = options.includePrivate ?? false;
  const includeContributed = options.includeContributed ?? true;
  const perPage = options.perPage ?? 50;
  const safePerPage = Number.isFinite(perPage) ? Math.trunc(perPage) : 50;

  if (options.transport) {
    if (typeof options.transport.listRepositories === "function") {
      return options.transport.listRepositories({
        includePrivate,
        includeContributed,
        perPage: safePerPage,
      });
    }
    const visibility = includePrivate ? "all" : "public";
    const affiliation = includeContributed
      ? "owner,collaborator,organization_member"
      : "owner";
    const clampedPerPage = String(Math.max(1, Math.min(safePerPage, 100)));
    const resp = await options.transport.getJson("/user/repos", {
      visibility,
      affiliation,
      sort: "updated",
      per_page: clampedPerPage,
    });
    return formatListedRepositories(resp.data, includePrivate);
  }

  const client = new GitHubHttpClient(options);
  return client.listRepositories({ includePrivate, includeContributed, perPage: safePerPage });
}

/**
 * GitHub source provider supporting public-first repos and explicit opt-in private repos.
 */
export class GitHubApiProvider implements SourceProvider, GitHubAuthorshipProvider {
  readonly api: GitHubTransport;

  constructor(transport?: GitHubTransport | null) {
    this.api = transport ?? new GitHubHttpClient();
  }

  async get(
    req: SourceRequest,
    reqPath: string,
    params?: Record<string, string>,
  ): Promise<ApiResponse> {
    // Limit metadata responses separately from commits, comparisons and file content.
    const parts = reqPath.split("/");
    const endpoint = parts.length > 4 ? parts.slice(4).join("/") : (parts[parts.length - 1] ?? "");
    const isContentEndpoint =
      endpoint.startsWith("commits") ||
      endpoint.startsWith("compare/") ||
      endpoint.startsWith("contents/") ||
      endpoint.startsWith("git/blobs/");

    let resp: GitHubApiResponse;
    if (
      req.source.collection_mode === "commits" &&
      this.api instanceof GitHubHttpClient &&
      isContentEndpoint
    ) {
      resp = await this.api.getJson(reqPath, params ?? {}, { fullContent: true });
    } else {
      resp = await this.api.getJson(reqPath, params ?? {});
    }
    return normalizeApiResponse(resp);
  }

  async getRepository(req: SourceRequest): Promise<[string, Record<string, unknown>]> {
    const repoPart = req.locator.split("/")[1];
    if (!REPOSITORY_RE.test(req.locator) || repoPart === "." || repoPart === "..") {
      throw new TracefolioError("invalid_repository");
    }
    const prefix = `/repos/${req.locator}`;
    const metadata = (await this.get(req, prefix)).data;
    if (!isPlainObject(metadata)) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    const isPrivate = metadata.private;
    const allowPrivate = req.source.kind === "github" && req.source.visibility === "private";
    if (isPrivate === true) {
      if (!allowPrivate) {
        logger.warn("github_repo_not_public", "github_not_public");
        throw new TracefolioError(
          "github_not_public",
          "Repository is private. Reconnect with allow_private=True and private OAuth scope to opt in.",
          2,
        );
      }
    } else if (isPrivate !== false) {
      logger.warn("github_repo_not_public", "github_not_public");
      throw new TracefolioError("github_not_public", "Operation could not be completed.", 2);
    }
    const fullName = typeof metadata.full_name === "string" ? metadata.full_name : "";
    if (fullName.toLowerCase() !== req.locator.toLowerCase()) {
      logger.warn("github_repo_moved", "github_repository_moved");
      throw new TracefolioError("github_repository_moved");
    }
    return [prefix, metadata];
  }

  private async readText(
    req: SourceRequest,
    prefix: string,
    sha: string,
    filePath: string,
  ): Promise<[string, Record<string, unknown>]> {
    if (!pathAllowed(filePath, req.source.include_paths, req.source.exclude_paths)) {
      throw new TracefolioError("context_out_of_scope");
    }
    const item = (
      await this.get(req, `${prefix}/contents/${quotePath(filePath)}`, { ref: sha })
    ).data;
    if (!isPlainObject(item) || item.type !== "file") {
      throw new TracefolioError(
        "github_content_unavailable",
        "Operation could not be completed.",
        3,
      );
    }
    if (item.encoding !== "base64") {
      const blobSha = item.sha;
      if (typeof blobSha !== "string" || !blobSha) {
        throw new TracefolioError(
          "github_content_unavailable",
          "Operation could not be completed.",
          3,
        );
      }
      return this.readBlob(req, prefix, blobSha, filePath);
    }
    const raw = decodeBase64Strict(item.content);
    return normalizeText(raw, filePath, req.limits, { fullContent: true });
  }

  async readContext(request: ContextRequest): Promise<ContextResult> {
    const req = request.source_request;
    if (!pathAllowed(request.path, req.source.include_paths, req.source.exclude_paths)) {
      throw new TracefolioError("context_out_of_scope");
    }
    const [prefix] = await this.getRepository(req);
    const [text, metadata] = await this.readText(req, prefix, request.revision, request.path);
    return ContextResultSchema.parse({
      evidence: [
        makeEvidence(req, request.revision, request.path, text, {
          origin: "context",
          ...extractEvidenceMeta(metadata),
        }),
      ],
      coverage: makeCoverage(req, request.revision, true),
    });
  }

  private async readBlob(
    req: SourceRequest,
    prefix: string,
    blobSha: string,
    filePath: string,
  ): Promise<[string, Record<string, unknown>]> {
    const safeSha = assertSafePathSegment(blobSha, "github_content_unavailable");
    const item = (await this.get(req, `${prefix}/git/blobs/${quoteSegment(safeSha)}`)).data;
    if (!isPlainObject(item) || item.encoding !== "base64") {
      throw new TracefolioError(
        "github_content_unavailable",
        "Operation could not be completed.",
        3,
      );
    }
    const raw = decodeBase64Strict(item.content);
    return normalizeText(raw, filePath, req.limits, { fullContent: true });
  }

  private activityBounds(
    repo: Record<string, unknown>,
    commitData: Record<string, unknown> | null,
    previous: SourceCursor,
    observedDates?: readonly string[],
  ): [string | null, string | null, ActivitySource | null] {
    const candidates: string[] = [];
    if (previous.first_activity_at) candidates.push(previous.first_activity_at);
    if (previous.last_activity_at) candidates.push(previous.last_activity_at);
    const repoCreated = toUtc(typeof repo.created_at === "string" ? repo.created_at : null);
    if (repoCreated) candidates.push(repoCreated);
    const commitObj =
      isPlainObject(commitData) && isPlainObject(commitData.commit) ? commitData.commit : null;
    if (commitObj) {
      const authorDate =
        isPlainObject(commitObj.author) && typeof commitObj.author.date === "string"
          ? toUtc(commitObj.author.date)
          : null;
      const committerDate =
        isPlainObject(commitObj.committer) && typeof commitObj.committer.date === "string"
          ? toUtc(commitObj.committer.date)
          : null;
      const headDate = authorDate ?? committerDate;
      if (headDate) candidates.push(headDate);
    }
    const validObserved: string[] = [];
    for (const raw of observedDates ?? []) {
      const utc = toUtc(raw);
      if (utc) validObserved.push(utc);
    }
    candidates.push(...validObserved);
    if (candidates.length === 0) {
      return [previous.first_activity_at, previous.last_activity_at, previous.activity_source];
    }
    candidates.sort(compareCodePoints);
    const src: ActivitySource =
      validObserved.length > 0 && !repoCreated
        ? "git_commit_dates"
        : "github_repo_and_head_dates";
    return [candidates[0], candidates[candidates.length - 1], src];
  }

  private async snapshotRef(
    req: SourceRequest,
  ): Promise<[string, Record<string, unknown>, string]> {
    const [prefix, repo] = await this.getRepository(req);
    let ref = req.source.ref;
    if (ref === null || ref === "default") {
      ref = typeof repo.default_branch === "string" ? repo.default_branch : "";
    }
    if (!ref) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return [prefix, repo, ref];
  }

  private async snapshotHead(
    req: SourceRequest,
  ): Promise<[string, Record<string, unknown>, Record<string, unknown>, string]> {
    const [prefix, repo, ref] = await this.snapshotRef(req);
    const commitData = (await this.get(req, `${prefix}/commits/${quoteSegment(ref)}`)).data;
    if (!isPlainObject(commitData) || typeof commitData.sha !== "string" || !commitData.sha) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return [prefix, repo, commitData, commitData.sha];
  }

  private async snapshotTreeWithUnscoped(
    req: SourceRequest,
    prefix: string,
    target: string,
  ): Promise<[Record<string, string>, string[], string[]]> {
    const limitations: string[] = [];
    const treeData = (
      await this.get(req, `${prefix}/git/trees/${quoteSegment(target)}`, { recursive: "1" })
    ).data;
    if (!isPlainObject(treeData) || !Array.isArray(treeData.tree)) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    if (treeData.truncated) {
      throw new TracefolioError("github_tree_truncated", "Operation could not be completed.", 3);
    }
    const treeBlobs: Record<string, string> = {};
    const unscopedPaths: string[] = [];
    for (const node of treeData.tree) {
      if (!isPlainObject(node)) continue;
      const filePath = typeof node.path === "string" ? node.path : "";
      if (!filePath) continue;
      const allowedInScope = snapshotPathAllowed(req, filePath);
      if (node.mode === "120000") {
        if (allowedInScope) {
          limitations.push("symlink_not_followed");
        }
        continue;
      }
      if (node.type === "blob" && typeof node.sha === "string") {
        if (unscopedPrivacyAllowed(req, filePath)) {
          unscopedPaths.push(filePath);
        }
        if (allowedInScope) {
          setOwn(treeBlobs, filePath, node.sha);
        }
      }
    }
    return [treeBlobs, limitations, unscopedPaths];
  }

  private async snapshotTree(
    req: SourceRequest,
    prefix: string,
    target: string,
  ): Promise<[Record<string, string>, string[]]> {
    const [treeBlobs, limitations] = await this.snapshotTreeWithUnscoped(req, prefix, target);
    return [treeBlobs, limitations];
  }

  private async comparePaths(
    req: SourceRequest,
    prefix: string,
    base: string,
    target: string,
  ): Promise<Record<string, unknown>> {
    // Compare exposes at most 300 files on its first page. Fall back to
    // metadata trees whenever a missing entry could look like a deletion.
    const safeBase = assertSafePathSegment(base, "invalid_repository");
    const safeTarget = assertSafePathSegment(target, "invalid_repository");
    const response = await this.get(
      req,
      `${prefix}/compare/${quoteSegment(safeBase)}...${quoteSegment(safeTarget)}`,
      {
        page: "1",
        per_page: "1",
      },
    );
    if (!isPlainObject(response.data)) {
      logger.warn("github_invalid_json", "github_invalid_json");
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return response.data;
  }

  async checkUpdates(
    req: SourceRequest,
    cursor: SourceCursor,
  ): Promise<Record<string, unknown>> {
    const [prefix, , ref] = await this.snapshotRef(req);
    const response = await this.get(req, `${prefix}/commits`, { sha: ref, per_page: "1" });
    if (
      !Array.isArray(response.data) ||
      response.data.length === 0 ||
      !isPlainObject(response.data[0]) ||
      typeof response.data[0].sha !== "string"
    ) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    const current = response.data[0].sha;
    if (!cursor.head) {
      return { status: "initial", current_head: current };
    }
    if (current === cursor.head) {
      const result: Record<string, unknown> = {
        status: "unchanged",
        current_head: current,
        commit_count: 0,
        paths: [],
        path_count: 0,
      };
      if (hasAllowlistScope(req)) {
        try {
          const [, , unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, current);
          const drift = evaluateScopeDrift(
            unscoped,
            req,
            cursor.acknowledged_out_of_scope_dirs,
            Object.keys(cursor.inventory).length > 0,
          );
          if (drift.scope_drift) {
            result.scope_drift = true;
            result.out_of_scope_dirs = drift.out_of_scope_dirs;
            result.out_of_scope_path_count = drift.out_of_scope_path_count;
          }
        } catch (err) {
          if (!(err instanceof TracefolioError && err.code === "github_tree_truncated")) {
            throw err;
          }
        }
      }
      return result;
    }
    const data = await this.comparePaths(req, prefix, cursor.head, current);
    if (data.status !== "ahead") {
      return { status: "diverged", current_head: current };
    }
    const files = Array.isArray(data.files) ? data.files : [];
    const names = new Set<string>();
    let sawUnexcludedOutOfScope = false;
    let sawInScopeRemoval = false;
    for (const item of files) {
      if (!isPlainObject(item)) continue;
      for (const key of ["filename", "previous_filename"] as const) {
        const val = item[key];
        if (typeof val === "string" && val) {
          if (snapshotPathAllowed(req, val)) {
            names.add(val);
            if (item.status === "removed" || item.status === "renamed") {
              sawInScopeRemoval = true;
            }
          } else if (
            key === "filename" &&
            item.status !== "removed" &&
            unscopedPrivacyAllowed(req, val) &&
            !explicitlyExcluded(req, val)
          ) {
            sawUnexcludedOutOfScope = true;
          }
        }
      }
    }
    const incomplete = !Array.isArray(data.files) || files.length >= 300;
    const sortedNames = [...names].sort(compareCodePoints);
    const result: Record<string, unknown> = {
      status: "changed",
      current_head: current,
      commit_count: typeof data.total_commits === "number" ? data.total_commits : null,
      paths: sortedNames.slice(0, 200),
      path_count: incomplete ? null : sortedNames.length,
      truncated: incomplete || sortedNames.length > 200,
    };
    if (
      hasAllowlistScope(req) &&
      (cursor.acknowledged_out_of_scope_dirs === null ||
        sawUnexcludedOutOfScope ||
        sawInScopeRemoval ||
        incomplete)
    ) {
      try {
        const [, , unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, current);
        const drift = evaluateScopeDrift(
          unscoped,
          req,
          cursor.acknowledged_out_of_scope_dirs,
          Object.keys(cursor.inventory).length > 0,
        );
        if (drift.scope_drift) {
          result.scope_drift = true;
          result.out_of_scope_dirs = drift.out_of_scope_dirs;
          result.out_of_scope_path_count = drift.out_of_scope_path_count;
        }
      } catch (err) {
        if (!(err instanceof TracefolioError && err.code === "github_tree_truncated")) {
          throw err;
        }
      }
    }
    return result;
  }

  private async incrementalTree(
    req: SourceRequest,
    prefix: string,
    previous: SourceCursor,
    target: string,
  ): Promise<[Record<string, string>, string[], string[] | null, string[]]> {
    if (
      !previous.head ||
      previous.target ||
      Object.keys(previous.inventory).length === 0 ||
      !snapshotScopeEqual(previous.snapshot_scope, req.snapshot_scope)
    ) {
      const [blobs, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
      return [blobs, lims, unscoped, []];
    }
    let data: Record<string, unknown>;
    try {
      data = await this.comparePaths(req, prefix, previous.head, target);
    } catch (error) {
      if (error instanceof TracefolioError && error.code === "github_not_found") {
        const [blobs, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
        return [blobs, lims, unscoped, []];
      }
      throw error;
    }
    const files = data.files;
    if (data.status !== "ahead" || !Array.isArray(files) || files.length >= 300) {
      const [blobs, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
      return [blobs, lims, unscoped, []];
    }
    const blobs: Record<string, string> = copyRecord(previous.inventory);
    const limitations: string[] = [];
    const deltaOutOfScopePaths: string[] = [];
    // Compare does not provide the file mode. Walk the changed directories
    // only, caching each pinned tree so symlinks cannot turn into content.
    const trees = new Map<string, Map<string, Record<string, unknown>>>();

    for (const item of files) {
      if (!isPlainObject(item) || typeof item.filename !== "string") {
        const [tb, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
        return [tb, lims, unscoped, []];
      }
      const filePath = item.filename;
      const oldPath = typeof item.previous_filename === "string" ? item.previous_filename : null;
      if (item.status === "renamed" && oldPath && snapshotPathAllowed(req, oldPath)) {
        delete blobs[oldPath];
      }
      if (!snapshotPathAllowed(req, filePath)) {
        if (
          item.status !== "removed" &&
          unscopedPrivacyAllowed(req, filePath) &&
          !explicitlyExcluded(req, filePath)
        ) {
          deltaOutOfScopePaths.push(filePath);
        }
        continue;
      }
      if (item.status === "removed") {
        delete blobs[filePath];
        continue;
      }
      let tree = target;
      let entry: Record<string, unknown> | undefined;
      for (const part of filePath.split("/")) {
        if (!trees.has(tree)) {
          const safeTree = assertSafePathSegment(tree, "github_invalid_json");
          const treeResp = (await this.get(req, `${prefix}/git/trees/${quoteSegment(safeTree)}`))
            .data;
          if (!isPlainObject(treeResp) || treeResp.truncated || !Array.isArray(treeResp.tree)) {
            const [tb, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
            return [tb, lims, unscoped, []];
          }
          const byPath = new Map<string, Record<string, unknown>>();
          for (const node of treeResp.tree) {
            if (isPlainObject(node) && typeof node.path === "string") {
              byPath.set(node.path, node);
            }
          }
          trees.set(tree, byPath);
        }
        entry = trees.get(tree)?.get(part);
        if (!entry || typeof entry.sha !== "string") {
          const [tb, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
          return [tb, lims, unscoped, []];
        }
        tree = entry.sha;
      }
      if (entry?.mode === "120000") {
        limitations.push("symlink_not_followed");
        delete blobs[filePath];
      } else if (entry?.type === "blob") {
        setOwn(blobs, filePath, tree);
      } else {
        const [tb, lims, unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, target);
        return [tb, lims, unscoped, []];
      }
    }
    return [blobs, limitations, null, deltaOutOfScopePaths];
  }

  async scanPaths(req: SourceRequest, options?: ScanPathsOptions): Promise<string[]> {
    const [prefix, , current] = await this.snapshotRef(req);
    if (options?.includeOutOfScope) {
      const [, , unscoped] = await this.snapshotTreeWithUnscoped(req, prefix, current);
      return unscoped.sort(compareCodePoints);
    }
    const [blobs] = await this.snapshotTree(req, prefix, current);
    return Object.keys(blobs).sort(compareCodePoints);
  }

  private async collectSnapshot(
    req: SourceRequest,
    previousInput: SourceCursor | null,
  ): Promise<CollectionResult> {
    const previous = previousInput ?? SourceCursorSchema.parse({});
    const [prefix, repo, commitData, current] = await this.snapshotHead(req);
    if (
      previous.head === current &&
      previous.pending.length === 0 &&
      !previous.target &&
      snapshotScopeEqual(previous.snapshot_scope, req.snapshot_scope)
    ) {
      let cursor = previous;
      if (previous.first_activity_at === null || previous.last_activity_at === null) {
        const [firstAt, lastAt, src] = this.activityBounds(repo, commitData, previous);
        if (firstAt || lastAt) {
          cursor = SourceCursorSchema.parse({
            ...previous,
            first_activity_at: firstAt,
            last_activity_at: lastAt,
            activity_source: src,
          });
        }
      }
      const skippedLims = sortedUnique(Object.values(cursor.skipped));
      logger.info("github_snapshot_completed");
      const fastResult = CollectionResultSchema.parse({
        cursor,
        coverage: makeCoverage(req, current, skippedLims.length === 0, skippedLims),
        fast_path: true,
      });
      preserveProtoKey(fastResult.cursor.inventory, previous.inventory);
      preserveProtoKey(fastResult.cursor.skipped, previous.skipped);
      preserveProtoKey(fastResult.cursor.path_attributions, previous.path_attributions);
      return fastResult;
    }

    const target = previous.target && previous.pending.length > 0 ? previous.target : current;
    const records: EvidenceRecord[] = [];
    const invalidated: string[] = [];
    const [treeBlobs, limitations, unscopedTreePaths, deltaOutOfScopePaths] =
      await this.incrementalTree(req, prefix, previous, target);

    let baseline: Record<string, string> =
      previous.target === target && previous.pending.length > 0
        ? copyRecord(previous.baseline)
        : copyRecord(previous.inventory);
    // Commit collection saves a completed SHA without per-file hashes. Rebuild
    // the comparison tree only when HEAD advances or the selected scope changes.
    if (previous.head && Object.keys(baseline).length === 0 && !previous.target) {
      const [before] = await this.snapshotTree(req, prefix, previous.head);
      baseline = filterRecord(before, (p) => snapshotScopeAllows(previous.snapshot_scope, p));
    }

    let names: string[];
    let inventory: Record<string, string>;
    let skipped: Record<string, string>;
    if (previous.target === target && previous.pending.length > 0) {
      names = previous.pending.filter((p) => Object.hasOwn(treeBlobs, p));
      inventory = copyRecord(previous.inventory);
      skipped = filterRecord(previous.skipped, (p) => Object.hasOwn(treeBlobs, p));
    } else {
      names = Object.keys(treeBlobs)
        .sort(compareCodePoints)
        .filter((p) => getOwn(baseline, p) !== getOwn(treeBlobs, p));
      inventory = filterRecord(treeBlobs, (p, sha) => getOwn(baseline, p) === sha);
      skipped = filterRecord(
        previous.skipped,
        (p) => Object.hasOwn(treeBlobs, p) && getOwn(baseline, p) === getOwn(treeBlobs, p),
      );
    }

    let pathAttributions: Record<string, string>;
    let authorshipMode: SourceCursor["authorship_mode"];
    let authorshipHead: string | null;
    if (names.length > 0 && (req.owner_emails.size > 0 || req.owner_github_id !== null)) {
      [pathAttributions, authorshipMode] = await updateGithubPublicPathsIncremental(
        this,
        req,
        previous.authorship_head,
        target,
        {
          treePaths: Object.keys(treeBlobs).sort(compareCodePoints),
          selectedPaths: names,
          previousMode: previous.authorship_mode,
          previousAttributions: previous.path_attributions,
          prefix,
        },
      );
      authorshipHead = target;
    } else {
      pathAttributions = filterRecord(previous.path_attributions, (p) =>
        Object.hasOwn(treeBlobs, p),
      );
      authorshipMode = previous.authorship_mode;
      authorshipHead = previous.authorship_head;
    }

    const retry: string[] = [];
    for (let idx = 0; idx < names.length; idx++) {
      const filePath = names[idx];
      const blobSha = getOwn(treeBlobs, filePath)!;
      try {
        const [text, metadata] = await this.readBlob(req, prefix, blobSha, filePath);
        const attr = (
          getOwn(pathAttributions, filePath) ?? "unverified"
        ) as EvidenceRecord["attribution"];
        records.push(
          makeEvidence(req, target, filePath, text, {
            origin: "snapshot",
            attribution: attr,
            ...extractEvidenceMeta(metadata),
          }),
        );
        setOwn(inventory, filePath, blobSha);
        delete skipped[filePath];
        invalidated.push(filePath);
      } catch (error) {
        if (!(error instanceof TracefolioError)) {
          throw error;
        }
        limitations.push(error.code);
        if (isPermanentContentError(error.code)) {
          setOwn(inventory, filePath, blobSha);
          setOwn(skipped, filePath, error.code);
          continue;
        }
        const retryAfter = getRetryAfterFromError(error);
        if (retryAfter !== null) {
          limitations.push(`retry_after_seconds:${retryAfter}`);
        }
        retry.push(filePath);
        if (
          error.code === "github_rate_limited" ||
          error.code === "github_unavailable" ||
          error.code === "github_response_budget"
        ) {
          retry.push(...names.slice(idx + 1));
          break;
        }
      }
    }

    const warnings: string[] = [];
    const seenDeletions = new Set<number>();
    const pending = retry;
    if (pending.length === 0) {
      const deletedPaths = Object.keys(baseline)
        .filter((p) => !Object.hasOwn(treeBlobs, p))
        .sort(compareCodePoints);
      for (const deletedPath of deletedPaths) {
        if (Object.hasOwn(previous.skipped, deletedPath)) {
          continue;
        }
        let message = "File deleted from source snapshot.";
        try {
          const history = (
            await this.get(req, `${prefix}/commits`, {
              sha: target,
              path: deletedPath,
              per_page: "1",
            })
          ).data;
          if (Array.isArray(history) && history.length > 0) {
            const last = history[0];
            if (
              !isPlainObject(last) ||
              typeof last.sha !== "string" ||
              !isPlainObject(last.commit) ||
              typeof last.commit.message !== "string"
            ) {
              throw new TypeError("Invalid commit history entry");
            }
            message += `\nLast path commit ${last.sha}: ${last.commit.message}`;
            const context = await this.pullContext(req, prefix, last.sha, seenDeletions, warnings);
            if (context) {
              message += `\n${context}`;
            }
          }
        } catch (err) {
          if (err instanceof TracefolioError || err instanceof TypeError) {
            warnings.push("deletion_context_unavailable");
          } else {
            throw err;
          }
        }
        records.push(makeEvidence(req, target, deletedPath, message, { origin: "snapshot" }));
        invalidated.push(deletedPath);
      }
    } else {
      limitations.push("pending_files");
    }

    if (current !== target) {
      limitations.push("head_changed");
    }
    limitations.push(...sortedUnique(Object.values(skipped)));
    const complete = pending.length === 0 && limitations.length === 0 && current === target;
    const [firstAt, lastAt, activitySrc] = this.activityBounds(repo, commitData, previous);
    let acknowledgedDirs: string[] | null = previous.acknowledged_out_of_scope_dirs;
    if (pending.length === 0) {
      if (!hasAllowlistScope(req)) {
        acknowledgedDirs = [];
      } else if (unscopedTreePaths !== null) {
        acknowledgedDirs = computeOutOfScopeBoundaryDirs(unscopedTreePaths, req).boundaryDirs;
      } else if (previous.acknowledged_out_of_scope_dirs !== null) {
        if (deltaOutOfScopePaths.length > 0) {
          const addedBoundaries = computeOutOfScopeBoundaryDirs(
            [...Object.keys(treeBlobs), ...deltaOutOfScopePaths],
            req,
          ).boundaryDirs;
          acknowledgedDirs = sortedUnique([
            ...previous.acknowledged_out_of_scope_dirs,
            ...addedBoundaries,
          ]);
        } else {
          acknowledgedDirs = [...previous.acknowledged_out_of_scope_dirs];
        }
      }
    }
    const cursor = SourceCursorSchema.parse({
      fingerprint: previous.fingerprint,
      head: pending.length > 0 ? previous.head : target,
      target: pending.length > 0 ? target : null,
      pending,
      inventory,
      baseline: pending.length > 0 ? baseline : {},
      skipped,
      acknowledged_out_of_scope_dirs: acknowledgedDirs,
      authorship_head: authorshipHead,
      authorship_mode: authorshipMode,
      path_attributions: pathAttributions,
      first_activity_at: firstAt,
      last_activity_at: lastAt,
      activity_source: activitySrc,
    });
    logger.info("github_snapshot_completed");
    const result = CollectionResultSchema.parse({
      warnings: sortedUnique(warnings),
      cursor,
      evidence: records,
      coverage: makeCoverage(req, target, complete, limitations),
      invalidated_paths: sortedUnique(invalidated),
      changed: records.length > 0,
    });
    preserveProtoKey(result.cursor.inventory, inventory);
    if (pending.length > 0) {
      preserveProtoKey(result.cursor.baseline, baseline);
    }
    preserveProtoKey(result.cursor.skipped, skipped);
    preserveProtoKey(result.cursor.path_attributions, pathAttributions);
    return result;
  }

  private async pullContext(
    req: SourceRequest,
    prefix: string,
    sha: string,
    seen: Set<number>,
    warnings: string[],
  ): Promise<string> {
    // PR text is optional context. Availability never determines authorship or progress.
    const messages: string[] = [];
    try {
      const safeSha = assertSafePathSegment(sha, "invalid_repository");
      let page = 1;
      while (true) {
        const response = await this.get(req, `${prefix}/commits/${quoteSegment(safeSha)}/pulls`, {
          per_page: "100",
          page: String(page),
        });
        if (!Array.isArray(response.data)) {
          warnings.push("pull_request_context_unavailable");
          logger.warn("pull_context_unavailable", "pull_request_context_unavailable");
          break;
        }
        if (response.data.length === 0) {
          break;
        }
        for (const pr of response.data) {
          if (!isPlainObject(pr)) continue;
          const num = pr.number;
          if (typeof num !== "number" || !Number.isInteger(num) || seen.has(num)) {
            continue;
          }
          seen.add(num);
          const title = typeof pr.title === "string" ? pr.title : "";
          const body = typeof pr.body === "string" ? pr.body : "";
          messages.push(`PR #${num}: ${title}\n${body}`);
        }
        if (!(response.headers.link ?? "").includes('rel="next"')) {
          break;
        }
        if (page >= MAX_PULL_CONTEXT_PAGES) {
          warnings.push("pull_request_context_unavailable");
          logger.warn("pull_context_pagination_capped", "pull_request_context_unavailable");
          break;
        }
        page += 1;
      }
    } catch (err) {
      if (err instanceof TracefolioError) {
        warnings.push("pull_request_context_unavailable");
        logger.warn("pull_context_unavailable", "pull_request_context_unavailable");
      } else {
        throw err;
      }
    }
    return messages.join("\n");
  }

  async collectSource(
    req: SourceRequest,
    previousInput: SourceCursor | null,
  ): Promise<CollectionResult> {
    if (req.source.collection_mode === "snapshot") {
      return this.collectSnapshot(req, previousInput);
    }
    const previous = previousInput ?? SourceCursorSchema.parse({});
    const [prefix, repo] = await this.getRepository(req);
    let ref = req.source.ref;
    if (ref === null || ref === "default") {
      ref = typeof repo.default_branch === "string" ? repo.default_branch : "";
    }
    if (!ref) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    const headCommit = (await this.get(req, `${prefix}/commits/${quoteSegment(ref)}`)).data;
    if (!isPlainObject(headCommit) || typeof headCommit.sha !== "string" || !headCommit.sha) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    const current = headCommit.sha;
    if (previous.head === current && !previous.target) {
      let cursor = previous;
      if (previous.first_activity_at === null || previous.last_activity_at === null) {
        const [firstAt, lastAt, src] = this.activityBounds(repo, headCommit, previous);
        if (firstAt || lastAt) {
          cursor = SourceCursorSchema.parse({
            ...previous,
            first_activity_at: firstAt,
            last_activity_at: lastAt,
            activity_source: src,
          });
        }
      }
      logger.info("github_collect_completed");
      return CollectionResultSchema.parse({
        cursor,
        coverage: makeCoverage(req, current, true),
        fast_path: true,
      });
    }

    const warnings: string[] = [];
    const active = previous.target !== null;
    const target = active ? previous.target! : current;
    let remaining = active ? [...previous.pending] : [];
    let page = active ? previous.page : 1;
    let listed = active ? previous.listed_complete : false;
    let base = active ? previous.base_head : previous.head;
    const limitations: string[] = [];
    let records: EvidenceRecord[] = [];
    let invalidated: string[] = [];
    const observedDates: string[] = [];

    if (!listed) {
      try {
        const params: Record<string, string> = { per_page: "100", page: String(page) };
        let response: ApiResponse;
        let values: unknown;
        if (base) {
          let status: unknown;
          try {
            const safeBase = assertSafePathSegment(base, "invalid_repository");
            const safeTarget = assertSafePathSegment(target, "invalid_repository");
            response = await this.get(
              req,
              `${prefix}/compare/${quoteSegment(safeBase)}...${quoteSegment(safeTarget)}`,
              params,
            );
            status = isPlainObject(response.data) ? response.data.status : null;
          } catch (error) {
            if (error instanceof TracefolioError && error.code === "github_not_found") {
              status = "inaccessible_base";
              response = { data: {}, headers: {}, byte_count: 0 };
            } else {
              throw error;
            }
          }
          if (status !== "ahead" && status !== "identical") {
            base = null;
            remaining = [];
            page = 1;
            warnings.push("history_reconciled");
            logger.warn("github_history_reconciled", "history_reconciled");
            response = await this.get(req, `${prefix}/commits`, {
              sha: target,
              per_page: "100",
              page: "1",
            });
            values = response.data;
          } else {
            values = isPlainObject(response.data) ? response.data.commits : [];
          }
        } else {
          response = await this.get(req, `${prefix}/commits`, { ...params, sha: target });
          values = response.data;
        }
        if (!Array.isArray(values)) {
          throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
        }
        for (const item of values) {
          if (isPlainObject(item) && typeof item.sha === "string") {
            remaining.push(item.sha);
          }
        }
        if ((response.headers.link ?? "").includes('rel="next"')) {
          page += 1;
          limitations.push("history_pagination");
        } else {
          listed = true;
          remaining = [...new Set(remaining)];
          if (base === null) {
            remaining.reverse();
          }
        }
      } catch (error) {
        if (error instanceof TracefolioError) {
          limitations.push(error.code);
        } else {
          throw error;
        }
      }
    }

    const seenPulls = new Set<number>(previous.target ? previous.seen_pulls : []);
    if (listed) {
      const queue = remaining.slice(0, req.limits.max_commits_per_run);
      let retry: string[] = [];
      const changes: FileChange[] = [];

      for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
        const sha = queue[queueIndex];
        try {
          const safeSha = assertSafePathSegment(sha, "invalid_repository");
          let detail = await this.get(req, `${prefix}/commits/${quoteSegment(safeSha)}`, {
            per_page: "100",
            page: "1",
          });
          if (!isPlainObject(detail.data)) {
            throw new TracefolioError(
              "github_invalid_json",
              "Operation could not be completed.",
              3,
            );
          }
          const data = detail.data;
          const files: unknown[] = Array.isArray(data.files) ? [...data.files] : [];
          let filePage = 1;
          while ((detail.headers.link ?? "").includes('rel="next"') && files.length < 3000) {
            if (filePage >= MAX_COMMIT_FILE_PAGES) {
              logger.warn("commit_files_pagination_capped", "github_file_cap");
              throw new TracefolioError("github_file_cap", "Operation could not be completed.", 3);
            }
            filePage += 1;
            detail = await this.get(req, `${prefix}/commits/${quoteSegment(safeSha)}`, {
              per_page: "100",
              page: String(filePage),
            });
            const pageFiles =
              isPlainObject(detail.data) && Array.isArray(detail.data.files)
                ? detail.data.files
                : [];
            if (pageFiles.length === 0) {
              break;
            }
            files.push(...pageFiles);
          }
          if (files.length >= 3000) {
            logger.warn("commit_files_pagination_capped", "github_file_cap");
            throw new TracefolioError("github_file_cap", "Operation could not be completed.", 3);
          }

          const commitObj = isPlainObject(data.commit) ? data.commit : {};
          const message = typeof commitObj.message === "string" ? commitObj.message : "";
          const authorInfo = isPlainObject(commitObj.author) ? commitObj.author : {};
          const email = typeof authorInfo.email === "string" ? authorInfo.email : "";
          const ghAuthor = isPlainObject(data.author) ? data.author : null;
          const ghAuthorId =
            ghAuthor && typeof ghAuthor.id === "number" && Number.isInteger(ghAuthor.id)
              ? ghAuthor.id
              : null;
          if (typeof authorInfo.date === "string" && authorInfo.date) {
            observedDates.push(authorInfo.date);
          }
          const parents = Array.isArray(data.parents) ? data.parents : [];
          const [attribution] = classifyCommitAttribution(email, {
            parentCount: parents.length,
            message,
            ownerEmails: req.owner_emails,
            githubAuthorId: ghAuthorId,
            ownerGithubId: req.owner_github_id,
          });
          const firstParentSha =
            parents.length > 0 && isPlainObject(parents[0]) && typeof parents[0].sha === "string"
              ? parents[0].sha
              : null;

          let firstInCommit = true;
          const fullMsg = message.trim();
          const subject = fullMsg
            ? (fullMsg.split(/\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/, 1)[0] ?? "")
            : "";

          for (const rawItem of files) {
            if (!isPlainObject(rawItem) || typeof rawItem.filename !== "string") continue;
            const filePath = rawItem.filename;
            if (!pathAllowed(filePath, req.source.include_paths, req.source.exclude_paths)) {
              continue;
            }
            const previousPath =
              typeof rawItem.previous_filename === "string"
                ? rawItem.previous_filename
                : filePath;
            if (!pathAllowed(previousPath, req.source.include_paths, req.source.exclude_paths)) {
              throw new TracefolioError(
                "rename_source_out_of_scope",
                "Operation could not be completed.",
                3,
              );
            }
            let patch: string | null = typeof rawItem.patch === "string" ? rawItem.patch : null;
            if (rawItem.status === "renamed" && rawItem.changes === 0) {
              patch = "";
            }
            const label = parents.length > 1 ? "merge_context" : "commit";
            let msgText = firstInCommit ? fullMsg : subject;
            if (firstInCommit) {
              const context = await this.pullContext(req, prefix, sha, seenPulls, warnings);
              if (context) {
                msgText += `\n${context}`;
              }
            }
            firstInCommit = false;
            changes.push({
              sha,
              parent: firstParentSha,
              path: filePath,
              old_path: previousPath,
              status: typeof rawItem.status === "string" ? rawItem.status : "modified",
              message: `${label}: ${msgText}`,
              attribution,
              patch,
            });
          }
        } catch (error) {
          if (!(error instanceof TracefolioError)) {
            throw error;
          }
          limitations.push(error.code);
          retry.push(sha);
          const retryAfter = getRetryAfterFromError(error);
          if (retryAfter !== null) {
            limitations.push(`retry_after_seconds:${retryAfter}`);
          }
          retry.push(...queue.slice(queueIndex + 1));
          break;
        }
      }

      const delta = await collectDeltas(
        req,
        changes,
        (revision, filePath) => this.readText(req, prefix, revision, filePath),
        limitations,
      );
      records = delta.records;
      invalidated = delta.paths;
      const retrySet = new Set(retry);
      retry = queue.filter((sha) => delta.retry.has(sha) || retrySet.has(sha));
      remaining = [...retry, ...remaining.slice(queue.length)];
    }

    if (remaining.length > 0 || !listed) {
      limitations.push("pending_commits");
    }
    const rangeComplete = listed && remaining.length === 0 && limitations.length === 0;
    if (current !== target) {
      limitations.push("head_changed");
    }
    const complete = rangeComplete && current === target;
    const boundsPrev = warnings.includes("history_reconciled")
      ? SourceCursorSchema.parse({})
      : previous;
    const [firstAt, lastAt, activitySrc] = this.activityBounds(
      repo,
      headCommit,
      boundsPrev,
      observedDates,
    );

    const cursor = SourceCursorSchema.parse({
      seen_pulls: rangeComplete ? [] : [...seenPulls].sort((a, b) => a - b),
      head: rangeComplete ? target : previous.head,
      target: rangeComplete ? null : target,
      pending: remaining,
      page,
      listed_complete: listed,
      base_head: base,
      fingerprint: previous.fingerprint,
      first_activity_at: firstAt,
      last_activity_at: lastAt,
      activity_source: activitySrc,
    });
    logger.info("github_collect_completed");
    return CollectionResultSchema.parse({
      cursor,
      evidence: records,
      coverage: makeCoverage(req, target, complete, limitations),
      invalidated_paths: sortedUnique(invalidated),
      warnings,
      changed: records.length > 0,
    });
  }
}

export const GitHubPublicProvider = GitHubApiProvider;
