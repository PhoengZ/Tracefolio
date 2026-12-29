import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";

const PAGE_SIZES_IN: Record<string, [number, number]> = {
  "us-letter": [8.5, 11.0],
  a4: [8.2677, 11.6929],
};

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngGrayscale(filePath: string): {
  width: number;
  height: number;
  grayRows: Uint8Array[];
} {
  const data = fs.readFileSync(filePath);
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Not a valid PNG file: ${filePath}`);
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const palette: Array<[number, number, number]> = [];
  const idatChunks: Buffer[] = [];

  while (pos + 8 <= data.length) {
    const length = data.readUInt32BE(pos);
    const chunkType = data.subarray(pos + 4, pos + 8).toString("ascii");
    pos += 8;
    const chunkData = data.subarray(pos, pos + length);
    pos += length + 4; // skip CRC
    if (chunkType === "IHDR") {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
    } else if (chunkType === "PLTE") {
      for (let i = 0; i < chunkData.length; i += 3) {
        palette.push([chunkData[i], chunkData[i + 1], chunkData[i + 2]]);
      }
    } else if (chunkType === "IDAT") {
      idatChunks.push(chunkData);
    } else if (chunkType === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})`);
  }
  const channelsByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!bpp) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));

  let prev = new Uint8Array(stride);
  const grayRows: Uint8Array[] = [];
  let offset = 0;

  for (let y = 0; y < height; y++) {
    const filterType = raw[offset++];
    const row = new Uint8Array(raw.subarray(offset, offset + stride));
    offset += stride;

    if (filterType === 1) {
      for (let i = bpp; i < stride; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
    } else if (filterType === 2) {
      for (let i = 0; i < stride; i++) row[i] = (row[i] + prev[i]) & 0xff;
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
      throw new Error(`Unsupported PNG filter type ${filterType}`);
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
        const [r, g, b] = palette[row[x]];
        gray[x] = (77 * r + 150 * g + 29 * b) >> 8;
      }
    } else if (colorType === 4) {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const gVal = row[x * 2];
        const alpha = row[x * 2 + 1];
        gray[x] = Math.floor((gVal * alpha + 255 * (255 - alpha)) / 255);
      }
    } else {
      gray = new Uint8Array(width);
      for (let x = 0; x < width; x++) {
        const idx = x * 4;
        const lum = (77 * row[idx] + 150 * row[idx + 1] + 29 * row[idx + 2]) >> 8;
        const alpha = row[idx + 3];
        gray[x] = Math.floor((lum * alpha + 255 * (255 - alpha)) / 255);
      }
    }
    grayRows.push(gray);
  }

  return { width, height, grayRows };
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

export function checkResumeLayout(targetPath: string, pageSize = "us-letter", inkThreshold = 245) {
  const dims = PAGE_SIZES_IN[pageSize];
  if (!dims) {
    throw new Error(`Unsupported page_size=${pageSize}`);
  }
  const [pageWIn, pageHIn] = dims;
  const stat = fs.statSync(targetPath);
  let pngPath = targetPath;
  if (stat.isDirectory()) {
    const pngs = fs
      .readdirSync(targetPath)
      .filter((f) => f.toLowerCase().endsWith(".png"))
      .sort();
    if (pngs.length !== 1) {
      return {
        png_count: pngs.length,
        status: "FAIL",
        recommendation: pngs.length === 0 ? "MISSING_PNG" : "TIGHTEN_TO_1_PAGE",
      };
    }
    pngPath = path.join(targetPath, pngs[0]);
  }

  const { width, height, grayRows } = decodePngGrayscale(pngPath);
  let top: number | null = null;
  let bottom: number | null = null;
  let left = width;
  let right = -1;

  for (let y = 0; y < height; y++) {
    const row = grayRows[y];
    let rowMin = 255;
    for (let x = 0; x < width; x++) {
      if (row[x] < rowMin) rowMin = row[x];
    }
    if (rowMin < inkThreshold) {
      if (top === null) top = y;
      bottom = y;
      for (let x = 0; x < width; x++) {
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
    return {
      png_file: path.basename(pngPath),
      width_px: width,
      height_px: height,
      status: "FAIL",
      recommendation: "BLANK_PAGE",
    };
  }

  const leftPx = left;
  const topPx = top;
  const rightExcl = right + 1;
  const bottomExcl = bottom + 1;
  const rightPx = width - rightExcl;
  const bottomPx = height - bottomExcl;

  const topIn = (topPx / height) * pageHIn;
  const bottomIn = (bottomPx / height) * pageHIn;
  const leftIn = (leftPx / width) * pageWIn;
  const rightIn = (rightPx / width) * pageWIn;
  const ratio = topIn > 0 ? bottomIn / topIn : Number.POSITIVE_INFINITY;
  const deltaIn = bottomIn - topIn;
  const absDeltaIn = Math.abs(deltaIn);

  const failures: string[] = [];
  if (topIn < 0.32) failures.push("top_in_low");
  if (topIn > 0.5) failures.push("top_in_high");
  if (bottomIn < 0.32) failures.push("bottom_in_low");
  if (deltaIn < -0.12) failures.push("bottom_tighter_than_top");
  if (ratio > 1.45) failures.push("ratio_high");
  if (absDeltaIn > 0.22) failures.push("delta_high");

  return {
    png_file: path.basename(pngPath),
    width_px: width,
    height_px: height,
    top_px: topPx,
    bottom_px: bottomPx,
    left_px: leftPx,
    right_px: rightPx,
    top_in: roundTo(topIn, 3),
    bottom_in: roundTo(bottomIn, 3),
    left_in: roundTo(leftIn, 3),
    right_in: roundTo(rightIn, 3),
    bottom_to_top_ratio: Number.isFinite(ratio) ? roundTo(ratio, 2) : null,
    vertical_delta_in: roundTo(deltaIn, 3),
    abs_vertical_delta_in: roundTo(absDeltaIn, 3),
    status: failures.length === 0 ? "PASS" : "FAIL",
  };
}
