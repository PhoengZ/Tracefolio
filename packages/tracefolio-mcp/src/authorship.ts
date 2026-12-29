/**
 * Two-layer authorship attribution engine and read-only audit workflow.
 * Exact TypeScript port of src/tracefolio/authorship.py.
 *
 * Security invariants:
 * - Zero stdout writes; structured diagnostics go to stderr via createLogger("authorship").
 * - Explicit `shell: false` on all `git` subprocess calls with isolated GIT_* env.
 * - Never mutates StateStore state or generations during audit.
 * - Never logs, prints, or emits raw OAuth tokens or unredacted private values.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { compareCodePoints } from "./canonical.js";
import {
  AuthorshipAuditReportSchema,
  AuthorshipIdentitySummarySchema,
  ClaimAuthorshipAuditSchema,
  ComponentAuthorshipSchema,
  ProjectAuthorshipAuditSchema,
  SourceAuthorshipAuditSchema,
  WorkAuthorshipAuditSchema,
  type AuthorshipAuditReport,
  type ClaimAuthorshipAudit,
  type ComponentAuthorship,
  type ComponentVerdict,
  type ProjectAuthorshipAudit,
  type SourceAssessment,
  type SourceAuthorshipAudit,
  type SupportVerdict,
  type WorkAuthorshipAudit,
} from "./contracts/audit.js";
import type { EvidenceRecord } from "./contracts/evidence.js";
import {
  REPOSITORY_RE,
  isGitHubSource,
  type RouteRegistry,
  type SourceKind,
} from "./contracts/routes.js";
import { TracefolioError } from "./errors.js";
import { locatorKey } from "./fingerprints.js";
import { GITHUB_API_BASE, getGithubToken } from "./github_oauth.js";
import { createLogger } from "./logger.js";
import {
  isRelativeTo,
  pathAllowed,
  rejectLinks,
  resolvePathPermissive,
  sanitizeText,
  type PrivacyPolicy,
} from "./privacy.js";
import type { SourceRequest } from "./sources/base.js";
import {
  effectiveWorks,
  workEvidenceRefs,
  type AnalysisLedger,
  type StateStore,
} from "./state.js";
import { validateAbsoluteDir } from "./workspace.js";

const logger = createLogger("authorship");

export const COAUTHOR_RE = /^\s*Co-authored-by:\s*(.+?)\s*<([^>]+)>\s*$/gim;

export const AI_EMAIL_PATTERNS: readonly RegExp[] = [
  /(?:^|@)(?:noreply\.)?(?:anthropic|openai)\.com$/i,
  /^copilot@github\.com$/i,
  /(?:copilot|claude|codex|gemini|cursor|devin|swe-agent).*@users\.noreply\.github\.com$/i,
  /\[bot\]@users\.noreply\.github\.com$/i,
  /^gemini(?:[-_.a-z0-9]*)@google\.com$/i,
];

export const AI_NAME_PATTERNS: readonly RegExp[] = [
  /\b(?:claude\s+(?:code|ai)|anthropic\s+claude|openai\s+codex|codex\s+cli|gemini\s+(?:cli|code\s+assist)|google\s+gemini|github\s+copilot)\b/i,
  /\[bot\]$/i,
];

export const LOW_SIGNAL_BASENAMES: ReadonlySet<string> = new Set([
  "readme.md",
  "agents.md",
  "package.json",
  "requirements.txt",
  "pyproject.toml",
  "index.ts",
  "index.js",
  "main.ts",
  "app.ts",
  "schema.ts",
  "types.ts",
  "drizzle.ts",
  ".gitignore",
]);

export type CommitAttribution = "self" | "shared" | "other" | "unverified";
export type AuthorshipMode = "solo_owner" | "other_only" | "mixed";

export interface CommitMeta {
  readonly sha: string;
  readonly attribution: CommitAttribution;
  readonly audit_label: string;
  readonly is_merge: boolean;
  readonly has_human_coauthor: boolean;
  readonly has_ai_tool: boolean;
  readonly subject: string;
}

export interface PathStats {
  self_commits: number;
  other_commits: number;
  merge_commits: number;
  human_coauthored_commits: number;
  ai_assisted_commits: number;
  self_lines_added: number;
  self_lines_deleted: number;
  other_lines_added: number;
  other_lines_deleted: number;
}

export class SourceAuthorshipIndex {
  source_id: string;
  kind: SourceKind;
  pinned_revision: string | null;
  authorship_mode: AuthorshipMode | null = null;
  path_attributions: Record<string, string> = {};
  path_audit_labels: Record<string, string> = {};
  path_self_weights: Record<string, number> = {};
  commit_meta: Map<string, CommitMeta> = new Map();
  components: ComponentAuthorship[] = [];
  derived_owner_emails: Set<string> = new Set();
  self_commits = 0;
  other_or_unmatched_commits = 0;
  merge_context_commits = 0;
  unmatched_local_author_count = 0;
  limitations: string[] = [];

  constructor(sourceId: string, kind: SourceKind, pinnedRevision: string | null) {
    this.source_id = sourceId;
    this.kind = kind;
    this.pinned_revision = pinnedRevision;
  }

  attributionForPath(relPath: string | null | undefined): string {
    if (!relPath) return "unverified";
    return Object.hasOwn(this.path_attributions, relPath)
      ? this.path_attributions[relPath]
      : "unverified";
  }

  auditLabelForPath(relPath: string | null | undefined): string {
    if (!relPath) return "unverified";
    if (this.kind === "local_directory") return "unverifiable_non_git";
    return Object.hasOwn(this.path_audit_labels, relPath)
      ? this.path_audit_labels[relPath]
      : "unverified";
  }

  selfWeightForPath(relPath: string | null | undefined): number | null {
    if (!relPath) return null;
    return Object.hasOwn(this.path_self_weights, relPath)
      ? this.path_self_weights[relPath]
      : null;
  }
}

export type GitExecFn = (
  request: SourceRequest,
  args: readonly string[],
  options?: { optional?: boolean },
) => Buffer | null;

export interface GitHubApiResponse {
  readonly data: unknown;
  readonly headers?: Record<string, string>;
  readonly byte_count?: number;
}

export interface GitHubAuthorshipTransport {
  getJson(
    reqPath: string,
    params?: Record<string, string>,
  ): Promise<GitHubApiResponse> | GitHubApiResponse;
  getAuthenticatedUser?(): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface GitHubAuthorshipProvider {
  getRepository(
    req: SourceRequest,
  ): Promise<[string, Record<string, unknown>]> | [string, Record<string, unknown>];
  get(
    req: SourceRequest,
    reqPath: string,
    params?: Record<string, string>,
  ): Promise<GitHubApiResponse> | GitHubApiResponse;
}

export type GitHubProviderOrTransport = GitHubAuthorshipProvider | GitHubAuthorshipTransport;

export interface ClassifyCommitOptions {
  readonly parentCount: number;
  readonly message: string;
  readonly ownerEmails: ReadonlySet<string>;
  readonly githubAuthorId?: number | null;
  readonly ownerGithubId?: number | null;
}

export interface IndexLocalGitOptions {
  readonly ownerEmailsOverride?: ReadonlySet<string> | null;
  readonly treePaths?: readonly string[] | null;
}

export interface IndexGitHubPublicOptions {
  readonly ownerGithubId?: number | null;
  readonly ownerGithubLogin?: string | null;
  readonly ownerEmailsOverride?: ReadonlySet<string> | null;
  readonly maxHistoryPages?: number;
  readonly maxComponentPages?: number;
  readonly maxOwnerDetailCommits?: number;
  readonly detailedComponents?: boolean;
  readonly targetPaths?: readonly string[] | null;
  readonly prefix?: string | null;
}

export interface UpdateLocalGitPathsOptions {
  readonly treePaths: readonly string[];
  readonly selectedPaths: readonly string[];
  readonly previousMode: AuthorshipMode | string | null;
  readonly previousAttributions: Readonly<Record<string, string>>;
}

export interface UpdateGitHubPathsOptions {
  readonly treePaths: readonly string[];
  readonly selectedPaths: readonly string[];
  readonly previousMode: AuthorshipMode | string | null;
  readonly previousAttributions: Readonly<Record<string, string>>;
  readonly maxIncrementalCommits?: number;
  readonly prefix?: string | null;
}

export interface AuditProjectsOptions {
  readonly githubTransport?: GitHubAuthorshipTransport | null;
  readonly githubUserOverride?: readonly [number | null, string | null] | null;
  readonly gitExec?: GitExecFn;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareCodePoints);
}

function splitMax(value: string, sep: string, maxSplits: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < maxSplits; i++) {
    const idx = value.indexOf(sep, start);
    if (idx === -1) break;
    parts.push(value.slice(start, idx));
    start = idx + sep.length;
  }
  parts.push(value.slice(start));
  return parts;
}

function lowercaseSet(values: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const v of values) {
    out.add(v.toLowerCase());
  }
  return out;
}

function newPathStats(): PathStats {
  return {
    self_commits: 0,
    other_commits: 0,
    merge_commits: 0,
    human_coauthored_commits: 0,
    ai_assisted_commits: 0,
    self_lines_added: 0,
    self_lines_deleted: 0,
    other_lines_added: 0,
    other_lines_deleted: 0,
  };
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  if (Object.hasOwn(headers, lower)) {
    return headers[lower] ?? "";
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v ?? "";
    }
  }
  return "";
}

const SAFE_GIT_REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,255}$/;
const UNSAFE_GITHUB_PATH_RE = /[\s?#%\\\x00-\x1f\x7f]/;

/**
 * Validate a Git revision/SHA before passing it to `git` subprocesses or GitHub API URLs.
 * Rejects empty strings, leading `-`, whitespace, control/NUL chars, `..`, `@{`, `?`, `#`, `%`, `\`.
 */
export function assertSafeGitRevision(
  value: string,
  errorCode = "git_read_failed",
): string {
  const exitCode =
    errorCode === "git_read_failed" ? 4 : errorCode === "invalid_repository" ? 2 : 3;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("@{") ||
    UNSAFE_GITHUB_PATH_RE.test(value) ||
    !SAFE_GIT_REVISION_RE.test(value)
  ) {
    throw new TracefolioError(errorCode, "Operation could not be completed.", exitCode);
  }
  return value;
}

function assertSafeGitHubPathRevision(value: string): string {
  const safe = assertSafeGitRevision(value, "invalid_repository");
  if (safe.includes("/")) {
    throw new TracefolioError("invalid_repository");
  }
  return safe;
}

/**
 * Exact IEEE-754 binary64-to-decimal half-to-even rounding using DataView + BigInt.
 * Matches Python `round(value, digits)` with zero mismatches.
 */
export function roundHalfToEven(value: number, digits = 2): number {
  if (!Number.isFinite(value) || value === 0) {
    return value;
  }
  const d = Math.trunc(digits);
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, value, false);
  const bits = view.getBigUint64(0, false);
  const sign = bits >> 63n;
  const biasedExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & 0xfffffffffffffn;

  const mantissa = biasedExp === 0 ? frac : (1n << 52n) | frac;
  const exp2 = biasedExp === 0 ? -1074 : biasedExp - 1075;

  // Already an exact integer and rounding to >= 0 fractional digits is a no-op.
  if (exp2 >= 0 && d >= 0) {
    return value;
  }

  let num = mantissa;
  let den = 1n;
  if (d > 0) {
    num *= 10n ** BigInt(d);
  } else if (d < 0) {
    den *= 10n ** BigInt(-d);
  }
  if (exp2 > 0) {
    num <<= BigInt(exp2);
  } else if (exp2 < 0) {
    den <<= BigInt(-exp2);
  }

  const q = num / den;
  const r = num % den;
  const twiceR = r * 2n;
  let rounded = q;
  if (twiceR > den) {
    rounded = q + 1n;
  } else if (twiceR === den && (q & 1n) === 1n) {
    rounded = q + 1n;
  }

  const prefix = sign === 1n ? "-" : "";
  if (d === 0) {
    return Number(`${prefix}${rounded}`);
  }
  return Number(`${prefix}${rounded}e${-d}`);
}

function sortedCountRecord(counts: ReadonlyMap<string, number>): Record<string, number> {
  const keys = [...counts.keys()].sort(compareCodePoints);
  const out: Record<string, number> = {};
  for (const k of keys) {
    out[k] = counts.get(k)!;
  }
  return out;
}

function incrementCount(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

/**
 * Isolated, read-only local `git` subprocess execution with `shell: false`.
 */
export function execLocalGit(
  request: SourceRequest,
  args: readonly string[],
  options: { optional?: boolean } = {},
): Buffer | null {
  const optional = options.optional ?? false;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("GIT_") && v !== undefined) {
      env[k] = v;
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";

  const fullArgs = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "log.showSignature=false",
    "-c",
    "diff.external=",
    "-c",
    "core.quotepath=false",
    "-C",
    request.locator,
    ...args,
  ];

  try {
    return execFileSync("git", fullArgs, {
      env,
      shell: false,
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const execErr = err as { status?: number | null; signal?: string | null; code?: string };
    if (optional && typeof execErr.status === "number" && execErr.status !== 0 && !execErr.signal) {
      return null;
    }
    logger.warn("git_exec_failed", "git_read_failed");
    throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
  }
}

export function isLowSignalPath(relPath: string | null | undefined): boolean {
  if (!relPath) return true;
  const idx = relPath.lastIndexOf("/");
  const base = (idx === -1 ? relPath : relPath.slice(idx + 1)).toLowerCase();
  return LOW_SIGNAL_BASENAMES.has(base);
}

export function componentKey(relPath: string | null | undefined): string {
  if (!relPath) return "(root)";
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  const slashIdx = clean.indexOf("/");
  return slashIdx !== -1 ? clean.slice(0, slashIdx) : clean;
}

function isAiAssistantTrailer(name: string, email: string): boolean {
  const cleanName = name.trim();
  const cleanEmail = email.trim();
  if (AI_EMAIL_PATTERNS.some((pattern) => pattern.test(cleanEmail))) {
    return true;
  }
  return AI_NAME_PATTERNS.some((pattern) => pattern.test(cleanName));
}

/**
 * Return `[hasHumanCoauthor, hasAiToolTrailer]`.
 * Recognized AI-assistant trailers represent tool usage rather than human collaboration.
 */
export function parseCoauthorTrailers(
  message: string | null | undefined,
  ownerEmails: ReadonlySet<string>,
): [boolean, boolean] {
  const normalizedOwners = lowercaseSet(ownerEmails);
  let hasHuman = false;
  let hasAi = false;
  const coauthorRe = new RegExp(COAUTHOR_RE.source, COAUTHOR_RE.flags);
  for (const match of (message || "").matchAll(coauthorRe)) {
    const name = (match[1] ?? "").trim();
    const email = (match[2] ?? "").trim();
    if (isAiAssistantTrailer(name, email)) {
      hasAi = true;
      continue;
    }
    if (!normalizedOwners.has(email.toLowerCase())) {
      hasHuman = true;
    }
  }
  return [hasHuman, hasAi];
}

/**
 * Classify a single commit into EvidenceRecord attribution.
 * Returns `[attribution, hasHumanCoauthor, hasAiToolTrailer]`.
 */
export function classifyCommitAttribution(
  email: string,
  options: ClassifyCommitOptions,
): [CommitAttribution, boolean, boolean] {
  const { parentCount, message, ownerEmails, githubAuthorId = null, ownerGithubId = null } = options;
  const [hasHuman, hasAi] = parseCoauthorTrailers(message, ownerEmails);
  if (parentCount > 1) {
    return ["unverified", hasHuman, hasAi];
  }

  const cleanEmail = (email || "").trim().toLowerCase();
  const normalizedOwners = lowercaseSet(ownerEmails);
  let isOwner: boolean;
  let identityKnown: boolean;

  if (ownerGithubId !== null && ownerGithubId !== undefined && githubAuthorId !== null && githubAuthorId !== undefined) {
    isOwner = githubAuthorId === ownerGithubId;
    identityKnown = true;
  } else if (normalizedOwners.size > 0) {
    isOwner = Boolean(cleanEmail && normalizedOwners.has(cleanEmail));
    identityKnown = true;
  } else {
    isOwner = false;
    identityKnown = false;
  }

  if (!identityKnown) {
    return ["unverified", hasHuman, hasAi];
  }
  if (isOwner) {
    return [hasHuman ? "shared" : "self", hasHuman, hasAi];
  }
  return ["other", hasHuman, hasAi];
}

function auditCommitLabel(
  attribution: CommitAttribution,
  options: { isMerge: boolean; sourceKind: SourceKind },
): string {
  if (options.isMerge) return "merge_context";
  if (attribution === "self") return "self";
  if (attribution === "shared") return "shared";
  if (attribution === "other") {
    return options.sourceKind === "github" || options.sourceKind === "github_public"
      ? "other_account"
      : "unmatched_local_author";
  }
  return "unverified";
}

function componentVerdict(params: {
  kind: SourceKind;
  selfCommits: number;
  otherCommits: number;
  mergeCommits: number;
  humanCoauthored: number;
  hasIdentity: boolean;
}): ComponentVerdict {
  if (params.kind === "local_directory") return "unverifiable_non_git";
  if (!params.hasIdentity) return "unverified";
  if (params.selfCommits > 0 && params.otherCommits === 0 && params.humanCoauthored === 0) {
    return "self_only";
  }
  if (params.selfCommits > 0) return "shared_with_others";
  if (params.otherCommits > 0) {
    return params.kind === "github" || params.kind === "github_public"
      ? "other_only"
      : "unmatched_local_only";
  }
  if (params.mergeCommits > 0) return "merge_context_only";
  return "unverified";
}

function sourceAssessment(index: SourceAuthorshipIndex, hasIdentity: boolean): SourceAssessment {
  if (index.kind === "local_directory") return "unverifiable_non_git";
  if (!hasIdentity) return "unverified";
  const hasHumanCo = index.components.some((c) => c.human_coauthored_commits > 0);
  if (index.self_commits > 0 && index.other_or_unmatched_commits === 0 && !hasHumanCo) {
    return "self_only";
  }
  if (index.self_commits > 0) return "mixed_or_shared";
  if (index.other_or_unmatched_commits > 0) {
    return index.kind === "github" || index.kind === "github_public"
      ? "other_only"
      : "unmatched_local_only";
  }
  if (index.merge_context_commits > 0) return "merge_context_only";
  return "unverified";
}

function safeSubject(message: string, policy: PrivacyPolicy): string {
  const trimmed = (message || "").trim();
  if (!trimmed) return "";
  const first = trimmed.split(/\r\n|\r|\n/, 1)[0] ?? "";
  if (!first) return "";
  return sanitizeText(first.slice(0, 160), policy).text;
}

/**
 * Build a complete per-path and per-component authorship index in a single git log pass.
 */
export function indexLocalGitPaths(
  req: SourceRequest,
  revision: string,
  gitFn: GitExecFn = execLocalGit,
  options: IndexLocalGitOptions = {},
): SourceAuthorshipIndex {
  const safeRevision = assertSafeGitRevision(revision, "git_read_failed");
  const ownerEmails = lowercaseSet(options.ownerEmailsOverride ?? req.owner_emails);
  const index = new SourceAuthorshipIndex(req.source.source_id, "local_git", safeRevision);

  let treePaths: string[];
  if (options.treePaths !== undefined && options.treePaths !== null) {
    treePaths = [...options.treePaths];
  } else {
    const rawTree = gitFn(req, ["ls-tree", "-r", "-z", safeRevision, "--"], { optional: true });
    const scopedTree: string[] = [];
    if (rawTree) {
      for (const entry of rawTree.toString("utf8").split("\0")) {
        if (!entry || !entry.includes("\t")) continue;
        const [, relPath] = splitMax(entry, "\t", 1);
        if (pathAllowed(relPath, req.source.include_paths, req.source.exclude_paths)) {
          scopedTree.push(relPath);
        }
      }
    }
    treePaths = sortedUnique(scopedTree);
  }

  const rawLog = gitFn(
    req,
    [
      "log",
      "--numstat",
      "--no-renames",
      "--format=%x1e%H%x1f%ae%x1f%P%x1f%B%x1d",
      "--end-of-options",
      safeRevision,
      "--",
    ],
    { optional: true },
  );
  if (rawLog === null) {
    index.limitations.push("git_history_unavailable");
    return index;
  }

  const pathStats = new Map<string, PathStats>();
  interface CompCommitBucket {
    self: Set<string>;
    other: Set<string>;
    merge: Set<string>;
    human_co: Set<string>;
    ai: Set<string>;
  }
  const compCommits = new Map<string, CompCommitBucket>();
  const getCompBucket = (comp: string): CompCommitBucket => {
    let bucket = compCommits.get(comp);
    if (!bucket) {
      bucket = {
        self: new Set(),
        other: new Set(),
        merge: new Set(),
        human_co: new Set(),
        ai: new Set(),
      };
      compCommits.set(comp, bucket);
    }
    return bucket;
  };
  const compSelfFiles = new Map<string, Set<string>>();
  const compSubjects = new Map<string, string[]>();
  const compLines = new Map<string, [number, number, number, number]>();
  const getCompLines = (comp: string): [number, number, number, number] => {
    let lines = compLines.get(comp);
    if (!lines) {
      lines = [0, 0, 0, 0];
      compLines.set(comp, lines);
    }
    return lines;
  };
  const unmatchedEmails = new Set<string>();

  const decoded = rawLog.toString("utf8");
  for (const chunk of decoded.split("\x1e")) {
    if (!chunk.trim() || !chunk.includes("\x1d")) continue;
    const [header, statsBlock] = splitMax(chunk, "\x1d", 1);
    const fields = splitMax(header, "\x1f", 3);
    if (fields.length < 4) continue;
    const [rawSha, rawEmail, parentsLine, message] = fields;
    const sha = rawSha.trim();
    const emailClean = rawEmail.trim().toLowerCase();
    const trimmedParents = parentsLine.trim();
    const parents = trimmedParents ? trimmedParents.split(/\s+/) : [];
    const isMerge = parents.length > 1;
    const [attr, hasHuman, hasAi] = classifyCommitAttribution(emailClean, {
      parentCount: parents.length,
      message,
      ownerEmails,
    });
    const label = auditCommitLabel(attr, { isMerge, sourceKind: "local_git" });
    const subject = safeSubject(message, req.policy);

    index.commit_meta.set(sha, {
      sha,
      attribution: attr,
      audit_label: label,
      is_merge: isMerge,
      has_human_coauthor: hasHuman,
      has_ai_tool: hasAi,
      subject,
    });

    if (isMerge) {
      index.merge_context_commits += 1;
      continue;
    }
    if (attr === "self" || attr === "shared") {
      index.self_commits += 1;
    } else if (attr === "other") {
      index.other_or_unmatched_commits += 1;
      if (emailClean) {
        unmatchedEmails.add(emailClean);
      }
    }

    const touchedComponents = new Set<string>();
    for (const line of statsBlock.split(/\r\n|\r|\n/)) {
      if (!line.trim()) continue;
      const parts = splitMax(line, "\t", 2);
      if (parts.length !== 3) continue;
      const [addedS, deletedS, relPath] = parts;
      if (!pathAllowed(relPath, req.source.include_paths, req.source.exclude_paths)) {
        continue;
      }
      const added = /^\d+$/.test(addedS) ? Number.parseInt(addedS, 10) : 0;
      const deleted = /^\d+$/.test(deletedS) ? Number.parseInt(deletedS, 10) : 0;
      let ps = pathStats.get(relPath);
      if (!ps) {
        ps = newPathStats();
        pathStats.set(relPath, ps);
      }
      const comp = componentKey(relPath);
      touchedComponents.add(comp);
      const lines = getCompLines(comp);

      if (attr === "self" || attr === "shared") {
        ps.self_commits += 1;
        ps.self_lines_added += added;
        ps.self_lines_deleted += deleted;
        let filesSet = compSelfFiles.get(comp);
        if (!filesSet) {
          filesSet = new Set();
          compSelfFiles.set(comp, filesSet);
        }
        filesSet.add(relPath);
        lines[0] += added;
        lines[1] += deleted;
        if (hasHuman) ps.human_coauthored_commits += 1;
        if (hasAi) ps.ai_assisted_commits += 1;
      } else if (attr === "other") {
        ps.other_commits += 1;
        ps.other_lines_added += added;
        ps.other_lines_deleted += deleted;
        lines[2] += added;
        lines[3] += deleted;
      }
    }

    for (const comp of touchedComponents) {
      const bucket = getCompBucket(comp);
      if (attr === "self" || attr === "shared") {
        bucket.self.add(sha);
        if (hasHuman) bucket.human_co.add(sha);
        if (hasAi) bucket.ai.add(sha);
        let subjects = compSubjects.get(comp);
        if (!subjects) {
          subjects = [];
          compSubjects.set(comp, subjects);
        }
        if (subject && !subjects.includes(subject) && subjects.length < 3) {
          subjects.push(subject);
        }
      } else if (attr === "other") {
        bucket.other.add(sha);
      }
    }
  }

  index.unmatched_local_author_count = unmatchedEmails.size;
  const hasIdentity = ownerEmails.size > 0;
  let anyHumanCo = false;
  for (const m of index.commit_meta.values()) {
    if (!m.is_merge && m.has_human_coauthor) {
      anyHumanCo = true;
      break;
    }
  }
  if (hasIdentity) {
    if (index.self_commits > 0 && index.other_or_unmatched_commits === 0 && !anyHumanCo) {
      index.authorship_mode = "solo_owner";
    } else if (index.self_commits === 0 && index.other_or_unmatched_commits > 0) {
      index.authorship_mode = "other_only";
    } else if (index.self_commits > 0 || index.other_or_unmatched_commits > 0) {
      index.authorship_mode = "mixed";
    }
  }

  const allPaths = sortedUnique([...treePaths, ...pathStats.keys()]);
  for (const relPath of allPaths) {
    const ps = pathStats.get(relPath);
    if (!hasIdentity || !ps) {
      index.path_attributions[relPath] = "unverified";
      index.path_audit_labels[relPath] = "unverified";
      continue;
    }
    if (ps.self_commits > 0 && ps.other_commits === 0 && ps.human_coauthored_commits === 0) {
      index.path_attributions[relPath] = "self";
      index.path_audit_labels[relPath] = "self";
      index.path_self_weights[relPath] = 1.0;
    } else if (ps.self_commits > 0) {
      index.path_attributions[relPath] = "shared";
      index.path_audit_labels[relPath] = "shared";
      const totLines = ps.self_lines_added + ps.other_lines_added;
      if (totLines > 0) {
        index.path_self_weights[relPath] = ps.self_lines_added / totLines;
      } else {
        index.path_self_weights[relPath] = ps.self_commits / (ps.self_commits + ps.other_commits);
      }
    } else if (ps.other_commits > 0) {
      index.path_attributions[relPath] = "other";
      index.path_audit_labels[relPath] = "unmatched_local_author";
      index.path_self_weights[relPath] = 0.0;
    } else {
      index.path_attributions[relPath] = "unverified";
      index.path_audit_labels[relPath] = "unverified";
    }
  }

  const headByComp = new Map<string, Set<string>>();
  for (const relPath of treePaths) {
    const comp = componentKey(relPath);
    let set = headByComp.get(comp);
    if (!set) {
      set = new Set();
      headByComp.set(comp, set);
    }
    set.add(relPath);
  }

  const allComps = sortedUnique([...headByComp.keys(), ...compCommits.keys()]);
  for (const comp of allComps) {
    const bucket = getCompBucket(comp);
    const lines = getCompLines(comp);
    const selfC = bucket.self.size;
    const otherC = bucket.other.size;
    const mergeC = bucket.merge.size;
    const humanCo = bucket.human_co.size;
    const aiC = bucket.ai.size;
    const headFiles = headByComp.get(comp) ?? new Set<string>();
    const selfFiles = compSelfFiles.get(comp) ?? new Set<string>();
    let touchedInHead = 0;
    if (headFiles.size > 0) {
      for (const f of selfFiles) {
        if (headFiles.has(f)) touchedInHead += 1;
      }
    } else {
      touchedInHead = selfFiles.size;
    }

    const verdict = componentVerdict({
      kind: "local_git",
      selfCommits: selfC,
      otherCommits: otherC,
      mergeCommits: mergeC,
      humanCoauthored: humanCo,
      hasIdentity,
    });
    index.components.push(
      ComponentAuthorshipSchema.parse({
        component: sanitizeText(comp, req.policy).text,
        verdict,
        self_commits: selfC,
        other_or_unmatched_commits: otherC,
        merge_context_commits: mergeC,
        human_coauthored_commits: humanCo,
        ai_assisted_commits: aiC,
        self_touched_files_count: touchedInHead,
        total_head_files_count: headFiles.size,
        self_lines_added: lines[0],
        self_lines_deleted: lines[1],
        other_lines_added: lines[2],
        other_lines_deleted: lines[3],
        sample_self_subjects: compSubjects.get(comp) ?? [],
      }),
    );
  }
  return index;
}

function recordGitHubCommit(
  item: Record<string, unknown>,
  options: {
    ownerEmails: ReadonlySet<string>;
    ownerGithubId: number | null;
    policy: PrivacyPolicy;
    derivedEmails: Set<string>;
  },
): CommitMeta {
  const sha = typeof item.sha === "string" ? item.sha : "";
  const parents = Array.isArray(item.parents) ? item.parents : [];
  const isMerge = parents.length > 1;
  const commitObj = isPlainObject(item.commit) ? item.commit : {};
  const authorObj = isPlainObject(item.author) ? item.author : null;
  const ghAuthorId =
    authorObj && typeof authorObj.id === "number" && Number.isInteger(authorObj.id)
      ? authorObj.id
      : null;
  const commitAuthor = isPlainObject(commitObj.author) ? commitObj.author : {};
  const email =
    typeof commitAuthor.email === "string" ? commitAuthor.email.trim().toLowerCase() : "";
  const message = typeof commitObj.message === "string" ? commitObj.message : "";

  if (!isMerge && options.ownerGithubId !== null && ghAuthorId === options.ownerGithubId && email) {
    options.derivedEmails.add(email);
  }

  const [attr, hasHuman, hasAi] = classifyCommitAttribution(email, {
    parentCount: parents.length,
    message,
    ownerEmails: options.ownerEmails,
    githubAuthorId: ghAuthorId,
    ownerGithubId: options.ownerGithubId,
  });
  const label = auditCommitLabel(attr, { isMerge, sourceKind: "github_public" });
  return {
    sha,
    attribution: attr,
    audit_label: label,
    is_merge: isMerge,
    has_human_coauthor: hasHuman,
    has_ai_tool: hasAi,
    subject: safeSubject(message, options.policy),
  };
}

/**
 * Wrap a `GitHubAuthorshipTransport` into a `GitHubAuthorshipProvider` with
 * public-first repository verification matching Python `GitHubApiProvider._repository`.
 */
export function createGitHubAuthorshipProvider(
  transport: GitHubAuthorshipTransport,
): GitHubAuthorshipProvider {
  return {
    async get(req, reqPath, params) {
      return transport.getJson(reqPath, params);
    },
    async getRepository(req) {
      const repoPart = req.locator.split("/")[1];
      if (!REPOSITORY_RE.test(req.locator) || repoPart === "." || repoPart === "..") {
        throw new TracefolioError("invalid_repository");
      }
      const prefix = `/repos/${req.locator}`;
      const resp = await transport.getJson(prefix);
      if (!isPlainObject(resp.data)) {
        throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
      }
      const metadata = resp.data;
      const isPrivate = metadata.private;
      const allowPrivate = req.source.kind === "github" && req.source.visibility === "private";
      if (isPrivate === true) {
        if (!allowPrivate) {
          throw new TracefolioError(
            "github_not_public",
            "Repository is private. Reconnect with allow_private=True and private OAuth scope to opt in.",
          );
        }
      } else if (isPrivate !== false) {
        throw new TracefolioError("github_not_public");
      }
      const fullName = typeof metadata.full_name === "string" ? metadata.full_name : "";
      if (fullName.toLowerCase() !== req.locator.toLowerCase()) {
        throw new TracefolioError("github_repository_moved");
      }
      return [prefix, metadata];
    },
  };
}

function resolveGitHubProvider(
  providerOrTransport: GitHubProviderOrTransport,
): GitHubAuthorshipProvider {
  if ("getRepository" in providerOrTransport && typeof providerOrTransport.getRepository === "function") {
    return providerOrTransport;
  }
  return createGitHubAuthorshipProvider(providerOrTransport as GitHubAuthorshipTransport);
}

/**
 * Build a fast metadata-only per-path and per-component index for a public/opted-in GitHub repo.
 */
export async function indexGithubPublicPaths(
  providerOrTransport: GitHubProviderOrTransport,
  req: SourceRequest,
  revision: string,
  treePaths: readonly string[],
  options: IndexGitHubPublicOptions = {},
): Promise<SourceAuthorshipIndex> {
  const safeRevision = assertSafeGitHubPathRevision(revision);
  const provider = resolveGitHubProvider(providerOrTransport);
  const ownerEmails = lowercaseSet(options.ownerEmailsOverride ?? req.owner_emails);
  const effGithubId =
    options.ownerGithubId !== undefined ? options.ownerGithubId : req.owner_github_id;
  const effLogin =
    options.ownerGithubLogin !== undefined ? options.ownerGithubLogin : req.owner_github_login;
  const maxHistoryPages = options.maxHistoryPages ?? 5;
  const maxComponentPages = options.maxComponentPages ?? 2;
  const maxOwnerDetailCommits = options.maxOwnerDetailCommits ?? 250;
  const detailedComponents = options.detailedComponents ?? true;
  const targetPaths = options.targetPaths ?? null;
  let prefix = options.prefix ?? null;

  const hasIdentity = ownerEmails.size > 0 || effGithubId !== null;
  const index = new SourceAuthorshipIndex(req.source.source_id, "github_public", safeRevision);

  if (effGithubId !== null && effLogin) {
    index.derived_owner_emails.add(
      `${effGithubId}+${effLogin}@users.noreply.github.com`.toLowerCase(),
    );
  }

  if (!hasIdentity) {
    for (const p of treePaths) {
      index.path_attributions[p] = "unverified";
      index.path_audit_labels[p] = "unverified";
    }
    return index;
  }

  if (prefix === null) {
    [prefix] = await provider.getRepository(req);
  }

  let historyBounded = false;
  try {
    for (let page = 1; page <= maxHistoryPages; page++) {
      const resp = await provider.get(req, `${prefix}/commits`, {
        sha: safeRevision,
        per_page: "100",
        page: String(page),
      });
      const items = Array.isArray(resp.data) ? resp.data : [];
      for (const item of items) {
        if (!isPlainObject(item) || typeof item.sha !== "string" || !item.sha) {
          continue;
        }
        const meta = recordGitHubCommit(item, {
          ownerEmails,
          ownerGithubId: effGithubId,
          policy: req.policy,
          derivedEmails: index.derived_owner_emails,
        });
        if (!index.commit_meta.has(meta.sha)) {
          index.commit_meta.set(meta.sha, meta);
          if (meta.is_merge) {
            index.merge_context_commits += 1;
          } else if (meta.attribution === "self" || meta.attribution === "shared") {
            index.self_commits += 1;
          } else if (meta.attribution === "other") {
            index.other_or_unmatched_commits += 1;
          }
        }
      }
      const hasNext = getHeaderCaseInsensitive(resp.headers, "link").includes('rel="next"');
      if (!hasNext || items.length === 0) {
        break;
      }
      if (page === maxHistoryPages) {
        historyBounded = true;
        index.limitations.push("github_history_bounded");
      }
    }
  } catch (err) {
    if (err instanceof TracefolioError) {
      index.limitations.push(err.code);
      for (const p of treePaths) {
        index.path_attributions[p] = "unverified";
        index.path_audit_labels[p] = "unverified";
      }
      return index;
    }
    throw err;
  }

  const headByComp = new Map<string, string[]>();
  for (const relPath of sortedUnique(treePaths)) {
    const comp = componentKey(relPath);
    let list = headByComp.get(comp);
    if (!list) {
      list = [];
      headByComp.set(comp, list);
    }
    list.push(relPath);
  }

  let anyHumanCo = false;
  for (const m of index.commit_meta.values()) {
    if (!m.is_merge && m.has_human_coauthor) {
      anyHumanCo = true;
      break;
    }
  }
  const soloOwnerRepo =
    !historyBounded && index.self_commits > 0 && index.other_or_unmatched_commits === 0;
  const otherOnlyRepo =
    !historyBounded && index.self_commits === 0 && index.other_or_unmatched_commits > 0;

  if (soloOwnerRepo) {
    index.authorship_mode = anyHumanCo ? "mixed" : "solo_owner";
    const attrValue = anyHumanCo ? "shared" : "self";
    const verdict: ComponentVerdict = anyHumanCo ? "shared_with_others" : "self_only";
    const sampleSubjects: string[] = [];
    let humanCoCount = 0;
    let aiCount = 0;
    for (const meta of index.commit_meta.values()) {
      if (!meta.is_merge && meta.has_human_coauthor) humanCoCount += 1;
      if (!meta.is_merge && meta.has_ai_tool) aiCount += 1;
      if (
        (meta.attribution === "self" || meta.attribution === "shared") &&
        meta.subject &&
        !sampleSubjects.includes(meta.subject) &&
        sampleSubjects.length < 3
      ) {
        sampleSubjects.push(meta.subject);
      }
    }
    for (const comp of [...headByComp.keys()].sort(compareCodePoints)) {
      const files = headByComp.get(comp)!;
      for (const f of files) {
        index.path_attributions[f] = attrValue;
        index.path_audit_labels[f] = attrValue;
        index.path_self_weights[f] = attrValue === "shared" ? 0.5 : 1.0;
      }
      if (detailedComponents) {
        index.components.push(
          ComponentAuthorshipSchema.parse({
            component: sanitizeText(comp, req.policy).text,
            verdict,
            self_commits: index.self_commits,
            other_or_unmatched_commits: 0,
            merge_context_commits: index.merge_context_commits,
            human_coauthored_commits: humanCoCount,
            ai_assisted_commits: aiCount,
            self_touched_files_count: files.length,
            total_head_files_count: files.length,
            sample_self_subjects: [...sampleSubjects],
          }),
        );
      }
    }
    return index;
  }

  if (otherOnlyRepo) {
    index.authorship_mode = "other_only";
    for (const comp of [...headByComp.keys()].sort(compareCodePoints)) {
      const files = headByComp.get(comp)!;
      for (const f of files) {
        index.path_attributions[f] = "other";
        index.path_audit_labels[f] = "other_account";
        index.path_self_weights[f] = 0.0;
      }
      if (detailedComponents) {
        index.components.push(
          ComponentAuthorshipSchema.parse({
            component: sanitizeText(comp, req.policy).text,
            verdict: "other_only",
            self_commits: 0,
            other_or_unmatched_commits: index.other_or_unmatched_commits,
            merge_context_commits: index.merge_context_commits,
            self_touched_files_count: 0,
            total_head_files_count: files.length,
          }),
        );
      }
    }
    return index;
  }

  // Mixed / multi-author or bounded-history repository: inspect per top-level component.
  index.authorship_mode = "mixed";
  const compOwnerShas = new Map<string, Set<string>>();
  const compVerdicts = new Map<string, ComponentVerdict>();
  interface CompStats {
    self: number;
    other: number;
    merge: number;
    human_co: number;
    ai: number;
    subjects: string[];
    files: string[];
    bounded: boolean;
  }
  const compStatsMap = new Map<string, CompStats>();
  let apiInterrupted = false;

  const neededComps =
    !detailedComponents && targetPaths && targetPaths.length > 0
      ? new Set(targetPaths.map((p) => componentKey(p)))
      : null;

  for (const comp of [...headByComp.keys()].sort(compareCodePoints)) {
    if (neededComps !== null && !neededComps.has(comp)) {
      continue;
    }
    const files = headByComp.get(comp)!;
    const selfShas = new Set<string>();
    const otherShas = new Set<string>();
    const mergeShas = new Set<string>();
    const humanCoShas = new Set<string>();
    const aiShas = new Set<string>();
    const subjects: string[] = [];
    let compBounded = false;

    try {
      for (let page = 1; page <= maxComponentPages; page++) {
        const resp = await provider.get(req, `${prefix}/commits`, {
          sha: revision,
          path: comp,
          per_page: "100",
          page: String(page),
        });
        const items = Array.isArray(resp.data) ? resp.data : [];
        for (const item of items) {
          if (!isPlainObject(item) || typeof item.sha !== "string" || !item.sha) {
            continue;
          }
          const meta = recordGitHubCommit(item, {
            ownerEmails,
            ownerGithubId: effGithubId,
            policy: req.policy,
            derivedEmails: index.derived_owner_emails,
          });
          if (!index.commit_meta.has(meta.sha)) {
            index.commit_meta.set(meta.sha, meta);
          }
          if (meta.is_merge) {
            mergeShas.add(meta.sha);
          } else if (meta.attribution === "self" || meta.attribution === "shared") {
            selfShas.add(meta.sha);
            if (meta.has_human_coauthor) humanCoShas.add(meta.sha);
            if (meta.has_ai_tool) aiShas.add(meta.sha);
            if (meta.subject && !subjects.includes(meta.subject) && subjects.length < 3) {
              subjects.push(meta.subject);
            }
          } else if (meta.attribution === "other") {
            otherShas.add(meta.sha);
          }
        }
        const hasNext = getHeaderCaseInsensitive(resp.headers, "link").includes('rel="next"');
        if (!hasNext || items.length === 0) {
          break;
        }
        if (page === maxComponentPages) {
          compBounded = true;
        }
      }
    } catch (err) {
      if (err instanceof TracefolioError) {
        index.limitations.push(err.code);
        apiInterrupted = true;
        compBounded = true;
      } else {
        throw err;
      }
    }

    if (compBounded && !apiInterrupted) {
      index.limitations.push("github_component_history_bounded");
    }

    let verdict: ComponentVerdict;
    if (apiInterrupted && selfShas.size === 0 && otherShas.size === 0) {
      verdict = "unverified";
    } else {
      verdict = componentVerdict({
        kind: "github_public",
        selfCommits: selfShas.size,
        otherCommits: otherShas.size,
        mergeCommits: mergeShas.size,
        humanCoauthored: humanCoShas.size,
        hasIdentity,
      });
      if (compBounded && verdict === "other_only") {
        verdict = "unverified";
      }
    }

    compVerdicts.set(comp, verdict);
    compOwnerShas.set(comp, selfShas);
    compStatsMap.set(comp, {
      self: selfShas.size,
      other: otherShas.size,
      merge: mergeShas.size,
      human_co: humanCoShas.size,
      ai: aiShas.size,
      subjects,
      files,
      bounded: compBounded,
    });
  }

  // Resolve exact file-level owner touches only for commits inside mixed components.
  const mixedShaSet = new Set<string>();
  for (const [comp, verdict] of compVerdicts.entries()) {
    if (verdict === "shared_with_others") {
      for (const sha of compOwnerShas.get(comp) ?? []) {
        mixedShaSet.add(sha);
      }
    }
  }
  let mixedOwnerShas = [...mixedShaSet].sort(compareCodePoints);
  const selfTouchedPaths = new Set<string>();
  let detailBounded = false;
  if (mixedOwnerShas.length > maxOwnerDetailCommits) {
    detailBounded = true;
    index.limitations.push("owner_commit_detail_bounded");
    mixedOwnerShas = mixedOwnerShas.slice(0, maxOwnerDetailCommits);
  }

  if (!apiInterrupted) {
    for (const sha of mixedOwnerShas) {
      try {
        const safeSha = assertSafeGitHubPathRevision(sha);
        const detail = await provider.get(req, `${prefix}/commits/${safeSha}`, {
          per_page: "100",
          page: "1",
        });
        const data = isPlainObject(detail.data) ? detail.data : {};
        const files = Array.isArray(data.files) ? data.files : [];
        for (const fileItem of files) {
          const fname =
            isPlainObject(fileItem) && typeof fileItem.filename === "string"
              ? fileItem.filename
              : null;
          if (fname && pathAllowed(fname, req.source.include_paths, req.source.exclude_paths)) {
            selfTouchedPaths.add(fname);
          }
        }
      } catch (err) {
        if (err instanceof TracefolioError) {
          index.limitations.push(err.code);
          detailBounded = true;
          break;
        }
        throw err;
      }
    }
  }

  for (const comp of [...compStatsMap.keys()].sort(compareCodePoints)) {
    const stats = compStatsMap.get(comp)!;
    const verdict = compVerdicts.get(comp)!;
    const files = stats.files;
    let touchedCount = 0;
    const compTotal = stats.self + stats.other;
    const compShare = compTotal > 0 ? stats.self / compTotal : 0.5;

    for (const f of files) {
      if (verdict === "self_only") {
        index.path_attributions[f] = "self";
        index.path_audit_labels[f] = "self";
        index.path_self_weights[f] = 1.0;
        touchedCount += 1;
      } else if (verdict === "other_only") {
        index.path_attributions[f] = "other";
        index.path_audit_labels[f] = "other_account";
        index.path_self_weights[f] = 0.0;
      } else if (verdict === "shared_with_others") {
        if (selfTouchedPaths.has(f)) {
          index.path_attributions[f] = "shared";
          index.path_audit_labels[f] = "shared";
          index.path_self_weights[f] = compShare;
          touchedCount += 1;
        } else if (!detailBounded && !stats.bounded) {
          index.path_attributions[f] = "other";
          index.path_audit_labels[f] = "other_account";
          index.path_self_weights[f] = 0.0;
        } else {
          index.path_attributions[f] = "unverified";
          index.path_audit_labels[f] = "unverified";
        }
      } else if (verdict === "merge_context_only") {
        index.path_attributions[f] = "unverified";
        index.path_audit_labels[f] = "merge_context";
      } else {
        index.path_attributions[f] = "unverified";
        index.path_audit_labels[f] = "unverified";
      }
    }

    if (detailedComponents) {
      index.components.push(
        ComponentAuthorshipSchema.parse({
          component: sanitizeText(comp, req.policy).text,
          verdict,
          self_commits: stats.self,
          other_or_unmatched_commits: stats.other,
          merge_context_commits: stats.merge,
          human_coauthored_commits: stats.human_co,
          ai_assisted_commits: stats.ai,
          self_touched_files_count: touchedCount,
          total_head_files_count: files.length,
          sample_self_subjects: stats.subjects,
        }),
      );
    }
  }

  index.limitations = sortedUnique(index.limitations);
  return index;
}

function mergePathAttribution(
  prev: string | undefined,
  flags: { touchedSelf: boolean; touchedShared: boolean; touchedOther: boolean },
): string {
  if (flags.touchedShared) return "shared";
  if (flags.touchedSelf && flags.touchedOther) return "shared";
  if (flags.touchedSelf) {
    if (prev === "other" || prev === "shared") return "shared";
    return "self";
  }
  if (flags.touchedOther) {
    if (prev === "self" || prev === "shared") return "shared";
    return "other";
  }
  return prev ?? "unverified";
}

function isKnownAuthorshipMode(mode: string | null | undefined): mode is AuthorshipMode {
  return mode === "solo_owner" || mode === "other_only" || mode === "mixed";
}

/**
 * Incrementally update cached per-path attributions for a local Git snapshot.
 */
export function updateLocalGitPathsIncremental(
  req: SourceRequest,
  baseSha: string | null,
  targetSha: string,
  gitFn: GitExecFn = execLocalGit,
  options: UpdateLocalGitPathsOptions,
): [Record<string, string>, AuthorshipMode | null] {
  const safeTargetSha = assertSafeGitRevision(targetSha, "git_read_failed");
  const safeBaseSha =
    baseSha !== null ? assertSafeGitRevision(baseSha, "git_read_failed") : null;
  const { treePaths, selectedPaths, previousMode, previousAttributions } = options;
  const treeSet = new Set(treePaths);
  const cached: Record<string, string> = {};
  for (const [p, v] of Object.entries(previousAttributions)) {
    if (treeSet.has(p)) {
      cached[p] = v;
    }
  }
  if (req.owner_emails.size === 0) {
    return [{}, null];
  }
  const normalizedPrevMode = isKnownAuthorshipMode(previousMode) ? previousMode : null;

  if (
    safeBaseSha === safeTargetSha &&
    (normalizedPrevMode === "solo_owner" ||
      normalizedPrevMode === "other_only" ||
      selectedPaths.every((p) => Object.hasOwn(cached, p)))
  ) {
    if (normalizedPrevMode === "solo_owner") {
      for (const p of selectedPaths) {
        if (!Object.hasOwn(cached, p)) cached[p] = "self";
      }
    } else if (normalizedPrevMode === "other_only") {
      for (const p of selectedPaths) {
        if (!Object.hasOwn(cached, p)) cached[p] = "other";
      }
    }
    return [cached, normalizedPrevMode];
  }

  if (
    safeBaseSha &&
    normalizedPrevMode !== null &&
    gitFn(req, ["merge-base", "--is-ancestor", safeBaseSha, safeTargetSha], { optional: true }) !==
      null
  ) {
    const rawLog = gitFn(
      req,
      [
        "log",
        "--numstat",
        "--no-renames",
        "--format=%x1e%H%x1f%ae%x1f%P%x1f%B%x1d",
        "--end-of-options",
        `${safeBaseSha}..${safeTargetSha}`,
        "--",
      ],
      { optional: true },
    );
    if (rawLog !== null) {
      const touched = new Map<string, [boolean, boolean, boolean]>();
      let newSelf = 0;
      let newOther = 0;
      let newHumanCo = false;

      const decoded = rawLog.toString("utf8");
      for (const chunk of decoded.split("\x1e")) {
        if (!chunk.trim() || !chunk.includes("\x1d")) continue;
        const [header, statsBlock] = splitMax(chunk, "\x1d", 1);
        const fields = splitMax(header, "\x1f", 3);
        if (fields.length < 4) continue;
        const [, rawEmail, parentsLine, message] = fields;
        const trimmedParents = parentsLine.trim();
        const parents = trimmedParents ? trimmedParents.split(/\s+/) : [];
        if (parents.length > 1) continue;

        const [attr, hasHuman] = classifyCommitAttribution(rawEmail.trim().toLowerCase(), {
          parentCount: parents.length,
          message,
          ownerEmails: req.owner_emails,
        });
        if (hasHuman) newHumanCo = true;
        if (attr === "self" || attr === "shared") newSelf += 1;
        else if (attr === "other") newOther += 1;

        for (const line of statsBlock.split(/\r\n|\r|\n/)) {
          if (!line.trim()) continue;
          const parts = splitMax(line, "\t", 2);
          if (parts.length !== 3) continue;
          const relPath = parts[2];
          if (!pathAllowed(relPath, req.source.include_paths, req.source.exclude_paths)) {
            continue;
          }
          let flags = touched.get(relPath);
          if (!flags) {
            flags = [false, false, false];
            touched.set(relPath, flags);
          }
          if (attr === "self") flags[0] = true;
          else if (attr === "shared") flags[1] = true;
          else if (attr === "other") flags[2] = true;
        }
      }

      let nextMode: AuthorshipMode;
      if (normalizedPrevMode === "solo_owner" && newOther === 0 && !newHumanCo) {
        nextMode = "solo_owner";
      } else if (normalizedPrevMode === "other_only" && newSelf === 0) {
        nextMode = "other_only";
      } else {
        nextMode = "mixed";
      }

      for (const [relPath, [tSelf, tShared, tOther]] of touched.entries()) {
        if (!treeSet.has(relPath)) continue;
        let prevVal = Object.hasOwn(cached, relPath) ? cached[relPath] : undefined;
        if (
          prevVal === undefined &&
          normalizedPrevMode === "solo_owner" &&
          Object.hasOwn(previousAttributions, relPath)
        ) {
          prevVal = "self";
        }
        cached[relPath] = mergePathAttribution(prevVal, {
          touchedSelf: tSelf,
          touchedShared: tShared,
          touchedOther: tOther,
        });
      }
      for (const p of selectedPaths) {
        if (!Object.hasOwn(cached, p)) {
          if (nextMode === "solo_owner") cached[p] = "self";
          else if (nextMode === "other_only") cached[p] = "other";
        }
      }
      if (selectedPaths.every((p) => Object.hasOwn(cached, p))) {
        return [cached, nextMode];
      }
    }
  }

  const full = indexLocalGitPaths(req, targetSha, gitFn, { treePaths });
  const result: Record<string, string> = {};
  for (const [p, v] of Object.entries(full.path_attributions)) {
    if (treeSet.has(p)) {
      result[p] = v;
    }
  }
  return [result, full.authorship_mode];
}

/**
 * Incrementally update cached per-path attributions for a GitHub snapshot.
 * Uses a single `/compare/{base}...{target}` call when possible instead of
 * rescanning repository and component commit histories from scratch.
 */
export async function updateGithubPublicPathsIncremental(
  providerOrTransport: GitHubProviderOrTransport,
  req: SourceRequest,
  baseSha: string | null,
  targetSha: string,
  options: UpdateGitHubPathsOptions,
): Promise<[Record<string, string>, AuthorshipMode | null]> {
  const safeTargetSha = assertSafeGitHubPathRevision(targetSha);
  const safeBaseSha = baseSha !== null ? assertSafeGitHubPathRevision(baseSha) : null;
  const provider = resolveGitHubProvider(providerOrTransport);
  const {
    treePaths,
    selectedPaths,
    previousMode,
    previousAttributions,
    maxIncrementalCommits = 25,
  } = options;
  let prefix = options.prefix ?? null;

  const treeSet = new Set(treePaths);
  const cached: Record<string, string> = {};
  for (const [p, v] of Object.entries(previousAttributions)) {
    if (treeSet.has(p)) {
      cached[p] = v;
    }
  }
  if (req.owner_emails.size === 0 && req.owner_github_id === null) {
    return [{}, null];
  }
  const normalizedPrevMode = isKnownAuthorshipMode(previousMode) ? previousMode : null;

  // Same target revision (e.g. resuming pending files): reuse cache with 0 API calls.
  if (
    safeBaseSha === safeTargetSha &&
    (normalizedPrevMode === "solo_owner" ||
      normalizedPrevMode === "other_only" ||
      selectedPaths.every((p) => Object.hasOwn(cached, p)))
  ) {
    if (normalizedPrevMode === "solo_owner") {
      for (const p of selectedPaths) {
        if (!Object.hasOwn(cached, p)) cached[p] = "self";
      }
    } else if (normalizedPrevMode === "other_only") {
      for (const p of selectedPaths) {
        if (!Object.hasOwn(cached, p)) cached[p] = "other";
      }
    }
    return [cached, normalizedPrevMode];
  }

  if (safeBaseSha && normalizedPrevMode !== null) {
    try {
      if (prefix === null) {
        [prefix] = await provider.getRepository(req);
      }
      const resp = await provider.get(req, `${prefix}/compare/${safeBaseSha}...${safeTargetSha}`);
      const data = isPlainObject(resp.data) ? resp.data : {};
      const status = typeof data.status === "string" ? data.status : null;
      const commits = Array.isArray(data.commits) ? data.commits : [];
      const totalCommits =
        typeof data.total_commits === "number" ? data.total_commits : commits.length;

      if ((status === "ahead" || status === "identical") && totalCommits === commits.length) {
        const derived = new Set<string>();
        const metas: CommitMeta[] = [];
        for (const item of commits) {
          if (!isPlainObject(item) || typeof item.sha !== "string" || !item.sha) {
            continue;
          }
          metas.push(
            recordGitHubCommit(item, {
              ownerEmails: req.owner_emails,
              ownerGithubId: req.owner_github_id,
              policy: req.policy,
              derivedEmails: derived,
            }),
          );
        }
        const nonMerge = metas.filter((m) => !m.is_merge);
        const newSelf = nonMerge.filter(
          (m) => m.attribution === "self" || m.attribution === "shared",
        ).length;
        const newOther = nonMerge.filter((m) => m.attribution === "other").length;
        const newHumanCo = nonMerge.some((m) => m.has_human_coauthor);

        if (normalizedPrevMode === "solo_owner" && newOther === 0 && !newHumanCo) {
          for (const p of selectedPaths) {
            cached[p] = "self";
          }
          return [cached, "solo_owner"];
        }
        if (normalizedPrevMode === "other_only" && newSelf === 0) {
          for (const p of selectedPaths) {
            cached[p] = "other";
          }
          return [cached, "other_only"];
        }

        if (nonMerge.length <= maxIncrementalCommits) {
          const touched = new Map<string, [boolean, boolean, boolean]>();
          let detailOk = true;
          for (const meta of nonMerge) {
            try {
              const safeCommitSha = assertSafeGitHubPathRevision(meta.sha);
              const detail = await provider.get(req, `${prefix}/commits/${safeCommitSha}`, {
                per_page: "100",
                page: "1",
              });
              const detailData = isPlainObject(detail.data) ? detail.data : {};
              if (getHeaderCaseInsensitive(detail.headers, "link").includes('rel="next"')) {
                detailOk = false;
                break;
              }
              const files = Array.isArray(detailData.files) ? detailData.files : [];
              for (const fileItem of files) {
                const fname =
                  isPlainObject(fileItem) && typeof fileItem.filename === "string"
                    ? fileItem.filename
                    : null;
                if (
                  !fname ||
                  !pathAllowed(fname, req.source.include_paths, req.source.exclude_paths)
                ) {
                  continue;
                }
                let flags = touched.get(fname);
                if (!flags) {
                  flags = [false, false, false];
                  touched.set(fname, flags);
                }
                if (meta.attribution === "self") flags[0] = true;
                else if (meta.attribution === "shared") flags[1] = true;
                else if (meta.attribution === "other") flags[2] = true;
              }
            } catch (err) {
              if (err instanceof TracefolioError) {
                detailOk = false;
                break;
              }
              throw err;
            }
          }

          if (detailOk) {
            for (const [relPath, [tSelf, tShared, tOther]] of touched.entries()) {
              if (!treeSet.has(relPath)) continue;
              cached[relPath] = mergePathAttribution(
                Object.hasOwn(cached, relPath) ? cached[relPath] : undefined,
                { touchedSelf: tSelf, touchedShared: tShared, touchedOther: tOther },
              );
            }
            const unresolved = selectedPaths.filter((p) => !Object.hasOwn(cached, p));
            if (unresolved.length === 0) {
              return [cached, "mixed"];
            }
            const partial = await indexGithubPublicPaths(provider, req, targetSha, treePaths, {
              detailedComponents: false,
              targetPaths: unresolved,
              prefix,
            });
            for (const p of unresolved) {
              cached[p] = partial.attributionForPath(p);
            }
            return [cached, "mixed"];
          }
        }
      }
    } catch (err) {
      if (!(err instanceof TracefolioError)) {
        throw err;
      }
    }
  }

  const full = await indexGithubPublicPaths(provider, req, targetSha, treePaths, {
    detailedComponents: false,
    targetPaths: selectedPaths,
    prefix,
  });
  for (const [p, val] of Object.entries(full.path_attributions)) {
    if (treeSet.has(p)) {
      cached[p] = val;
    }
  }
  return [cached, full.authorship_mode];
}

/**
 * Derive `[supportVerdict, selfShare]` while preventing low-signal docs/glue taint.
 */
export function deriveSupportAssessment(
  commitCounts: ReadonlyMap<string, number>,
  pathItems: ReadonlyArray<readonly [string, string | null, number | null]>,
): [SupportVerdict, number | null] {
  const pathCounts = new Map<string, number>();
  for (const [label] of pathItems) {
    incrementCount(pathCounts, label);
  }
  const combined = new Map<string, number>(commitCounts);
  for (const [label, count] of pathCounts.entries()) {
    incrementCount(combined, label, count);
  }
  if (combined.size === 0) {
    return ["unverified", null];
  }

  const primaryPaths = pathItems.filter(([, relPath]) => !isLowSignalPath(relPath));
  const evalPaths = primaryPaths.length > 0 ? primaryPaths : pathItems;

  const weights: number[] = [];
  for (const [label, count] of commitCounts.entries()) {
    if (label === "self") {
      for (let i = 0; i < count; i++) weights.push(1.0);
    } else if (label === "shared") {
      for (let i = 0; i < count; i++) weights.push(0.5);
    } else if (label === "other_account" || label === "unmatched_local_author") {
      for (let i = 0; i < count; i++) weights.push(0.0);
    }
  }

  for (const [label, , weight] of evalPaths) {
    if (label === "self") {
      weights.push(1.0);
    } else if (label === "shared") {
      weights.push(weight === null ? 0.5 : Math.max(0.0, Math.min(1.0, weight)));
    } else if (label === "other_account" || label === "unmatched_local_author") {
      weights.push(0.0);
    }
  }

  const selfShare =
    weights.length > 0
      ? roundHalfToEven(weights.reduce((acc, v) => acc + v, 0) / weights.length, 2)
      : null;

  const hasSelfCommit = (commitCounts.get("self") ?? 0) > 0;
  const hasSharedCommit = (commitCounts.get("shared") ?? 0) > 0;
  const hasOtherCommit = (commitCounts.get("other_account") ?? 0) > 0;
  const hasUnmatchedCommit = (commitCounts.get("unmatched_local_author") ?? 0) > 0;

  const evalPathCounts = new Map<string, number>();
  for (const [label] of evalPaths) {
    incrementCount(evalPathCounts, label);
  }
  const hasPrimarySelf = (evalPathCounts.get("self") ?? 0) > 0;
  const hasPrimaryShared = (evalPathCounts.get("shared") ?? 0) > 0;
  const hasPrimaryOther = (evalPathCounts.get("other_account") ?? 0) > 0;
  const hasPrimaryUnmatched = (evalPathCounts.get("unmatched_local_author") ?? 0) > 0;

  const hasAnyOther =
    hasOtherCommit || hasPrimaryOther || (combined.get("other_account") ?? 0) > 0;
  const hasAnyUnmatched =
    hasUnmatchedCommit ||
    hasPrimaryUnmatched ||
    (combined.get("unmatched_local_author") ?? 0) > 0;

  if (
    (hasSelfCommit || hasPrimarySelf) &&
    !(hasSharedCommit || hasPrimaryShared || hasAnyOther || hasAnyUnmatched)
  ) {
    return ["self_supported", selfShare];
  }

  // Anti-taint: owner only touched low-signal docs/glue while others authored primary code.
  if (
    !(hasSelfCommit || hasSharedCommit || hasPrimarySelf || hasPrimaryShared) &&
    (hasOtherCommit || hasPrimaryOther || hasUnmatchedCommit || hasPrimaryUnmatched)
  ) {
    if (hasOtherCommit || hasPrimaryOther) {
      return ["other_authored_only", selfShare];
    }
    return ["unmatched_local_only", selfShare];
  }

  // Minor glue / review touch: <20% ownership share with minimal self commits.
  if (
    (hasSelfCommit || hasSharedCommit || hasPrimarySelf || hasPrimaryShared) &&
    (hasAnyOther || hasAnyUnmatched) &&
    selfShare !== null &&
    selfShare < 0.2 &&
    (commitCounts.get("self") ?? 0) <= 1
  ) {
    return ["minor_touch_only", selfShare];
  }

  if (hasSelfCommit || hasSharedCommit || hasPrimarySelf || hasPrimaryShared) {
    return ["shared_supported", selfShare];
  }
  if ((combined.get("other_account") ?? 0) > 0) {
    return ["other_authored_only", selfShare];
  }
  if ((combined.get("unmatched_local_author") ?? 0) > 0) {
    return ["unmatched_local_only", selfShare];
  }
  if ((combined.get("merge_context") ?? 0) > 0) {
    return ["merge_context_only", selfShare];
  }
  if ((combined.get("unverifiable_non_git") ?? 0) > 0) {
    return ["unverifiable_non_git", selfShare];
  }
  return ["unverified", selfShare];
}

function projectAssessment(
  sources: readonly SourceAuthorshipAudit[],
): ProjectAuthorshipAudit["assessment"] {
  const assessments = new Set(sources.map((s) => s.assessment));
  if (assessments.size === 0) return "unverified";
  if (assessments.size === 1 && assessments.has("unverifiable_non_git")) {
    return "unverifiable_non_git";
  }
  if (assessments.size === 1 && assessments.has("unavailable")) {
    return "unavailable";
  }
  const hasSelf =
    assessments.has("self_only") || assessments.has("mixed_or_shared");
  const hasOther =
    assessments.has("other_only") ||
    assessments.has("mixed_or_shared") ||
    assessments.has("unmatched_local_only");
  if (hasSelf && !hasOther) return "self_only";
  if (hasSelf) return "mixed_or_shared";
  if (assessments.has("other_only")) return "other_only";
  if (assessments.has("unmatched_local_only")) return "unmatched_local_only";
  if (assessments.has("merge_context_only")) return "merge_context_only";
  if (assessments.has("unverifiable_non_git")) return "unverifiable_non_git";
  return "unverified";
}

async function githubTreePaths(
  provider: GitHubAuthorshipProvider,
  req: SourceRequest,
  revision: string,
): Promise<[string[], string[]]> {
  const safeRevision = assertSafeGitHubPathRevision(revision);
  const [prefix] = await provider.getRepository(req);
  const treeResp = await provider.get(req, `${prefix}/git/trees/${safeRevision}`, {
    recursive: "1",
  });
  const treeData = treeResp.data;
  const limitations: string[] = [];
  if (!isPlainObject(treeData) || !Array.isArray(treeData.tree)) {
    throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
  }
  if (treeData.truncated) {
    limitations.push("github_tree_truncated");
  }
  const paths: string[] = [];
  for (const node of treeData.tree) {
    if (!isPlainObject(node) || node.type !== "blob") continue;
    const rel = typeof node.path === "string" ? node.path : "";
    if (rel && pathAllowed(rel, req.source.include_paths, req.source.exclude_paths)) {
      paths.push(rel);
    }
  }
  return [sortedUnique(paths), limitations];
}

const DEFAULT_GITHUB_RESPONSE_LIMIT = 16_777_216;
const DEFAULT_GITHUB_TIMEOUT_MS = 30_000;

async function readBoundedBytes(resp: Response, limit: number): Promise<Buffer> {
  const declared = resp.headers.get("content-length");
  if (declared) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > limit) {
      throw new TracefolioError("github_response_budget", "Operation could not be completed.", 3);
    }
  }
  if (!resp.body) return Buffer.alloc(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limit) {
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
  return Buffer.concat(chunks, total);
}

export class DefaultGitHubAuthorshipTransport implements GitHubAuthorshipTransport {
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly responseLimit: number;

  constructor(options: { apiBase?: string; timeoutMs?: number; responseLimit?: number } = {}) {
    this.apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS;
    this.responseLimit = options.responseLimit ?? DEFAULT_GITHUB_RESPONSE_LIMIT;
  }

  private resolveToken(): string | null {
    const [token] = getGithubToken();
    return token;
  }

  private async requestJson(
    reqPath: string,
    params?: Record<string, string>,
  ): Promise<GitHubApiResponse> {
    const qs =
      params && Object.keys(params).length > 0
        ? `?${new URLSearchParams(params).toString()}`
        : "";
    const endpoint = `${this.apiBase}${reqPath}${qs}`;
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
      resp = await fetch(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
    }

    const respHeaders: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      respHeaders[k.toLowerCase()] = v;
    });

    if (!resp.ok) {
      let errBody = "";
      try {
        const rawErr = await readBoundedBytes(resp, Math.min(this.responseLimit, 65_536));
        errBody = rawErr.toString("utf8");
      } catch {
        errBody = "";
      }
      const isRateLimited =
        resp.status === 429 ||
        (resp.status === 403 &&
          (respHeaders["x-ratelimit-remaining"] === "0" ||
            errBody.toLowerCase().includes("rate limit")));
      if (isRateLimited) {
        throw new TracefolioError("github_rate_limited", "Operation could not be completed.", 3);
      }
      if (resp.status === 404) {
        throw new TracefolioError("github_not_found", "Operation could not be completed.", 3);
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new TracefolioError("github_not_public", "Operation could not be completed.", 3);
      }
      throw new TracefolioError("github_unavailable", "Operation could not be completed.", 3);
    }

    const raw = await readBoundedBytes(resp, this.responseLimit);
    let data: unknown;
    try {
      data = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return { data, headers: respHeaders, byte_count: raw.byteLength };
  }

  async getJson(reqPath: string, params?: Record<string, string>): Promise<GitHubApiResponse> {
    if (
      typeof reqPath !== "string" ||
      !reqPath.startsWith("/repos/") ||
      UNSAFE_GITHUB_PATH_RE.test(reqPath) ||
      reqPath.split("/").includes("..")
    ) {
      throw new TracefolioError("invalid_repository");
    }
    return this.requestJson(reqPath, params);
  }

  async getAuthenticatedUser(): Promise<Record<string, unknown>> {
    const token = this.resolveToken();
    if (!token) {
      throw new TracefolioError(
        "github_auth_required",
        "Authenticate with GitHub OAuth first.",
        3,
      );
    }
    const resp = await this.requestJson("/user");
    if (!isPlainObject(resp.data) || typeof resp.data.id !== "number" || !Number.isInteger(resp.data.id)) {
      throw new TracefolioError("github_invalid_json", "Operation could not be completed.", 3);
    }
    return { id: resp.data.id, login: typeof resp.data.login === "string" ? resp.data.login : null };
  }
}

const REPORT_LIMITATIONS_BASE: readonly string[] = [
  "Repository ownership and committer identity do not establish authorship.",
  "Merge commits are recorded separately as merge_context.",
  "Recognized AI-assistant Co-authored-by trailers represent tool usage, not human collaboration.",
  "Local unmatched authors may include additional owner emails not yet linked to GitHub.",
  "Semantic work records remain immutable and unreviewed; this audit does not mutate state.",
];

const UNAVAILABLE_LIMITATIONS = new Set([
  "github_not_public",
  "github_unavailable",
  "git_read_failed",
  "github_not_found",
]);

/**
 * Run read-only two-layer authorship audit (Layer 1 components + Layer 2 works/claims).
 */
export async function auditProjects(
  store: StateStore,
  registry: RouteRegistry,
  options: AuditProjectsOptions = {},
): Promise<AuthorshipAuditReport> {
  logger.info(`audit_started:projects=${registry.projects.length}`);
  const config = store.config;
  const gitFn = options.gitExec ?? execLocalGit;
  const hasGithubSources = registry.projects.some(
    (p) => p.enabled && p.sources.some((s) => isGitHubSource(s)),
  );
  const reportLimitations: string[] = [...REPORT_LIMITATIONS_BASE];

  let ghUserId: number | null = config.github_user_id;
  let ghLogin: string | null = config.github_login;
  let ghAuthenticated = false;
  const ghClient: GitHubAuthorshipTransport =
    options.githubTransport ?? new DefaultGitHubAuthorshipTransport();

  if (options.githubUserOverride !== undefined && options.githubUserOverride !== null) {
    const [overrideId, overrideLogin] = options.githubUserOverride;
    if (overrideId !== null) {
      ghUserId = overrideId;
      ghLogin = overrideLogin;
      ghAuthenticated = true;
    }
  } else if (
    (hasGithubSources || ghUserId === null) &&
    typeof ghClient.getAuthenticatedUser === "function"
  ) {
    try {
      const userData = await ghClient.getAuthenticatedUser();
      if (
        isPlainObject(userData) &&
        typeof userData.id === "number" &&
        Number.isInteger(userData.id)
      ) {
        if (ghUserId === null || ghUserId === userData.id) {
          ghUserId = userData.id;
          ghLogin = typeof userData.login === "string" ? userData.login : null;
          ghAuthenticated = true;
        } else {
          reportLimitations.push("github_authenticated_user_mismatch");
        }
      }
    } catch (err) {
      if (err instanceof TracefolioError) {
        if (hasGithubSources) {
          reportLimitations.push("github_auth_unavailable");
        }
      } else {
        logger.warn("github_auth_lookup_failed", "github_auth_unavailable");
        if (hasGithubSources) {
          reportLimitations.push("github_auth_unavailable");
        }
      }
    }
  }

  const derivedEmails = new Set<string>();
  if (ghUserId !== null && ghLogin) {
    derivedEmails.add(`${ghUserId}+${ghLogin}@users.noreply.github.com`.toLowerCase());
  }

  const sourceIndices = new Map<string, SourceAuthorshipIndex>();
  const projectLedgers = new Map<string, AnalysisLedger>();
  const projectErrors = new Map<string, string[]>();
  const configEmailsLower = lowercaseSet(config.author_emails);

  // Pass 1: Index all GitHub sources first so derived owner emails feed into local_git.
  for (const project of registry.projects) {
    if (!project.enabled) continue;
    let ledger: AnalysisLedger;
    try {
      ledger = store.readState(project.project_id);
      projectLedgers.set(project.project_id, ledger);
    } catch (err) {
      const code = err instanceof TracefolioError ? err.code : "state_integrity";
      logger.warn("audit_read_state_failed", code);
      const list = projectErrors.get(project.project_id) ?? [];
      list.push(code);
      projectErrors.set(project.project_id, list);
      continue;
    }

    for (const source of project.sources) {
      if (!isGitHubSource(source)) continue;
      const key = locatorKey(project.project_id, source.source_id);
      const state = Object.hasOwn(ledger.sources, source.source_id)
        ? ledger.sources[source.source_id]
        : undefined;
      const revision = state && state.cursor.head ? state.cursor.head : null;
      if (!revision) {
        const idx = new SourceAuthorshipIndex(source.source_id, source.kind, null);
        idx.limitations.push("source_not_collected");
        sourceIndices.set(key, idx);
        continue;
      }
      try {
        const req = store.sourceRequest(project.project_id, source.source_id);
        const provider = createGitHubAuthorshipProvider(ghClient);
        const [treePaths, treeLimits] = await githubTreePaths(provider, req, revision);
        const idx = await indexGithubPublicPaths(provider, req, revision, treePaths, {
          ownerGithubId: ghUserId,
          ownerGithubLogin: ghLogin,
          ownerEmailsOverride: configEmailsLower,
        });
        idx.kind = source.kind;
        idx.limitations = sortedUnique([...idx.limitations, ...treeLimits]);
        for (const e of idx.derived_owner_emails) {
          derivedEmails.add(e);
        }
        sourceIndices.set(key, idx);
      } catch (err) {
        const code = err instanceof TracefolioError ? err.code : "github_unavailable";
        logger.warn("audit_github_source_failed", code);
        const idx = new SourceAuthorshipIndex(source.source_id, source.kind, revision);
        idx.limitations.push(code);
        sourceIndices.set(key, idx);
      }
    }
  }

  const effectiveEmails = new Set<string>([...configEmailsLower, ...derivedEmails]);

  // Pass 2: Index local_git and local_directory sources using effectiveEmails.
  for (const project of registry.projects) {
    if (!project.enabled || !projectLedgers.has(project.project_id)) continue;
    const ledger = projectLedgers.get(project.project_id)!;
    for (const source of project.sources) {
      if (isGitHubSource(source)) continue;
      const key = locatorKey(project.project_id, source.source_id);
      const state = Object.hasOwn(ledger.sources, source.source_id)
        ? ledger.sources[source.source_id]
        : undefined;
      const revision = state && state.cursor.head ? state.cursor.head : null;

      if (source.kind === "local_directory") {
        const invPaths = state
          ? Object.keys(state.cursor.inventory).sort(compareCodePoints)
          : [];
        const byComp = new Map<string, number>();
        for (const p of invPaths) {
          incrementCount(byComp, componentKey(p));
        }
        const idx = new SourceAuthorshipIndex(source.source_id, "local_directory", revision);
        for (const p of invPaths) {
          idx.path_attributions[p] = "unverified";
          idx.path_audit_labels[p] = "unverifiable_non_git";
        }
        for (const comp of [...byComp.keys()].sort(compareCodePoints)) {
          idx.components.push(
            ComponentAuthorshipSchema.parse({
              component: sanitizeText(comp, config.policy).text,
              verdict: "unverifiable_non_git",
              total_head_files_count: byComp.get(comp)!,
            }),
          );
        }
        idx.limitations.push("non_git_directory");
        sourceIndices.set(key, idx);
        continue;
      }

      if (!revision) {
        const idx = new SourceAuthorshipIndex(source.source_id, "local_git", null);
        idx.limitations.push("source_not_collected");
        sourceIndices.set(key, idx);
        continue;
      }

      try {
        const req = store.sourceRequest(project.project_id, source.source_id);
        const idx = indexLocalGitPaths(req, revision, gitFn, {
          ownerEmailsOverride: effectiveEmails,
        });
        sourceIndices.set(key, idx);
      } catch (err) {
        const code = err instanceof TracefolioError ? err.code : "git_read_failed";
        logger.warn("audit_local_git_failed", code);
        const idx = new SourceAuthorshipIndex(source.source_id, "local_git", revision);
        idx.limitations.push(code);
        sourceIndices.set(key, idx);
      }
    }
  }

  // Pass 3 (Layer 2): Cross-check works and claims against Layer 1 indices.
  const hasAnyIdentity = effectiveEmails.size > 0 || ghUserId !== null;
  const projectAudits: ProjectAuthorshipAudit[] = [];

  for (const project of registry.projects) {
    if (!project.enabled) {
      projectAudits.push(
        ProjectAuthorshipAuditSchema.parse({
          project_id: project.project_id,
          status: "disabled",
          assessment: "disabled",
        }),
      );
      continue;
    }
    const errs = projectErrors.get(project.project_id);
    if (errs && errs.length > 0) {
      projectAudits.push(
        ProjectAuthorshipAuditSchema.parse({
          project_id: project.project_id,
          status: "error",
          assessment: "unavailable",
          errors: errs,
        }),
      );
      continue;
    }

    const ledger = projectLedgers.get(project.project_id)!;
    const sourceAudits: SourceAuthorshipAudit[] = [];
    for (const source of project.sources) {
      const idx = sourceIndices.get(locatorKey(project.project_id, source.source_id));
      if (!idx) continue;

      let assessment: SourceAssessment;
      if (!idx.pinned_revision) {
        assessment =
          source.kind === "local_directory" ? "unverifiable_non_git" : "unavailable";
      } else if (
        idx.limitations.some((lim) => UNAVAILABLE_LIMITATIONS.has(lim)) &&
        idx.components.length === 0 &&
        idx.self_commits === 0 &&
        idx.other_or_unmatched_commits === 0
      ) {
        assessment = "unavailable";
      } else {
        assessment = sourceAssessment(idx, hasAnyIdentity);
      }

      sourceAudits.push(
        SourceAuthorshipAuditSchema.parse({
          source_id: source.source_id,
          kind: source.kind,
          pinned_revision: idx.pinned_revision,
          assessment,
          self_commits: idx.self_commits,
          other_or_unmatched_commits: idx.other_or_unmatched_commits,
          merge_context_commits: idx.merge_context_commits,
          unmatched_local_author_count: idx.unmatched_local_author_count,
          components: idx.components,
          limitations: sortedUnique(idx.limitations),
        }),
      );
    }

    let generation;
    try {
      generation = store.current(project.project_id, ledger);
    } catch (err) {
      const code = err instanceof TracefolioError ? err.code : "state_integrity";
      logger.warn("audit_current_generation_failed", code);
      projectAudits.push(
        ProjectAuthorshipAuditSchema.parse({
          project_id: project.project_id,
          status: "error",
          assessment: "unavailable",
          errors: [code],
        }),
      );
      continue;
    }

    const works = effectiveWorks(generation, ledger);
    const evCache = new Map<string, EvidenceRecord>();

    const getEvidence = (eid: string): EvidenceRecord => {
      let rec = evCache.get(eid);
      if (!rec) {
        rec = store.readEvidence(eid);
        evCache.set(eid, rec);
      }
      return rec;
    };

    const classifyEvidenceRef = async (
      eid: string,
    ): Promise<["commit" | "path", string, string | null, string | null, number | null]> => {
      const rec = getEvidence(eid);
      const idx = sourceIndices.get(locatorKey(project.project_id, rec.source_id));
      const rel = rec.source_relative_path;
      const comp = rel ? componentKey(rel) : null;
      if (!idx) {
        return ["path", "unverified", comp, rel, null];
      }
      if (rec.origin === "git_commit") {
        let meta = idx.commit_meta.get(rec.revision);
        if (
          !meta &&
          (idx.kind === "github" || idx.kind === "github_public") &&
          ghUserId !== null
        ) {
          try {
            const req = store.sourceRequest(project.project_id, rec.source_id);
            const provider = createGitHubAuthorshipProvider(ghClient);
            const [prefix] = await provider.getRepository(req);
            const safeCommitRev = assertSafeGitHubPathRevision(rec.revision);
            const detail = await provider.get(req, `${prefix}/commits/${safeCommitRev}`);
            if (isPlainObject(detail.data) && typeof detail.data.sha === "string" && detail.data.sha) {
              meta = recordGitHubCommit(detail.data, {
                ownerEmails: effectiveEmails,
                ownerGithubId: ghUserId,
                policy: config.policy,
                derivedEmails,
              });
              idx.commit_meta.set(rec.revision, meta);
            }
          } catch (err) {
            if (!(err instanceof TracefolioError)) {
              logger.warn("audit_commit_lookup_failed", "github_unavailable");
            }
            meta = undefined;
          }
        }
        if (meta) {
          return ["commit", meta.audit_label, comp, rel, null];
        }
        return ["commit", "unverified", comp, rel, null];
      }
      return ["path", idx.auditLabelForPath(rel), comp, rel, idx.selfWeightForPath(rel)];
    };

    const workAudits: WorkAuthorshipAudit[] = [];
    for (const work of works) {
      const activeRefs = new Set<string>();
      for (const claim of work.claims) {
        for (const r of claim.evidence_refs) activeRefs.add(r);
        if (claim.metric) {
          for (const r of claim.metric.evidence_refs) activeRefs.add(r);
        }
      }
      for (const skill of work.skills) {
        for (const r of skill.evidence_refs) activeRefs.add(r);
      }
      const allRefs =
        activeRefs.size > 0
          ? [...activeRefs].sort(compareCodePoints)
          : [...workEvidenceRefs(work)].sort(compareCodePoints);

      const workCommitShas = new Map<string, string>();
      const workPathItems: Array<[string, string | null, number | null]> = [];
      const workComponents = new Set<string>();

      for (const eid of allRefs) {
        try {
          const [kindTag, label, comp, rel, weight] = await classifyEvidenceRef(eid);
          const rec = getEvidence(eid);
          if (comp) {
            workComponents.add(sanitizeText(comp, config.policy).text);
          }
          if (kindTag === "commit") {
            workCommitShas.set(`${rec.source_id}\0${rec.revision}`, label);
          } else {
            workPathItems.push([label, rel, weight]);
          }
        } catch (err) {
          if (err instanceof TracefolioError) {
            workPathItems.push(["unverified", null, null]);
          } else {
            logger.warn("audit_evidence_lookup_failed", "evidence_integrity");
            workPathItems.push(["unverified", null, null]);
          }
        }
      }

      const workCommitCounts = new Map<string, number>();
      for (const label of workCommitShas.values()) {
        incrementCount(workCommitCounts, label);
      }
      const workPathCounts = new Map<string, number>();
      for (const [label] of workPathItems) {
        incrementCount(workPathCounts, label);
      }

      const claimAudits: ClaimAuthorshipAudit[] = [];
      for (const claim of work.claims) {
        const cCommits = new Map<string, string>();
        const cPathItems: Array<[string, string | null, number | null]> = [];
        for (const eid of claim.evidence_refs) {
          try {
            const [kindTag, label, , rel, weight] = await classifyEvidenceRef(eid);
            const rec = getEvidence(eid);
            if (kindTag === "commit") {
              cCommits.set(`${rec.source_id}\0${rec.revision}`, label);
            } else {
              cPathItems.push([label, rel, weight]);
            }
          } catch (err) {
            if (!(err instanceof TracefolioError)) {
              logger.warn("audit_claim_evidence_failed", "evidence_integrity");
            }
            cPathItems.push(["unverified", null, null]);
          }
        }
        const cCommitCounts = new Map<string, number>();
        for (const label of cCommits.values()) {
          incrementCount(cCommitCounts, label);
        }
        const cPathCounts = new Map<string, number>();
        for (const [label] of cPathItems) {
          incrementCount(cPathCounts, label);
        }
        const [cVerdict, cShare] = deriveSupportAssessment(cCommitCounts, cPathItems);
        claimAudits.push(
          ClaimAuthorshipAuditSchema.parse({
            claim_id: claim.claim_id,
            statement: sanitizeText(claim.statement, config.policy).text,
            support_verdict: cVerdict,
            self_share: cShare,
            commit_support_counts: sortedCountRecord(cCommitCounts),
            path_support_counts: sortedCountRecord(cPathCounts),
          }),
        );
      }

      const [wVerdict, wShare] = deriveSupportAssessment(workCommitCounts, workPathItems);
      workAudits.push(
        WorkAuthorshipAuditSchema.parse({
          work_id: work.work_id,
          title: sanitizeText(work.title, config.policy).text,
          assessment: wVerdict,
          self_share: wShare,
          referenced_commit_counts: sortedCountRecord(workCommitCounts),
          referenced_path_counts: sortedCountRecord(workPathCounts),
          referenced_components: [...workComponents].sort(compareCodePoints),
          claims: claimAudits,
          semantic_contribution_status_unchanged: work.contribution,
        }),
      );
    }

    const status = sourceAudits.some((s) => Boolean(s.pinned_revision)) ? "audited" : "pending";
    projectAudits.push(
      ProjectAuthorshipAuditSchema.parse({
        project_id: project.project_id,
        status,
        assessment: projectAssessment(sourceAudits),
        sources: sourceAudits,
        works: workAudits,
      }),
    );
  }

  const methods: string[] = [];
  if (ghUserId !== null) {
    methods.push("GitHub commit author.id compared against verified numeric GitHub user ID");
  }
  if (configEmailsLower.size > 0) {
    methods.push("Git author email matched against configured private author_emails_env");
  }
  if (derivedEmails.size > 0) {
    methods.push(
      "Local Git author email matched against emails observed on owner-matched public GitHub commits",
    );
  }

  let derivedOnlyCount = 0;
  for (const e of derivedEmails) {
    if (!configEmailsLower.has(e)) {
      derivedOnlyCount += 1;
    }
  }

  const statusCounts = { audited: 0, disabled: 0, pending: 0, error: 0 };
  for (const p of projectAudits) {
    statusCounts[p.status] += 1;
  }
  logger.info(
    `audit_completed:projects=${registry.projects.length},audited=${statusCounts.audited},disabled=${statusCounts.disabled},pending=${statusCounts.pending},error=${statusCounts.error}`,
  );

  return AuthorshipAuditReportSchema.parse({
    scope:
      "Two-layer authorship audit: Layer 1 per-component/per-path non-merge commit metadata " +
      "at pinned HEAD revisions, and Layer 2 cross-check of work records and claims.",
    identity: AuthorshipIdentitySummarySchema.parse({
      github_authenticated: ghAuthenticated,
      github_user_id_configured: config.github_user_id !== null,
      configured_email_count: configEmailsLower.size,
      derived_email_count: derivedOnlyCount,
      effective_email_count: effectiveEmails.size,
      match_methods: methods,
    }),
    limitations: sortedUnique(reportLimitations),
    configured_project_count: registry.projects.length,
    projects: projectAudits,
  });
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Port of Python `export_audit(store, report, path)`.
 * Enforces strict confinement inside `<state_root>/exports/` with symlink/junction checks
 * and writes atomically under the `export-writer` directory lock.
 */
export function exportAudit(
  store: StateStore,
  report: AuthorshipAuditReport,
  targetPath: string,
): void {
  if (!targetPath || targetPath.includes("\0")) {
    throw new TracefolioError(
      "unsafe_export",
      "Export must be inside the private state's exports directory.",
    );
  }

  const resolvedTarget = validateAbsoluteDir(targetPath, { allowMissing: true });
  rejectLinks(store.root);
  const resolvedStateRoot = resolvePathPermissive(store.root);
  const exportRoot = path.join(resolvedStateRoot, "exports");
  rejectLinks(exportRoot);

  if (!isStrictlyInside(resolvedTarget, exportRoot)) {
    throw new TracefolioError(
      "unsafe_export",
      "Export must be inside the private state's exports directory.",
    );
  }

  for (const project of store.config.registry.projects) {
    for (const source of project.sources) {
      if (isGitHubSource(source)) continue;
      const locator = store.config.locators.get(
        locatorKey(project.project_id, source.source_id),
      );
      if (locator && isRelativeTo(resolvedTarget, resolvePathPermissive(locator))) {
        throw new TracefolioError(
          "unsafe_export",
          "Export must be inside the private state's exports directory.",
        );
      }
    }
  }

  const validatedReport = AuthorshipAuditReportSchema.parse(report);
  store.withLock("export-writer", () => {
    rejectLinks(targetPath);
    rejectLinks(exportRoot);
    const lockedTarget = resolvePathPermissive(targetPath);
    const lockedExportRoot = resolvePathPermissive(exportRoot);
    rejectLinks(lockedTarget);
    if (!isStrictlyInside(lockedTarget, lockedExportRoot)) {
      throw new TracefolioError(
        "unsafe_export",
        "Export must be inside the private state's exports directory.",
      );
    }
    store.atomicJson(lockedTarget, validatedReport);
  });
}
