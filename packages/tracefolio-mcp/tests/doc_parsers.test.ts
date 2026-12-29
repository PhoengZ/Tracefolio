import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { LimitsSchema, SourceRouteSchema, SnapshotScopeSchema } from "../src/contracts/index.js";
import { TracefolioError } from "../src/errors.js";
import { createPrivacyPolicy } from "../src/privacy.js";
import type { SourceRequest } from "../src/sources/base.js";
import {
  collectDeltas,
  splitLinesKeepEnds,
  unifiedDiff,
  type FileChange,
} from "../src/sources/changes.js";
import {
  filterChangedCells,
  normalizeNotebook,
  normalizeText,
} from "../src/sources/notebooks.js";
import {
  isDocumentArtifact,
  isPdf,
  normalizePdf,
  truncatePdfUtf8,
} from "../src/sources/pdfs.js";

function buildSyntheticPdf(pages: string[], options?: { encrypted?: boolean }): Buffer {
  const escapePdfStr = (s: string): string =>
    s.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");

  const pageObjNums: number[] = [];
  const objects: Buffer[] = [];

  // 1: Catalog, 2: Pages, 3: Font
  // Pages start at object 4 (pairs of Page + Contents)
  for (let i = 0; i < pages.length; i++) {
    pageObjNums.push(4 + i * 2);
  }
  const kidsRef = pageObjNums.map((n) => `${n} 0 R`).join(" ");
  objects.push(Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "ascii"));
  objects.push(
    Buffer.from(`2 0 obj << /Type /Pages /Kids [${kidsRef}] /Count ${pages.length} >> endobj\n`, "ascii"),
  );
  objects.push(
    Buffer.from("3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n", "ascii"),
  );

  for (let i = 0; i < pages.length; i++) {
    const pageNum = 4 + i * 2;
    const contentNum = pageNum + 1;
    const pageText = pages[i];
    const stream = pageText
      ? Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapePdfStr(pageText)}) Tj ET`, "latin1")
      : Buffer.from("", "ascii");
    objects.push(
      Buffer.from(
        `${pageNum} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >> endobj\n`,
        "ascii",
      ),
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`${contentNum} 0 obj << /Length ${stream.byteLength} >> stream\n`, "ascii"),
        stream,
        Buffer.from("\nendstream endobj\n", "ascii"),
      ]),
    );
  }

  let encryptRef = "";
  if (options?.encrypted) {
    const encNum = 4 + pages.length * 2;
    // Standard Security Handler V=1, R=2 with non-empty user/owner password hashes
    const oHex = "01".repeat(32);
    const uHex = "02".repeat(32);
    objects.push(
      Buffer.from(
        `${encNum} 0 obj << /Filter /Standard /V 1 /R 2 /O <${oHex}> /U <${uHex}> /P -4 >> endobj\n`,
        "ascii",
      ),
    );
    encryptRef = ` /Encrypt ${encNum} 0 R /ID [<0123456789ABCDEF> <0123456789ABCDEF>]`;
  }

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "ascii")];
  let offset = chunks[0].byteLength;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(obj);
    offset += obj.byteLength;
  }
  const xrefPos = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer << /Size ${offsets.length} /Root 1 0 R${encryptRef} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "ascii"));
  return Buffer.concat(chunks);
}

function makeRequest(overrides: Partial<SourceRequest> = {}): SourceRequest {
  return {
    project_id: "demo-proj",
    source: SourceRouteSchema.parse({
      source_id: "main",
      kind: "local_git",
      root_path: "/synthetic/repo",
      include_paths: ["**"],
    }),
    locator: "/synthetic/repo",
    limits: LimitsSchema.parse({}),
    policy: createPrivacyPolicy(["topsecret-token"], "redaction-v2"),
    owner_emails: new Set(["owner@example.test"]),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: SnapshotScopeSchema.parse({}),
    ...overrides,
  };
}

// ============================================================================
// PDF tests
// ============================================================================

test("isPdf and isDocumentArtifact match extensions case-insensitively", () => {
  assert.equal(isPdf("docs/report.pdf"), true);
  assert.equal(isPdf("DOCS/REPORT.PDF"), true);
  assert.equal(isPdf("notebooks/eval.ipynb"), false);
  assert.equal(isPdf("src/main.py"), false);

  assert.equal(isDocumentArtifact("docs/report.pdf"), true);
  assert.equal(isDocumentArtifact("docs/REPORT.PDF"), true);
  assert.equal(isDocumentArtifact("nb/work.ipynb"), true);
  assert.equal(isDocumentArtifact("nb/WORK.IPYNB"), true);
  assert.equal(isDocumentArtifact("README.md"), false);
});

test("truncatePdfUtf8 respects byte budget and drops incomplete UTF-8 tails cleanly", () => {
  const marker = "\n# [pdf-text-v1 truncated to byte budget]\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");

  // 3-byte Thai chars + 4-byte emoji
  const text = "aกข🚀z";
  // Byte layout: 'a' (0), 'ก' (1..3), 'ข' (4..6), '🚀' (7..10), 'z' (11)
  for (let keep = 0; keep <= 12; keep++) {
    const budget = markerBytes + keep;
    const out = truncatePdfUtf8(text, budget);
    assert.ok(out.endsWith(marker));
    assert.equal(out.includes("\uFFFD"), false, `unexpected U+FFFD at keep=${keep}`);
    assert.ok(Buffer.byteLength(out, "utf8") <= budget);
  }
  assert.equal(truncatePdfUtf8(text, markerBytes + 0), marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 1), "a" + marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 2), "a" + marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 3), "a" + marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 4), "aก" + marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 10), "aกข" + marker);
  assert.equal(truncatePdfUtf8(text, markerBytes + 11), "aกข🚀" + marker);
  // Budget smaller than marker returns marker alone (keep=0)
  assert.equal(truncatePdfUtf8(text, 5), marker);
});

test("normalizePdf extracts single-page and multi-page text, skipping empty pages and stripping NUL", async () => {
  const limits = LimitsSchema.parse({});
  const single = buildSyntheticPdf(["Evaluated router on 100 cases: pass rate 82.0%"]);
  const [text1, meta1] = await normalizePdf(single, limits);
  assert.deepEqual(meta1, { normalization: "pdf-text-v1" });
  assert.equal(text1, "# pdf-text-v1 page 1\nEvaluated router on 100 cases: pass rate 82.0%\n");

  // Multi-page with blank page 2 and NUL byte in page 3
  const multi = buildSyntheticPdf(["First page metrics", "", "Third\x00 page summary"]);
  const [text2, meta2] = await normalizePdf(multi, limits);
  assert.deepEqual(meta2, { normalization: "pdf-text-v1" });
  assert.equal(text2, "# pdf-text-v1 page 1\nFirst page metrics\n\n# pdf-text-v1 page 3\nThird page summary\n");
});

test("normalizePdf does not detach caller Uint8Array/Buffer", async () => {
  const limits = LimitsSchema.parse({});
  const pdf = new Uint8Array(buildSyntheticPdf(["Reusable buffer check"]));
  const [a] = await normalizePdf(pdf, limits);
  const [b] = await normalizePdf(pdf, limits);
  assert.equal(a, b);
  assert.ok(pdf.byteLength > 0);
});

test("normalizePdf enforces raw budget, text truncation, and fullContent bypass", async () => {
  const pdf = buildSyntheticPdf(
    Array.from({ length: 8 }, (_, i) => `Page ${i + 1}: Measured throughput 500 req/s on held-out cases`),
  );

  // Raw byte budget exceeded
  const tinyRawLimits = LimitsSchema.parse({ max_notebook_bytes: 50 });
  await assert.rejects(
    () => normalizePdf(pdf, tinyRawLimits),
    (err: unknown) => err instanceof TracefolioError && err.code === "content_budget" && err.exitCode === 3,
  );

  // Normalized text budget triggers truncation
  const smallTextLimits = LimitsSchema.parse({ max_text_file_bytes: 180 });
  const [truncated, meta] = await normalizePdf(pdf, smallTextLimits);
  assert.deepEqual(meta, { normalization: "pdf-text-v1" });
  assert.ok(truncated.includes("[pdf-text-v1 truncated to byte budget]"));
  assert.ok(Buffer.byteLength(truncated, "utf8") <= smallTextLimits.max_text_file_bytes);

  // fullContent bypasses both budgets
  const [full] = await normalizePdf(pdf, tinyRawLimits, { fullContent: true });
  assert.equal(full.includes("[pdf-text-v1 truncated to byte budget]"), false);
  assert.ok(full.includes("Page 8: Measured throughput 500 req/s"));
});

test("normalizePdf stops page extraction early once byte budget is exceeded", async () => {
  // Build a 4-page PDF where pages 1-3 are valid text (> 180 bytes total)
  // and page 4 has an invalid /Parent / broken stream reference that fails if visited.
  const escapePdfStr = (s: string): string =>
    s.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const goodPages = [
    "Page 1: Measured throughput 500 req/s on held-out cases",
    "Page 2: Measured latency 12.4 ms on held-out cases",
    "Page 3: Measured accuracy 94.2% on held-out cases",
  ];
  const objects: Buffer[] = [
    Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "ascii"),
    Buffer.from("2 0 obj << /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R] /Count 4 >> endobj\n", "ascii"),
    Buffer.from("3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n", "ascii"),
  ];
  for (let i = 0; i < goodPages.length; i++) {
    const pageNum = 4 + i * 2;
    const contentNum = pageNum + 1;
    const stream = Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapePdfStr(goodPages[i])}) Tj ET`, "latin1");
    objects.push(
      Buffer.from(
        `${pageNum} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >> endobj\n`,
        "ascii",
      ),
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`${contentNum} 0 obj << /Length ${stream.byteLength} >> stream\n`, "ascii"),
        stream,
        Buffer.from("\nendstream endobj\n", "ascii"),
      ]),
    );
  }
  // Object 10 is NOT a valid Page dictionary (triggers error if page 4 is fetched)
  objects.push(Buffer.from("10 0 obj null endobj\n", "ascii"));

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "ascii")];
  let offset = chunks[0].byteLength;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(obj);
    offset += obj.byteLength;
  }
  const xrefPos = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "ascii"));
  const adversarialPdf = Buffer.concat(chunks);

  // Confirm page 4 would indeed fail under fullContent: true
  await assert.rejects(
    () => normalizePdf(adversarialPdf, LimitsSchema.parse({}), { fullContent: true }),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_pdf",
  );

  // Under small max_text_file_bytes, extraction MUST stop before page 4 and match exact truncation
  const smallLimits = LimitsSchema.parse({ max_text_file_bytes: 180 });
  const [truncated, meta] = await normalizePdf(adversarialPdf, smallLimits);
  assert.deepEqual(meta, { normalization: "pdf-text-v1" });
  const expectedFull = goodPages.map((t, i) => `# pdf-text-v1 page ${i + 1}\n${t}\n`).join("\n");
  assert.equal(truncated, truncatePdfUtf8(expectedFull, 180));
});

test("normalizePdf maps encrypted, malformed, and empty-text PDFs to exact TracefolioError codes", async () => {
  const limits = LimitsSchema.parse({});

  // Malformed PDF & empty buffer
  await assert.rejects(
    () => normalizePdf(Buffer.from("%PDF-1.4 corrupted-garbage", "ascii"), limits),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_pdf" && err.exitCode === 3,
  );
  await assert.rejects(
    () => normalizePdf(Buffer.alloc(0), limits),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_pdf" && err.exitCode === 3,
  );

  // Valid PDF with blank page (no extractable text)
  const emptyPdf = buildSyntheticPdf([""]);
  await assert.rejects(
    () => normalizePdf(emptyPdf, limits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "pdf_no_extractable_text" && err.exitCode === 3,
  );

  // Encrypted PDF
  const encryptedPdf = buildSyntheticPdf(["Secret report"], { encrypted: true });
  await assert.rejects(
    () => normalizePdf(encryptedPdf, limits),
    (err: unknown) => err instanceof TracefolioError && err.code === "pdf_encrypted" && err.exitCode === 3,
  );
});

test("normalizePdf writes zero bytes to stdout across valid, encrypted, empty, and malformed PDFs", async () => {
  const limits = LimitsSchema.parse({});
  let stdoutWrites = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdoutWrites += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;

  try {
    await normalizePdf(buildSyntheticPdf(["Clean stdout test"]), limits);
    await normalizePdf(Buffer.from("%PDF-1.4 broken"), limits).catch(() => undefined);
    await normalizePdf(buildSyntheticPdf([""]), limits).catch(() => undefined);
    await normalizePdf(buildSyntheticPdf(["x"], { encrypted: true }), limits).catch(() => undefined);
  } finally {
    process.stdout.write = origWrite;
  }

  assert.equal(stdoutWrites, "");
});

// ============================================================================
// Notebook & normalizeText tests
// ============================================================================

test("normalizeNotebook extracts code and markdown cells, strips outputs/metadata, and skips raw cells", () => {
  const raw = JSON.stringify({
    cells: [
      {
        cell_type: "code",
        source: ["x = 1\n", "y = 2"],
        outputs: [{ text: "SECRET_OUTPUT" }],
        metadata: { secret: "META_SECRET" },
      },
      {
        cell_type: "raw",
        source: ["raw cell ignored"],
      },
      {
        cell_type: "markdown",
        source: "# Heading",
        attachments: { img: "ATTACH_SECRET" },
      },
      {
        cell_type: "code",
        // missing source defaults to [] -> ""
      },
    ],
    metadata: { secret: "ROOT_SECRET" },
  });

  const result = normalizeNotebook(raw);
  assert.equal(result.text.includes("SECRET"), false);
  assert.equal(result.text.includes("raw cell ignored"), false);
  assert.equal(
    result.text,
    [
      "# notebook-source-v1 cell 0 (code)\nx = 1\ny = 2\n",
      "# notebook-source-v1 cell 2 (markdown)\n# Heading\n",
      "# notebook-source-v1 cell 3 (code)\n\n",
    ].join("\n"),
  );
  assert.deepEqual(result.cells, [
    {
      cell_index: 0,
      cell_type: "code",
      source_digest: createHash("sha256").update("x = 1\ny = 2", "utf8").digest("hex"),
    },
    {
      cell_index: 2,
      cell_type: "markdown",
      source_digest: createHash("sha256").update("# Heading", "utf8").digest("hex"),
    },
    {
      cell_index: 3,
      cell_type: "code",
      source_digest: createHash("sha256").update("", "utf8").digest("hex"),
    },
  ]);
});

test("normalizeNotebook rejects malformed structures with invalid_notebook", () => {
  const badInputs = [
    "{malformed",
    "[]",
    "null",
    JSON.stringify({}),
    JSON.stringify({ cells: "not-array" }),
    JSON.stringify({ cells: ["not-dict"] }),
    JSON.stringify({ cells: [{ cell_type: "code", source: null }] }),
    JSON.stringify({ cells: [{ cell_type: "code", source: [123] }] }),
    JSON.stringify({ cells: [{ cell_type: "code", source: 42 }] }),
    '{"cells":[{"cell_type":"code","source":"\\ud800"}]}',
    '{"cells":[{"cell_type":"markdown","source":["ok","\\udfff"]}]}',
  ];
  for (const input of badInputs) {
    assert.throws(
      () => normalizeNotebook(input),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_notebook" && err.exitCode === 3,
    );
  }
  // Valid surrogate pair (emoji 🚀) must still succeed
  const validPair = normalizeNotebook('{"cells":[{"cell_type":"code","source":"\\ud83d\\ude80"}]}');
  assert.equal(validPair.text, "# notebook-source-v1 cell 0 (code)\n🚀\n");
});

test("normalizeText handles PDF delegation, UTF-8-SIG, UTF-16LE/BE BOM, UTF-32 rejection, binary NUL, and budgets", async () => {
  const limits = LimitsSchema.parse({});

  // PDF delegation
  const [pdfText, pdfMeta] = await normalizeText(buildSyntheticPdf(["Delegated PDF"]), "docs/R.PDF", limits);
  assert.deepEqual(pdfMeta, { normalization: "pdf-text-v1" });
  assert.ok(pdfText.includes("Delegated PDF"));

  // UTF-8 with BOM (utf-8-sig)
  const utf8Sig = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello สวัสดี\n", "utf8")]);
  const [tSig, mSig] = await normalizeText(utf8Sig, "src/app.ts", limits);
  assert.equal(tSig, "hello สวัสดี\n");
  assert.deepEqual(mSig, {});

  // UTF-16LE with BOM
  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("alpha=1\n", "utf16le")]);
  const [tLe, mLe] = await normalizeText(utf16Le, "notes.txt", limits);
  assert.equal(tLe, "alpha=1\n");
  assert.deepEqual(mLe, {});

  // UTF-16BE with BOM
  const leBytes = Buffer.from("beta=2\n", "utf16le");
  const beBytes = Buffer.alloc(leBytes.byteLength);
  for (let i = 0; i < leBytes.byteLength; i += 2) {
    beBytes[i] = leBytes[i + 1];
    beBytes[i + 1] = leBytes[i];
  }
  const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBytes]);
  const [tBe] = await normalizeText(utf16Be, "notes.txt", limits);
  assert.equal(tBe, "beta=2\n");

  // UTF-32LE and UTF-32BE BOMs must NOT decode as UTF-16 -> rejected as binary NUL
  const utf32Le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
  await assert.rejects(
    () => normalizeText(utf32Le, "notes.txt", limits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "content_budget_or_binary" && err.exitCode === 3,
  );
  const utf32Be = Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]);
  await assert.rejects(
    () => normalizeText(utf32Be, "notes.txt", limits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "content_budget_or_binary" && err.exitCode === 3,
  );

  // Invalid UTF-8 bytes
  await assert.rejects(
    () => normalizeText(Buffer.from([0x80, 0xff, 0xfe]), "bad.txt", limits),
    (err: unknown) => err instanceof TracefolioError && err.code === "non_utf8_content" && err.exitCode === 3,
  );

  // Oversized text file
  const smallLimits = LimitsSchema.parse({ max_text_file_bytes: 64, max_notebook_bytes: 512 });
  await assert.rejects(
    () => normalizeText(Buffer.from("x".repeat(65), "utf8"), "big.py", smallLimits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "content_budget_or_binary" && err.exitCode === 3,
  );

  // Oversized UTF-16LE file (> maximum * 2 + 2) rejected without decoding, bypassed when fullContent=true
  const bigUtf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a".repeat(100), "utf16le")]);
  await assert.rejects(
    () => normalizeText(bigUtf16Le, "big16.txt", smallLimits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "content_budget_or_binary" && err.exitCode === 3,
  );
  const [fullUtf16] = await normalizeText(bigUtf16Le, "big16.txt", smallLimits, { fullContent: true });
  assert.equal(fullUtf16, "a".repeat(100));

  // Notebook with huge output fits in max_notebook_bytes and normalizes within max_text_file_bytes
  const nbBigOut = Buffer.from(
    JSON.stringify({
      cells: [{ cell_type: "code", source: ["k = 1"], outputs: [{ text: "z".repeat(200) }] }],
    }),
    "utf8",
  );
  const [nbText, nbMeta] = await normalizeText(nbBigOut, "eval.ipynb", smallLimits);
  assert.equal(nbMeta.normalization, "notebook-source-v1");
  assert.ok(nbText.includes("k = 1"));

  // Notebook whose normalized source exceeds max_text_file_bytes
  const nbBigSrc = Buffer.from(
    JSON.stringify({
      cells: [{ cell_type: "code", source: ["x = '" + "a".repeat(80) + "'"] }],
    }),
    "utf8",
  );
  await assert.rejects(
    () => normalizeText(nbBigSrc, "eval.ipynb", smallLimits),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "normalized_text_budget" && err.exitCode === 3,
  );

  // fullContent bypasses budgets
  const [fullNb] = await normalizeText(nbBigSrc, "eval.ipynb", smallLimits, { fullContent: true });
  assert.ok(fullNb.includes("a".repeat(80)));
});

test("filterChangedCells returns unchanged cells fallback and filters prior digests", () => {
  const c0 = { cell_index: 0, cell_type: "code" as const, source_digest: "aaa" };
  const c1 = { cell_index: 1, cell_type: "markdown" as const, source_digest: "bbb" };
  const c1Changed = { cell_index: 1, cell_type: "markdown" as const, source_digest: "ccc" };

  assert.deepEqual(filterChangedCells({}, { normalization: "notebook-source-v1", cells: [c0] }), {
    normalization: "notebook-source-v1",
    cells: [c0],
  });
  assert.deepEqual(
    filterChangedCells(
      { normalization: "notebook-source-v1", cells: [c0, c1] },
      { normalization: "notebook-source-v1", cells: [c0, c1Changed] },
    ),
    { normalization: "notebook-source-v1", cells: [c1Changed] },
  );
  // No changed cells -> falls back to first cell of afterMeta
  assert.deepEqual(
    filterChangedCells(
      { normalization: "notebook-source-v1", cells: [c0, c1] },
      { normalization: "notebook-source-v1", cells: [c0, c1] },
    ),
    { normalization: "notebook-source-v1", cells: [c0] },
  );
});

// ============================================================================
// Unified Diff & collectDeltas tests
// ============================================================================

test("splitLinesKeepEnds matches Python str.splitlines(True)", () => {
  assert.deepEqual(splitLinesKeepEnds(""), []);
  assert.deepEqual(splitLinesKeepEnds("a"), ["a"]);
  assert.deepEqual(splitLinesKeepEnds("a\n"), ["a\n"]);
  assert.deepEqual(splitLinesKeepEnds("a\r\nb\rc\n\n"), ["a\r\n", "b\r", "c\n", "\n"]);
});

test("unifiedDiff matches Python difflib.unified_diff edge cases", () => {
  // Identical -> empty
  assert.deepEqual(
    unifiedDiff(["a\n", "b\n"], ["a\n", "b\n"], { fromfile: "before", tofile: "after", n: 1 }),
    [],
  );

  // Added file (0-line before range -> -0,0)
  const added = unifiedDiff([], ["hello\n"], { fromfile: "before", tofile: "after", n: 1 }).join("");
  assert.equal(added, "--- before\n+++ after\n@@ -0,0 +1 @@\n+hello\n");

  // Deleted file (0-line after range -> +0,0)
  const deleted = unifiedDiff(["hello\n", "world\n"], [], {
    fromfile: "before",
    tofile: "after",
    n: 1,
  }).join("");
  assert.equal(deleted, "--- before\n+++ after\n@@ -1,2 +0,0 @@\n-hello\n-world\n");

  // Multi-hunk with n=1
  const before = ["1\n", "2\n", "3\n", "4\n", "5\n", "6\n", "7\n"];
  const after = ["1x\n", "2\n", "3\n", "4\n", "5\n", "6\n", "7y\n"];
  const multi = unifiedDiff(before, after, { fromfile: "before", tofile: "after", n: 1 }).join("");
  assert.equal(
    multi,
    [
      "--- before\n",
      "+++ after\n",
      "@@ -1,2 +1,2 @@\n",
      "-1\n",
      "+1x\n",
      " 2\n",
      "@@ -6,2 +6,2 @@\n",
      " 6\n",
      "-7\n",
      "+7y\n",
    ].join(""),
  );
});

test("collectDeltas groups commits, computes net diffs, downgrades mixed attribution, and pins notebooks per SHA", async () => {
  const req = makeRequest();
  const files: Record<string, [string, Record<string, unknown>]> = {
    "p0:src/old.py": ["a = 1\nb = 2\n", {}],
    "c2:src/new.py": ["a = 1\nb = 3\n", {}],
    "c1:nb.ipynb": [
      "# notebook-source-v1 cell 0 (code)\nx = 1\n",
      {
        normalization: "notebook-source-v1",
        cells: [{ cell_index: 0, cell_type: "code", source_digest: "d1" }],
      },
    ],
    "c2:nb.ipynb": [
      "# notebook-source-v1 cell 0 (code)\nx = 2\n",
      {
        normalization: "notebook-source-v1",
        cells: [{ cell_index: 0, cell_type: "code", source_digest: "d2" }],
      },
    ],
  };

  let readCalls = 0;
  const read = async (rev: string, p: string): Promise<[string, Record<string, unknown>]> => {
    readCalls += 1;
    const hit = files[`${rev}:${p}`];
    if (!hit) throw new TracefolioError("missing_blob", "Not found", 3);
    return hit;
  };

  const changes: FileChange[] = [
    // Single change with precomputed patch -> must NOT call read
    {
      sha: "c0",
      parent: "p0",
      path: "README.md",
      old_path: "README.md",
      status: "M",
      message: "docs update",
      attribution: "self",
      patch: "@@ -1 +1 @@\n-old\n+new\n",
    },
    // Multi-commit rename + mixed attribution
    {
      sha: "c1",
      parent: "p0",
      path: "src/new.py",
      old_path: "src/old.py",
      status: "R",
      message: "rename file",
      attribution: "self",
    },
    {
      sha: "c2",
      parent: "c1",
      path: "src/new.py",
      old_path: "src/new.py",
      status: "M",
      message: "tweak b",
      attribution: "other",
    },
    // Two notebook commits -> separate groups (pinned per SHA)
    {
      sha: "c1",
      parent: null,
      path: "nb.ipynb",
      old_path: "nb.ipynb",
      status: "A",
      message: "add nb",
      attribution: "self",
      patch: "SHOULD_BE_IGNORED",
    },
    {
      sha: "c2",
      parent: "c1",
      path: "nb.ipynb",
      old_path: "nb.ipynb",
      status: "M",
      message: "edit nb",
      attribution: "self",
      patch: "SHOULD_BE_IGNORED",
    },
  ];

  const limitations: string[] = [];
  const res = await collectDeltas(req, changes, read, limitations);
  assert.deepEqual(limitations, []);
  assert.equal(res.retry.size, 0);
  assert.deepEqual(res.paths, ["README.md", "nb.ipynb", "src/new.py", "src/old.py"]);
  assert.equal(res.records.length, 5);
  assert.equal(readCalls, 5); // 2 for src/new.py, 1 for c1:nb.ipynb, 2 for c2:nb.ipynb

  // First record: precomputed patch
  assert.equal(res.records[0].source_relative_path, "README.md");
  assert.ok(res.records[0].payload.includes("@@ -1 +1 @@\n-old\n+new\n"));

  // Intermediate change for src/new.py
  assert.equal(res.records[1].revision, "c1");
  assert.equal(res.records[1].attribution, "self");
  assert.ok(res.records[1].payload.includes("change: R src/old.py -> src/new.py"));
  assert.ok(res.records[1].payload.includes("intermediate change; net diff at c2"));

  // Last change for src/new.py: net diff + downgraded attribution
  assert.equal(res.records[2].revision, "c2");
  assert.equal(res.records[2].attribution, "unverified");
  assert.ok(res.records[2].payload.includes("net diff: p0..c2\n"));
  assert.ok(res.records[2].payload.includes("-b = 2\n+b = 3\n"));

  // Notebooks kept per-SHA with cell provenance
  assert.equal(res.records[3].revision, "c1");
  assert.equal(res.records[3].normalization, "notebook-source-v1");
  assert.deepEqual(res.records[3].cells, [{ cell_index: 0, cell_type: "code", source_digest: "d1" }]);
  assert.equal(res.records[4].revision, "c2");
  assert.equal(res.records[4].normalization, "notebook-source-v1");
  assert.deepEqual(res.records[4].cells, [{ cell_index: 0, cell_type: "code", source_digest: "d2" }]);
});

test("collectDeltas handles rate-limit aborts, retryAfter limitations, and root-commit multi-change groups", async () => {
  const req = makeRequest();
  const changes: FileChange[] = [
    {
      sha: "r1",
      parent: null,
      path: "a.py",
      old_path: "a.py",
      status: "A",
      message: "init a",
      attribution: "self",
    },
    {
      sha: "r2",
      parent: "r1",
      path: "a.py",
      old_path: "a.py",
      status: "M",
      message: "noop revert a",
      attribution: "self",
    },
    {
      sha: "r3",
      parent: "r2",
      path: "b.py",
      old_path: "b.py",
      status: "M",
      message: "hit rate limit",
      attribution: "self",
    },
    {
      sha: "r4",
      parent: "r3",
      path: "c.py",
      old_path: "c.py",
      status: "M",
      message: "queued after rate limit",
      attribution: "self",
    },
  ];

  const read = (rev: string, p: string): [string, Record<string, unknown>] => {
    if (p === "a.py") {
      return ["same = 1\n", {}];
    }
    if (p === "b.py") {
      const err = new TracefolioError("github_rate_limited", "Rate limited", 3) as TracefolioError & {
        retryAfter?: number;
      };
      err.retryAfter = 42;
      throw err;
    }
    throw new Error(`unexpected read of ${rev}:${p}`);
  };

  const limitations: string[] = [];
  const stderrLines: string[] = [];
  let stdoutWrites = "";
  const origStderr = process.stderr.write.bind(process.stderr);
  const origStdout = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdoutWrites += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;

  let res: Awaited<ReturnType<typeof collectDeltas>>;
  try {
    res = await collectDeltas(req, changes, read, limitations);
  } finally {
    process.stderr.write = origStderr;
    process.stdout.write = origStdout;
  }

  assert.equal(stdoutWrites, "");
  assert.deepEqual(limitations, ["github_rate_limited", "retry_after_seconds:42"]);
  assert.deepEqual([...res.retry].sort(), ["r3", "r4"]);
  assert.equal(res.records.length, 2);
  assert.ok(res.records[1].payload.includes("no net text change: r1..r2\n"));
  const abortLogs = stderrLines
    .join("")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(
    abortLogs.some(
      (entry) =>
        entry.module_name === "doc_parsers" &&
        entry.log_level === "WARN" &&
        entry.action === "collect_deltas_aborted" &&
        entry.error_code === "github_rate_limited",
    ),
    `Expected collect_deltas_aborted structured WARN log on stderr, got: ${JSON.stringify(abortLogs)}`,
  );
});
