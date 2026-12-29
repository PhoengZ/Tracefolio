import { z } from "zod";
import { artifactFields, CoverageSchema, IdSchema, utcNow, UtcSchema } from "./common.js";

export const MetricSchema = z
  .object({
    value: z.string().regex(/^-?\d+(?:\.\d+)?$/),
    unit: z.string().min(1),
    scope: z.string().min(1),
    period_start: UtcSchema.nullable().default(null),
    period_end: UtcSchema.nullable().default(null),
    evidence_refs: z.array(z.string()).min(1),
  })
  .strict();

export type Metric = z.infer<typeof MetricSchema>;

export const ClaimSchema = z
  .object({
    claim_id: IdSchema,
    statement: z.string().min(1),
    status: z.enum(["observed", "inferred", "user_asserted", "needs_review"]),
    evidence_refs: z.array(z.string()).min(1),
    metric: MetricSchema.nullable().default(null),
  })
  .strict();

export type Claim = z.infer<typeof ClaimSchema>;

export const SkillSchema = z
  .object({
    name: z.string().min(1),
    evidence_refs: z.array(z.string()).min(1),
  })
  .strict();

export type Skill = z.infer<typeof SkillSchema>;

export const ProvenanceSchema = z
  .object({
    source_ids: z.array(IdSchema).default([]),
    evidence_refs: z.array(z.string()).default([]),
    collection_ids: z.array(z.string()).default([]),
    packet_ids: z.array(z.string()).default([]),
  })
  .strict();

export type Provenance = z.infer<typeof ProvenanceSchema>;

const workContentFields = {
  work_id: IdSchema,
  title: z.string().min(1),
  problem: z.string().nullable().default(null),
  actions: z.array(z.string()).default([]),
  skills: z.array(SkillSchema).default([]),
  claims: z.array(ClaimSchema).default([]),
  contribution: z.enum(["self_authored", "collaborative", "unverified"]).default("unverified"),
  implementation_status: z
    .enum(["unknown", "prototype", "implemented", "deployed"])
    .default("unknown"),
  analysis_status: z.enum(["ready", "partial", "pending"]).default("partial"),
  review_status: z.enum(["unreviewed", "user_reviewed"]).default("unreviewed"),
  unknowns: z.array(z.string()).default([]),
  provenance: ProvenanceSchema.default(() => ProvenanceSchema.parse({})),
};

function checkUniqueClaims(
  self: { claims: Array<{ claim_id: string }> },
  ctx: z.RefinementCtx,
): void {
  const ids = self.claims.map((c) => c.claim_id);
  if (ids.length !== new Set(ids).size) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Duplicate claim",
    });
  }
}

export const WorkContentSchema = z
  .object(workContentFields)
  .strict()
  .superRefine(checkUniqueClaims);

export type WorkContent = z.infer<typeof WorkContentSchema>;

export const WorkRecordSchema = z
  .object({
    ...artifactFields,
    ...workContentFields,
    project_id: IdSchema,
    record_revision: z.number().int().min(1),
    generated_at: UtcSchema.default(() => utcNow()),
  })
  .strict()
  .superRefine(checkUniqueClaims);

export type WorkRecord = z.infer<typeof WorkRecordSchema>;

export const ProjectRecordSchema = z
  .object({
    ...artifactFields,
    project_id: IdSchema,
    record_revision: z.number().int().min(1),
    title: z.string(),
    summary: z.string(),
    review_status: z.enum(["unreviewed", "user_reviewed"]).default("unreviewed"),
    source_ids: z.array(IdSchema).default([]),
    work_ids: z.array(IdSchema).default([]),
    evidence_ids: z.array(z.string()).default([]),
    coverage: CoverageSchema,
    unknowns: z.array(z.string()).default([]),
    generated_at: UtcSchema.default(() => utcNow()),
  })
  .strict();

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;
