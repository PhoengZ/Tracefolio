import { z } from "zod";
import { artifactFields, EnvRefSchema, IdSchema } from "./common.js";

export const REPOSITORY_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export const DEFAULT_EXCLUDE_PATHS: readonly string[] = [
  ".git/**",
  "node_modules/**",
  ".venv/**",
  "venv/**",
  "__pycache__/**",
  "dist/**",
  "build/**",
  ".next/**",
  "target/**",
];

export const LimitsSchema = z
  .object({
    max_commits_per_run: z.number().int().min(1).max(10000).default(200),
    max_diff_bytes_per_commit: z.number().int().min(1).max(16777216).default(524288),
    max_text_file_bytes: z.number().int().min(1).max(16777216).default(131072),
    max_notebook_bytes: z.number().int().min(1).max(33554432).default(8388608),
    max_packet_bytes: z.number().int().min(512).max(33554432).default(2097152),
    max_files_per_source: z.number().int().min(1).max(100000).default(2000),
    max_total_source_bytes: z.number().int().min(1).max(134217728).default(16777216),
  })
  .strict();

export type Limits = z.infer<typeof LimitsSchema>;

export const OwnerSchema = z
  .object({
    author_emails_env: EnvRefSchema.nullable().default(null),
    github_user_id_env: EnvRefSchema.nullable().default(null),
    author_emails: z.array(z.string()).default([]),
    github_user_id: z.number().int().min(1).nullable().default(null),
    github_login: z.string().nullable().default(null),
  })
  .strict();

export type Owner = z.infer<typeof OwnerSchema>;

export const PrivacySchema = z
  .object({
    redact_values_env: EnvRefSchema.nullable().default(null),
    redact_values: z.array(z.string()).default([]),
  })
  .strict();

export type Privacy = z.infer<typeof PrivacySchema>;

export const WorkUnitSchema = z
  .object({
    work_id: IdSchema,
    context: z.string().min(1),
    include_paths: z.array(z.string()).min(1),
  })
  .strict();

export type WorkUnit = z.infer<typeof WorkUnitSchema>;

export const SourceKindSchema = z.enum(["local_git", "local_directory", "github", "github_public"]);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export function isGitHubSource(source: { kind: SourceKind }): boolean {
  return source.kind === "github" || source.kind === "github_public";
}

export const SourceRouteSchema = z
  .object({
    source_id: IdSchema,
    kind: SourceKindSchema,
    collection_mode: z.enum(["commits", "snapshot"]).default("commits"),
    visibility: z.enum(["public", "private"]).default("public"),
    root_env: EnvRefSchema.nullable().default(null),
    root_path: z.string().nullable().default(null),
    repository_env: EnvRefSchema.nullable().default(null),
    repository: z.string().nullable().default(null),
    ref: z.string().nullable().default(null),
    include_paths: z.array(z.string()).default(() => ["README.md"]),
    exclude_paths: z.array(z.string()).default([]),
    measurement_paths: z.array(z.string()).default([]),
    work_units: z.array(WorkUnitSchema).default([]),
  })
  .strict()
  .superRefine((self, ctx) => {
    if (isGitHubSource(self)) {
      const hasRepo = Boolean(self.repository_env) !== Boolean(self.repository);
      if (!hasRepo || self.root_env || self.root_path) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "GitHub requires exactly one of repository or repository_env and no root path",
        });
      }
      if (
        self.repository &&
        (!REPOSITORY_RE.test(self.repository) ||
          self.repository.split("/")[1] === "." ||
          self.repository.split("/")[1] === "..")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid GitHub repository format (expected owner/repo)",
        });
      }
      if (self.kind === "github_public" && self.visibility !== "public") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "github_public sources must have public visibility",
        });
      }
    } else {
      const hasRoot = Boolean(self.root_env) !== Boolean(self.root_path);
      if (!hasRoot || self.repository_env || self.repository) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Local sources require exactly one of root_path or root_env and no repository",
        });
      }
      if (self.visibility !== "public") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Local sources do not use GitHub visibility settings",
        });
      }
    }
    if (self.kind === "local_directory" && self.ref !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A directory snapshot has no Git ref",
      });
    }
    if (
      self.ref &&
      (self.ref.startsWith("-") ||
        self.ref.includes("\r") ||
        self.ref.includes("\n") ||
        self.ref.includes("\0"))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Unsafe ref",
      });
    }
    const workIds = self.work_units.map((w) => w.work_id);
    if (workIds.length !== new Set(workIds).size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duplicate work unit",
      });
    }
    const allPatterns = [
      ...self.include_paths,
      ...self.exclude_paths,
      ...self.measurement_paths,
      ...self.work_units.flatMap((w) => w.include_paths),
    ];
    for (const pattern of allPatterns) {
      if (
        !pattern ||
        pattern.startsWith("/") ||
        pattern.startsWith("\\") ||
        pattern.includes("\\") ||
        pattern.includes(":") ||
        pattern.split("/").includes("..") ||
        pattern.includes("\0")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Patterns must be safe relative POSIX paths",
        });
        break;
      }
    }
  });

export type SourceRoute = z.infer<typeof SourceRouteSchema>;

export const ProjectRouteSchema = z
  .object({
    project_id: IdSchema,
    title: z.string().min(1),
    context: z.string().min(1),
    enabled: z.boolean().default(true),
    sources: z.array(SourceRouteSchema).min(1),
  })
  .strict()
  .superRefine((self, ctx) => {
    const ids = self.sources.map((s) => s.source_id);
    if (ids.length !== new Set(ids).size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duplicate source",
      });
    }
    const contexts = new Map<string, string>();
    for (const source of self.sources) {
      for (const work of source.work_units) {
        const prev = contexts.get(work.work_id);
        if (prev !== undefined && prev !== work.context) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Conflicting shared work context",
          });
          return;
        }
        contexts.set(work.work_id, work.context);
      }
    }
  });

export type ProjectRoute = z.infer<typeof ProjectRouteSchema>;

export const RouteRegistrySchema = z
  .object({
    ...artifactFields,
    state_dir_env: EnvRefSchema.nullable().default("TRACEFOLIO_STATE_DIR"),
    owner: OwnerSchema.default(() => OwnerSchema.parse({})),
    privacy: PrivacySchema.default(() => PrivacySchema.parse({})),
    limits: LimitsSchema.default(() => LimitsSchema.parse({})),
    projects: z.array(ProjectRouteSchema).default([]),
  })
  .strict()
  .superRefine((self, ctx) => {
    const ids = self.projects.map((p) => p.project_id);
    if (ids.length !== new Set(ids).size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duplicate project",
      });
    }
  });

export type RouteRegistry = z.infer<typeof RouteRegistrySchema>;
