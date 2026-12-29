import { z } from "zod";
import { artifactFields, IdSchema, utcNow, UtcSchema } from "./common.js";
import { SourceKindSchema } from "./routes.js";

export const ComponentVerdictSchema = z.enum([
  "self_only",
  "shared_with_others",
  "other_only",
  "unmatched_local_only",
  "merge_context_only",
  "unverifiable_non_git",
  "unverified",
]);
export type ComponentVerdict = z.infer<typeof ComponentVerdictSchema>;

export const SourceAssessmentSchema = z.enum([
  "self_only",
  "mixed_or_shared",
  "other_only",
  "unmatched_local_only",
  "merge_context_only",
  "unverifiable_non_git",
  "unverified",
  "unavailable",
]);
export type SourceAssessment = z.infer<typeof SourceAssessmentSchema>;

export const SupportVerdictSchema = z.enum([
  "self_supported",
  "shared_supported",
  "minor_touch_only",
  "other_authored_only",
  "unmatched_local_only",
  "merge_context_only",
  "unverifiable_non_git",
  "unverified",
]);
export type SupportVerdict = z.infer<typeof SupportVerdictSchema>;

export const AuthorshipIdentitySummarySchema = z
  .object({
    github_authenticated: z.boolean().default(false),
    github_user_id_configured: z.boolean().default(false),
    configured_email_count: z.number().int().min(0).default(0),
    derived_email_count: z.number().int().min(0).default(0),
    effective_email_count: z.number().int().min(0).default(0),
    match_methods: z.array(z.string()).default([]),
  })
  .strict();

export type AuthorshipIdentitySummary = z.infer<typeof AuthorshipIdentitySummarySchema>;

export const ComponentAuthorshipSchema = z
  .object({
    component: z.string(),
    verdict: ComponentVerdictSchema,
    self_commits: z.number().int().min(0).default(0),
    other_or_unmatched_commits: z.number().int().min(0).default(0),
    merge_context_commits: z.number().int().min(0).default(0),
    human_coauthored_commits: z.number().int().min(0).default(0),
    ai_assisted_commits: z.number().int().min(0).default(0),
    self_touched_files_count: z.number().int().min(0).default(0),
    total_head_files_count: z.number().int().min(0).default(0),
    self_lines_added: z.number().int().nullable().default(null),
    self_lines_deleted: z.number().int().nullable().default(null),
    other_lines_added: z.number().int().nullable().default(null),
    other_lines_deleted: z.number().int().nullable().default(null),
    sample_self_subjects: z.array(z.string()).default([]),
  })
  .strict();

export type ComponentAuthorship = z.infer<typeof ComponentAuthorshipSchema>;

export const SourceAuthorshipAuditSchema = z
  .object({
    source_id: IdSchema,
    kind: SourceKindSchema,
    pinned_revision: z.string().nullable().default(null),
    assessment: SourceAssessmentSchema,
    self_commits: z.number().int().min(0).default(0),
    other_or_unmatched_commits: z.number().int().min(0).default(0),
    merge_context_commits: z.number().int().min(0).default(0),
    unmatched_local_author_count: z.number().int().min(0).default(0),
    components: z.array(ComponentAuthorshipSchema).default([]),
    limitations: z.array(z.string()).default([]),
  })
  .strict();

export type SourceAuthorshipAudit = z.infer<typeof SourceAuthorshipAuditSchema>;

export const ClaimAuthorshipAuditSchema = z
  .object({
    claim_id: IdSchema,
    statement: z.string(),
    support_verdict: SupportVerdictSchema,
    self_share: z.number().min(0).max(1).nullable().default(null),
    commit_support_counts: z.record(z.string(), z.number().int()).default({}),
    path_support_counts: z.record(z.string(), z.number().int()).default({}),
  })
  .strict();

export type ClaimAuthorshipAudit = z.infer<typeof ClaimAuthorshipAuditSchema>;

export const WorkAuthorshipAuditSchema = z
  .object({
    work_id: IdSchema,
    title: z.string(),
    assessment: SupportVerdictSchema,
    self_share: z.number().min(0).max(1).nullable().default(null),
    referenced_commit_counts: z.record(z.string(), z.number().int()).default({}),
    referenced_path_counts: z.record(z.string(), z.number().int()).default({}),
    referenced_components: z.array(z.string()).default([]),
    claims: z.array(ClaimAuthorshipAuditSchema).default([]),
    semantic_contribution_status_unchanged: z
      .enum(["self_authored", "collaborative", "unverified"])
      .default("unverified"),
  })
  .strict();

export type WorkAuthorshipAudit = z.infer<typeof WorkAuthorshipAuditSchema>;

export const ProjectAuthorshipAuditSchema = z
  .object({
    project_id: IdSchema,
    status: z.enum(["audited", "disabled", "pending", "error"]),
    assessment: z.enum([
      "self_only",
      "mixed_or_shared",
      "other_only",
      "unmatched_local_only",
      "merge_context_only",
      "unverifiable_non_git",
      "unverified",
      "disabled",
      "unavailable",
    ]),
    sources: z.array(SourceAuthorshipAuditSchema).default([]),
    works: z.array(WorkAuthorshipAuditSchema).default([]),
    errors: z.array(z.string()).default([]),
  })
  .strict();

export type ProjectAuthorshipAudit = z.infer<typeof ProjectAuthorshipAuditSchema>;

export const AuthorshipAuditReportSchema = z
  .object({
    ...artifactFields,
    generated_at: UtcSchema.default(() => utcNow()),
    scope: z.string(),
    identity: AuthorshipIdentitySummarySchema,
    limitations: z.array(z.string()).default([]),
    configured_project_count: z.number().int().min(0),
    projects: z.array(ProjectAuthorshipAuditSchema).default([]),
  })
  .strict();

export type AuthorshipAuditReport = z.infer<typeof AuthorshipAuditReportSchema>;
