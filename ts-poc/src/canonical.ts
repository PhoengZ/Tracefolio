import { createHash } from "node:crypto";

export class TracefolioError extends Error {
  readonly code: string;
  readonly safeMessage: string;
  readonly exitCode: number;

  constructor(
    code: string,
    safeMessage = "Operation could not be completed.",
    exitCode = 2
  ) {
    super(`${code}: ${safeMessage}`);
    this.code = code;
    this.safeMessage = safeMessage;
    this.exitCode = exitCode;
  }
}

/**
 * Compare two strings by Unicode code point (matching Python's `str` ordering),
 * rather than JavaScript's UTF-16 code unit ordering.
 */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) {
      return cpA < cpB ? -1 : 1;
    }
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Serialize a string matching Python's `json.dumps(s, ensure_ascii=True)`.
 * Non-ASCII characters (>= 0x80) are escaped as `\uXXXX` (or UTF-16 surrogate pairs).
 */
function pythonAsciiEscapeString(s: string): string {
  const base = JSON.stringify(s);
  let out = "";
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    if (code >= 0x80) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      out += base[i];
    }
  }
  return out;
}

/**
 * Exact replica of Python's `json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))`
 * with lossless BigInt support for 64-bit integer timestamps (e.g. `st_mtime_ns`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TracefolioError("state_integrity", "Non-finite number cannot be serialized.");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort(compareCodePoints);
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return "{" + parts.join(",") + "}";
  }
  throw new TracefolioError("state_integrity", `Unsupported JSON value type: ${typeof value}`);
}

/**
 * Exact replica of Python's default `json.dumps(value)` (separators=(", ", ": "), ensure_ascii=True).
 * Required for byte-identical `policy.epoch` hashing (`workspace.py:183`).
 */
export function pythonDefaultJsonDumps(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return pythonAsciiEscapeString(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => pythonDefaultJsonDumps(item)).join(", ") + "]";
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    const parts = keys.map(
      (k) => `${pythonAsciiEscapeString(k)}: ${pythonDefaultJsonDumps(obj[k])}`
    );
    return "{" + parts.join(", ") + "}";
  }
  throw new TracefolioError("state_integrity", `Unsupported JSON value type: ${typeof value}`);
}

/**
 * SHA-256 hex digest of Python-canonical JSON bytes.
 */
export function digest(value: unknown): string {
  const bytes = Buffer.from(canonicalJson(value), "utf8");
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Lossless JSON parser using Node 21+ `JSON.parse` `context.source` reviver.
 * Preserves 64-bit integer literals outside JS safe integer range (such as `st_mtime_ns`)
 * as exact `BigInt` values instead of silently rounding them into IEEE-754 floats.
 */
const INT_LITERAL_RE = /^-?\d+$/;

export function parseJsonLossless<T = unknown>(text: string): T {
  // TypeScript's bundled lib definitions may not yet include the 3rd `context` parameter
  // of JSON.parse reviver (available natively in Node 21+/24).
  const reviver = (
    _key: string,
    value: unknown,
    context?: { source?: string }
  ): unknown => {
    if (
      typeof value === "number" &&
      context?.source &&
      INT_LITERAL_RE.test(context.source) &&
      !Number.isSafeInteger(value)
    ) {
      return BigInt(context.source);
    }
    return value;
  };
  return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown) as T;
}

export const LEGACY_EVIDENCE_OMITTABLE_DEFAULTS: Record<string, unknown> = {
  supersedes_evidence_id: null,
  evidence_type: "code",
};

export interface EvidenceRecord {
  schema_version: "1.0.0";
  language: "en";
  evidence_id: string;
  project_id: string;
  source_id: string;
  origin: "git_commit" | "snapshot" | "context" | "user_note";
  revision: string;
  source_relative_path: string | null;
  content_digest: string;
  payload: string;
  attribution: "self" | "shared" | "other" | "unverified";
  evidence_type: "code" | "measurement" | "deployment" | "user_note";
  completeness: "complete" | "partial" | "unavailable";
  redactions: string[];
  normalization: "notebook-source-v1" | "pdf-text-v1" | null;
  cells: Array<{ cell_index: number; cell_type: "code" | "markdown"; source_digest: string }>;
  supersedes_evidence_id?: string | null;
}

export function normalizeEvidenceRecord(raw: Record<string, unknown>): EvidenceRecord {
  return {
    schema_version: (raw.schema_version as "1.0.0") ?? "1.0.0",
    language: (raw.language as "en") ?? "en",
    evidence_id: String(raw.evidence_id ?? ""),
    project_id: String(raw.project_id ?? ""),
    source_id: String(raw.source_id ?? ""),
    origin: raw.origin as EvidenceRecord["origin"],
    revision: String(raw.revision ?? ""),
    source_relative_path:
      raw.source_relative_path === undefined ? null : (raw.source_relative_path as string | null),
    content_digest: String(raw.content_digest ?? ""),
    payload: String(raw.payload ?? ""),
    attribution: (raw.attribution as EvidenceRecord["attribution"]) ?? "unverified",
    evidence_type: (raw.evidence_type as EvidenceRecord["evidence_type"]) ?? "code",
    completeness: (raw.completeness as EvidenceRecord["completeness"]) ?? "complete",
    redactions: Array.isArray(raw.redactions) ? (raw.redactions as string[]) : [],
    normalization:
      raw.normalization === undefined
        ? null
        : (raw.normalization as EvidenceRecord["normalization"]),
    cells: Array.isArray(raw.cells) ? (raw.cells as EvidenceRecord["cells"]) : [],
    supersedes_evidence_id:
      raw.supersedes_evidence_id === undefined
        ? null
        : (raw.supersedes_evidence_id as string | null),
  };
}

export function evidenceStorageDict(record: EvidenceRecord): Record<string, unknown> {
  const data: Record<string, unknown> = { ...record };
  if (data.supersedes_evidence_id === null || data.supersedes_evidence_id === undefined) {
    delete data.supersedes_evidence_id;
  }
  return data;
}

export function evidenceDigestBody(record: EvidenceRecord): Record<string, unknown> {
  const stored = evidenceStorageDict(record);
  delete stored.evidence_id;
  delete stored.content_digest;
  return stored;
}
