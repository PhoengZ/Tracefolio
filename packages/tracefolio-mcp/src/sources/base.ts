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
import { matchGlob, pathAllowed, sanitizeText, type PrivacyPolicy } from "../privacy.js";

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

export interface ContextRequest {
  source_request: SourceRequest;
  revision: string;
  path: string;
  packet_id?: string;
}

export interface SourceProvider {
  checkUpdates(request: SourceRequest, cursor: SourceCursor): Promise<Record<string, unknown>> | Record<string, unknown>;
  scanPaths(request: SourceRequest): Promise<string[]> | string[];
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
