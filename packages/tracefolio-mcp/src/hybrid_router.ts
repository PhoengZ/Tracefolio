/**
 * Native TypeScript MCP Tool Router.
 *
 * Enforces the 14-tool allowlist and handles legacy `TRACEFOLIO_ENGINE` values
 * gracefully (logging a structured WARN to stderr and running the native
 * TypeScript engine, since the legacy Python server was retired in v0.3.1+).
 */

import { TracefolioError } from "./errors.js";
import { createLogger, type LogSink } from "./logger.js";

export type EngineMode = "ts";

export const VALID_TOOL_NAMES: ReadonlySet<string> = new Set([
  "github_auth_start",
  "github_auth_complete",
  "github_auth_status",
  "github_list_repos",
  "source_connect_github",
  "source_connect_directory",
  "source_manage",
  "portfolio_status",
  "evidence_collect",
  "investigation_packet",
  "proposal_apply",
  "evidence_edit",
  "portfolio_summarize",
  "resume_render",
]);

export type ToolHandler = (
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface ToolRouterOptions {
  readonly handlerOverrides?: Readonly<Partial<Record<string, ToolHandler>>>;
  readonly env?: NodeJS.ProcessEnv;
  readonly logSink?: LogSink;
}

export interface ToolRouter {
  readonly engine: EngineMode;
  dispatch(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

export function resolveEngineMode(
  env: NodeJS.ProcessEnv = process.env,
  logSink?: LogSink,
): EngineMode {
  const raw = env.TRACEFOLIO_ENGINE?.trim().toLowerCase();
  if (!raw || raw === "ts") {
    return "ts";
  }
  const logger = createLogger("hybrid_router", logSink);
  if (raw === "python" || raw === "hybrid") {
    logger.warn("legacy_engine_removed", "fallback_ts");
    return "ts";
  }
  logger.warn("invalid_engine_mode", "fallback_ts");
  return "ts";
}

export function createHybridRouter(
  handlers: Readonly<Record<string, ToolHandler>>,
  options: ToolRouterOptions = {},
): ToolRouter {
  const env = options.env ?? process.env;
  const engine = resolveEngineMode(env, options.logSink);
  const overrides = options.handlerOverrides ?? {};

  return {
    engine,
    async dispatch(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      if (!VALID_TOOL_NAMES.has(toolName) || !Object.hasOwn(handlers, toolName)) {
        throw new TracefolioError("unknown_tool", "Unsupported tool name.");
      }
      const handler = Object.hasOwn(overrides, toolName)
        ? overrides[toolName]
        : handlers[toolName];
      if (!handler) {
        throw new TracefolioError("unknown_tool", "Unsupported tool name.");
      }
      return handler(args);
    },
  };
}
