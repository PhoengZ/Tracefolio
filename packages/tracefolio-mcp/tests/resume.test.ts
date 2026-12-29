import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { TracefolioError } from "../src/errors.js";
import {
  PAGE_SIZES_IN,
  checkResumeLayout,
  measurePngInkBounds,
} from "../src/png_layout.js";
import {
  SPACING_CEILINGS,
  auditDesignSpacing,
  checkLayoutForRole,
  getProfile,
  renderResume,
  saveProfile,
} from "../src/resume.js";
import { Workspace } from "../src/workspace.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

// IEEE CRC-32 table for writing synthetic valid PNG files in tests.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(chunkType: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(chunkType, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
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

interface SyntheticPngOptions {
  width: number;
  height: number;
  inkBox: readonly [number, number, number, number] | null;
  colorType?: 0 | 2 | 3 | 4 | 6;
  filterType?: 0 | 1 | 2 | 3 | 4;
  inkAlpha?: number;
  bgAlpha?: number;
}

function writeSyntheticPng(filePath: string, opts: SyntheticPngOptions): string {
  const colorType = opts.colorType ?? 2;
  const filterType = opts.filterType ?? 0;
  const inkAlpha = opts.inkAlpha ?? 255;
  const bgAlpha = opts.bgAlpha ?? 255;
  const { width, height, inkBox } = opts;

  const bppByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppByType[colorType];
  const stride = width * bpp;

  const scanlines: Buffer[] = [];
  let prevRaw = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const raw = new Uint8Array(stride);
    for (let x = 0; x < width; x++) {
      const isInk =
        inkBox !== null &&
        x >= inkBox[0] &&
        x < inkBox[2] &&
        y >= inkBox[1] &&
        y < inkBox[3];
      const off = x * bpp;
      if (colorType === 0) {
        raw[off] = isInk ? 20 : 255;
      } else if (colorType === 2) {
        const v = isInk ? 20 : 255;
        raw[off] = v;
        raw[off + 1] = v;
        raw[off + 2] = v;
      } else if (colorType === 3) {
        // Palette index 0 = white, index 1 = dark ink
        raw[off] = isInk ? 1 : 0;
      } else if (colorType === 4) {
        raw[off] = isInk ? 20 : 255;
        raw[off + 1] = isInk ? inkAlpha : bgAlpha;
      } else if (colorType === 6) {
        const v = isInk ? 20 : 255;
        raw[off] = v;
        raw[off + 1] = v;
        raw[off + 2] = v;
        raw[off + 3] = isInk ? inkAlpha : bgAlpha;
      }
    }

    const filtered = new Uint8Array(stride);
    if (filterType === 0) {
      filtered.set(raw);
    } else if (filterType === 1) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? raw[i - bpp] : 0;
        filtered[i] = (raw[i] - left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < stride; i++) {
        filtered[i] = (raw[i] - prevRaw[i]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? raw[i - bpp] : 0;
        filtered[i] = (raw[i] - ((left + prevRaw[i]) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? raw[i - bpp] : 0;
        const b = prevRaw[i];
        const c = i >= bpp ? prevRaw[i - bpp] : 0;
        filtered[i] = (raw[i] - paethPredictor(a, b, c)) & 0xff;
      }
    }

    scanlines.push(Buffer.concat([Buffer.from([filterType]), Buffer.from(filtered)]));
    prevRaw = raw;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
  ];
  if (colorType === 3) {
    // Index 0 = (255, 255, 255), Index 1 = (20, 20, 20)
    chunks.push(pngChunk("PLTE", Buffer.from([255, 255, 255, 20, 20, 20])));
  }
  chunks.push(pngChunk("IDAT", zlib.deflateSync(Buffer.concat(scanlines))));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));

  fs.writeFileSync(filePath, Buffer.concat(chunks));
  return filePath;
}

test("measurePngInkBounds decodes all 5 PNG color types and all 5 scanline filters", () => {
  const dir = makeTempDir("tf-png-matrix-");
  try {
    const expectedBox: readonly [number, number, number, number] = [12, 18, 70, 92];
    const colorTypes: ReadonlyArray<0 | 2 | 3 | 4 | 6> = [0, 2, 3, 4, 6];
    const filterTypes: ReadonlyArray<0 | 1 | 2 | 3 | 4> = [0, 1, 2, 3, 4];

    for (const colorType of colorTypes) {
      for (const filterType of filterTypes) {
        const png = writeSyntheticPng(
          path.join(dir, `ct${colorType}_f${filterType}.png`),
          {
            width: 85,
            height: 110,
            inkBox: expectedBox,
            colorType,
            filterType,
          },
        );
        const result = measurePngInkBounds(png);
        assert.deepEqual(result, {
          width: 85,
          height: 110,
          bbox: expectedBox,
        });
      }
    }

    // Transparent ink over white background (alpha=0) must composite to white (255) -> no ink
    const transparentPng = writeSyntheticPng(path.join(dir, "transparent_rgba.png"), {
      width: 40,
      height: 50,
      inkBox: [5, 5, 30, 40],
      colorType: 6,
      inkAlpha: 0,
      bgAlpha: 0,
    });
    assert.deepEqual(measurePngInkBounds(transparentPng), {
      width: 40,
      height: 50,
      bbox: null,
    });

    const transparentGrayPng = writeSyntheticPng(path.join(dir, "transparent_la.png"), {
      width: 40,
      height: 50,
      inkBox: [5, 5, 30, 40],
      colorType: 4,
      inkAlpha: 0,
      bgAlpha: 0,
    });
    assert.deepEqual(measurePngInkBounds(transparentGrayPng), {
      width: 40,
      height: 50,
      bbox: null,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("measurePngInkBounds rejects invalid, interlaced, or unsupported PNG files", () => {
  const dir = makeTempDir("tf-png-invalid-");
  try {
    const notPng = path.join(dir, "bad.png");
    fs.writeFileSync(notPng, Buffer.from("not-a-png"));
    assert.throws(() => measurePngInkBounds(notPng), /Not a valid PNG file/);

    // Interlaced PNG (interlace=1)
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    ihdr[12] = 1;
    const interlacedPath = path.join(dir, "interlaced.png");
    fs.writeFileSync(
      interlacedPath,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", ihdr),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    );
    assert.throws(() => measurePngInkBounds(interlacedPath), /Unsupported PNG format/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkResumeLayout passes balanced 1-page US-Letter resume with exact metrics", () => {
  const dir = makeTempDir("tf-layout-pass-");
  try {
    writeSyntheticPng(path.join(dir, "Candidate_CV_1.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 45, 805, 1050],
    });
    const metrics = checkResumeLayout(dir);
    assert.equal(metrics.status, "PASS");
    assert.equal(metrics.recommendation, "PASS");
    assert.equal(metrics.png_file, "Candidate_CV_1.png");
    assert.equal(metrics.png_count, 1);
    assert.equal(metrics.page_size, "us-letter");
    assert.equal(metrics.top_px, 45);
    assert.equal(metrics.bottom_px, 50);
    assert.equal(metrics.left_px, 45);
    assert.equal(metrics.right_px, 45);
    assert.equal(metrics.top_in, 0.45);
    assert.equal(metrics.bottom_in, 0.5);
    assert.equal(metrics.left_in, 0.45);
    assert.equal(metrics.right_in, 0.45);
    assert.equal(metrics.top_pct, 4.09);
    assert.equal(metrics.bottom_pct, 4.55);
    assert.equal(metrics.ink_span_pct, 91.36);
    assert.equal(metrics.ink_bottom_pct, 95.45);
    assert.equal(metrics.bottom_to_top_ratio, 1.11);
    assert.equal(metrics.vertical_delta_in, 0.05);
    assert.equal(metrics.abs_vertical_delta_in, 0.05);
    assert.deepEqual(metrics.failures, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkResumeLayout covers missing, multi-page, blank, tight, inflated, and asymmetric cases", () => {
  const dir = makeTempDir("tf-layout-cases-");
  try {
    // Missing PNG
    const emptyDir = path.join(dir, "empty");
    fs.mkdirSync(emptyDir);
    const missing = checkResumeLayout(emptyDir);
    assert.equal(missing.status, "FAIL");
    assert.equal(missing.recommendation, "MISSING_PNG");
    assert.equal(missing.png_count, 0);
    assert.equal(missing.png_file, null);

    // Two pages
    const twoPageDir = path.join(dir, "two");
    fs.mkdirSync(twoPageDir);
    writeSyntheticPng(path.join(twoPageDir, "Candidate_CV_1.png"), {
      width: 85,
      height: 110,
      inkBox: [5, 5, 80, 105],
    });
    writeSyntheticPng(path.join(twoPageDir, "Candidate_CV_2.png"), {
      width: 85,
      height: 110,
      inkBox: [5, 5, 80, 30],
    });
    const multi = checkResumeLayout(twoPageDir);
    assert.equal(multi.status, "FAIL");
    assert.equal(multi.recommendation, "TIGHTEN_TO_1_PAGE");
    assert.equal(multi.png_count, 2);
    assert.equal(multi.png_file, "Candidate_CV_1.png");
    assert.match(multi.failures[0], /\['Candidate_CV_1\.png', 'Candidate_CV_2\.png'\]/);

    // Blank page
    const blankPng = writeSyntheticPng(path.join(dir, "blank.png"), {
      width: 850,
      height: 1100,
      inkBox: null,
    });
    const blank = checkResumeLayout(blankPng);
    assert.equal(blank.status, "FAIL");
    assert.equal(blank.recommendation, "BLANK_PAGE");
    assert.equal(blank.top_in, 11.0);
    assert.equal(blank.left_in, 8.5);
    assert.equal(blank.bottom_to_top_ratio, null);

    // Inflated top margin
    const inflated = writeSyntheticPng(path.join(dir, "inflated.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 53, 805, 1048],
    });
    const inflatedMetrics = checkResumeLayout(inflated);
    assert.equal(inflatedMetrics.status, "FAIL");
    assert.equal(inflatedMetrics.recommendation, "REDUCE_MARGINS_AND_ADD_CONTENT");
    assert.ok(inflatedMetrics.failures.some((f) => f.includes("max_top_margin_in")));

    // Large bottom whitespace excess -> ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE
    const excess = writeSyntheticPng(path.join(dir, "excess.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 38, 805, 1025],
    });
    const excessMetrics = checkResumeLayout(excess);
    assert.equal(excessMetrics.status, "FAIL");
    assert.equal(excessMetrics.recommendation, "ADD_CONTENT_OR_INCREASE_VERTICAL_BALANCE");

    // Small bottom residual -> CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING
    const residual = writeSyntheticPng(path.join(dir, "residual.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 40, 805, 1034],
    });
    const residualMetrics = checkResumeLayout(residual);
    assert.equal(residualMetrics.status, "FAIL");
    assert.equal(residualMetrics.recommendation, "CALIBRATE_SYMMETRIC_MARGINS_OR_SPACING");

    // Tight bottom -> REDUCE_BOTTOM_CROWDING
    const tightBottom = writeSyntheticPng(path.join(dir, "tight_bottom.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 48, 805, 1080],
    });
    assert.equal(checkResumeLayout(tightBottom).recommendation, "REDUCE_BOTTOM_CROWDING");

    // Tight top only (bottom still >= min_margin and not tighter than top) -> ADJUST_TOP_MARGIN
    const tightTop = writeSyntheticPng(path.join(dir, "tight_top.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 20, 805, 1060], // top=0.20in, bottom=0.40in
    });
    assert.equal(checkResumeLayout(tightTop).recommendation, "ADJUST_TOP_MARGIN");

    // Zero top margin -> ratio is null (inf)
    const zeroTop = writeSyntheticPng(path.join(dir, "zero_top.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 0, 805, 1050],
    });
    const zeroTopMetrics = checkResumeLayout(zeroTop);
    assert.equal(zeroTopMetrics.bottom_to_top_ratio, null);
    assert.ok(zeroTopMetrics.failures.some((f) => f.includes("ratio=infx")));

    // Unsupported page size
    assert.throws(() => checkResumeLayout(blankPng, { pageSize: "legal" }), /Unsupported page_size/);
    assert.ok("a4" in PAGE_SIZES_IN);
    assert.throws(() => checkResumeLayout(path.join(dir, "missing.png")), /does not exist/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auditDesignSpacing enforces all hard ceilings and unit conversions", () => {
  assert.equal(Object.keys(SPACING_CEILINGS).length, 6);

  assert.deepEqual(auditDesignSpacing({ cv: { name: "No Design" } }), {
    status: "PASS",
    warnings: [],
    values: {},
  });

  const baseline = auditDesignSpacing({
    cv: { name: "Synthetic Candidate" },
    design: {
      page: { top_margin: "0.40in", bottom_margin: "1.0cm" }, // 1.0cm = 0.3937in <= 0.48in
      typography: { font_size: { body: "9pt" }, line_spacing: "4.5pt" }, // 4.5pt / 9pt = 0.50em
      section_titles: { space_above: "2.6mm" }, // 2.6mm = 0.26cm
      sections: { space_between_regular_entries: "0.44em" },
      entries: { highlights: { space_between_items: "0.10em" } },
    },
  });
  assert.equal(baseline.status, "PASS");
  assert.deepEqual(baseline.warnings, []);

  const inflated = auditDesignSpacing({
    cv: { name: "Synthetic Candidate" },
    design: {
      page: { top_margin: "0.55in", bottom_margin: "15mm" }, // 15mm = 0.59in > 0.48in
      typography: { font_size: { body: "10pt" }, line_spacing: "5.5pt" }, // 5.5pt/10pt = 0.55em > 0.50em
      section_titles: { space_above: "0.32cm" },
      sections: { space_between_regular_entries: "0.55em" },
      entries: { highlights: { space_between_items: "0.17em" } },
    },
  });
  assert.equal(inflated.status, "WARN");
  assert.equal(inflated.warnings.length, 6);
  assert.ok(inflated.warnings.some((w) => w.includes("design.page.top_margin=0.55in")));
  assert.ok(inflated.warnings.some((w) => w.includes("design.typography.line_spacing=5.5pt")));
  assert.ok(inflated.warnings.some((w) => w.includes("exceeds hard ceiling 0.26cm")));
});

test("getProfile and saveProfile round-trip objects and YAML strings with validation", () => {
  const dir = makeTempDir("tf-profile-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));

    const empty = getProfile(ws);
    assert.equal(empty.exists, false);
    assert.equal(empty.profile, null);
    assert.equal(empty.profile_path, ws.profilePath);

    const savedObj = saveProfile(ws, {
      basics: { name: "Synthetic Candidate", location: "Bangkok, ไทย" },
    });
    assert.equal(savedObj.status, "saved");
    assert.equal(savedObj.profile_path, ws.profilePath);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(ws.profilePath).mode & 0o777, 0o600);
    }

    const loadedObj = getProfile(ws);
    assert.equal(loadedObj.exists, true);
    assert.deepEqual(loadedObj.profile, {
      basics: { name: "Synthetic Candidate", location: "Bangkok, ไทย" },
    });

    const savedYaml = saveProfile(ws, "basics:\n  name: From YAML");
    assert.equal(savedYaml.status, "saved");
    assert.ok(fs.readFileSync(ws.profilePath, "utf8").endsWith("\n"));
    assert.deepEqual(getProfile(ws).profile, { basics: { name: "From YAML" } });

    // Non-mapping YAML string rejected
    assert.throws(
      () => saveProfile(ws, "- item1\n- item2\n"),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_profile",
    );
    // Invalid YAML syntax rejected
    assert.throws(
      () => saveProfile(ws, "basics: [unclosed"),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_profile",
    );
    // Non-object / non-string rejected
    assert.throws(
      () => saveProfile(ws, ["not-a-mapping"] as unknown as Record<string, unknown>),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_profile",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderResume and checkLayoutForRole enforce confinement, stale cleanup, and runner semantics", () => {
  const dir = makeTempDir("tf-render-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));

    const fakeRunner = (yamlPath: string, outDir: string): readonly [number, string] => {
      assert.ok(fs.existsSync(yamlPath));
      fs.writeFileSync(path.join(outDir, "CV.pdf"), Buffer.from("%PDF-1.4\n"));
      writeSyntheticPng(path.join(outDir, "CV_1.png"), {
        width: 850,
        height: 1100,
        inkBox: [45, 45, 805, 1052],
      });
      return [0, ""];
    };

    const rendered = renderResume(ws, {
      roleSlug: "AI-Engineer",
      rendercvYaml: "cv:\n  name: Synthetic Candidate\n",
      runner: fakeRunner,
    });
    assert.equal(rendered.status, "rendered");
    assert.equal(rendered.layout.status, "PASS");
    assert.equal(rendered.layout.top_in, 0.45);
    assert.equal(rendered.layout.bottom_in, 0.48);
    assert.equal(rendered.spacing_audit.status, "PASS");
    assert.equal(rendered.pdf_files.length, 1);
    assert.equal(rendered.png_files.length, 1);

    // Stale multi-page PNG + PDF + TYP cleaned before next render
    const outDir = path.join(ws.resumesDir, "Resume-AI-Engineer");
    writeSyntheticPng(path.join(outDir, "CV_2.png"), {
      width: 850,
      height: 1100,
      inkBox: [45, 45, 805, 300],
    });
    fs.writeFileSync(path.join(outDir, "stale.typ"), "// old\n");
    const rerendered = renderResume(ws, {
      roleSlug: "AI-Engineer",
      rendercvYaml: "cv:\n  name: Synthetic Candidate\n",
      runner: fakeRunner,
    });
    assert.equal(rerendered.layout.status, "PASS");
    assert.equal(rerendered.layout.png_count, 1);
    assert.equal(fs.existsSync(path.join(outDir, "stale.typ")), false);

    // checkLayoutForRole by roleSlug and absolute targetPath inside resumesDir
    const bySlug = checkLayoutForRole(ws, { roleSlug: "AI-Engineer" });
    assert.equal(bySlug.status, "PASS");
    const byTarget = checkLayoutForRole(ws, { targetPath: path.join(outDir, "CV_1.png") });
    assert.equal(byTarget.status, "PASS");

    // Slug escape & invalid slug rejected
    for (const badSlug of ["../escape", "AI/Engineer", "has space", "", "-starts-dash"]) {
      assert.throws(
        () =>
          renderResume(ws, {
            roleSlug: badSlug,
            rendercvYaml: "cv:\n  name: Test\n",
            runner: fakeRunner,
          }),
        (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
      );
    }

    // Path escape in checkLayoutForRole rejected
    const outsidePng = writeSyntheticPng(path.join(dir, "outside.png"), {
      width: 85,
      height: 110,
      inkBox: [5, 5, 80, 105],
    });
    assert.throws(
      () => checkLayoutForRole(ws, { targetPath: outsidePng }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
    assert.throws(
      () => checkLayoutForRole(ws, { targetPath: "relative/path.png" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
    assert.throws(
      () => checkLayoutForRole(ws, {}),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () => checkLayoutForRole(ws, { roleSlug: "NonExistent-Role" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "not_found",
    );

    // Page size mismatch & missing cv rejected
    assert.throws(
      () =>
        renderResume(ws, {
          roleSlug: "SWE",
          rendercvYaml: "cv:\n  name: Test\ndesign:\n  page:\n    size: a4\n",
          pageSize: "us-letter",
          runner: fakeRunner,
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_yaml",
    );
    assert.throws(
      () =>
        renderResume(ws, {
          roleSlug: "SWE",
          rendercvYaml: "design:\n  theme: classic\n",
          runner: fakeRunner,
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_yaml",
    );

    // Runner non-zero exit code -> rendercv_failed
    assert.throws(
      () =>
        renderResume(ws, {
          roleSlug: "SWE",
          rendercvYaml: "cv:\n  name: Test\n",
          runner: () => [2, "typst syntax error"],
        }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "rendercv_failed" && err.exitCode === 4,
    );

    // Missing external rendercv CLI -> rendercv_not_installed (exitCode 3)
    assert.throws(
      () =>
        renderResume(ws, {
          roleSlug: "SWE",
          rendercvYaml: "cv:\n  name: Test\n",
          rendercvCommand: "definitely-nonexistent-rendercv-binary-xyz",
        }),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "rendercv_not_installed" &&
        err.exitCode === 3,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildRawPng(
  width: number,
  height: number,
  colorType: number,
  idatPayload: Buffer,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idatPayload),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("security: PNG decoder rejects zero-dimension, oversized-dimension, and zlib decompression bomb without path leaks", () => {
  const dir = makeTempDir("tf-png-sec-");
  try {
    // 1. Zero-dimension PNG (width=0, height=10)
    const zeroDimPath = path.join(dir, "zero_dim.png");
    fs.writeFileSync(zeroDimPath, buildRawPng(0, 10, 2, zlib.deflateSync(Buffer.alloc(10))));
    assert.throws(
      () => measurePngInkBounds(zeroDimPath),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "invalid_png" &&
        !err.safeMessage.includes(dir),
    );

    // 2. Oversized dimension PNG (> 16384 width)
    const hugeWidthPath = path.join(dir, "huge_width.png");
    fs.writeFileSync(hugeWidthPath, buildRawPng(20000, 10, 2, zlib.deflateSync(Buffer.alloc(16))));
    assert.throws(
      () => measurePngInkBounds(hugeWidthPath),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "invalid_png" &&
        !err.safeMessage.includes(dir),
    );

    // 3. Oversized total pixel count (10000 x 5000 = 50_000_000 > 40_000_000)
    const hugePixelsPath = path.join(dir, "huge_pixels.png");
    fs.writeFileSync(
      hugePixelsPath,
      buildRawPng(10000, 5000, 0, zlib.deflateSync(Buffer.alloc(16))),
    );
    assert.throws(
      () => measurePngInkBounds(hugePixelsPath),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "invalid_png" &&
        !err.safeMessage.includes(dir),
    );

    // 4. Zlib decompression bomb (small 10x10 header -> expectedLen=310, but IDAT inflates to 256 KiB)
    const bombPath = path.join(dir, "zlib_bomb.png");
    const bombIdat = zlib.deflateSync(Buffer.alloc(256 * 1024));
    fs.writeFileSync(bombPath, buildRawPng(10, 10, 2, bombIdat));
    assert.throws(
      () => measurePngInkBounds(bombPath),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "invalid_png" &&
        !err.safeMessage.includes(dir),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("security: symlinked PNG inside resume folder is rejected with unsafe_root", () => {
  const dir = makeTempDir("tf-png-symlink-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const roleDir = path.join(ws.resumesDir, "Resume-LinkCheck");
    fs.mkdirSync(roleDir, { recursive: true });

    const outsidePng = writeSyntheticPng(path.join(dir, "outside_secret.png"), {
      width: 85,
      height: 110,
      inkBox: [5, 5, 80, 105],
    });
    const linkedPng = path.join(roleDir, "escaped.png");

    try {
      fs.symlinkSync(outsidePng, linkedPng, "file");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM" && process.platform === "win32") {
        // Non-admin Windows without Developer Mode still allows directory junctions.
        const outsideDir = path.join(dir, "outside_dir");
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.symlinkSync(outsideDir, linkedPng, "junction");
      } else {
        throw err;
      }
    }

    assert.throws(
      () => checkResumeLayout(roleDir),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
    assert.throws(
      () => checkLayoutForRole(ws, { roleSlug: "LinkCheck" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("security: rendercv_failed sanitizes stderr to prevent path, email, and secret leaks", () => {
  const dir = makeTempDir("tf-stderr-sec-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    assert.throws(
      () =>
        renderResume(ws, {
          roleSlug: "SecCheck",
          rendercvYaml: "cv:\n  name: Test\n",
          runner: () => [
            1,
            "Failed reading C:\\Users\\secret\\resume.yaml for alice@example.com with token sk-1234567890abcdef12345",
          ],
        }),
      (err: unknown) => {
        if (!(err instanceof TracefolioError)) return false;
        assert.equal(err.code, "rendercv_failed");
        assert.equal(err.exitCode, 4);
        assert.ok(!err.safeMessage.includes("C:\\Users\\secret"));
        assert.ok(!err.safeMessage.includes("alice@example.com"));
        assert.ok(!err.safeMessage.includes("sk-1234567890abcdef12345"));
        assert.ok(err.safeMessage.includes("[REDACTED_ABSOLUTE_PATH]"));
        assert.ok(err.safeMessage.includes("[REDACTED_EMAIL]"));
        assert.ok(err.safeMessage.includes("[REDACTED_CREDENTIAL]"));
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
