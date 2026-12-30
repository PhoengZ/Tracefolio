/**
 * Hybrid / Kill-Switch & Shadow Verification Router (ADR-001 Section 4).
 *
 * - Default engine: `"ts"` (100% native TypeScript, zero Python dependency).
 * - Kill-switch (`TRACEFOLIO_ENGINE=python`): delegates all tool calls to a lazy Python sidecar.
 * - Hybrid (`TRACEFOLIO_ENGINE=hybrid`): delegates only configured `hybridPythonTools` to Python.
 * - Shadow verification (`TRACEFOLIO_SHADOW_VERIFY=1`): for read-only calls only, runs TS primary
 *   and compares normalized JSON against Python sidecar, logging `WARN shadow_verify_mismatch`
 *   to stderr on discrepancy without altering the TS response.
 */

import { execFile } from "node:child_process";
import { canonicalJson, parseJsonLossless } from "./canonical.js";
import { TracefolioError } from "./errors.js";
import { createLogger, type LogSink } from "./logger.js";

export type EngineMode = "ts" | "hybrid" | "python";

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

export type PythonInvoker = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface PythonSidecarOptions {
  readonly home?: string | null;
  readonly pythonBin?: string;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly logSink?: LogSink;
}

export interface HybridRouterOptions {
  readonly engine?: EngineMode;
  readonly shadowVerify?: boolean;
  readonly pythonInvoker?: PythonInvoker;
  readonly hybridPythonTools?: ReadonlySet<string>;
  readonly home?: string | null;
  readonly pythonBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly logSink?: LogSink;
}

export interface HybridRouter {
  readonly engine: EngineMode;
  readonly shadowVerify: boolean;
  dispatch(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

const DEFAULT_SIDECAR_TIMEOUT_MS = 60_000;
const DEFAULT_SIDECAR_MAX_BUFFER = 16 * 1024 * 1024;

const PYTHON_SIDECAR_SCRIPT = [
  "import asyncio, json, sys",
  "from tracefolio.mcp_server import create_server",
  "payload = json.loads(sys.stdin.read())",
  "tool = payload['tool']",
  "args = payload.get('args') or {}",
  "srv = create_server(home=payload.get('home'))",
  "raw = asyncio.run(srv.call_tool(tool, args))",
  "structured = getattr(raw, 'structured_content', None)",
  "if isinstance(structured, dict):",
  "    out = structured",
  "elif isinstance(raw, tuple) and len(raw) == 2 and isinstance(raw[1], dict):",
  "    out = raw[1]",
  "else:",
  "    content = getattr(raw, 'content', raw[0] if isinstance(raw, tuple) else raw)",
  "    text = getattr(content[0], 'text', None) if isinstance(content, list) and content else None",
  "    out = json.loads(text) if text is not None else {}",
  "sys.stdout.write(json.dumps(out, ensure_ascii=False))",
].join("\n");

export function resolveEngineMode(
  env: NodeJS.ProcessEnv = process.env,
  logSink?: LogSink,
): EngineMode {
  const raw = env.TRACEFOLIO_ENGINE?.trim().toLowerCase();
  if (!raw || raw === "ts") {
    return "ts";
  }
  if (raw === "hybrid" || raw === "python") {
    return raw;
  }
  const logger = createLogger("hybrid_router", logSink);
  logger.warn("invalid_engine_mode", "fallback_ts");
  return "ts";
}

export function resolveShadowVerify(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TRACEFOLIO_SHADOW_VERIFY?.trim() === "1";
}

/**
 * Shadow verification is restricted strictly to read-only calls so dual execution
 * can never duplicate mutations, locks, or generations.
 */
export function isShadowSafeCall(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  if (toolName === "portfolio_status" || toolName === "portfolio_summarize") {
    return true;
  }
  if (toolName === "source_manage" && args.action === "list") {
    return true;
  }
  if (
    toolName === "resume_render" &&
    (args.action === "get_profile" || args.action === "check_layout")
  ) {
    return true;
  }
  return false;
}

export function invokePythonSidecar(
  toolName: string,
  args: Record<string, unknown>,
  options: PythonSidecarOptions = {},
): Promise<Record<string, unknown>> {
  if (!VALID_TOOL_NAMES.has(toolName)) {
    return Promise.reject(
      new TracefolioError("unknown_tool", "Unsupported tool name."),
    );
  }

  const logger = createLogger("hybrid_router", options.logSink);
  const env = options.env ?? process.env;
  const rawBin =
    options.pythonBin ??
    env.TRACEFOLIO_PYTHON_BIN ??
    (process.platform === "win32" ? "python" : "python3");
  const hasInvalidControl = typeof rawBin !== "string" || /[\0\r\n]/.test(rawBin);
  const pythonBin = hasInvalidControl ? "" : rawBin.trim();
  if (!pythonBin) {
    logger.warn("python_sidecar_invalid_bin", "python_sidecar_failed");
    return Promise.reject(
      new TracefolioError(
        "python_sidecar_failed",
        "Invalid Python binary configuration.",
        4,
      ),
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_SIDECAR_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_SIDECAR_MAX_BUFFER;
  let requestBody: string;
  try {
    requestBody = canonicalJson({
      tool: toolName,
      args,
      home: options.home ?? null,
    });
  } catch {
    logger.warn("python_sidecar_serialize_failed", "python_sidecar_failed");
    return Promise.reject(
      new TracefolioError(
        "python_sidecar_failed",
        "Python sidecar arguments could not be serialized.",
        4,
      ),
    );
  }

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = execFile(
      pythonBin,
      ["-c", PYTHON_SIDECAR_SCRIPT],
      {
        shell: false,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer,
        windowsHide: true,
        env,
        encoding: "utf8",
      },
      (err, stdout) => {
        if (err) {
          if (!child.killed && child.exitCode === null) {
            child.kill("SIGKILL");
          }
          logger.warn("python_sidecar_failed", "sidecar_error");
          reject(
            new TracefolioError(
              "python_sidecar_failed",
              "Python sidecar invocation failed.",
              4,
            ),
          );
          return;
        }
        try {
          const parsed = parseJsonLossless(stdout);
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            logger.warn("python_sidecar_invalid_output", "sidecar_error");
            reject(
              new TracefolioError(
                "python_sidecar_failed",
                "Python sidecar returned an invalid response.",
                4,
              ),
            );
            return;
          }
          resolve(parsed as Record<string, unknown>);
        } catch {
          logger.warn("python_sidecar_parse_failed", "sidecar_error");
          reject(
            new TracefolioError(
              "python_sidecar_failed",
              "Python sidecar returned unparseable output.",
              4,
            ),
          );
        }
      },
    );

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exits before consuming stdin; execFile callback handles exit.
      });
      child.stdin.end(requestBody, "utf8");
    }
  });
}

export function createHybridRouter(
  handlers: Readonly<Record<string, ToolHandler>>,
  options: HybridRouterOptions = {},
): HybridRouter {
  const env = options.env ?? process.env;
  const engine = options.engine ?? resolveEngineMode(env, options.logSink);
  const shadowVerify = options.shadowVerify ?? resolveShadowVerify(env);
  const hybridPythonTools = options.hybridPythonTools ?? new Set<string>();
  const logger = createLogger("hybrid_router", options.logSink);

  const pythonInvoker: PythonInvoker =
    options.pythonInvoker ??
    ((toolName, args) =>
      invokePythonSidecar(toolName, args, {
        home: options.home,
        pythonBin: options.pythonBin,
        env,
        logSink: options.logSink,
      }));

  return {
    engine,
    shadowVerify,
    async dispatch(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      if (!VALID_TOOL_NAMES.has(toolName) || !Object.hasOwn(handlers, toolName)) {
        throw new TracefolioError("unknown_tool", "Unsupported tool name.");
      }

      if (
        engine === "python" ||
        (engine === "hybrid" && hybridPythonTools.has(toolName))
      ) {
        return pythonInvoker(toolName, args);
      }

      const tsResult = await handlers[toolName](args);

      if (shadowVerify && isShadowSafeCall(toolName, args)) {
        try {
          const pyResult = await pythonInvoker(toolName, args);
          if (canonicalJson(tsResult) !== canonicalJson(pyResult)) {
            logger.warn("shadow_verify_mismatch", toolName);
          }
        } catch {
          logger.warn("shadow_verify_error", "sidecar_failed");
        }
      }

      return tsResult;
    },
  };
}
