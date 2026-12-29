import { createHash } from "node:crypto";
import type { EvidenceRecord } from "./contracts/evidence.js";
import { TracefolioError } from "./errors.js";

export function compareCodePoints(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const cpa = a.codePointAt(ia)!;
    const cpb = b.codePointAt(ib)!;
    if (cpa !== cpb) {
      return cpa < cpb ? -1 : 1;
    }
    ia += cpa > 0xffff ? 2 : 1;
    ib += cpb > 0xffff ? 2 : 1;
  }
  return ia < a.length ? 1 : ib < b.length ? -1 : 0;
}

function escapeJsonString(str: string, ensureAscii: boolean): string {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code < 0x20 || (ensureAscii && code >= 0x80)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += str[i];
    }
  }
  out += '"';
  return out;
}

function serializeNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError(`Cannot serialize non-finite number: ${value}`);
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  return JSON.stringify(value);
}

/**
 * Matches Python: json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
 * with lossless BigInt serialization and Unicode code-point key sorting.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const t = typeof value;
  if (t === "boolean") {
    return value ? "true" : "false";
  }
  if (t === "bigint") {
    return (value as bigint).toString();
  }
  if (t === "number") {
    return serializeNumber(value as number);
  }
  if (t === "string") {
    return escapeJsonString(value as string, false);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort(compareCodePoints);
    const parts = keys.map((k) => `${escapeJsonString(k, false)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported type for canonicalJson: ${t}`);
}

/**
 * Matches Python: json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)
 */
export function canonicalJsonPretty(value: unknown, indent = 2, depth = 0): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const t = typeof value;
  if (t === "boolean") {
    return value ? "true" : "false";
  }
  if (t === "bigint") {
    return (value as bigint).toString();
  }
  if (t === "number") {
    return serializeNumber(value as number);
  }
  if (t === "string") {
    return escapeJsonString(value as string, false);
  }
  const pad = " ".repeat(indent * (depth + 1));
  const closePad = " ".repeat(indent * depth);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map(
      (item) => `${pad}${canonicalJsonPretty(item === undefined ? null : item, indent, depth + 1)}`,
    );
    return `[\n${items.join(",\n")}\n${closePad}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort(compareCodePoints);
    if (keys.length === 0) return "{}";
    const items = keys.map(
      (k) =>
        `${pad}${escapeJsonString(k, false)}: ${canonicalJsonPretty(obj[k], indent, depth + 1)}`,
    );
    return `{\n${items.join(",\n")}\n${closePad}}`;
  }
  throw new TypeError(`Unsupported type for canonicalJsonPretty: ${t}`);
}

/**
 * Matches Python default: json.dumps(value)
 * (ensure_ascii=True, separators=(", ", ": "), preserves key insertion order).
 */
export function pythonDefaultJsonDumps(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const t = typeof value;
  if (t === "boolean") {
    return value ? "true" : "false";
  }
  if (t === "bigint") {
    return (value as bigint).toString();
  }
  if (t === "number") {
    return serializeNumber(value as number);
  }
  if (t === "string") {
    return escapeJsonString(value as string, true);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => pythonDefaultJsonDumps(item === undefined ? null : item)).join(", ")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    const parts = keys.map((k) => `${escapeJsonString(k, true)}: ${pythonDefaultJsonDumps(obj[k])}`);
    return `{${parts.join(", ")}}`;
  }
  throw new TypeError(`Unsupported type for pythonDefaultJsonDumps: ${t}`);
}

export function digest(value: unknown): string {
  return createHash("sha256").update(Buffer.from(canonicalJson(value), "utf8")).digest("hex");
}

const INTEGER_SOURCE_RE = /^-?\d+$/;
let losslessReviverVerified = false;

function assertLosslessReviverSupport(): void {
  if (losslessReviverVerified) return;
  let supported = false;
  const probe = (
    _key: string,
    value: unknown,
    context?: { source?: string },
  ): unknown => {
    if (context !== undefined && context.source === "9007199254740993") {
      supported = true;
    }
    return value;
  };
  JSON.parse("9007199254740993", probe as Parameters<typeof JSON.parse>[1]);
  if (!supported) {
    throw new TracefolioError(
      "runtime_unsupported",
      "Node.js >= 22 with JSON.parse reviver context.source support is required.",
      4,
    );
  }
  losslessReviverVerified = true;
}

/**
 * Lossless JSON parser using Node 22+ JSON.parse context.source reviver.
 * Preserves integers outside IEEE-754 safe range (e.g. 19-digit st_mtime_ns) as exact BigInt.
 */
export function parseJsonLossless(text: string): unknown {
  assertLosslessReviverSupport();
  const reviver = (
    _key: string,
    value: unknown,
    context?: { source?: string },
  ): unknown => {
    if (
      typeof value === "number" &&
      context !== undefined &&
      typeof context.source === "string" &&
      INTEGER_SOURCE_RE.test(context.source) &&
      !Number.isSafeInteger(value)
    ) {
      return BigInt(context.source);
    }
    return value;
  };
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

export const LEGACY_EVIDENCE_OMITTABLE_DEFAULTS = {
  supersedes_evidence_id: null,
  evidence_type: "code",
} as const;

export function evidenceStorageDict(record: EvidenceRecord): Record<string, unknown> {
  const data: Record<string, unknown> = { ...record };
  if (data.supersedes_evidence_id === null || data.supersedes_evidence_id === undefined) {
    delete data.supersedes_evidence_id;
  }
  return data;
}

export function evidenceDigestBody(record: EvidenceRecord): Record<string, unknown> {
  const data = evidenceStorageDict(record);
  delete data.evidence_id;
  delete data.content_digest;
  return data;
}
