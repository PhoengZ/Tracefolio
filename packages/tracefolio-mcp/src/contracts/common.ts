import { z } from "zod";

export const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ENV_REF_PATTERN = /^TRACEFOLIO_[A-Z0-9_]+$/;
export const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export const IdSchema = z.string().max(100).regex(ID_PATTERN, "Invalid identifier");
export const EnvRefSchema = z.string().regex(ENV_REF_PATTERN, "Invalid env reference");
export const StateSchema = z.enum(["complete", "partial", "unavailable"]);

export type Id = z.infer<typeof IdSchema>;
export type EnvRef = z.infer<typeof EnvRefSchema>;
export type State = z.infer<typeof StateSchema>;

function isValidDateTimeParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second
  );
}

function formatUtcSeconds(date: Date): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}Z`;
}

export function utcNow(): string {
  const iso = new Date().toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  const subMs = Number(process.hrtime.bigint() % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .slice(3);
  return `${iso.slice(0, -1)}${subMs}Z`;
}

const ISO_FLEX_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function toUtc(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  try {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      return formatUtcSeconds(value);
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return null;
      const dt = new Date(Math.floor(value) * 1000);
      if (Number.isNaN(dt.getTime())) return null;
      return formatUtcSeconds(dt);
    }
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return null;
      const match = ISO_FLEX_RE.exec(text);
      if (!match) return null;
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const hour = match[4] !== undefined ? Number(match[4]) : 0;
      const minute = match[5] !== undefined ? Number(match[5]) : 0;
      const second = match[6] !== undefined ? Number(match[6]) : 0;
      if (!isValidDateTimeParts(year, month, day, hour, minute, second)) {
        return null;
      }
      let tz = match[8] ?? "Z";
      if (tz !== "Z" && !tz.includes(":")) {
        tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      }
      const normalized = `${match[1]}-${match[2]}-${match[3]}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}${tz}`;
      const dt = new Date(normalized);
      if (Number.isNaN(dt.getTime())) return null;
      return formatUtcSeconds(dt);
    }
    return null;
  } catch {
    return null;
  }
}

export function validUtc(value: string): boolean {
  if (!UTC_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  return isValidDateTimeParts(year, month, day, hour, minute, second);
}

export const UtcSchema = z
  .string()
  .regex(UTC_PATTERN, "UTC Z timestamp required")
  .refine(validUtc, "Invalid UTC timestamp");

export type Utc = z.infer<typeof UtcSchema>;

export const artifactFields = {
  schema_version: z.literal("1.0.0").default("1.0.0"),
  language: z.literal("en").default("en"),
};

export const SourceCoverageSchema = z
  .object({
    source_id: IdSchema,
    revision: z.string().nullable().default(null),
    collection_state: StateSchema.default("partial"),
    analysis_state: StateSchema.default("partial"),
    limitations: z.array(z.string()).default([]),
  })
  .strict();

export type SourceCoverage = z.infer<typeof SourceCoverageSchema>;

export const CoverageSchema = z
  .object({
    state: StateSchema.default("partial"),
    pending_evidence_count: z.number().int().min(0).default(0),
    sources: z.array(SourceCoverageSchema).default([]),
  })
  .strict();

export type Coverage = z.infer<typeof CoverageSchema>;
