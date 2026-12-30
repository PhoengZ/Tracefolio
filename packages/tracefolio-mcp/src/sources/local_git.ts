/**
 * Local Git evidence source provider.
 * Exact TypeScript port of src/tracefolio/sources/local_git.py.
 *
 * Security invariants:
 * - Zero stdout writes; structured diagnostics go to stderr via createLogger("local_git").
 * - Spawns `git` ONLY via `execFileSync("git", ..., { shell: false })` with sanitized env.
 * - Strips all `GIT_*` env vars case-insensitively and sets `GIT_CONFIG_NOSYSTEM=1`,
 *   `GIT_CONFIG_GLOBAL=/dev/null` (or `NUL` on Windows), `GIT_TERMINAL_PROMPT=0`.
 * - Validates every revision/ref argument and uses `--end-of-options` / `--` terminators.
 * - Guards against symlink blobs (`120000`) and non-root enclosing repository bindings.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  assertSafeGitRevision,
  classifyCommitAttribution,
  updateLocalGitPathsIncremental,
  type GitExecFn,
} from "../authorship.js";
import { compareCodePoints } from "../canonical.js";
import { toUtc } from "../contracts/common.js";
import {
  CollectionResultSchema,
  ContextResultSchema,
  SourceCursorSchema,
  snapshotScopeAllows,
  type ActivitySource,
  type CellProvenance,
  type CollectionResult,
  type ContextResult,
  type EvidenceRecord,
  type SnapshotScope,
  type SourceCursor,
} from "../contracts/evidence.js";
import { TracefolioError } from "../errors.js";
import { createLogger } from "../logger.js";
import { pathAllowed, resolvePathPermissive, safeRelative } from "../privacy.js";
import {
  computeOutOfScopeBoundaryDirs,
  evaluateScopeDrift,
  hasAllowlistScope,
  isPermanentContentError,
  makeCoverage,
  makeEvidence,
  snapshotPathAllowed,
  unscopedPrivacyAllowed,
  type ScanPathsOptions,
  type ContextRequest,
  type MakeEvidenceOptions,
  type SourceProvider,
  type SourceRequest,
} from "./base.js";
import { collectDeltas, splitLinesKeepEnds, type FileChange } from "./changes.js";
import { normalizeText } from "./notebooks.js";

const logger = createLogger("local_git");

const TRAILING_LINE_BREAK_RE = /(?:\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029])$/;
const SYMLINK_MODE_BYTES = Buffer.from("120000", "ascii");

/**
 * Return a sanitized environment for read-only `git` invocations:
 * strips all `GIT_*` keys case-insensitively and pins config/prompt isolation vars.
 */
export function sanitizedGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.toUpperCase().startsWith("GIT_") && value !== undefined) {
      env[key] = value;
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/**
 * Isolated, read-only `git` CLI runner using `execFileSync` with `shell: false`.
 */
export function runLocalGit(
  request: SourceRequest,
  args: readonly string[],
  options: { optional?: boolean } = {},
): Buffer | null {
  const optional = options.optional ?? false;
  if (!request.locator || typeof request.locator !== "string") {
    throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
  }

  const fullArgs = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "log.showSignature=false",
    "-c",
    "diff.external=",
    "-c",
    "core.quotepath=false",
    "-C",
    request.locator,
    ...args,
  ];

  try {
    return execFileSync("git", fullArgs, {
      env: sanitizedGitEnv(),
      shell: false,
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const execErr = err as { status?: number | null; signal?: string | null; code?: string };
    if (optional && typeof execErr.status === "number" && execErr.status !== 0 && !execErr.signal) {
      return null;
    }
    if (execErr.code === "ETIMEDOUT" || Boolean(execErr.signal)) {
      logger.warn("git_exec_timeout", "git_read_failed");
    } else {
      logger.warn("git_exec_failed", "git_read_failed");
    }
    throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
  }
}

function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function getOwn<T>(obj: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function cloneOwnRecord<T>(src: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(src)) {
    setOwn(out, k, v);
  }
  return out;
}

function preserveOwnRecordKeys(
  target: Record<string, string>,
  source: Readonly<Record<string, string>>,
): void {
  if (
    Object.hasOwn(source, "__proto__") &&
    !Object.hasOwn(target, "__proto__") &&
    typeof source["__proto__"] === "string"
  ) {
    setOwn(target, "__proto__", source["__proto__"]);
  }
}

function pySplitLines(text: string): string[] {
  return splitLinesKeepEnds(text).map((line) => line.replace(TRAILING_LINE_BREAK_RE, ""));
}

function splitMax(value: string, sep: string, maxSplits: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < maxSplits; i++) {
    const idx = value.indexOf(sep, start);
    if (idx === -1) break;
    parts.push(value.slice(start, idx));
    start = idx + sep.length;
  }
  parts.push(value.slice(start));
  return parts;
}

function pathsEqualResolved(a: string, b: string): boolean {
  const ra = path.normalize(resolvePathPermissive(a));
  const rb = path.normalize(resolvePathPermissive(b));
  if (process.platform === "win32") {
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

function snapshotScopesEqual(a: SnapshotScope, b: SnapshotScope): boolean {
  return (
    a.include_dirs.length === b.include_dirs.length &&
    a.exclude_dirs.length === b.exclude_dirs.length &&
    a.include_dirs.every((val, idx) => val === b.include_dirs[idx]) &&
    a.exclude_dirs.every((val, idx) => val === b.exclude_dirs[idx])
  );
}

function metadataToEvidenceOptions(
  metadata: Record<string, unknown>,
): Pick<MakeEvidenceOptions, "normalization" | "cells"> {
  const opts: Pick<MakeEvidenceOptions, "normalization" | "cells"> = {};
  if (metadata.normalization !== undefined) {
    opts.normalization = metadata.normalization as EvidenceRecord["normalization"];
  }
  if (metadata.cells !== undefined) {
    opts.cells = metadata.cells as CellProvenance[];
  }
  return opts;
}

export class LocalGitProvider implements SourceProvider {
  private readonly gitFn: GitExecFn;

  constructor(gitFn: GitExecFn = runLocalGit) {
    this.gitFn = gitFn;
  }

  private _git(req: SourceRequest, args: readonly string[]): Buffer {
    const out = this.gitFn(req, args, { optional: false });
    if (out === null) {
      throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
    }
    return out;
  }

  private _gitOpt(req: SourceRequest, args: readonly string[]): Buffer | null {
    return this.gitFn(req, args, { optional: true });
  }

  private _requireRoot(req: SourceRequest): void {
    const parsed = path.parse(req.locator);
    const leafPath =
      req.locator.length > parsed.root.length
        ? req.locator.replace(/[\\/]+$/, "")
        : req.locator;
    let isSymlink = false;
    try {
      isSymlink = fs.lstatSync(leafPath).isSymbolicLink();
    } catch {
      // Non-existent or inaccessible locator: let git_read_failed handle it matching Python.
    }
    if (isSymlink) {
      logger.warn("symlink_locator_rejected", "unsafe_root");
      throw new TracefolioError(
        "unsafe_root",
        "Repository root cannot be a symbolic link.",
        2,
      );
    }
    const top = this._git(req, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    if (!top || !pathsEqualResolved(top, req.locator)) {
      logger.warn("git_root_mismatch", "git_root_required");
      throw new TracefolioError(
        "git_root_required",
        "Bind the repository root and narrow scope using include paths.",
      );
    }
  }

  async _blob(
    req: SourceRequest,
    revision: string | null,
    filePath: string,
  ): Promise<[string, Record<string, unknown>]> {
    if (revision === null) {
      return ["", {}];
    }
    const safeRev = assertSafeGitRevision(revision, "git_read_failed");
    safeRelative(filePath);
    const spec = `${safeRev}:${filePath}`;
    if (this._gitOpt(req, ["cat-file", "-e", "--end-of-options", spec]) === null) {
      return ["", {}];
    }
    const mode = this._git(req, ["ls-tree", "--end-of-options", safeRev, filePath]);
    if (mode.byteLength >= 6 && mode.subarray(0, 6).equals(SYMLINK_MODE_BYTES)) {
      logger.warn("symlink_blob_rejected", "symlink_not_followed");
      throw new TracefolioError("symlink_not_followed", "Operation could not be completed.", 3);
    }
    const raw = this._git(req, ["cat-file", "--end-of-options", "blob", spec]);
    return normalizeText(raw, filePath, req.limits, { fullContent: true });
  }

  async textAt(req: SourceRequest, revision: string, filePath: string): Promise<string> {
    if (!pathAllowed(filePath, req.source.include_paths, req.source.exclude_paths)) {
      throw new TracefolioError("context_out_of_scope");
    }
    this._requireRoot(req);
    const [text] = await this._blob(req, revision, filePath);
    return text;
  }

  async readContext(request: ContextRequest): Promise<ContextResult> {
    const req = request.source_request;
    if (!pathAllowed(request.path, req.source.include_paths, req.source.exclude_paths)) {
      throw new TracefolioError("context_out_of_scope");
    }
    this._requireRoot(req);
    const [text, metadata] = await this._blob(req, request.revision, request.path);
    return ContextResultSchema.parse({
      evidence: [
        makeEvidence(req, request.revision, request.path, text, {
          origin: "context",
          ...metadataToEvidenceOptions(metadata),
        }),
      ],
      coverage: makeCoverage(req, request.revision, true),
    });
  }

  async _snapshotBlob(
    req: SourceRequest,
    revision: string,
    filePath: string,
  ): Promise<[string, Record<string, unknown>]> {
    const safeRev = assertSafeGitRevision(revision, "git_read_failed");
    safeRelative(filePath);
    const raw = this._git(req, ["cat-file", "--end-of-options", "blob", `${safeRev}:${filePath}`]);
    return normalizeText(raw, filePath, req.limits, { fullContent: true });
  }

  private _activityBounds(
    req: SourceRequest,
    target: string,
    previous: SourceCursor,
  ): [string | null, string | null, ActivitySource | null] {
    const safeTarget = assertSafeGitRevision(target, "git_read_failed");
    const candidates: string[] = [];
    if (previous.first_activity_at) candidates.push(previous.first_activity_at);
    if (previous.last_activity_at) candidates.push(previous.last_activity_at);

    const headRaw = this._gitOpt(req, [
      "show",
      "-s",
      "--format=%aI",
      "--end-of-options",
      safeTarget,
      "--",
    ]);
    if (headRaw && headRaw.byteLength > 0) {
      const headDt = toUtc(headRaw.toString("utf8").trim());
      if (headDt) {
        candidates.push(headDt);
      }
    }

    const rootsRaw = this._gitOpt(req, [
      "rev-list",
      "--max-parents=0",
      "--format=%aI",
      "--end-of-options",
      safeTarget,
      "--",
    ]);
    if (rootsRaw && rootsRaw.byteLength > 0) {
      for (const line of pySplitLines(rootsRaw.toString("utf8"))) {
        if (line.startsWith("commit ")) continue;
        const parsed = toUtc(line);
        if (parsed) {
          candidates.push(parsed);
        }
      }
    }

    if (candidates.length === 0) {
      return [previous.first_activity_at, previous.last_activity_at, previous.activity_source];
    }
    candidates.sort(compareCodePoints);
    return [candidates[0], candidates[candidates.length - 1], "git_commit_dates"];
  }

  private _resolveHead(req: SourceRequest): string {
    this._requireRoot(req);
    const ref = req.source.ref || "HEAD";
    const safeRef = assertSafeGitRevision(ref, "git_read_failed");
    return this._git(req, ["rev-parse", "--verify", "--end-of-options", `${safeRef}^{commit}`])
      .toString("utf8")
      .trim();
  }

  private _changedBlobs(
    req: SourceRequest,
    base: string,
    target: string,
  ): Record<string, string | null> {
    const safeBase = assertSafeGitRevision(base, "git_read_failed");
    const safeTarget = assertSafeGitRevision(target, "git_read_failed");
    const raw = this._git(req, [
      "diff",
      "--raw",
      "--no-abbrev",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      safeBase,
      safeTarget,
      "--",
    ]);
    const fields = raw.toString("utf8").split("\0");
    const changed: Record<string, string | null> = {};
    const limit = fields.length - 1;
    for (let i = 0; i + 1 < limit; i += 2) {
      const header = fields[i];
      const filePath = fields[i + 1];
      if (!snapshotPathAllowed(req, filePath)) {
        continue;
      }
      const parts = header.trim().split(/\s+/);
      if (parts.length < 5) {
        continue;
      }
      const mode = parts[1];
      const sha = parts[3];
      setOwn(changed, filePath, mode.startsWith("100") ? sha : null);
    }
    return changed;
  }

  async checkUpdates(req: SourceRequest, cursor: SourceCursor): Promise<Record<string, unknown>> {
    const current = this._resolveHead(req);
    if (current === cursor.head) {
      const response: Record<string, unknown> = {
        status: "unchanged",
        current_head: current,
        commit_count: 0,
        paths: [],
        path_count: 0,
      };
      if (hasAllowlistScope(req)) {
        const allPaths = this._unscopedTreePaths(req, current);
        const drift = evaluateScopeDrift(
          allPaths,
          req,
          cursor.acknowledged_out_of_scope_dirs,
          Object.keys(cursor.inventory).length > 0,
        );
        if (drift.scope_drift) {
          response.scope_drift = true;
          response.out_of_scope_dirs = drift.out_of_scope_dirs;
          response.out_of_scope_path_count = drift.out_of_scope_path_count;
        }
      }
      return response;
    }
    if (!cursor.head) {
      return { current_head: current, status: "initial" };
    }
    const safeHead = assertSafeGitRevision(cursor.head, "git_read_failed");
    if (
      this._gitOpt(req, [
        "merge-base",
        "--is-ancestor",
        "--end-of-options",
        safeHead,
        current,
      ]) === null
    ) {
      return { current_head: current, status: "diverged" };
    }
    const countRaw = this._git(req, [
      "rev-list",
      "--count",
      "--end-of-options",
      `${safeHead}..${current}`,
      "--",
    ]);
    const countText = countRaw.toString("utf8").trim();
    const count = Number(countText);
    if (!/^\d+$/.test(countText) || !Number.isSafeInteger(count)) {
      logger.warn("git_count_invalid", "git_read_failed");
      throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
    }
    const paths = Object.keys(this._changedBlobs(req, safeHead, current)).sort(compareCodePoints);
    const response: Record<string, unknown> = {
      current_head: current,
      status: "changed",
      commit_count: count,
      paths: paths.slice(0, 200),
      path_count: paths.length,
      truncated: paths.length > 200,
    };
    if (hasAllowlistScope(req)) {
      const allPaths = this._unscopedTreePaths(req, current);
      const drift = evaluateScopeDrift(
        allPaths,
        req,
        cursor.acknowledged_out_of_scope_dirs,
        Object.keys(cursor.inventory).length > 0,
      );
      if (drift.scope_drift) {
        response.scope_drift = true;
        response.out_of_scope_dirs = drift.out_of_scope_dirs;
        response.out_of_scope_path_count = drift.out_of_scope_path_count;
      }
    }
    return response;
  }

  private _unscopedTreePaths(req: SourceRequest, target: string): string[] {
    const safeTarget = assertSafeGitRevision(target, "git_read_failed");
    const rawTree = this._git(req, ["ls-tree", "-r", "-z", "--end-of-options", safeTarget])
      .toString("utf8")
      .split("\0");
    const paths: string[] = [];
    for (const entry of rawTree) {
      if (!entry || !entry.includes("\t")) {
        continue;
      }
      const [header, filePath] = splitMax(entry, "\t", 1);
      if (!unscopedPrivacyAllowed(req, filePath)) {
        continue;
      }
      const parts = header.trim().split(/\s+/);
      if (parts.length < 3) {
        continue;
      }
      const mode = parts[0];
      const objType = parts[1];
      if (objType !== "blob" || mode === "120000") {
        continue;
      }
      paths.push(filePath);
    }
    return paths.sort(compareCodePoints);
  }

  _snapshotTree(req: SourceRequest, target: string): [Record<string, string>, string[]] {
    const safeTarget = assertSafeGitRevision(target, "git_read_failed");
    const rawTree = this._git(req, ["ls-tree", "-r", "-z", "--end-of-options", safeTarget])
      .toString("utf8")
      .split("\0");
    const treeBlobs: Record<string, string> = {};
    const limitations: string[] = [];
    for (const entry of rawTree) {
      if (!entry || !entry.includes("\t")) {
        continue;
      }
      const [header, filePath] = splitMax(entry, "\t", 1);
      if (!snapshotPathAllowed(req, filePath)) {
        continue;
      }
      const parts = header.trim().split(/\s+/);
      if (parts.length < 3) {
        continue;
      }
      const mode = parts[0];
      const objType = parts[1];
      const blobSha = parts[2];
      if (objType !== "blob") {
        continue;
      }
      if (mode === "120000") {
        logger.warn("symlink_blob_rejected", "symlink_not_followed");
        limitations.push("symlink_not_followed");
        continue;
      }
      setOwn(treeBlobs, filePath, blobSha);
    }
    return [treeBlobs, limitations];
  }

  async scanPaths(req: SourceRequest, options?: ScanPathsOptions): Promise<string[]> {
    const current = this._resolveHead(req);
    if (options?.includeOutOfScope) {
      return this._unscopedTreePaths(req, current);
    }
    const [blobs] = this._snapshotTree(req, current);
    return Object.keys(blobs).sort(compareCodePoints);
  }

  private async _collectSnapshot(
    req: SourceRequest,
    previous: SourceCursor | null,
  ): Promise<CollectionResult> {
    const prev = previous ?? SourceCursorSchema.parse({});
    const current = this._resolveHead(req);
    if (
      prev.head === current &&
      prev.pending.length === 0 &&
      !prev.target &&
      snapshotScopesEqual(prev.snapshot_scope, req.snapshot_scope)
    ) {
      let cursor = prev;
      let nextAck = prev.acknowledged_out_of_scope_dirs;
      if (nextAck === null) {
        nextAck = hasAllowlistScope(req)
          ? computeOutOfScopeBoundaryDirs(this._unscopedTreePaths(req, current), req).boundaryDirs
          : [];
      }
      if (
        prev.first_activity_at === null ||
        prev.last_activity_at === null ||
        nextAck !== prev.acknowledged_out_of_scope_dirs
      ) {
        const [firstAt, lastAt, src] =
          prev.first_activity_at === null || prev.last_activity_at === null
            ? this._activityBounds(req, current, prev)
            : [prev.first_activity_at, prev.last_activity_at, prev.activity_source];
        cursor = SourceCursorSchema.parse({
          ...prev,
          acknowledged_out_of_scope_dirs: nextAck,
          first_activity_at: firstAt,
          last_activity_at: lastAt,
          activity_source: src,
        });
      }
      const skippedLims = [...new Set(Object.values(cursor.skipped))].sort(compareCodePoints);
      logger.info("collect_source_completed:mode=snapshot,fast_path=true,records=0,pending=0");
      const fastResult = CollectionResultSchema.parse({
        cursor,
        coverage: makeCoverage(req, current, skippedLims.length === 0, skippedLims),
        fast_path: true,
      });
      preserveOwnRecordKeys(fastResult.cursor.inventory, cursor.inventory);
      preserveOwnRecordKeys(fastResult.cursor.baseline, cursor.baseline);
      preserveOwnRecordKeys(fastResult.cursor.skipped, cursor.skipped);
      preserveOwnRecordKeys(fastResult.cursor.path_attributions, cursor.path_attributions);
      return fastResult;
    }

    const target = prev.target && prev.pending.length > 0 ? prev.target : current;
    const safeTarget = assertSafeGitRevision(target, "git_read_failed");
    let limitations: string[] = [];
    let baseline: Record<string, string> =
      prev.target === safeTarget && prev.pending.length > 0
        ? cloneOwnRecord(prev.baseline)
        : cloneOwnRecord(prev.inventory);

    let safePrevHead: string | null = null;
    if (prev.head) {
      safePrevHead = assertSafeGitRevision(prev.head, "git_read_failed");
    }

    const baseAvailable = Boolean(
      safePrevHead &&
        !prev.target &&
        this._gitOpt(req, ["cat-file", "-e", "--end-of-options", safePrevHead]) !== null,
    );
    if (baseAvailable && Object.keys(baseline).length === 0 && safePrevHead) {
      const [before] = this._snapshotTree(req, safePrevHead);
      baseline = {};
      for (const [p, sha] of Object.entries(before)) {
        if (snapshotScopeAllows(prev.snapshot_scope, p)) {
          setOwn(baseline, p, sha);
        }
      }
    }

    let treeBlobs: Record<string, string>;
    if (
      baseAvailable &&
      safePrevHead &&
      snapshotScopesEqual(prev.snapshot_scope, req.snapshot_scope)
    ) {
      treeBlobs = cloneOwnRecord(baseline);
      for (const [filePath, sha] of Object.entries(
        this._changedBlobs(req, safePrevHead, safeTarget),
      )) {
        if (sha === null) {
          delete treeBlobs[filePath];
        } else {
          setOwn(treeBlobs, filePath, sha);
        }
      }
    } else {
      [treeBlobs, limitations] = this._snapshotTree(req, safeTarget);
    }

    let selected: string[];
    let inventory: Record<string, string> = {};
    const skipped: Record<string, string> = {};

    if (prev.target === safeTarget && prev.pending.length > 0) {
      selected = prev.pending.filter((p) => Object.hasOwn(treeBlobs, p));
      inventory = cloneOwnRecord(prev.inventory);
      for (const [p, r] of Object.entries(prev.skipped)) {
        if (Object.hasOwn(treeBlobs, p)) {
          setOwn(skipped, p, r);
        }
      }
    } else {
      selected = [];
      const sortedTreePaths = Object.keys(treeBlobs).sort(compareCodePoints);
      for (const p of sortedTreePaths) {
        const sha = getOwn(treeBlobs, p)!;
        if (getOwn(baseline, p) !== sha) {
          selected.push(p);
        } else {
          setOwn(inventory, p, sha);
        }
      }
      for (const [p, r] of Object.entries(prev.skipped)) {
        if (Object.hasOwn(treeBlobs, p) && getOwn(baseline, p) === getOwn(treeBlobs, p)) {
          setOwn(skipped, p, r);
        }
      }
    }

    let pathAttributions: Record<string, string>;
    let authorshipMode = prev.authorship_mode;
    let authorshipHead = prev.authorship_head;

    if (selected.length > 0 && req.owner_emails.size > 0) {
      [pathAttributions, authorshipMode] = updateLocalGitPathsIncremental(
        req,
        prev.authorship_head,
        safeTarget,
        this.gitFn,
        {
          treePaths: Object.keys(treeBlobs).sort(compareCodePoints),
          selectedPaths: selected,
          previousMode: prev.authorship_mode,
          previousAttributions: prev.path_attributions,
        },
      );
      authorshipHead = safeTarget;
    } else {
      pathAttributions = {};
      for (const [p, v] of Object.entries(prev.path_attributions)) {
        if (Object.hasOwn(treeBlobs, p)) {
          setOwn(pathAttributions, p, v);
        }
      }
    }

    const records: EvidenceRecord[] = [];
    const retry: string[] = [];
    const invalidated: string[] = [];

    for (const filePath of selected) {
      try {
        const [text, metadata] = await this._snapshotBlob(req, safeTarget, filePath);
        const attr = (getOwn(pathAttributions, filePath) ??
          "unverified") as EvidenceRecord["attribution"];
        records.push(
          makeEvidence(req, safeTarget, filePath, text, {
            origin: "snapshot",
            attribution: attr,
            ...metadataToEvidenceOptions(metadata),
          }),
        );
        setOwn(inventory, filePath, getOwn(treeBlobs, filePath)!);
        delete skipped[filePath];
        invalidated.push(filePath);
      } catch (error) {
        if (error instanceof TracefolioError) {
          limitations.push(error.code);
          if (isPermanentContentError(error.code)) {
            setOwn(inventory, filePath, getOwn(treeBlobs, filePath)!);
            setOwn(skipped, filePath, error.code);
            continue;
          }
          retry.push(filePath);
        } else {
          throw error;
        }
      }
    }

    const pending = retry;
    if (pending.length === 0) {
      const deletedPaths = Object.keys(baseline)
        .filter((p) => !Object.hasOwn(treeBlobs, p))
        .sort(compareCodePoints);
      for (const deletedPath of deletedPaths) {
        if (Object.hasOwn(prev.skipped, deletedPath)) {
          continue;
        }
        const deleted = this._gitOpt(req, [
          "log",
          "-1",
          "--no-renames",
          "--diff-filter=D",
          "--format=%H%n%B",
          "--end-of-options",
          safeTarget,
          "--",
          `:(literal)${deletedPath}`,
        ]);
        let message = "File deleted from source snapshot.";
        if (deleted && deleted.byteLength > 0) {
          message += `\nDeletion commit: ${deleted.toString("utf8").trim()}`;
        }
        records.push(makeEvidence(req, safeTarget, deletedPath, message, { origin: "snapshot" }));
        invalidated.push(deletedPath);
      }
    } else {
      limitations.push("pending_files");
    }

    if (safeTarget !== current) {
      limitations.push("head_changed");
    }
    limitations.push(...[...new Set(Object.values(skipped))].sort(compareCodePoints));
    const complete = pending.length === 0 && limitations.length === 0;
    const [firstAt, lastAt, activitySrc] = this._activityBounds(req, safeTarget, prev);

    const acknowledgedDirs =
      pending.length > 0
        ? prev.acknowledged_out_of_scope_dirs
        : hasAllowlistScope(req)
          ? computeOutOfScopeBoundaryDirs(this._unscopedTreePaths(req, safeTarget), req)
              .boundaryDirs
          : [];

    const cursor = SourceCursorSchema.parse({
      fingerprint: prev.fingerprint,
      head: pending.length > 0 ? prev.head : safeTarget,
      target: pending.length > 0 ? safeTarget : null,
      pending,
      inventory,
      baseline: pending.length > 0 ? baseline : {},
      skipped,
      acknowledged_out_of_scope_dirs: acknowledgedDirs,
      authorship_head: authorshipHead,
      authorship_mode: authorshipMode,
      path_attributions: pathAttributions,
      first_activity_at: firstAt,
      last_activity_at: lastAt,
      activity_source: activitySrc,
    });

    logger.info(
      `collect_source_completed:mode=snapshot,fast_path=false,records=${records.length},pending=${pending.length}`,
    );

    const result = CollectionResultSchema.parse({
      evidence: records,
      cursor,
      coverage: makeCoverage(req, safeTarget, complete, limitations),
      invalidated_paths: [...new Set(invalidated)].sort(compareCodePoints),
      changed: records.length > 0,
    });
    preserveOwnRecordKeys(result.cursor.inventory, inventory);
    if (pending.length > 0) {
      preserveOwnRecordKeys(result.cursor.baseline, baseline);
    }
    preserveOwnRecordKeys(result.cursor.skipped, skipped);
    preserveOwnRecordKeys(result.cursor.path_attributions, pathAttributions);
    return result;
  }

  async collectSource(
    req: SourceRequest,
    previous: SourceCursor | null,
  ): Promise<CollectionResult> {
    if (req.source.collection_mode === "snapshot") {
      return this._collectSnapshot(req, previous);
    }

    const prev = previous ?? SourceCursorSchema.parse({});
    const current = this._resolveHead(req);
    const warnings: string[] = [];
    let target: string;
    let remaining: string[];

    if (prev.pending.length > 0) {
      if (!prev.target) {
        throw new TracefolioError("git_read_failed", "Operation could not be completed.", 4);
      }
      target = assertSafeGitRevision(prev.target, "git_read_failed");
      remaining = prev.pending.map((sha) => assertSafeGitRevision(sha, "git_read_failed"));
    } else {
      target = current;
      let base = prev.head;
      if (base === target) {
        let cursor = prev;
        if (prev.first_activity_at === null || prev.last_activity_at === null) {
          const [firstAt, lastAt, src] = this._activityBounds(req, target, prev);
          if (firstAt || lastAt) {
            cursor = SourceCursorSchema.parse({
              ...prev,
              first_activity_at: firstAt,
              last_activity_at: lastAt,
              activity_source: src,
            });
          }
        }
        logger.info("collect_source_completed:mode=commits,fast_path=true,records=0,pending=0");
        return CollectionResultSchema.parse({
          cursor,
          coverage: makeCoverage(req, target, true),
          fast_path: true,
        });
      }
      if (base) {
        const safeBase = assertSafeGitRevision(base, "git_read_failed");
        if (
          this._gitOpt(req, [
            "merge-base",
            "--is-ancestor",
            "--end-of-options",
            safeBase,
            target,
          ]) === null
        ) {
          base = null;
          warnings.push("history_reconciled");
          logger.warn("history_reconciled");
        } else {
          base = safeBase;
        }
      }
      const revisionRange = base ? `${base}..${target}` : target;
      const revListRaw = this._git(req, [
        "rev-list",
        "--topo-order",
        "--reverse",
        "--end-of-options",
        revisionRange,
        "--",
      ]);
      remaining = pySplitLines(revListRaw.toString("utf8"));
    }

    const failedInParse = new Set<string>();
    const limitations: string[] = [];
    const selected = remaining.slice(0, req.limits.max_commits_per_run);
    const changes: FileChange[] = [];

    for (const rawSha of selected) {
      const sha = assertSafeGitRevision(rawSha, "git_read_failed");
      const meta = this._git(req, [
        "show",
        "-s",
        "--format=%ae%n%P%n%B",
        "--end-of-options",
        sha,
        "--",
      ]).toString("utf8");
      const [email = "", parentsLine = "", message = ""] = splitMax(meta, "\n", 2);
      const trimmedParents = parentsLine.trim();
      const parents = trimmedParents ? trimmedParents.split(/\s+/) : [];
      const parent = parents.length > 0 ? assertSafeGitRevision(parents[0], "git_read_failed") : null;
      const [attribution] = classifyCommitAttribution(email, {
        parentCount: parents.length,
        message,
        ownerEmails: req.owner_emails,
      });

      const deltaArgs = parent
        ? ["--end-of-options", parent, sha, "--"]
        : ["--root", "--end-of-options", sha, "--"];
      const rawPaths = this._git(req, [
        "diff-tree",
        "--no-commit-id",
        "--name-status",
        "-r",
        "-z",
        "-M",
        ...deltaArgs,
      ])
        .toString("utf8")
        .split("\0");

      let commitOk = true;
      let firstInCommit = true;
      const fullMsg = message.trim();
      const subject = fullMsg ? (pySplitLines(fullMsg)[0] ?? "") : "";
      let index = 0;

      while (index < rawPaths.length - 1) {
        const status = rawPaths[index];
        if (!status) {
          index += 1;
          continue;
        }
        let oldPath: string;
        let filePath: string;
        if (status.startsWith("R") || status.startsWith("C")) {
          if (index + 2 >= rawPaths.length) break;
          oldPath = rawPaths[index + 1];
          filePath = rawPaths[index + 2];
          index += 3;
        } else {
          if (index + 1 >= rawPaths.length) break;
          oldPath = rawPaths[index + 1];
          filePath = rawPaths[index + 1];
          index += 2;
        }

        if (!pathAllowed(filePath, req.source.include_paths, req.source.exclude_paths)) {
          continue;
        }
        try {
          if (
            oldPath !== filePath &&
            !pathAllowed(oldPath, req.source.include_paths, req.source.exclude_paths)
          ) {
            throw new TracefolioError(
              "rename_source_out_of_scope",
              "Operation could not be completed.",
              3,
            );
          }
          const label = parents.length > 1 ? "merge_context" : "commit";
          const msgText = firstInCommit ? fullMsg : subject;
          firstInCommit = false;
          changes.push({
            sha,
            parent,
            path: filePath,
            old_path: oldPath,
            status,
            message: `${label}: ${msgText}`,
            attribution,
            patch: status === "R100" ? "" : null,
          });
        } catch (error) {
          if (error instanceof TracefolioError) {
            commitOk = false;
            limitations.push(error.code);
          } else {
            throw error;
          }
        }
      }

      if (!commitOk) {
        failedInParse.add(sha);
      }
    }

    const { records, paths, retry: failed } = await collectDeltas(
      req,
      changes,
      (revision, filePath) => this._blob(req, revision, filePath),
      limitations,
    );

    const pending = selected.filter((sha) => failed.has(sha) || failedInParse.has(sha));
    pending.push(...remaining.slice(selected.length));
    if (pending.length > 0) {
      limitations.push("pending_commits");
    }
    if (target !== current) {
      limitations.push("head_changed");
    }

    const boundsPrev = warnings.includes("history_reconciled")
      ? SourceCursorSchema.parse({})
      : prev;
    const [firstAt, lastAt, activitySrc] = this._activityBounds(req, target, boundsPrev);
    const cursor = SourceCursorSchema.parse({
      fingerprint: prev.fingerprint,
      head: pending.length > 0 ? prev.head : target,
      target: pending.length > 0 ? target : null,
      pending,
      first_activity_at: firstAt,
      last_activity_at: lastAt,
      activity_source: activitySrc,
    });

    logger.info(
      `collect_source_completed:mode=commits,fast_path=false,records=${records.length},pending=${pending.length}`,
    );

    return CollectionResultSchema.parse({
      evidence: records,
      cursor,
      coverage: makeCoverage(req, target, limitations.length === 0, limitations),
      invalidated_paths: [...new Set(paths)].sort(compareCodePoints),
      changed: records.length > 0,
      warnings,
    });
  }
}
