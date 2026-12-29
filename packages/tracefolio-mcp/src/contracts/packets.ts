import { z } from "zod";
import { artifactFields, CoverageSchema, IdSchema } from "./common.js";
import { EvidenceRecordSchema } from "./evidence.js";
import { WorkContentSchema, WorkRecordSchema } from "./knowledge.js";

export const PacketWorkRouteSchema = z
  .object({
    work_id: IdSchema,
    source_id: IdSchema,
    context: z.string(),
    include_paths: z.array(z.string()),
  })
  .strict();

export type PacketWorkRoute = z.infer<typeof PacketWorkRouteSchema>;

export const SemanticFileEntrySchema = z
  .object({
    source_id: IdSchema,
    path: z.string(),
    kind: z.string(),
    work_ids: z.array(IdSchema).default([]),
    status: z.enum(["active", "deleted"]).default("active"),
    attribution: z.enum(["self", "shared", "other", "unverified"]).default("unverified"),
    symbols: z.array(z.string()).default([]),
  })
  .strict();

export type SemanticFileEntry = z.infer<typeof SemanticFileEntrySchema>;

export const InvestigationPacketSchema = z
  .object({
    ...artifactFields,
    packet_id: IdSchema,
    packet_digest: z.string(),
    project_id: IdSchema,
    project_title: z.string(),
    project_context: z.string(),
    base_generation_id: IdSchema.nullable().default(null),
    collection_revision: z.number().int().min(0),
    allowed_evidence_ids: z.array(z.string()),
    pending_evidence_ids: z.array(z.string()),
    evidence_aliases: z.record(z.string(), z.string()).default({}),
    semantic_map: z.array(SemanticFileEntrySchema).default([]),
    evidence: z.array(EvidenceRecordSchema),
    prior_works: z.array(WorkRecordSchema).default([]),
    configured_work_ids: z.array(IdSchema).default([]),
    work_routes: z.array(PacketWorkRouteSchema).default([]),
    known_work_ids: z.array(IdSchema).default([]),
    coverage: CoverageSchema,
  })
  .strict();

export type InvestigationPacket = z.infer<typeof InvestigationPacketSchema>;

export const ExcludedEvidenceSchema = z
  .object({
    evidence_id: z.string(),
    reason: z.enum([
      "irrelevant_to_work",
      "duplicate_context",
      "unavailable_content",
      "other_authored",
    ]),
  })
  .strict();

export type ExcludedEvidence = z.infer<typeof ExcludedEvidenceSchema>;

export const AnalysisProposalSchema = z
  .object({
    ...artifactFields,
    packet_id: IdSchema,
    packet_digest: z.string(),
    project_id: IdSchema,
    base_generation_id: IdSchema.nullable().default(null),
    collection_revision: z.number().int().min(0),
    project_summary: z.string().min(1),
    work_updates: z.array(WorkContentSchema).default([]),
    analyzed_evidence_ids: z.array(z.string()).default([]),
    excluded_evidence: z.array(ExcludedEvidenceSchema).default([]),
  })
  .strict();

export type AnalysisProposal = z.infer<typeof AnalysisProposalSchema>;
