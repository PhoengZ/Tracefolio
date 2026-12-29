import { utcNow } from "./contracts/common.js";
import { createPrivacyPolicy, sanitizeText } from "./privacy.js";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface LogEntry {
  readonly timestamp: string;
  readonly log_level: LogLevel;
  readonly service_name: "tracefolio-mcp";
  readonly module_name: string;
  readonly action: string;
  readonly error_code: string | null;
}

export interface LogInput {
  readonly log_level: LogLevel;
  readonly module_name: string;
  readonly action: string;
  readonly error_code?: string | null;
}

export type LogSink = (line: string) => void;

const DEFAULT_SANITIZE_POLICY = createPrivacyPolicy([], "redaction-v2");

function sanitizeToken(value: string): string {
  const singleLine = value.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
  return sanitizeText(singleLine, DEFAULT_SANITIZE_POLICY).text;
}

function defaultStderrSink(line: string): void {
  process.stderr.write(line);
}

/**
 * Emit a single structured JSON log record to stderr (never stdout).
 * Only safe metadata fields are accepted; no secrets, tokens, paths, or PII.
 */
export function logEvent(input: LogInput, sink: LogSink = defaultStderrSink): LogEntry {
  const entry: LogEntry = {
    timestamp: utcNow(),
    log_level: input.log_level,
    service_name: "tracefolio-mcp",
    module_name: sanitizeToken(input.module_name),
    action: sanitizeToken(input.action),
    error_code: input.error_code ? sanitizeToken(input.error_code) : null,
  };
  sink(`${JSON.stringify(entry)}\n`);
  return entry;
}

export interface StructuredLogger {
  debug(action: string, errorCode?: string | null): LogEntry;
  info(action: string, errorCode?: string | null): LogEntry;
  warn(action: string, errorCode?: string | null): LogEntry;
  error(action: string, errorCode?: string | null): LogEntry;
}

export function createLogger(
  moduleName: string,
  sink: LogSink = defaultStderrSink,
): StructuredLogger {
  const emit = (log_level: LogLevel, action: string, errorCode?: string | null): LogEntry =>
    logEvent({ log_level, module_name: moduleName, action, error_code: errorCode ?? null }, sink);

  return {
    debug: (action, errorCode) => emit("DEBUG", action, errorCode),
    info: (action, errorCode) => emit("INFO", action, errorCode),
    warn: (action, errorCode) => emit("WARN", action, errorCode),
    error: (action, errorCode) => emit("ERROR", action, errorCode),
  };
}
