import { compareCodePoints } from "./canonical.js";
import type { EvidenceRecord } from "./contracts/evidence.js";
import { SemanticFileEntrySchema, type SemanticFileEntry } from "./contracts/packets.js";
import type { ProjectRoute } from "./contracts/routes.js";
import { pathAllowed, sanitizeText, type PrivacyPolicy } from "./privacy.js";

const GO_DECL =
  /^\s*(?:package\s+([A-Za-z_]\w*)|type\s+([A-Za-z_]\w*)\s+(struct|interface)\b|func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\()/gm;

const TS_DECL =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+function|function|class|interface|type|const)\s+([A-Za-z_$][\w$]*)/gm;

const JAVA_DECL =
  /^\s*(?:package\s+([\w.]+);|(?:public|protected|private)?\s*(?:static\s+|final\s+|abstract\s+)*(class|interface|enum|record)\s+([A-Za-z_]\w*)|(?:public|protected)\s+(?:static\s+|final\s+)*[\w<>[\], ?]+\s+([A-Za-z_]\w*)\s*\()/gm;

const PROTO_DECL =
  /^\s*(?:package\s+([\w.]+);|service\s+([A-Za-z_]\w*)|rpc\s+([A-Za-z_]\w*)\s*\(|message\s+([A-Za-z_]\w*))/gm;

const SQL_DECL =
  /\b(?:CREATE|ALTER)\s+(?:OR\s+REPLACE\s+)?(TABLE|VIEW|INDEX|TRIGGER|FUNCTION)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/gi;

const YAML_DECL =
  /^\s*(?:operationId:\s*([A-Za-z0-9_.-]+)|(\/[A-Za-z0-9_./{}-]+):\s*$)/gm;

const MD_HEADING = /^\s*(#{1,3}\s+.+)$/gm;

const PY_FALLBACK =
  /^\s*(?:(class)\s+([A-Za-z_]\w*)|(?:async\s+)?(def)\s+([A-Za-z_]\w*)\s*\()/gm;

export function detectFileKind(filePath: string | null | undefined): string {
  if (!filePath) {
    return "unknown";
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".ipynb")) return "notebook";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  ) {
    return "javascript";
  }
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".proto")) return "protobuf";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".json")) return "json";
  return "text";
}

function cleanCodeText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (
    lines.length > 0 &&
    (lines[0].startsWith("commit: ") || lines[0].startsWith("merge_context: "))
  ) {
    const cleaned: string[] = [];
    for (const line of lines.slice(2)) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
        continue;
      }
      if (line.startsWith("+")) {
        cleaned.push(line.slice(1));
      } else if (!line.startsWith("-")) {
        cleaned.push(line);
      }
    }
    return cleaned.join("\n");
  }
  return normalized;
}

function pythonFallbackSymbols(code: string, maxSymbols: number): string[] {
  const symbols: string[] = [];
  for (const match of code.matchAll(PY_FALLBACK)) {
    if (match[1] === "class") {
      symbols.push(`class ${match[2]}`);
    } else {
      symbols.push(`def ${match[4]}`);
    }
    if (symbols.length >= maxSymbols) {
      break;
    }
  }
  return symbols.slice(0, maxSymbols);
}

const symbolCache = new Map<string, readonly [string, readonly string[]]>();
const SYMBOL_CACHE_MAX = 4096;

export function extractSemanticSymbols(
  filePath: string | null | undefined,
  payload: string,
  maxSymbols = 30,
): [string, string[]] {
  const safePath = filePath ?? "";
  const safePayload = payload || "";
  const cacheKey = `${safePath}\0${maxSymbols}\0${safePayload}`;
  const cached = symbolCache.get(cacheKey);
  if (cached) {
    return [cached[0], [...cached[1]]];
  }

  const kind = detectFileKind(filePath);
  const code = cleanCodeText(safePayload);
  let symbols: string[] = [];

  if (kind === "python" || kind === "notebook") {
    symbols = pythonFallbackSymbols(code, maxSymbols);
    if (kind === "notebook" && symbols.length < maxSymbols) {
      for (const match of code.matchAll(MD_HEADING)) {
        const heading = match[1].trim().slice(0, 80);
        if (!symbols.includes(heading)) {
          symbols.push(heading);
        }
        if (symbols.length >= maxSymbols) {
          break;
        }
      }
    }
  } else if (kind === "go") {
    for (const m of code.matchAll(GO_DECL)) {
      const sym = m[1]
        ? `package ${m[1]}`
        : m[2]
          ? `type ${m[2]} ${m[3]}`
          : `func ${m[4]}`;
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "typescript" || kind === "javascript") {
    for (const m of code.matchAll(TS_DECL)) {
      const sym = m[1];
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "java") {
    for (const m of code.matchAll(JAVA_DECL)) {
      const sym = m[1]
        ? `package ${m[1]}`
        : m[3]
          ? `${m[2]} ${m[3]}`
          : `method ${m[4]}`;
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "protobuf") {
    for (const m of code.matchAll(PROTO_DECL)) {
      const sym = m[1]
        ? `package ${m[1]}`
        : m[2]
          ? `service ${m[2]}`
          : m[3]
            ? `rpc ${m[3]}`
            : `message ${m[4]}`;
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "sql") {
    for (const m of code.matchAll(SQL_DECL)) {
      const sym = `${m[1].toUpperCase()} ${m[2]}`;
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "yaml") {
    for (const m of code.matchAll(YAML_DECL)) {
      const sym = m[1] ? `operation ${m[1]}` : `path ${m[2]}`;
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  } else if (kind === "markdown") {
    for (const m of code.matchAll(MD_HEADING)) {
      const sym = m[1].trim().slice(0, 80);
      if (!symbols.includes(sym)) {
        symbols.push(sym);
      }
      if (symbols.length >= maxSymbols) {
        break;
      }
    }
  }

  const trimmed = symbols.slice(0, maxSymbols);
  if (symbolCache.size >= SYMBOL_CACHE_MAX) {
    symbolCache.clear();
  }
  symbolCache.set(cacheKey, [kind, trimmed]);
  return [kind, [...trimmed]];
}

export function semanticOutlinePayload(
  filePath: string,
  text: string,
  maxBytes: number,
): string {
  const [kind, symbols] = extractSemanticSymbols(filePath, text, 50);
  const encoded = Buffer.from(text, "utf8");
  const headerLines = [`[semantic_outline] kind=${kind} original_bytes=${encoded.length}`];
  if (symbols.length > 0) {
    headerLines.push(`symbols: ${symbols.join(", ")}`);
  }
  const header = `${headerLines.join("\n")}\n---\n`;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(header, "utf8") - 32);
  if (encoded.length <= budget) {
    return `${header}${text}`;
  }
  const half = Math.max(32, Math.floor(budget / 2));
  const head = encoded.subarray(0, half).toString("utf8");
  const tail = encoded.subarray(encoded.length - half).toString("utf8");
  return `${header}${head}\n...[truncated]...\n${tail}`;
}

export function buildSemanticMap(
  project: ProjectRoute,
  evidenceRecords: readonly EvidenceRecord[],
  policy: PrivacyPolicy,
): SemanticFileEntry[] {
  const byKey = new Map<string, { sourceId: string; relPath: string; record: EvidenceRecord }>();
  for (const record of evidenceRecords) {
    if (!record.source_relative_path) {
      continue;
    }
    const key = `${record.source_id}\0${record.source_relative_path}`;
    byKey.set(key, {
      sourceId: record.source_id,
      relPath: record.source_relative_path,
      record,
    });
  }

  const sortedItems = [...byKey.values()].sort(
    (a, b) => compareCodePoints(a.sourceId, b.sourceId) || compareCodePoints(a.relPath, b.relPath),
  );

  const entries: SemanticFileEntry[] = [];
  for (const { sourceId, relPath, record } of sortedItems) {
    const sourceCfg = project.sources.find((s) => s.source_id === sourceId);
    const workIds = new Set<string>();
    if (sourceCfg) {
      for (const unit of sourceCfg.work_units) {
        if (pathAllowed(relPath, unit.include_paths, [])) {
          workIds.add(unit.work_id);
        }
      }
    }
    const isDeleted =
      record.revision.startsWith("deleted-") ||
      record.payload.trim() === "File deleted from source snapshot.";
    const [kind, rawSymbols] = extractSemanticSymbols(relPath, record.payload);
    const cleanSymbols: string[] = [];
    for (const sym of rawSymbols) {
      const cleaned = sanitizeText(sym, policy).text;
      if (cleaned) {
        cleanSymbols.push(cleaned);
      }
    }
    entries.push(
      SemanticFileEntrySchema.parse({
        source_id: sourceId,
        path: sanitizeText(relPath, policy).text,
        kind,
        work_ids: [...workIds].sort(compareCodePoints),
        status: isDeleted ? "deleted" : "active",
        attribution: record.attribution,
        symbols: cleanSymbols,
      }),
    );
  }
  return entries;
}
