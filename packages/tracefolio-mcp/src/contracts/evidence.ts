import { z } from "zod";
import { artifactFields, CoverageSchema, IdSchema, utcNow, UtcSchema } from "./common.js";

export const IntOrBigIntSchema = z.union([z.number().int(), z.bigint()]);
export type IntOrBigInt = z.infer<typeof IntOrBigIntSchema>;

export const CellProvenanceSchema = z
  .object({
    cell_index: z.number().int().min(0),
    cell_type: z.enum(["code", "markdown"]),
    source_digest: z.string(),
  })
  .strict();

export type CellProvenance = z.infer<typeof CellProvenanceSchema>;

export const EvidenceRecordSchema = z
  .object({
    ...artifactFields,
    evidence_id: z.string(),
    project_id: IdSchema,
    source_id: IdSchema,
    origin: z.enum(["git_commit", "snapshot", "context", "user_note"]),
    revision: z.string(),
    source_relative_path: z.string().nullable().default(null),
    content_digest: z.string(),
    payload: z.string(),
    attribution: z.enum(["self", "shared", "other", "unverified"]).default("unverified"),
    evidence_type: z.enum(["code", "measurement", "deployment", "user_note"]).default("code"),
    completeness: z.enum(["complete", "partial", "unavailable"]).default("complete"),
    redactions: z.array(z.string()).default([]),
    normalization: z.enum(["notebook-source-v1", "pdf-text-v1"]).nullable().default(null),
    cells: z.array(CellProvenanceSchema).default([]),
    supersedes_evidence_id: z.string().nullable().default(null),
  })
  .strict();

export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

export const SnapshotScopeSchema = z
  .object({
    include_dirs: z.array(z.string()).default([]),
    exclude_dirs: z.array(z.string()).default([]),
  })
  .strict();

export type SnapshotScope = z.infer<typeof SnapshotScopeSchema>;

export function snapshotScopeAllows(scope: SnapshotScope, filePath: string): boolean {
  const parents = filePath.split("/").slice(0, -1);
  const directories = new Set<string>();
  for (let i = 1; i <= parents.length; i++) {
    directories.add(parents.slice(0, i).join("/"));
  }
  const excluded = scope.exclude_dirs.some((d) => directories.has(d));
  if (excluded) return false;
  if (scope.include_dirs.length === 0) return true;
  return scope.include_dirs.some((d) => directories.has(d));
}

export function snapshotScopeDescend(scope: SnapshotScope, directory: string): boolean {
  if (scope.exclude_dirs.includes(directory)) return false;
  return (
    snapshotScopeAllows(scope, `${directory}/file`) ||
    scope.include_dirs.some((d) => d.startsWith(`${directory}/`))
  );
}

export const ActivitySourceSchema = z.enum([
  "git_commit_dates",
  "github_repo_and_head_dates",
  "filesystem_mtime",
]);

export type ActivitySource = z.infer<typeof ActivitySourceSchema>;

export const SourceCursorSchema = z
  .object({
    ...artifactFields,
    seen_pulls: z.array(z.number().int()).default([]),
    snapshot_scope: SnapshotScopeSchema.default(() => SnapshotScopeSchema.parse({})),
    acknowledged_out_of_scope_dirs: z.array(z.string()).nullable().default(null),
    collection_mode: z.enum(["commits", "snapshot"]).nullable().default(null),
    fingerprint: z.string().default(""),
    head: z.string().nullable().default(null),
    target: z.string().nullable().default(null),
    pending: z.array(z.string()).default([]),
    verification_pending: z.array(z.string()).default([]),
    processed: z.array(z.string()).default([]),
    inventory: z.record(z.string(), z.string()).default({}),
    baseline: z.record(z.string(), z.string()).default({}),
    skipped: z.record(z.string(), z.string()).default({}),
    file_stats: z.record(z.string(), z.array(IntOrBigIntSchema)).default({}),
    authorship_head: z.string().nullable().default(null),
    authorship_mode: z.enum(["solo_owner", "other_only", "mixed"]).nullable().default(null),
    path_attributions: z.record(z.string(), z.string()).default({}),
    page: z.number().int().min(1).default(1),
    listed_complete: z.boolean().default(true),
    base_head: z.string().nullable().default(null),
    observed_at: UtcSchema.nullable().default(null),
    first_activity_at: UtcSchema.nullable().default(null),
    last_activity_at: UtcSchema.nullable().default(null),
    activity_source: ActivitySourceSchema.nullable().default(null),
  })
  .strict();

export type SourceCursor = z.infer<typeof SourceCursorSchema>;

export const CollectionResultSchema = z
  .object({
    evidence: z.array(EvidenceRecordSchema).default([]),
    cursor: SourceCursorSchema,
    coverage: CoverageSchema,
    invalidated_paths: z.array(z.string()).default([]),
    changed: z.boolean().default(false),
    fast_path: z.boolean().default(false),
    warnings: z.array(z.string()).default([]),
  })
  .strict();

export type CollectionResult = z.infer<typeof CollectionResultSchema>;

export const CollectionManifestSchema = z
  .object({
    ...artifactFields,
    collection_id: IdSchema,
    project_id: IdSchema,
    collection_revision: z.number().int().min(0),
    evidence_ids: z.array(z.string()).default([]),
    coverage: CoverageSchema,
    generated_at: UtcSchema.default(() => utcNow()),
  })
  .strict();

export type CollectionManifest = z.infer<typeof CollectionManifestSchema>;

export const ContextResultSchema = z
  .object({
    evidence: z.array(EvidenceRecordSchema).default([]),
    coverage: CoverageSchema,
  })
  .strict();

export type ContextResult = z.infer<typeof ContextResultSchema>;
