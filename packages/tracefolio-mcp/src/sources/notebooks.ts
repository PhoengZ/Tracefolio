import { createHash } from "node:crypto";
import type { CellProvenance } from "../contracts/evidence.js";
import type { Limits } from "../contracts/routes.js";
import { TracefolioError } from "../errors.js";
import { isPdf, normalizePdf } from "./pdfs.js";

export interface NotebookSource {
  readonly text: string;
  readonly cells: CellProvenance[];
}

function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === "function") {
    return candidate.isWellFormed();
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function normalizeNotebook(rawJson: string): NotebookSource {
  try {
    const doc: unknown = JSON.parse(rawJson);
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
      throw new TypeError("Notebook root must be an object");
    }
    const rawCells = (doc as Record<string, unknown>).cells;
    if (!Array.isArray(rawCells)) {
      throw new TypeError("Notebook cells must be an array");
    }
    const texts: string[] = [];
    const cells: CellProvenance[] = [];
    for (let index = 0; index < rawCells.length; index++) {
      const cell: unknown = rawCells[index];
      if (cell === null || typeof cell !== "object" || Array.isArray(cell)) {
        throw new TypeError("Notebook cell must be an object");
      }
      const cellObj = cell as Record<string, unknown>;
      const kind = cellObj.cell_type;
      if (kind !== "code" && kind !== "markdown") {
        continue;
      }
      let source: unknown = cellObj.source === undefined ? [] : cellObj.source;
      if (Array.isArray(source) && source.every((s) => typeof s === "string")) {
        source = (source as string[]).join("");
      }
      if (typeof source !== "string" || !isWellFormedString(source)) {
        throw new TypeError("Notebook cell source must be well-formed string or string[]");
      }
      const hashed = createHash("sha256").update(Buffer.from(source, "utf8")).digest("hex");
      cells.push({ cell_index: index, cell_type: kind, source_digest: hashed });
      texts.push(`# notebook-source-v1 cell ${index} (${kind})\n${source}\n`);
    }
    return { text: texts.join("\n"), cells };
  } catch {
    throw new TracefolioError("invalid_notebook", "Notebook JSON is invalid.", 3);
  }
}

export async function normalizeText(
  raw: Buffer | Uint8Array,
  filePath: string,
  limits: Limits,
  options?: { fullContent?: boolean },
): Promise<[string, Record<string, unknown>]> {
  const fullContent = options?.fullContent ?? false;
  if (isPdf(filePath)) {
    return normalizePdf(raw, limits, options);
  }
  const isNotebook = filePath.toLowerCase().endsWith(".ipynb");
  const maximum = isNotebook ? limits.max_notebook_bytes : limits.max_text_file_bytes;

  let buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

  // Exact Python parity for UTF-16 BOM detection (excluding UTF-32 BOMs).
  const startsUtf16Le = buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  const startsUtf16Be = buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
  const startsUtf32Le =
    buf.byteLength >= 4 &&
    buf[0] === 0xff &&
    buf[1] === 0xfe &&
    buf[2] === 0x00 &&
    buf[3] === 0x00;
  const startsUtf32Be =
    buf.byteLength >= 4 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    buf[2] === 0xfe &&
    buf[3] === 0xff;

  if (
    (startsUtf16Le || startsUtf16Be) &&
    !startsUtf32Le &&
    !startsUtf32Be &&
    (fullContent || buf.byteLength <= maximum * 2 + 2)
  ) {
    try {
      const decoder = new TextDecoder(startsUtf16Le ? "utf-16le" : "utf-16be", {
        fatal: true,
        ignoreBOM: false,
      });
      const decoded = decoder.decode(buf);
      buf = Buffer.from(decoded, "utf8");
    } catch {
      // Keep original raw bytes if UTF-16 decoding fails, matching Python.
    }
  }

  if ((!fullContent && buf.byteLength > maximum) || buf.includes(0)) {
    throw new TracefolioError(
      "content_budget_or_binary",
      "File exceeds byte budget or contains binary NUL bytes.",
      3,
    );
  }

  let text: string;
  try {
    // ignoreBOM: false strips a single leading UTF-8 BOM, matching Python's utf-8-sig.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    throw new TracefolioError("non_utf8_content", "File content is not valid UTF-8.", 3);
  }

  let metadata: Record<string, unknown> = {};
  if (isNotebook) {
    const source = normalizeNotebook(text);
    text = source.text;
    metadata = { normalization: "notebook-source-v1", cells: source.cells };
  }

  if (!fullContent && Buffer.byteLength(text, "utf8") > limits.max_text_file_bytes) {
    throw new TracefolioError(
      "normalized_text_budget",
      "Normalized text exceeds maximum byte budget.",
      3,
    );
  }

  return [text, metadata];
}

export function filterChangedCells(
  beforeMeta: Record<string, unknown>,
  afterMeta: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !afterMeta ||
    Object.keys(afterMeta).length === 0 ||
    !("cells" in afterMeta) ||
    !beforeMeta ||
    !Array.isArray(beforeMeta.cells) ||
    beforeMeta.cells.length === 0
  ) {
    return afterMeta;
  }
  const beforeCells = beforeMeta.cells as CellProvenance[];
  const afterCells = afterMeta.cells as CellProvenance[];
  const priorDigests = new Set(beforeCells.map((c) => `${c.cell_type}\0${c.source_digest}`));
  const changed = afterCells.filter(
    (c) => !priorDigests.has(`${c.cell_type}\0${c.source_digest}`),
  );
  return {
    ...afterMeta,
    cells: changed.length > 0 ? changed : afterCells.slice(0, 1),
  };
}
