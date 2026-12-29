import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { compareCodePoints } from "./canonical.js";
import { TracefolioError } from "./errors.js";
import { createLogger } from "./logger.js";
import { isRelativeTo, rejectLinks, resolvePathPermissive } from "./privacy.js";

const logger = createLogger("png_layout");

export const MAX_PNG_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PNG_DIMENSION = 16384;
export const MAX_PNG_PIXELS = 40_000_000;
export const MAX_PNG_INFLATED_BYTES = 160 * 1024 * 1024;

export const PAGE_SIZES_IN: Readonly<Record<string, readonly [number, number]>> = {
  "us-letter": [8.5, 11.0],
  a4: [8.2677, 11.6929],
};

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type InkBox = readonly [number, number, number, number];

export interface InkBounds {
  readonly width: number;
  readonly height: number;
  readonly bbox: InkBox | null;
}

export interface LayoutMetrics {
  readonly target: string;
  readonly png_file: string | null;
  readonly png_count: number;
  readonly page_size: string;
  readonly width_px: number | null;
  readonly height_px: number | null;
  readonly top_px: number | null;
  readonly bottom_px: number | null;
  readonly left_px: number | null;
  readonly right_px: number | null;
  readonly top_in: number | null;
  readonly bottom_in: number | null;
  readonly left_in: number | null;
  readonly right_in: number | null;
  readonly top_pct: number | null;
  readonly bottom_pct: number | null;
  readonly ink_span_pct: number | null;
  readonly ink_bottom_pct: number | null;
  readonly bottom_to_top_ratio: number | null;
  readonly vertical_delta_in: number | null;
  readonly abs_vertical_delta_in: number | null;
  readonly status: "PASS" | "FAIL";
  readonly recommendation: string;
  readonly failures: string[];
}

export interface CheckResumeLayoutOptions {
  readonly pageSize?: string;
  readonly inkThreshold?: number;
  readonly minMarginIn?: number;
  readonly maxTopMarginIn?: number;
  readonly maxBottomToTopRatio?: number;
  readonly maxVerticalDeltaIn?: number;
  readonly maxBottomTighterThanTopIn?: number;
  readonly addContentDeltaIn?: number;
}

const f64Buffer = new ArrayBuffer(8);
const f64View = new DataView(f64Buffer);

/**
 * Exact IEEE-754 half-to-even rounding scaled by 10^ndigits, matching Python's
 * round() and f"{val:.{ndigits}f}" formatting bit-for-bit.
 */
function roundHalfToEvenScaled(absVal: number, ndigits: number): bigint {
  f64View.setFloat64(0, absVal, false);
  const bits = f64View.getBigUint64(0, false);
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const fracBits = bits & 0xfffffffffffffn;

  let mantissa: bigint;
  let exp2: number;
  if (expBits === 0) {
    mantissa = fracBits;
    exp2 = -1022 - 52;
  } else {
    mantissa = (1n << 52n) | fracBits;
    exp2 = expBits - 1023 - 52;
  }

  const scale10 = 10n ** BigInt(ndigits);
  let num = mantissa * scale10;
  let den = 1n;
  if (exp2 >= 0) {
    num <<= BigInt(exp2);
  } else {
    den <<= BigInt(-exp2);
  }

  let q = num / den;
  const r = num % den;
  const twiceR = r * 2n;
  if (twiceR > den || (twiceR === den && (q & 1n) === 1n)) {
    q += 1n;
  }
  return q;
}

function pyFormatFixed(value: number, ndigits: number): string {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return "nan";
    return value > 0 ? "inf" : "-inf";
  }
  const isNeg = value < 0 || Object.is(value, -0);
  const q = value === 0 ? 0n : roundHalfToEvenScaled(Math.abs(value), ndigits);
  const digits = q.toString().padStart(ndigits + 1, "0");
  const intPart = ndigits === 0 ? digits : digits.slice(0, digits.length - ndigits);
  const fracPart = ndigits === 0 ? "" : `.${digits.slice(digits.length - ndigits)}`;
  return `${isNeg ? "-" : ""}${intPart}${fracPart}`;
}

function pyRound(value: number, ndigits: number): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) return 0;
  const q = roundHalfToEvenScaled(Math.abs(value), ndigits);
  if (q === 0n) return 0;
  return Number(pyFormatFixed(value, ndigits));
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const CHANNELS_BY_COLOR_TYPE: Readonly<Record<number, number>> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

function failPngDecode(message: string): never {
  logger.error("png_decode_failed", "invalid_png");
  throw new TracefolioError("invalid_png", message);
}

/**
 * Pure-Node non-interlaced 8-bit PNG decoder returning grayscale rows (0..255).
 * Matches `_decode_png_stdlib` in `src/tracefolio/resume.py` 100%, with strict
 * file-size, dimension, pixel-count, and zlib decompression bounds.
 */
export function decodePngStdlib(filePath: string): {
  readonly width: number;
  readonly height: number;
  readonly grayRows: Uint8Array[];
} {
  const fileLabel = path.basename(filePath);
  let fileSize: number;
  try {
    fileSize = fs.statSync(filePath).size;
  } catch {
    failPngDecode(`Could not read PNG file '${fileLabel}'.`);
  }
  if (fileSize > MAX_PNG_FILE_BYTES) {
    failPngDecode(`PNG file '${fileLabel}' exceeds maximum allowed size.`);
  }

  let data: Buffer;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    failPngDecode(`Could not read PNG file '${fileLabel}'.`);
  }
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    failPngDecode(`Not a valid PNG file: ${fileLabel}`);
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const palette: Array<readonly [number, number, number]> = [];
  const idatChunks: Buffer[] = [];

  while (pos + 8 <= data.length) {
    const length = data.readUInt32BE(pos);
    const chunkType = data.subarray(pos + 4, pos + 8).toString("ascii");
    pos += 8;
    if (pos + length + 4 > data.length) {
      failPngDecode(`Truncated PNG chunk '${chunkType}' in ${fileLabel}`);
    }
    const chunkData = data.subarray(pos, pos + length);
    pos += length + 4; // skip CRC

    if (chunkType === "IHDR") {
      if (chunkData.length < 13) {
        failPngDecode(`Invalid PNG IHDR chunk in ${fileLabel}`);
      }
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
    } else if (chunkType === "PLTE") {
      palette.length = 0;
      for (let i = 0; i + 2 < chunkData.length; i += 3) {
        palette.push([chunkData[i], chunkData[i + 1], chunkData[i + 2]]);
      }
    } else if (chunkType === "IDAT") {
      idatChunks.push(chunkData);
    } else if (chunkType === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || interlace !== 0) {
    failPngDecode(
      `Unsupported PNG format (bit_depth=${bitDepth}, interlace=${interlace}): ${fileLabel}`,
    );
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS
  ) {
    failPngDecode(`Invalid or oversized PNG dimensions (${width}x${height}): ${fileLabel}`);
  }

  const bpp = CHANNELS_BY_COLOR_TYPE[colorType];
  if (bpp === undefined) {
    failPngDecode(`Unsupported PNG color_type=${colorType}: ${fileLabel}`);
  }
  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (expectedLen > MAX_PNG_INFLATED_BYTES) {
    failPngDecode(`PNG image buffer exceeds maximum allowed size: ${fileLabel}`);
  }

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: Math.min(MAX_PNG_INFLATED_BYTES, expectedLen + 65536),
    });
  } catch {
    failPngDecode(`Failed to decompress PNG image data in ${fileLabel}`);
  }
  if (raw.length < expectedLen) {
    failPngDecode(`Truncated PNG image data in ${fileLabel}`);
  }

  let prev = new Uint8Array(stride);
  const grayRows: Uint8Array[] = [];
  let offset = 0;

  for (let y = 0; y < height; y++) {
    const filterType = raw[offset];
    offset += 1;
    const row = new Uint8Array(stride);
    row.set(raw.subarray(offset, offset + stride));
    offset += stride;

    if (filterType === 1) {
      for (let i = bpp; i < stride; i++) {
        row[i] = (row[i] + row[i - bpp]) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < stride; i++) {
        row[i] = (row[i] + prev[i]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? row[i - bpp] : 0;
        const up = prev[i];
        const upLeft = i >= bpp ? prev[i - bpp] : 0;
        row[i] = (row[i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else if (filterType !== 0) {
      failPngDecode(`Unsupported PNG filter type ${filterType}: ${fileLabel}`);
    }

    prev = row;

    let gray: Uint8Array;
    if (colorType === 0) {
      gray = new Uint8Array(row);
    } else if (colorType === 2) {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const idx = x * 3;
        gray[x] = (77 * row[idx] + 150 * row[idx + 1] + 29 * row[idx + 2]) >> 8;
      }
    } else if (colorType === 3) {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const entry = palette[row[x]];
        if (!entry) {
          failPngDecode(`Invalid PNG palette index ${row[x]} in ${fileLabel}`);
        }
        const [r, g, b] = entry;
        gray[x] = (77 * r + 150 * g + 29 * b) >> 8;
      }
    } else if (colorType === 4) {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const gVal = row[x * 2];
        const alpha = row[x * 2 + 1];
        gray[x] = Math.trunc((gVal * alpha + 255 * (255 - alpha)) / 255);
      }
    } else {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const idx = x * 4;
        const lum = (77 * row[idx] + 150 * row[idx + 1] + 29 * row[idx + 2]) >> 8;
        const alpha = row[idx + 3];
        gray[x] = Math.trunc((lum * alpha + 255 * (255 - alpha)) / 255);
      }
    }

    grayRows.push(gray);
  }

  return { width, height, grayRows };
}

export function measurePngInkBounds(
  filePath: string,
  options: { readonly inkThreshold?: number } = {},
): InkBounds {
  const inkThreshold = options.inkThreshold ?? 245;
  const { width, height, grayRows } = decodePngStdlib(filePath);

  let top: number | null = null;
  let bottom: number | null = null;
  let left = width;
  let right = -1;

  for (let y = 0; y < grayRows.length; y++) {
    const row = grayRows[y];
    let rowMin = 255;
    for (let x = 0; x < row.length; x++) {
      if (row[x] < rowMin) rowMin = row[x];
    }
    if (rowMin < inkThreshold) {
      if (top === null) top = y;
      bottom = y;
      for (let x = 0; x < row.length; x++) {
        if (row[x] < inkThreshold) {
          if (x < left) left = x;
          break;
        }
      }
      for (let x = width - 1; x >= 0; x--) {
        if (row[x] < inkThreshold) {
          if (x > right) right = x;
          break;
        }
      }
    }
  }

  if (top === null || bottom === null || right < left) {
    return { width, height, bbox: null };
  }
  return { width, height, bbox: [left, top, right + 1, bottom + 1] };
}

function listMatchingFilesSorted(dirPath: string, ext: string): string[] {
  rejectLinks(dirPath);
  const resolvedDir = resolvePathPermissive(dirPath);
  const entries = fs.readdirSync(dirPath);
  const lowerExt = ext.toLowerCase();
  const matched = entries.filter((name) =>
    process.platform === "win32" ? name.toLowerCase().endsWith(lowerExt) : name.endsWith(ext),
  );
  matched.sort(compareCodePoints);
  const verified: string[] = [];
  for (const name of matched) {
    const childPath = path.join(dirPath, name);
    rejectLinks(childPath);
    const childStat = fs.lstatSync(childPath);
    if (!childStat.isFile()) {
      throw new TracefolioError("unsafe_root", "Discovered resume artifact is not a regular file.");
    }
    if (!isRelativeTo(resolvePathPermissive(childPath), resolvedDir)) {
      throw new TracefolioError("unsafe_root", "Discovered resume artifact escaped target directory.");
    }
    verified.push(childPath);
  }
  return verified;
}

export function checkResumeLayout(
  target: string,
  options: CheckResumeLayoutOptions = {},
): LayoutMetrics {
  const pageSize = options.pageSize ?? "us-letter";
  const inkThreshold = options.inkThreshold ?? 245;
  const minMarginIn = options.minMarginIn ?? 0.32;
  const maxTopMarginIn = options.maxTopMarginIn ?? 0.5;
  const maxBottomToTopRatio = options.maxBottomToTopRatio ?? 1.45;
  const maxVerticalDeltaIn = options.maxVerticalDeltaIn ?? 0.22;
  const maxBottomTighterThanTopIn = options.maxBottomTighterThanTopIn ?? 0.12;
  const addContentDeltaIn = options.addContentDeltaIn ?? 0.3;

  const dims = PAGE_SIZES_IN[pageSize];
  if (!dims) {
    const keysRepr = `[${Object.keys(PAGE_SIZES_IN)
      .map((k) => `'${k}'`)
      .join(", ")}]`;
    throw new Error(`Unsupported page_size='${pageSize}'; expected one of ${keysRepr}`);
  }
  const [pageWIn, pageHIn] = dims;

  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(target);
  } catch {
    stat = null;
  }

  let pngPath: string;
  let pngCount: number;

  if (stat !== null && stat.isDirectory()) {
    const pngs = listMatchingFilesSorted(target, ".png");
    pngCount = pngs.length;
    if (pngCount === 0) {
      return {
        target,
        png_file: null,
        png_count: 0,
        page_size: pageSize,
        width_px: null,
        height_px: null,
        top_px: null,
        bottom_px: null,
        left_px: null,
        right_px: null,
        top_in: null,
        bottom_in: null,
        left_in: null,
        right_in: null,
        top_pct: null,
        bottom_pct: null,
        ink_span_pct: null,
        ink_bottom_pct: null,
        bottom_to_top_ratio: null,
        vertical_delta_in: null,
        abs_vertical_delta_in: null,
        status: "FAIL",
        recommendation: "MISSING_PNG",
        failures: ["No rendered PNG files found in target directory."],
      };
    }
    if (pngCount !== 1) {
      const namesRepr = `[${pngs.map((p) => `'${path.basename(p)}'`).join(", ")}]`;
      return {
        target,
        png_file: path.basename(pngs[0]),
        png_count: pngCount,
        page_size: pageSize,
        width_px: null,
        height_px: null,
        top_px: null,
        bottom_px: null,
        left_px: null,
        right_px: null,
        top_in: null,
        bottom_in: null,
        left_in: null,
        right_in: null,
        top_pct: null,
        bottom_pct: null,
        ink_span_pct: null,
        ink_bottom_pct: null,
        bottom_to_top_ratio: null,
        vertical_delta_in: null,
        abs_vertical_delta_in: null,
        status: "FAIL",
        recommendation: "TIGHTEN_TO_1_PAGE",
        failures: [`Expected exactly 1 PNG page, found ${pngCount}: ${namesRepr}.`],
      };
    }
    pngPath = pngs[0];
  } else {
    rejectLinks(target);
    if (stat === null || !stat.isFile()) {
      throw new Error(`Target path does not exist: ${path.basename(target)}`);
    }
    pngPath = target;
    pngCount = 1;
  }

  const { width: widthPx, height: heightPx, bbox } = measurePngInkBounds(pngPath, {
    inkThreshold,
  });
  if (bbox === null) {
    return {
      target,
      png_file: path.basename(pngPath),
      png_count: pngCount,
      page_size: pageSize,
      width_px: widthPx,
      height_px: heightPx,
      top_px: heightPx,
      bottom_px: heightPx,
      left_px: widthPx,
      right_px: widthPx,
      top_in: pyRound(pageHIn, 3),
      bottom_in: pyRound(pageHIn, 3),
      left_in: pyRound(pageWIn, 3),
      right_in: pyRound(pageWIn, 3),
      top_pct: 100.0,
      bottom_pct: 100.0,
      ink_span_pct: 0.0,
      ink_bottom_pct: 0.0,
      bottom_to_top_ratio: null,
      vertical_delta_in: 0.0,
      abs_vertical_delta_in: 0.0,
      status: "FAIL",
      recommendation: "BLANK_PAGE",
      failures: ["Rendered PNG contains no visible ink pixels."],
    };
  }

  const [leftPx, topPx, rightExcl, bottomExcl] = bbox;
  const rightPx = widthPx - rightExcl;
  const bottomPx = heightPx - bottomExcl;

  const topIn = (topPx / heightPx) * pageHIn;
  const bottomIn = (bottomPx / heightPx) * pageHIn;
  const leftIn = (leftPx / widthPx) * pageWIn;
  const rightIn = (rightPx / widthPx) * pageWIn;

  const topPct = (topPx / heightPx) * 100.0;
  const bottomPct = (bottomPx / heightPx) * 100.0;
  const inkSpanPct = ((bottomExcl - topPx) / heightPx) * 100.0;
  const inkBottomPct = (bottomExcl / heightPx) * 100.0;

  const ratio = topIn > 0 ? bottomIn / topIn : Number.POSITIVE_INFINITY;
  const deltaIn = bottomIn - topIn;
  const absDeltaIn = Math.abs(deltaIn);

  const failures: string[] = [];
  let recommendation = "PASS";

  if (topIn < minMarginIn) {
    failures.push(
      `top_in=${pyFormatFixed(topIn, 3)}in is below min_margin_in=${pyFormatFixed(minMarginIn, 2)}in.`,
    );
  }
  if (topIn > maxTopMarginIn) {
    failures.push(
      `top_in=${pyFormatFixed(topIn, 3)}in exceeds max_top_margin_in=${pyFormatFixed(maxTopMarginIn, 2)}in ` +
        "(vertical margins inflated; reduce margins toward baseline and add evidenced content).",
    );
  }
  if (bottomIn < minMarginIn) {
    failures.push(
      `bottom_in=${pyFormatFixed(bottomIn, 3)}in is below min_margin_in=${pyFormatFixed(minMarginIn, 2)}in.`,
    );
  }
  if (deltaIn < -maxBottomTighterThanTopIn) {
    failures.push(
      `bottom_in=${pyFormatFixed(bottomIn, 3)}in is tighter than top_in=${pyFormatFixed(topIn, 3)}in by ` +
        `${pyFormatFixed(-deltaIn, 3)}in (max allowed ${pyFormatFixed(maxBottomTighterThanTopIn, 2)}in).`,
    );
  }
  if (ratio > maxBottomToTopRatio) {
    failures.push(
      `bottom/top ratio=${pyFormatFixed(ratio, 2)}x exceeds max=${pyFormatFixed(maxBottomToTopRatio, 2)}x ` +
        `(top=${pyFormatFixed(topIn, 3)}in vs bottom=${pyFormatFixed(bottomIn, 3)}in).`,
    );
  }
  if (absDeltaIn > maxVerticalDeltaIn) {
    failures.push(
      `|bottom - top|=${pyFormatFixed(absDeltaIn, 3)}in exceeds max=${pyFormatFixed(maxVerticalDeltaIn, 2)}in ` +
        `(top=${pyFormatFixed(topIn, 3)}in vs bottom=${pyFormatFixed(bottomIn, 3)}in).`,
    );
  }

  if (failures.length > 0) {
    if (bottomIn < minMarginIn || deltaIn < -maxBottomTighterThanTopIn) {
      recommendation = "REDUCE_BOTTOM_CROWDING";
    } else if (topIn < minMarginIn) {
      recommendation = "ADJUST_TOP_MARGIN";
    } else if (topIn > maxTopMarginIn) {
      recommendation = "REDUCE_MARGINS_AND_ADD_CONTENT";
    } else if (deltaIn >= addContentDeltaIn) {
      recommendation = "ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE";
    } else {
      recommendation = "CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING";
    }
  }

  return {
    target,
    png_file: path.basename(pngPath),
    png_count: pngCount,
    page_size: pageSize,
    width_px: widthPx,
    height_px: heightPx,
    top_px: topPx,
    bottom_px: bottomPx,
    left_px: leftPx,
    right_px: rightPx,
    top_in: pyRound(topIn, 3),
    bottom_in: pyRound(bottomIn, 3),
    left_in: pyRound(leftIn, 3),
    right_in: pyRound(rightIn, 3),
    top_pct: pyRound(topPct, 2),
    bottom_pct: pyRound(bottomPct, 2),
    ink_span_pct: pyRound(inkSpanPct, 2),
    ink_bottom_pct: pyRound(inkBottomPct, 2),
    bottom_to_top_ratio: Number.isFinite(ratio) ? pyRound(ratio, 2) : null,
    vertical_delta_in: pyRound(deltaIn, 3),
    abs_vertical_delta_in: pyRound(absDeltaIn, 3),
    status: failures.length === 0 ? "PASS" : "FAIL",
    recommendation,
    failures,
  };
}
