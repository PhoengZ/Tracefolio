import { getDocumentProxy } from "unpdf";
import type { Limits } from "../contracts/routes.js";
import { TracefolioError } from "../errors.js";
import { createLogger } from "../logger.js";

const logger = createLogger("doc_parsers");

const PDF_TRUNCATION_MARKER = "\n# [pdf-text-v1 truncated to byte budget]\n";

export function isPdf(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".pdf");
}

export function isDocumentArtifact(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".ipynb") || lower.endsWith(".pdf");
}

/**
 * Truncate UTF-8 text to fit within `maxBytes` including the truncation marker.
 * Drops incomplete multi-byte UTF-8 tail bytes cleanly (matching Python's
 * `raw.decode("utf-8", errors="ignore") + marker` with zero U+FFFD chars).
 */
export function truncatePdfUtf8(text: string, maxBytes: number): string {
  const markerBytes = Buffer.byteLength(PDF_TRUNCATION_MARKER, "utf8");
  const keep = Math.max(0, maxBytes - markerBytes);
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(keep, buf.byteLength);

  if (end > 0 && end < buf.byteLength) {
    let lead = end - 1;
    while (lead > 0 && (buf[lead] & 0xc0) === 0x80) {
      lead -= 1;
    }
    const leadByte = buf[lead];
    let expectedLen = 1;
    if ((leadByte & 0x80) === 0x00) {
      expectedLen = 1;
    } else if ((leadByte & 0xe0) === 0xc0) {
      expectedLen = 2;
    } else if ((leadByte & 0xf0) === 0xe0) {
      expectedLen = 3;
    } else if ((leadByte & 0xf8) === 0xf0) {
      expectedLen = 4;
    } else {
      expectedLen = 5;
    }
    if (end - lead < expectedLen) {
      end = lead;
    }
  }

  return buf.subarray(0, end).toString("utf8") + PDF_TRUNCATION_MARKER;
}

function isPasswordError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const errObj = error as { name?: unknown; message?: unknown };
  if (errObj.name === "PasswordException") {
    return true;
  }
  if (typeof errObj.message === "string" && /password|encrypted/i.test(errObj.message)) {
    return true;
  }
  return false;
}

export async function normalizePdf(
  raw: Buffer | Uint8Array,
  limits: Limits,
  options?: { fullContent?: boolean },
): Promise<[string, Record<string, unknown>]> {
  const fullContent = options?.fullContent ?? false;
  if (!fullContent && raw.byteLength > limits.max_notebook_bytes) {
    throw new TracefolioError("content_budget", "PDF exceeds maximum byte budget.", 3);
  }
  if (raw.byteLength === 0) {
    throw new TracefolioError("invalid_pdf", "PDF content is empty or malformed.", 3);
  }

  // Copy bytes so PDF.js cannot detach the caller's underlying ArrayBuffer.
  const dataCopy = new Uint8Array(raw.byteLength);
  dataCopy.set(raw);

  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(dataCopy, {
      verbosity: 0,
      disableFontFace: true,
      useSystemFonts: true,
      useWasm: false,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: true,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
    });
  } catch (error) {
    if (isPasswordError(error)) {
      logger.warn("normalize_pdf_encrypted", "pdf_encrypted");
      throw new TracefolioError("pdf_encrypted", "Encrypted PDF cannot be extracted.", 3);
    }
    logger.warn("normalize_pdf_parse_failed", "invalid_pdf");
    throw new TracefolioError("invalid_pdf", "Malformed or unreadable PDF.", 3);
  }

  const pages: string[] = [];
  try {
    const meta = await pdf.getMetadata().catch(() => null);
    const info =
      meta && typeof meta.info === "object" && meta.info !== null
        ? (meta.info as Record<string, unknown>)
        : null;
    if (info && info.EncryptFilterName) {
      logger.warn("normalize_pdf_encrypted", "pdf_encrypted");
      throw new TracefolioError("pdf_encrypted", "Encrypted PDF cannot be extracted.", 3);
    }

    let accumulatedBytes = 0;
    for (let idx = 1; idx <= pdf.numPages; idx++) {
      const page = await pdf.getPage(idx);
      try {
        const content = await page.getTextContent();
        const rawPageText = content.items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
          .join("");
        const extracted = rawPageText.replaceAll("\x00", "").trim();
        if (extracted) {
          const entry = `# pdf-text-v1 page ${idx}\n${extracted}\n`;
          if (pages.length > 0) {
            accumulatedBytes += 1;
          }
          accumulatedBytes += Buffer.byteLength(entry, "utf8");
          pages.push(entry);
          if (!fullContent && accumulatedBytes > limits.max_text_file_bytes) {
            break;
          }
        }
      } finally {
        page.cleanup();
      }
    }
  } catch (error) {
    if (error instanceof TracefolioError) {
      throw error;
    }
    if (isPasswordError(error)) {
      logger.warn("normalize_pdf_encrypted", "pdf_encrypted");
      throw new TracefolioError("pdf_encrypted", "Encrypted PDF cannot be extracted.", 3);
    }
    logger.warn("normalize_pdf_extract_failed", "invalid_pdf");
    throw new TracefolioError("invalid_pdf", "Malformed or unreadable PDF.", 3);
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined);
  }

  if (pages.length === 0) {
    throw new TracefolioError("pdf_no_extractable_text", "PDF contains no extractable text.", 3);
  }

  let text = pages.join("\n");
  if (!fullContent && Buffer.byteLength(text, "utf8") > limits.max_text_file_bytes) {
    text = truncatePdfUtf8(text, limits.max_text_file_bytes);
  }
  return [text, { normalization: "pdf-text-v1" }];
}
