import { z } from "zod";
import { IdSchema } from "./common.js";

export const ReviewFeedbackItemSchema = z
  .object({
    schema_version: z.literal("1.0.0").default("1.0.0"),
    project_id: IdSchema,
    work_id: IdSchema,
    record_revision: z.number().int().min(1).nullable().default(null),
    verdict: z.enum(["correct", "not_my_work", "misunderstood", "needs_edit", "unreviewed"]),
    is_correct: z.boolean().nullable().default(null),
    ownership_confirmed: z.boolean().nullable().default(null),
    reason: z.string().default(""),
    title: z.string().nullable().default(null),
    original_contribution: z.string().nullable().default(null),
    original_review_status: z.string().nullable().default(null),
    reviewed_at: z.string().nullable().default(null),
    audit_assessment: z.string().nullable().default(null),
    risk_bucket: z.string().nullable().default(null),
  })
  .strict();

export type ReviewFeedbackItem = z.infer<typeof ReviewFeedbackItemSchema>;

export const SkippedReviewItemSchema = z
  .object({
    project_id: IdSchema,
    work_id: IdSchema,
    reason: z.enum([
      "project_unknown",
      "project_disabled",
      "no_generation",
      "route_changed",
      "work_not_found",
      "work_invalidated",
      "revision_mismatch",
      "verdict_not_correct",
    ]),
    verdict: z.string(),
  })
  .strict();

export type SkippedReviewItem = z.infer<typeof SkippedReviewItemSchema>;

export const ReviewApplyProjectResultSchema = z
  .object({
    project_id: IdSchema,
    status: z.enum(["published", "noop", "skipped"]),
    generation_id: IdSchema.nullable().default(null),
    updated_work_ids: z.array(IdSchema).default([]),
    unchanged_work_ids: z.array(IdSchema).default([]),
    project_review_status: z.enum(["unreviewed", "user_reviewed"]).nullable().default(null),
  })
  .strict();

export type ReviewApplyProjectResult = z.infer<typeof ReviewApplyProjectResultSchema>;

export const ReviewApplySummarySchema = z
  .object({
    schema_version: z.literal("1.0.0").default("1.0.0"),
    processed_item_count: z.number().int().min(0),
    updated_work_count: z.number().int().min(0),
    unchanged_work_count: z.number().int().min(0),
    skipped_count: z.number().int().min(0),
    projects: z.array(ReviewApplyProjectResultSchema).default([]),
    skipped: z.array(SkippedReviewItemSchema).default([]),
  })
  .strict();

export type ReviewApplySummary = z.infer<typeof ReviewApplySummarySchema>;
