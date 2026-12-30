import path from "node:path";
import { compareCodePoints, digest, evidenceDigestBody } from "../canonical.js";
import { CoverageSchema, type Coverage } from "../contracts/common.js";
import {
  EvidenceRecordSchema,
  snapshotScopeAllows,
  type CellProvenance,
  type CollectionResult,
  type ContextResult,
  type EvidenceRecord,
  type SnapshotScope,
  type SourceCursor,
} from "../contracts/evidence.js";
import type { Limits, SourceRoute } from "../contracts/routes.js";
import {
  mandatoryAllowed,
  matchGlob,
  pathAllowed,
  sanitizeText,
  type PrivacyPolicy,
} from "../privacy.js";

const CODE_SUFFIXES = new Set([
  ".py",
  ".pyi",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".rs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cc",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".scala",
  ".r",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".proto",
  ".graphql",
  ".gql",
  ".ipynb",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".lock",
  ".css",
  ".scss",
  ".less",
  ".vue",
  ".svelte",
  ".tf",
  ".hcl",
]);

const MEASUREMENT_PATH_RE =
  /(?:^|[/_.-])(?:experiment|experiments|benchmark|benchmarks|eval|evals|evaluation|report|reports|execution-report|metric|metrics|ablation|result|results|score|scores|load[-_]?test|perf|performance|summary)(?:$|[/_.-])/i;

const MEASUREMENT_SIGNAL_RE =
  /(?:\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|req\/s|rps|qps|tokens\/s|tps)\b|\b(?:p50|p90|p95|p99|f1|precision|recall|accuracy|faithfulness|pass[_\s-]?rate|latency|throughput|rmse|mae|auc|roc|map|ndcg|mrr)\b[^.\n]{0,40}\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*\/\s*\d+\b)/i;

export interface SourceRequest {
  project_id: string;
  source: SourceRoute;
  locator: string;
  limits: Limits;
  policy: PrivacyPolicy;
  owner_emails: ReadonlySet<string>;
  owner_github_id: number | null;
  owner_github_login: string | null;
  snapshot_scope: SnapshotScope;
}

export function isFullSnapshot(request: SourceRequest): boolean {
  return request.source.collection_mode === "snapshot";
}

export function snapshotPathAllowed(request: SourceRequest, filePath: string): boolean {
  return (
    (!isFullSnapshot(request) || snapshotScopeAllows(request.snapshot_scope, filePath)) &&
    pathAllowed(filePath, request.source.include_paths, request.source.exclude_paths) &&
    sanitizeText(filePath, request.policy).text === filePath
  );
}

/**
 * Layer-0 privacy/security gate only: enforces mandatory exclusions and path
 * sanitization while bypassing source.include_paths/exclude_paths and
 * snapshot_scope allow/exclude directory filters.
 */
export function unscopedPrivacyAllowed(request: SourceRequest, filePath: string): boolean {
  return mandatoryAllowed(filePath) && sanitizeText(filePath, request.policy).text === filePath;
}

export function hasAllowlistScope(request: SourceRequest): boolean {
  const sourceRestricted = !request.source.include_paths.some((p) => p === "**" || p === "*");
  const snapshotRestricted =
    isFullSnapshot(request) && request.snapshot_scope.include_dirs.length > 0;
  return sourceRestricted || snapshotRestricted;
}

export function explicitlyExcluded(request: SourceRequest, filePath: string): boolean {
  if (request.source.exclude_paths.some((p) => matchGlob(filePath, p))) {
    return true;
  }
  if (isFullSnapshot(request) && request.snapshot_scope.exclude_dirs.length > 0) {
    const parents = filePath.split("/").slice(0, -1);
    for (let i = 1; i <= parents.length; i++) {
      const dir = parents.slice(0, i).join("/");
      if (request.snapshot_scope.exclude_dirs.includes(dir)) {
        return true;
      }
    }
  }
  return false;
}

function addParentPrefixes(target: Set<string>, dirPath: string): void {
  const parts = dirPath.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    target.add(parts.slice(0, i).join("/"));
  }
}

function collectAllowlistAncestors(
  request: SourceRequest,
  inScopePaths: readonly string[],
): Set<string> {
  const ancestors = new Set<string>();
  for (const p of inScopePaths) {
    const parents = p.split("/").slice(0, -1);
    for (let i = 1; i <= parents.length; i++) {
      ancestors.add(parents.slice(0, i).join("/"));
    }
  }
  if (isFullSnapshot(request)) {
    for (const dir of request.snapshot_scope.include_dirs) {
      addParentPrefixes(ancestors, dir);
    }
  }
  for (const pattern of request.source.include_paths) {
    const clean = pattern.replace(/\/+$/, "");
    const segments = clean.split("/").filter(Boolean);
    const literalPrefix: string[] = [];
    let sawWildcard = false;
    for (const seg of segments) {
      if (/[*?[\]]/.test(seg)) {
        sawWildcard = true;
        break;
      }
      literalPrefix.push(seg);
    }
    // If there was no wildcard, the final segment may be a file (e.g. "src/app.py" or "README.md");
    // keep only its parent directories unless there is a single segment without extension.
    const dirSegments = sawWildcard
      ? literalPrefix
      : literalPrefix.length > 1
        ? literalPrefix.slice(0, -1)
        : [];
    if (dirSegments.length > 0) {
      addParentPrefixes(ancestors, dirSegments.join("/"));
    }
  }
  return ancestors;
}

export interface OutOfScopeAnalysis {
  readonly boundaryDirs: string[];
  readonly outOfScopeCount: number;
  readonly inScopeCount: number;
}

export function computeOutOfScopeBoundaryDirs(
  allPrivacyPaths: Iterable<string>,
  request: SourceRequest,
): OutOfScopeAnalysis {
  const inScope: string[] = [];
  const outOfScope: string[] = [];
  for (const p of allPrivacyPaths) {
    if (snapshotPathAllowed(request, p)) {
      inScope.push(p);
    } else if (!explicitlyExcluded(request, p)) {
      outOfScope.push(p);
    }
  }
  if (outOfScope.length === 0) {
    return { boundaryDirs: [], outOfScopeCount: 0, inScopeCount: inScope.length };
  }
  const allowlistAncestors = collectAllowlistAncestors(request, inScope);
  const boundaries = new Set<string>();
  for (const p of outOfScope) {
    const parents = p.split("/").slice(0, -1);
    if (parents.length === 0) {
      boundaries.add("(root)");
      continue;
    }
    let chosen: string | null = null;
    for (let i = 1; i <= parents.length; i++) {
      const prefix = parents.slice(0, i).join("/");
      if (!allowlistAncestors.has(prefix)) {
        chosen = prefix;
        break;
      }
    }
    boundaries.add(chosen ?? parents.join("/"));
  }
  return {
    boundaryDirs: [...boundaries].sort(compareCodePoints),
    outOfScopeCount: outOfScope.length,
    inScopeCount: inScope.length,
  };
}

export interface ScopeDriftSummary {
  readonly scope_drift: boolean;
  readonly out_of_scope_dirs: string[];
  readonly out_of_scope_path_count: number;
  readonly all_out_of_scope_dirs: string[];
}

export function evaluateScopeDrift(
  allPrivacyPaths: Iterable<string>,
  request: SourceRequest,
  acknowledgedDirs: readonly string[] | null,
  hadPreviousInventory: boolean,
): ScopeDriftSummary {
  if (!hasAllowlistScope(request)) {
    return {
      scope_drift: false,
      out_of_scope_dirs: [],
      out_of_scope_path_count: 0,
      all_out_of_scope_dirs: [],
    };
  }
  const analysis = computeOutOfScopeBoundaryDirs(allPrivacyPaths, request);
  if (analysis.boundaryDirs.length === 0) {
    return {
      scope_drift: false,
      out_of_scope_dirs: [],
      out_of_scope_path_count: 0,
      all_out_of_scope_dirs: [],
    };
  }
  const allowlistCollapsed =
    hadPreviousInventory && analysis.inScopeCount === 0 && analysis.outOfScopeCount > 0;
  let newDirs: string[];
  if (acknowledgedDirs === null) {
    newDirs = analysis.boundaryDirs;
  } else {
    const ack = new Set(acknowledgedDirs);
    newDirs = analysis.boundaryDirs.filter((d) => !ack.has(d));
  }
  const scopeDrift = newDirs.length > 0 || allowlistCollapsed;
  const reportedDirs = newDirs.length > 0 ? newDirs : allowlistCollapsed ? analysis.boundaryDirs : [];
  return {
    scope_drift: scopeDrift,
    out_of_scope_dirs: reportedDirs,
    out_of_scope_path_count: scopeDrift ? analysis.outOfScopeCount : 0,
    all_out_of_scope_dirs: analysis.boundaryDirs,
  };
}

export interface ScanPathsOptions {
  readonly includeOutOfScope?: boolean;
}

export interface ContextRequest {
  source_request: SourceRequest;
  revision: string;
  path: string;
  packet_id?: string;
}

export interface SourceProvider {
  checkUpdates(request: SourceRequest, cursor: SourceCursor): Promise<Record<string, unknown>> | Record<string, unknown>;
  scanPaths(request: SourceRequest, options?: ScanPathsOptions): Promise<string[]> | string[];
  collectSource(
    request: SourceRequest,
    previous: SourceCursor | null,
  ): Promise<CollectionResult> | CollectionResult;
  readContext(request: ContextRequest): Promise<ContextResult> | ContextResult;
}

export const PERMANENT_CONTENT_ERRORS: ReadonlySet<string> = new Set([
  "content_budget_or_binary",
  "binary_not_supported",
  "non_utf8_content",
  "invalid_utf8",
  "pdf_no_extractable_text",
  "pdf_encrypted",
  "invalid_pdf",
  "invalid_notebook",
  "normalized_text_budget",
  "content_budget",
  "github_content_unavailable",
  "symlink_not_followed",
  "rename_source_out_of_scope",
]);

export function isPermanentContentError(code: string): boolean {
  return PERMANENT_CONTENT_ERRORS.has(code);
}

export function classifyEvidenceType(
  request: SourceRequest,
  filePath: string | null,
  payload: string,
): "code" | "measurement" {
  if (!filePath) return "code";
  if (request.source.measurement_paths.some((pattern) => matchGlob(filePath, pattern))) {
    return "measurement";
  }
  const suffix = path.posix.extname(filePath).toLowerCase();
  if (CODE_SUFFIXES.has(suffix)) {
    return "code";
  }
  if (!MEASUREMENT_SIGNAL_RE.test(payload)) {
    return "code";
  }
  if (suffix === ".pdf" || MEASUREMENT_PATH_RE.test(filePath)) {
    return "measurement";
  }
  return "code";
}

export function makeCoverage(
  request: SourceRequest,
  revision: string | null,
  complete: boolean,
  limitations: Iterable<string> = [],
): Coverage {
  const state = complete ? "complete" : "partial";
  return CoverageSchema.parse({
    state,
    sources: [
      {
        source_id: request.source.source_id,
        revision,
        collection_state: state,
        limitations: [...new Set(limitations)].sort(compareCodePoints),
      },
    ],
  });
}

export interface MakeEvidenceOptions {
  origin?: EvidenceRecord["origin"];
  attribution?: EvidenceRecord["attribution"];
  completeness?: EvidenceRecord["completeness"];
  normalization?: EvidenceRecord["normalization"];
  cells?: CellProvenance[];
  evidence_type?: EvidenceRecord["evidence_type"] | null;
}

export function makeEvidence(
  request: SourceRequest,
  revision: string,
  filePath: string | null,
  payload: string,
  options: MakeEvidenceOptions = {},
): EvidenceRecord {
  const clean = sanitizeText(payload, request.policy);
  const safePath = filePath ? sanitizeText(filePath, request.policy).text : null;
  const resolvedType =
    options.evidence_type !== undefined && options.evidence_type !== null
      ? options.evidence_type
      : classifyEvidenceType(request, filePath, clean.text);

  const pending = EvidenceRecordSchema.parse({
    evidence_id: "pending",
    content_digest: "pending",
    project_id: request.project_id,
    source_id: request.source.source_id,
    origin: options.origin ?? "snapshot",
    revision,
    source_relative_path: safePath,
    payload: clean.text,
    attribution: options.attribution ?? "unverified",
    evidence_type: resolvedType,
    completeness: options.completeness ?? "complete",
    redactions: clean.redactions,
    normalization: options.normalization ?? null,
    cells: options.cells ?? [],
  });
  const hashed = digest(evidenceDigestBody(pending));
  return EvidenceRecordSchema.parse({
    ...pending,
    evidence_id: `ev-${hashed}`,
    content_digest: hashed,
  });
}
