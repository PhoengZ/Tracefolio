import { z } from "zod";
import { artifactFields, CoverageSchema, IdSchema, utcNow, UtcSchema } from "./common.js";
import { ActivitySourceSchema } from "./evidence.js";
import { ProjectRecordSchema, WorkRecordSchema } from "./knowledge.js";

export const SafeErrorSchema = z
  .object({
    code: z.string(),
  })
  .strict();

export type SafeError = z.infer<typeof SafeErrorSchema>;

export const ActivityWindowSchema = z
  .object({
    first_activity_at: UtcSchema.nullable().default(null),
    last_activity_at: UtcSchema.nullable().default(null),
    sources: z.array(ActivitySourceSchema).default([]),
  })
  .strict();

export type ActivityWindow = z.infer<typeof ActivityWindowSchema>;

export const PortfolioEntrySchema = z
  .object({
    project_id: IdSchema,
    status: z.enum(["ready", "partial", "pending", "error", "disabled"]),
    generation_id: IdSchema.nullable().default(null),
    project: ProjectRecordSchema.nullable().default(null),
    works: z.array(WorkRecordSchema).default([]),
    activity_window: ActivityWindowSchema.nullable().default(null),
    coverage: CoverageSchema.nullable().default(null),
    errors: z.array(SafeErrorSchema).default([]),
  })
  .strict();

export type PortfolioEntry = z.infer<typeof PortfolioEntrySchema>;

export const PortfolioSnapshotSchema = z
  .object({
    ...artifactFields,
    generated_at: UtcSchema.default(() => utcNow()),
    configured_project_count: z.number().int().min(0),
    entries: z.array(PortfolioEntrySchema),
  })
  .strict();

export type PortfolioSnapshot = z.infer<typeof PortfolioSnapshotSchema>;
