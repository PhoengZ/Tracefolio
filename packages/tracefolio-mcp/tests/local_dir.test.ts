import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson, parseJsonLossless } from "../src/canonical.js";
import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  SourceRouteSchema,
  type SourceCursor,
} from "../src/contracts/index.js";
import { TracefolioError } from "../src/errors.js";
import { createPrivacyPolicy } from "../src/privacy.js";
import type { ContextRequest, SourceRequest } from "../src/sources/base.js";
import {
  LocalDirectoryProvider,
  parseUtcNs,
  RACY_MARGIN_NS,
} from "../src/sources/local_directory.js";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "tracefolio-localdir-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeRequest(
  root: string,
  options: {
    collectionMode?: "commits" | "snapshot";
    includePaths?: string[];
    excludePaths?: string[];
    measurementPaths?: string[];
    limits?: Partial<Record<string, number>>;
    redactLiterals?: string[];
    includeDirs?: string[];
    excludeDirs?: string[];
  } = {},
): SourceRequest {
  return {
    project_id: "demo",
    source: SourceRouteSchema.parse({
      source_id: "files",
      kind: "local_directory",
      collection_mode: options.collectionMode ?? "commits",
      root_env: "TRACEFOLIO_TEST_ROOT",
      include_paths: options.includePaths ?? ["**/*.py", "*.ipynb", "**/*.pdf", "README.md"],
      exclude_paths: options.excludePaths ?? [],
      measurement_paths: options.measurementPaths ?? [],
    }),
    locator: root,
    limits: LimitsSchema.parse(options.limits ?? {}),
    policy: createPrivacyPolicy([root, ...(options.redactLiterals ?? [])], "redaction-v2"),
    owner_emails: new Set(["synthetic@example.invalid"]),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: SnapshotScopeSchema.parse({
      include_dirs: options.includeDirs ?? [],
      exclude_dirs: options.excludeDirs ?? [],
    }),
  };
}

function buildNotebook(source = "checkpoint = 1", output = "FAKE_OUTPUT_SECRET"): string {
  return JSON.stringify({
    cells: [
      {
        cell_type: "code",
        source: [source],
        outputs: [{ text: output }],
        execution_count: 7,
        metadata: { secret: "FAKE_METADATA_SECRET" },
      },
      {
        cell_type: "markdown",
        source: ["Notebook context"],
        attachments: { private: "FAKE_ATTACHMENT_SECRET" },
      },
    ],
    metadata: { secret: "ROOT_SECRET" },
  });
}

function buildSyntheticPdf(pages: string[], options?: { encrypted?: boolean }): Buffer {
  const escapePdfStr = (s: string): string =>
    s.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const pageObjNums = pages.map((_, i) => 4 + i * 2);
  const objects: Buffer[] = [
    Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "ascii"),
    Buffer.from(
      `2 0 obj << /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >> endobj\n`,
      "ascii",
    ),
    Buffer.from(
      "3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
      "ascii",
    ),
  ];
  for (let i = 0; i < pages.length; i++) {
    const pageNum = 4 + i * 2;
    const contentNum = pageNum + 1;
    const stream = pages[i]
      ? Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapePdfStr(pages[i])}) Tj ET`, "latin1")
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
    objects.push(
      Buffer.from(
        `${encNum} 0 obj << /Filter /Standard /V 1 /R 2 /O <${"01".repeat(32)}> /U <${"02".repeat(32)}> /P -4 >> endobj\n`,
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

function setOldMtime(filePath: string, secondsAgo = 60): void {
  const ts = Math.floor(Date.now() / 1000) - secondsAgo;
  fs.utimesSync(filePath, ts, ts);
}

// ============================================================================
// Helper & R10 BigInt Precision tests
// ============================================================================

test("RACY_MARGIN_NS is 2 seconds in nanoseconds and parseUtcNs parses exact nanosecond BigInt", () => {
  assert.equal(RACY_MARGIN_NS, 2_000_000_000n);
  assert.equal(parseUtcNs(null), null);
  assert.equal(parseUtcNs(""), null);
  assert.equal(parseUtcNs("not-a-date"), null);
  assert.equal(parseUtcNs("2025-02-30T00:00:00Z"), null);

  assert.equal(parseUtcNs("2025-11-01T12:26:40Z"), 1_762_000_000_000_000_000n);
  assert.equal(parseUtcNs("2025-11-01T12:26:40.123456Z"), 1_762_000_000_123_456_000n);
  assert.equal(parseUtcNs("2025-11-01T12:26:40.123456789Z"), 1_762_000_000_123_456_789n);
  assert.equal(parseUtcNs("2025-11-01T19:26:40+07:00"), 1_762_000_000_000_000_000n);
});

// ============================================================================
// scanPaths tests
// ============================================================================

test("scanPaths sorts POSIX paths by Unicode code point and enforces privacy/denied filters", async () => {
  await withTempDir((root) => {
    fs.mkdirSync(path.join(root, "src", "sub"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });

    fs.writeFileSync(path.join(root, "README.md"), "# demo\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "b.py"), "b = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "sub", "a.py"), "a = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "Z.py"), "z = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "ก.py"), "th = 1\n", "utf8");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.py"), "x = 1\n", "utf8");
    fs.writeFileSync(path.join(root, ".git", "config.py"), "x = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "secret-corp.py"), "x = 1\n", "utf8");

    const req = makeRequest(root, {
      includePaths: ["**"],
      excludePaths: ["**/excluded.py"],
      redactLiterals: ["secret-corp"],
    });
    fs.writeFileSync(path.join(root, "src", "excluded.py"), "x = 1\n", "utf8");

    const provider = new LocalDirectoryProvider();
    const paths = provider.scanPaths(req);
    // Code point order: 'R' (82) < 's' (115); 'Z' (90) < 'b' (98) < 's' (115) < 'ก' (3585)
    // secret-corp.py excluded because sanitizeText(path) !== path
    assert.deepEqual(paths, [
      "README.md",
      "src/Z.py",
      "src/b.py",
      "src/sub/a.py",
      "src/ก.py",
    ]);
  });
});

test("scanPaths respects snapshot_scope include_dirs and exclude_dirs", async () => {
  await withTempDir((root) => {
    fs.mkdirSync(path.join(root, "pkg", "core"), { recursive: true });
    fs.mkdirSync(path.join(root, "pkg", "vendor_local"), { recursive: true });
    fs.mkdirSync(path.join(root, "other"), { recursive: true });

    fs.writeFileSync(path.join(root, "top.py"), "t = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "pkg", "core", "mod.py"), "m = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "pkg", "vendor_local", "ext.py"), "e = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "other", "skip.py"), "s = 1\n", "utf8");

    const req = makeRequest(root, {
      collectionMode: "snapshot",
      includePaths: ["**/*.py"],
      includeDirs: ["pkg/core", "pkg/vendor_local"],
      excludeDirs: ["pkg/vendor_local"],
    });

    const provider = new LocalDirectoryProvider();
    assert.deepEqual(provider.scanPaths(req), ["pkg/core/mod.py"]);
  });
});

test("scanPaths never follows symlinks or Windows directory junctions", async () => {
  await withTempDir((base) => {
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, "legit.py"), "ok = 1\n", "utf8");
    fs.writeFileSync(path.join(outside, "escaped.py"), "SECRET = 1\n", "utf8");

    // Windows directory junction (works without admin privileges on Windows)
    const dirLink = path.join(root, "linked_dir");
    let createdDirLink = false;
    try {
      fs.symlinkSync(outside, dirLink, process.platform === "win32" ? "junction" : "dir");
      createdDirLink = true;
    } catch {
      createdDirLink = false;
    }

    // Internal junction pointing inside root must also NOT be followed
    const subDir = path.join(root, "real_sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "inner.py"), "inner = 1\n", "utf8");
    const internalLink = path.join(root, "internal_link");
    try {
      fs.symlinkSync(subDir, internalLink, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // ignore if unsupported
    }

    // File symlink (best-effort on Windows if Dev Mode enabled)
    try {
      fs.symlinkSync(
        path.join(outside, "escaped.py"),
        path.join(root, "linked_file.py"),
        "file",
      );
    } catch {
      // Windows without Developer Mode may forbid file symlinks
    }

    assert.equal(createdDirLink, true, "expected junction/dir symlink creation to succeed");

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();
    assert.deepEqual(provider.scanPaths(req), ["legit.py", "real_sub/inner.py"]);
  });
});

test("scanPaths throws directory_scan_failed for missing directory or regular file root", async () => {
  await withTempDir((base) => {
    const provider = new LocalDirectoryProvider();
    const missingReq = makeRequest(path.join(base, "does-not-exist"));
    assert.throws(
      () => provider.scanPaths(missingReq),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "directory_scan_failed" &&
        err.exitCode === 3,
    );

    const fileRoot = path.join(base, "not_a_dir.py");
    fs.writeFileSync(fileRoot, "x = 1\n", "utf8");
    const fileReq = makeRequest(fileRoot);
    assert.throws(
      () => provider.scanPaths(fileReq),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "directory_scan_failed" &&
        err.exitCode === 3,
    );
  });
});

// ============================================================================
// checkUpdates & 64-bit BigInt R10 tests
// ============================================================================

test("checkUpdates returns initial when cursor has no head", async () => {
  await withTempDir((root) => {
    fs.writeFileSync(path.join(root, "a.py"), "a = 1\n", "utf8");
    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();
    const res = provider.checkUpdates(req, SourceCursorSchema.parse({}));
    assert.deepEqual(res, { status: "initial", file_count: 1 });
  });
});

test("checkUpdates preserves 64-bit BigInt mtimeNs precision with 0 false diffs and 1ns sensitivity (R10)", async () => {
  await withTempDir((root) => {
    const f1 = path.join(root, "a.py");
    fs.writeFileSync(f1, "a = 1\n", "utf8");
    const st = fs.statSync(f1, { bigint: true });

    // Simulate state.json round-trip via canonicalJson + parseJsonLossless
    const cursorJson = canonicalJson(
      SourceCursorSchema.parse({
        head: "sha256:abc",
        file_stats: { "a.py": [st.mtimeNs, st.size] },
      }),
    );
    const loaded = SourceCursorSchema.parse(parseJsonLossless(cursorJson));
    assert.equal(typeof loaded.file_stats["a.py"][0], "bigint");
    assert.equal(loaded.file_stats["a.py"][0], st.mtimeNs);

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();

    // Exact match -> unchanged
    assert.deepEqual(provider.checkUpdates(req, loaded), {
      status: "unchanged",
      method: "mtime_size",
      paths: [],
      path_count: 0,
      truncated: false,
    });

    // 1-nanosecond difference (> IEEE-754 float53 precision!) MUST be detected as changed
    const offByOneNs = SourceCursorSchema.parse({
      head: "sha256:abc",
      file_stats: { "a.py": [st.mtimeNs + 1n, st.size] },
    });
    assert.deepEqual(provider.checkUpdates(req, offByOneNs), {
      status: "changed",
      method: "mtime_size",
      paths: ["a.py"],
      path_count: 1,
      truncated: false,
    });
  });
});

test("checkUpdates detects added, modified, deleted files, truncates at 200, and never reads contents", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "keep.py"), "k = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "mod.py"), "m = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "del.py"), "d = 1\n", "utf8");

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();
    const first = await provider.collectSource(req, null);

    // Modify mod.py, delete del.py, add add.py
    fs.writeFileSync(path.join(root, "mod.py"), "m = 22222\n", "utf8");
    fs.unlinkSync(path.join(root, "del.py"));
    fs.writeFileSync(path.join(root, "add.py"), "a = 1\n", "utf8");

    // Ensure _read is NEVER called by checkUpdates
    let readCalled = false;
    const origRead = provider._read.bind(provider);
    provider._read = async (...args) => {
      readCalled = true;
      return origRead(...args);
    };

    const res = provider.checkUpdates(req, first.cursor);
    assert.equal(readCalled, false);
    assert.deepEqual(res, {
      status: "changed",
      method: "mtime_size",
      paths: ["add.py", "del.py", "mod.py"],
      path_count: 3,
      truncated: false,
    });

    // Truncation at 200 paths
    const manyStats: Record<string, [bigint, bigint]> = {};
    for (let i = 0; i < 205; i++) {
      manyStats[`ghost_${String(i).padStart(3, "0")}.py`] = [1_700_000_000_000_000_000n, 10n];
    }
    const bigCursor = SourceCursorSchema.parse({
      head: "sha256:big",
      file_stats: manyStats,
    });
    const bigRes = provider.checkUpdates(req, bigCursor);
    assert.equal(bigRes.status, "changed");
    assert.equal(bigRes.truncated, true);
    assert.equal(bigRes.path_count, 208); // 205 ghosts + add.py + keep.py + mod.py
    assert.equal((bigRes.paths as string[]).length, 200);
  });
});

// ============================================================================
// collectSource tests
// ============================================================================

test("collectSource handles new, unchanged fast-path, racy-margin re-read, modified, and deleted files", async () => {
  await withTempDir(async (root) => {
    const a = path.join(root, "a.py");
    const b = path.join(root, "b.py");
    const bad = path.join(root, "data.custombin");
    fs.writeFileSync(a, "a = 1\n", "utf8");
    fs.writeFileSync(b, "b = 1\n", "utf8");
    fs.writeFileSync(bad, Buffer.from([0x00, 0x01, 0x02, 0x42]));
    setOldMtime(a, 60);
    setOldMtime(b, 60);
    setOldMtime(bad, 60);

    const req = makeRequest(root, {
      collectionMode: "snapshot",
      includePaths: ["**"],
    });
    const provider = new LocalDirectoryProvider();

    const first = await provider.collectSource(req, null);
    assert.equal(first.cursor.pending.length, 0);
    assert.equal(first.cursor.target, null);
    assert.deepEqual(first.cursor.skipped, { "data.custombin": "content_budget_or_binary" });
    assert.deepEqual(
      first.evidence.map((e) => e.source_relative_path),
      ["a.py", "b.py"],
    );
    assert.equal(first.evidence[0].attribution, "unverified");
    assert.equal(typeof first.cursor.file_stats["a.py"][0], "bigint");
    assert.equal(first.changed, true);
    assert.equal(first.fast_path, false);

    // Second run: files are >2s older than observed_at -> ZERO _read calls and fast_path=true
    const readPaths: string[] = [];
    const origRead = provider._read.bind(provider);
    provider._read = async (r, p, rem) => {
      readPaths.push(p);
      return origRead(r, p, rem);
    };

    const second = await provider.collectSource(req, first.cursor);
    assert.equal(second.fast_path, true);
    assert.equal(second.changed, false);
    assert.deepEqual(second.evidence, []);
    assert.equal(readPaths.length, 0);

    // Racy-margin test: if observed_at is within 2s of file mtime, MUST re-read (not fast-skip)!
    const statA = fs.statSync(a, { bigint: true });
    const racyMs = Number((statA.mtimeNs + 500_000_000n) / 1_000_000n); // +0.5s (< 2s)
    const racyCursor: SourceCursor = SourceCursorSchema.parse({
      ...second.cursor,
      observed_at: new Date(racyMs).toISOString(),
    });
    readPaths.length = 0;
    const racyRun = await provider.collectSource(req, racyCursor);
    assert.equal(racyRun.fast_path, false);
    assert.ok(readPaths.includes("a.py"), "file within _RACY_MARGIN_NS must be re-read");
    assert.deepEqual(racyRun.evidence, []); // content unchanged -> no new evidence

    // Modify ONLY a.py -> reads ONLY a.py (not b.py or skipped data.custombin)
    fs.writeFileSync(a, "a = 2\n", "utf8");
    setOldMtime(a, 10);
    readPaths.length = 0;
    const third = await provider.collectSource(req, second.cursor);
    assert.deepEqual(
      third.evidence.map((e) => e.source_relative_path),
      ["a.py"],
    );
    assert.deepEqual([...new Set(readPaths)], ["a.py"]);

    // Delete a.py and skipped data.custombin -> emits deletion ONLY for a.py
    fs.unlinkSync(a);
    fs.unlinkSync(bad);
    const fourth = await provider.collectSource(req, third.cursor);
    assert.equal(fourth.evidence.length, 1);
    assert.equal(fourth.evidence[0].source_relative_path, "a.py");
    assert.ok(fourth.evidence[0].revision.startsWith("deleted-"));
    assert.equal(fourth.evidence[0].payload, "File deleted from source snapshot.");
    assert.deepEqual(fourth.invalidated_paths, ["a.py"]);
  });
});

test("collectSource handles notebooks (.ipynb) and PDFs (.pdf) including malformed/oversized cases", async () => {
  await withTempDir(async (root) => {
    const provider = new LocalDirectoryProvider();

    // Malformed notebook -> partial
    fs.writeFileSync(path.join(root, "work.ipynb"), "{malformed", "utf8");
    const req = makeRequest(root, { includePaths: ["*.ipynb", "**/*.pdf"] });
    const badRes = await provider.collectSource(req, null);
    assert.equal(badRes.coverage.state, "partial");
    assert.deepEqual(badRes.cursor.skipped, { "work.ipynb": "invalid_notebook" });

    // Valid notebook with huge output + valid measurement PDF -> complete
    fs.writeFileSync(
      path.join(root, "work.ipynb"),
      buildNotebook("checkpoint = 1", "x".repeat(200_000)),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "eval_report.pdf"),
      buildSyntheticPdf(["Evaluated router on 100 cases: pass rate 88.5%"]),
    );
    const goodRes = await provider.collectSource(req, null);
    assert.equal(goodRes.coverage.state, "complete");
    const byPath = Object.fromEntries(
      goodRes.evidence.map((e) => [e.source_relative_path!, e]),
    );
    assert.equal(byPath["work.ipynb"].normalization, "notebook-source-v1");
    assert.equal(byPath["work.ipynb"].cells.length, 2);
    assert.ok(byPath["work.ipynb"].payload.includes("checkpoint = 1"));
    assert.equal(byPath["work.ipynb"].payload.includes("SECRET"), false);

    assert.equal(byPath["eval_report.pdf"].normalization, "pdf-text-v1");
    assert.equal(byPath["eval_report.pdf"].evidence_type, "measurement");
    assert.ok(byPath["eval_report.pdf"].payload.includes("pass rate 88.5%"));

    // Oversized notebook budget -> content_budget permanent skip
    const tinyReq = makeRequest(root, {
      includePaths: ["*.ipynb"],
      limits: { max_notebook_bytes: 100 },
    });
    const overRes = await provider.collectSource(tinyReq, null);
    assert.equal(overRes.coverage.state, "partial");
    assert.deepEqual(overRes.cursor.skipped, { "work.ipynb": "content_budget" });
  });
});

test("collectSource resumes across file count budget and raw byte budget", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "one.py"), "x".repeat(20), "utf8");
    fs.writeFileSync(path.join(root, "two.py"), "y".repeat(20), "utf8");
    fs.writeFileSync(path.join(root, "three.py"), "z".repeat(20), "utf8");

    const provider = new LocalDirectoryProvider();

    // File budget = 1
    const fileBudgetReq = makeRequest(root, {
      includePaths: ["**/*.py"],
      limits: { max_files_per_source: 1 },
    });
    let res = await provider.collectSource(fileBudgetReq, null);
    assert.equal(res.coverage.state, "partial");
    assert.equal(res.cursor.head, null);
    assert.ok(res.cursor.target !== null);
    for (let i = 0; i < 10 && res.coverage.state !== "complete"; i++) {
      res = await provider.collectSource(fileBudgetReq, res.cursor);
    }
    assert.equal(res.coverage.state, "complete");
    assert.deepEqual(Object.keys(res.cursor.inventory).sort(), ["one.py", "three.py", "two.py"]);

    // Raw byte budget = 25 stops reading within budget
    const byteBudgetReq = makeRequest(root, {
      includePaths: ["**/*.py"],
      limits: { max_total_source_bytes: 25 },
    });
    const readSizes: number[] = [];
    const origRead = provider._read.bind(provider);
    provider._read = async (r, p, rem) => {
      const out = await origRead(r, p, rem);
      readSizes.push(out[2]);
      return out;
    };
    const byteRes = await provider.collectSource(byteBudgetReq, null);
    assert.equal(byteRes.coverage.state, "partial");
    assert.ok(readSizes.reduce((a, b) => a + b, 0) <= 25);
  });
});

test("collectSource detects mid-scan mutation during verification phase", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "one.py"), "one = 1\n", "utf8");
    fs.writeFileSync(path.join(root, "two.py"), "two = 2\n", "utf8");

    const provider = new LocalDirectoryProvider();
    const origRead = provider._read.bind(provider);
    provider._read = async (r, p, rem) => {
      const out = await origRead(r, p, rem);
      if (p === "two.py") {
        fs.writeFileSync(path.join(root, "one.py"), "one = mutated_after_read\n", "utf8");
      }
      return out;
    };

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const res = await provider.collectSource(req, null);
    assert.equal(res.coverage.state, "partial");
    assert.ok(res.cursor.pending.includes("one.py"));
  });
});

test("collectSource captures filesystem_mtime activity bounds accurately", async () => {
  await withTempDir(async (root) => {
    const f1 = path.join(root, "a.py");
    const f2 = path.join(root, "b.py");
    fs.writeFileSync(f1, "a = 1\n", "utf8");
    fs.writeFileSync(f2, "b = 2\n", "utf8");
    fs.utimesSync(f1, 1_762_000_000, 1_762_000_000); // 2025-11-01T12:26:40Z
    fs.utimesSync(f2, 1_766_000_000, 1_766_000_000); // 2025-12-17T19:33:20Z

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const res = await new LocalDirectoryProvider().collectSource(req, null);
    assert.equal(res.cursor.first_activity_at, "2025-11-01T12:26:40Z");
    assert.equal(res.cursor.last_activity_at, "2025-12-17T19:33:20Z");
    assert.equal(res.cursor.activity_source, "filesystem_mtime");
  });
});

// ============================================================================
// readContext & stdio cleanliness tests
// ============================================================================

test("readContext returns pinned context evidence and rejects out-of-scope or changed revisions", async () => {
  await withTempDir(async (root) => {
    const content = "value = 42\n";
    fs.writeFileSync(path.join(root, "main.py"), content, "utf8");
    fs.writeFileSync(path.join(root, ".env"), "API_KEY=secret\n", "utf8");

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();
    const expectedRev = `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;

    const ctxReq: ContextRequest = {
      source_request: req,
      revision: expectedRev,
      path: "main.py",
    };
    const res = await provider.readContext(ctxReq);
    assert.equal(res.coverage.state, "complete");
    assert.equal(res.evidence.length, 1);
    assert.equal(res.evidence[0].origin, "context");
    assert.equal(res.evidence[0].revision, expectedRev);
    assert.equal(res.evidence[0].payload, content);

    // Out of scope (.env)
    await assert.rejects(
      () => provider.readContext({ source_request: req, revision: expectedRev, path: ".env" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "context_out_of_scope",
    );

    // Changed revision
    await assert.rejects(
      () =>
        provider.readContext({
          source_request: req,
          revision: "sha256:0000",
          path: "main.py",
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "context_revision_changed",
    );

    // Path traversal / symlink escape via junction
    const outside = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "tracefolio-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.py"), "secret = 1\n", "utf8");
      fs.symlinkSync(
        outside,
        path.join(root, "escape_dir"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(
        () =>
          provider.readContext({
            source_request: req,
            revision: expectedRev,
            path: "escape_dir/secret.py",
          }),
        (err: unknown) => err instanceof TracefolioError && err.code === "path_escape",
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test("collectSource in snapshot mode bypasses file count, per-file, and total byte budgets", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "a.py"), "a = '" + "x".repeat(400) + "'\n", "utf8");
    fs.writeFileSync(path.join(root, "b.py"), "b = '" + "y".repeat(400) + "'\n", "utf8");

    const req = makeRequest(root, {
      collectionMode: "snapshot",
      includePaths: ["**/*.py"],
      limits: {
        max_files_per_source: 1,
        max_text_file_bytes: 100,
        max_total_source_bytes: 10,
      },
    });
    const res = await new LocalDirectoryProvider().collectSource(req, null);
    assert.equal(res.coverage.state, "complete");
    assert.deepEqual(
      res.evidence.map((e) => e.source_relative_path),
      ["a.py", "b.py"],
    );
    assert.ok(res.evidence[0].payload.includes("x".repeat(400)));
    assert.ok(res.evidence[1].payload.includes("y".repeat(400)));
  });
});

test("checkUpdates throws unstable_observation when a scanned path disappears before stat", async () => {
  await withTempDir((root) => {
    fs.writeFileSync(path.join(root, "vanish.py"), "v = 1\n", "utf8");
    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const provider = new LocalDirectoryProvider();
    const origScan = provider.scanPaths.bind(provider);
    provider.scanPaths = (r) => {
      const scanned = origScan(r);
      fs.unlinkSync(path.join(root, "vanish.py"));
      return scanned;
    };
    const cursor = SourceCursorSchema.parse({ head: "sha256:prev" });
    assert.throws(
      () => provider.checkUpdates(req, cursor),
      (err: unknown) =>
        err instanceof TracefolioError &&
        err.code === "unstable_observation" &&
        err.exitCode === 3,
    );
  });
});

test("LocalDirectoryProvider writes zero bytes to stdout across normal and error flows", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "main.py"), "x = 1\n", "utf8");
    const provider = new LocalDirectoryProvider();
    const req = makeRequest(root, { includePaths: ["**/*.py"] });

    let stdoutWrites = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      stdoutWrites += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;

    try {
      const first = await provider.collectSource(req, null);
      provider.checkUpdates(req, first.cursor);
      provider.scanPaths(req);
      try {
        provider.scanPaths(makeRequest(path.join(root, "missing-dir")));
      } catch {
        // expected
      }
    } finally {
      process.stdout.write = origWrite;
    }

    assert.equal(stdoutWrites, "");
  });
});

// ============================================================================
// Security & Concurrency Hardening Tests (Audit Findings 1-4)
// ============================================================================

test("collectSource confines directoryMtimeBounds and ignores path traversal or junction entries in tampered cursor inventory", async () => {
  await withTempDir(async (base) => {
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const insideFile = path.join(root, "inside.py");
    const outsideFile = path.join(base, "outside.txt");
    const escapedFile = path.join(outside, "escape.py");

    fs.writeFileSync(insideFile, "x = 1\n", "utf8");
    fs.writeFileSync(outsideFile, "external secret\n", "utf8");
    fs.writeFileSync(escapedFile, "escaped secret\n", "utf8");

    // Set distinctive external timestamps much earlier than insideFile
    fs.utimesSync(insideFile, 1_762_000_000, 1_762_000_000); // 2025-11-01T12:26:40Z
    fs.utimesSync(outsideFile, 1_577_836_800, 1_577_836_800); // 2020-01-01T00:00:00Z
    fs.utimesSync(escapedFile, 1_546_300_800, 1_546_300_800); // 2019-01-01T00:00:00Z

    fs.symlinkSync(
      outside,
      path.join(root, "escape_dir"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const insideHash = createHash("sha256").update("x = 1\n", "utf8").digest("hex");

    // Tampered resumed cursor whose inventory includes traversal + junction paths
    const tamperedCursor = SourceCursorSchema.parse({
      target: "sha256:tampered",
      pending: [],
      verification_pending: [],
      inventory: {
        "inside.py": insideHash,
        "../outside.txt": "deadbeef",
        "escape_dir/escape.py": "cafebabe",
      },
      baseline: {},
    });

    const res = await new LocalDirectoryProvider().collectSource(req, tamperedCursor);
    assert.equal(res.cursor.first_activity_at, "2025-11-01T12:26:40Z");
    assert.equal(res.cursor.last_activity_at, "2025-11-01T12:26:40Z");
    assert.equal(res.cursor.activity_source, "filesystem_mtime");
  });
});

test("collectSource on a shared LocalDirectoryProvider instance isolates concurrent file_stats without cross-contamination", async () => {
  await withTempDir(async (base) => {
    const rootA = path.join(base, "root_a");
    const rootB = path.join(base, "root_b");
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    const fileA = path.join(rootA, "a.py");
    const fileB = path.join(rootB, "b.py");
    fs.writeFileSync(fileA, "a = 1\n", "utf8");
    fs.writeFileSync(fileB, "b = 'much longer content for distinct size'\n", "utf8");
    fs.utimesSync(fileA, 1_762_000_000, 1_762_000_000);
    fs.utimesSync(fileB, 1_766_000_000, 1_766_000_000);

    const statA = fs.statSync(fileA, { bigint: true });
    const statB = fs.statSync(fileB, { bigint: true });
    assert.notEqual(statA.mtimeNs, statB.mtimeNs);
    assert.notEqual(statA.size, statB.size);

    const provider = new LocalDirectoryProvider();
    const origRead = provider._read.bind(provider);

    // Deterministic interleaving: A finishes origRead, then pauses while B runs origRead
    let resolveARead!: () => void;
    let resolveBRead!: () => void;
    const aReadDone = new Promise<void>((r) => {
      resolveARead = r;
    });
    const bReadDone = new Promise<void>((r) => {
      resolveBRead = r;
    });
    let aIntercepted = false;
    let bIntercepted = false;

    provider._read = async (req, relPath, remaining) => {
      if (relPath === "a.py" && !aIntercepted) {
        aIntercepted = true;
        const out = await origRead(req, relPath, remaining);
        resolveARead();
        await bReadDone;
        return out;
      }
      if (relPath === "b.py" && !bIntercepted) {
        bIntercepted = true;
        await aReadDone;
        const out = await origRead(req, relPath, remaining);
        resolveBRead();
        return out;
      }
      return origRead(req, relPath, remaining);
    };

    const reqA = makeRequest(rootA, { includePaths: ["**/*.py"] });
    const reqB = makeRequest(rootB, { includePaths: ["**/*.py"] });

    const [resA, resB] = await Promise.all([
      provider.collectSource(reqA, null),
      provider.collectSource(reqB, null),
    ]);

    assert.deepEqual(resA.cursor.file_stats["a.py"], [statA.mtimeNs, statA.size]);
    assert.deepEqual(resB.cursor.file_stats["b.py"], [statB.mtimeNs, statB.size]);
    assert.equal(Object.hasOwn(provider, "_lastStat"), false);

    // Also exercise unpatched concurrent async PDF reads on the same shared instance
    const pdfA = path.join(rootA, "report_a.pdf");
    const pdfB = path.join(rootB, "report_b.pdf");
    fs.writeFileSync(pdfA, buildSyntheticPdf(["Eval A: pass rate 91.0%"]));
    fs.writeFileSync(pdfB, buildSyntheticPdf(["Eval B: much longer summary text, pass rate 95.5%"]));
    fs.utimesSync(pdfA, 1_762_100_000, 1_762_100_000);
    fs.utimesSync(pdfB, 1_766_100_000, 1_766_100_000);
    const pdfStatA = fs.statSync(pdfA, { bigint: true });
    const pdfStatB = fs.statSync(pdfB, { bigint: true });

    const sharedProvider = new LocalDirectoryProvider();
    const [pdfResA, pdfResB] = await Promise.all([
      sharedProvider.collectSource(makeRequest(rootA, { includePaths: ["**/*.pdf"] }), null),
      sharedProvider.collectSource(makeRequest(rootB, { includePaths: ["**/*.pdf"] }), null),
    ]);
    assert.deepEqual(pdfResA.cursor.file_stats["report_a.pdf"], [pdfStatA.mtimeNs, pdfStatA.size]);
    assert.deepEqual(pdfResB.cursor.file_stats["report_b.pdf"], [pdfStatB.mtimeNs, pdfStatB.size]);
  });
});

test("readContext and _read reject internal symlinks or junctions pointing to denied directories or internal files", async () => {
  await withTempDir(async (root) => {
    const gitDir = path.join(root, ".git");
    const realSub = path.join(root, "real_sub");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(realSub, { recursive: true });

    const gitSecret = path.join(gitDir, "leak.py");
    const innerFile = path.join(realSub, "inner.py");
    fs.writeFileSync(gitSecret, "SECRET_GIT = 1\n", "utf8");
    fs.writeFileSync(innerFile, "ok = 1\n", "utf8");

    // Internal junction pointing to denied .git directory
    fs.symlinkSync(
      gitDir,
      path.join(root, "innocent_dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    // Internal junction pointing to an allowed subdirectory
    fs.symlinkSync(
      realSub,
      path.join(root, "alias_sub"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const provider = new LocalDirectoryProvider();
    const req = makeRequest(root, { includePaths: ["**/*.py"] });
    const gitRev = `sha256:${createHash("sha256").update("SECRET_GIT = 1\n", "utf8").digest("hex")}`;
    const innerRev = `sha256:${createHash("sha256").update("ok = 1\n", "utf8").digest("hex")}`;

    // Junction to denied .git dir MUST be rejected with unsafe_path
    await assert.rejects(
      () => provider.readContext({ source_request: req, revision: gitRev, path: "innocent_dir/leak.py" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_path",
    );

    // Internal junction to allowed dir MUST NOT be followed (symlink_not_followed)
    await assert.rejects(
      () => provider.readContext({ source_request: req, revision: innerRev, path: "alias_sub/inner.py" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "symlink_not_followed",
    );
  });
});

test("checkUpdates and collectSource emit safe structured INFO logs to stderr without leaking paths or contents", async () => {
  await withTempDir(async (root) => {
    const secretFilename = "ultra_secret_filename_9911.py";
    const secretContent = "TOP_SECRET_PAYLOAD_8822 = 1\n";
    fs.writeFileSync(path.join(root, secretFilename), secretContent, "utf8");

    const provider = new LocalDirectoryProvider();
    const req = makeRequest(root, { includePaths: ["**/*.py"] });

    let stderrOut = "";
    let stdoutOut = "";
    const origStderr = process.stderr.write.bind(process.stderr);
    const origStdout = process.stdout.write.bind(process.stdout);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      stderrOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      stdoutOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;

    try {
      const collected = await provider.collectSource(req, null);
      provider.checkUpdates(req, collected.cursor);
    } finally {
      process.stderr.write = origStderr;
      process.stdout.write = origStdout;
    }

    assert.equal(stdoutOut, "");
    const lines = stderrOut
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const actions = lines.map((entry) => String(entry.action));
    assert.ok(
      lines.some((e) => e.log_level === "INFO" && e.module_name === "local_directory" && String(e.action).startsWith("collect_source_completed:")),
      `Expected collect_source_completed INFO log, got: ${JSON.stringify(actions)}`,
    );
    assert.ok(
      lines.some((e) => e.log_level === "INFO" && e.module_name === "local_directory" && String(e.action).startsWith("check_updates_completed:")),
      `Expected check_updates_completed INFO log, got: ${JSON.stringify(actions)}`,
    );
    assert.equal(stderrOut.includes(secretFilename), false);
    assert.equal(stderrOut.includes("TOP_SECRET_PAYLOAD_8822"), false);
  });
});

test("collectSource safely handles __proto__ and Object.prototype property names without prototype pollution", async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, "__proto__"), "harmless text\n", "utf8");
    fs.writeFileSync(path.join(root, "constructor"), "ctor text\n", "utf8");
    fs.writeFileSync(path.join(root, "ok.py"), "x = 1\n", "utf8");
    const provider = new LocalDirectoryProvider();
    const req = makeRequest(root, { includePaths: ["**"] });

    const res = await provider.collectSource(req, null);
    assert.equal(res.coverage.state, "complete");
    assert.equal(Object.getPrototypeOf(res.cursor.inventory), Object.prototype);
    assert.equal(Object.getPrototypeOf(res.cursor.file_stats), Object.prototype);
    assert.equal(Object.getPrototypeOf(res.cursor.skipped), Object.prototype);
    assert.equal(Object.hasOwn(res.cursor.inventory, "constructor"), true);
    assert.equal(Object.hasOwn(res.cursor.inventory, "ok.py"), true);
    assert.equal(Object.hasOwn(res.cursor.file_stats, "constructor"), true);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

test("local_directory detects out-of-scope migration drift, honors anti-nagging, and blocks secrets in includeOutOfScope scan", async () => {
  await withTempDir(async (root) => {
    fs.mkdirSync(path.join(root, "src", "py"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "py", "app.py"), "x = 1\n", "utf8");
    fs.writeFileSync(path.join(root, ".env"), "API_KEY=secret\n", "utf8");
    fs.writeFileSync(path.join(root, "node_modules", "dep", "index.js"), "module.exports={}\n", "utf8");

    const provider = new LocalDirectoryProvider();
    const req = makeRequest(root, {
      collectionMode: "snapshot",
      includePaths: ["**"],
      includeDirs: ["src/py"],
    });

    const first = await provider.collectSource(req, null);
    assert.deepEqual(first.cursor.acknowledged_out_of_scope_dirs, []);

    // Create new TS directory outside include_dirs without touching src/py/app.py
    fs.mkdirSync(path.join(root, "packages", "ts-app"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "ts-app", "server.ts"), "export const v = 1;\n", "utf8");

    const drift = provider.checkUpdates(req, first.cursor);
    assert.equal(drift.status, "unchanged");
    assert.equal(drift.scope_drift, true);
    assert.deepEqual(drift.out_of_scope_dirs, ["packages"]);
    assert.equal(drift.out_of_scope_path_count, 1);

    // includeOutOfScope scan sees new TS file while blocking .env and node_modules
    const unscoped = provider.scanPaths(req, { includeOutOfScope: true });
    assert.deepEqual(unscoped, ["packages/ts-app/server.ts", "src/py/app.py"]);

    // Anti-nagging: after collecting (acknowledging packages), adding another file under packages does not re-trigger drift
    const second = await provider.collectSource(req, first.cursor);
    assert.deepEqual(second.cursor.acknowledged_out_of_scope_dirs, ["packages"]);
    fs.writeFileSync(path.join(root, "packages", "ts-app", "extra.ts"), "export const v = 2;\n", "utf8");
    const quiet = provider.checkUpdates(req, second.cursor);
    assert.equal(quiet.scope_drift, undefined);
  });
});
