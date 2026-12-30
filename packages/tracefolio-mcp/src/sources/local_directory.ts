/**
 * Local directory snapshot provider with 64-bit BigInt mtimeNs precision (R10),
 * racy-filesystem protection, and non-following symlink/junction traversal.
 *
 * Exact TypeScript port of src/tracefolio/sources/local_directory.py.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareCodePoints, digest } from "../canonical.js";
import { toUtc, utcNow } from "../contracts/common.js";
import {
  CollectionResultSchema,
  ContextResultSchema,
  snapshotScopeDescend,
  SourceCursorSchema,
  type ActivitySource,
  type CellProvenance,
  type CollectionResult,
  type ContextResult,
  type EvidenceRecord,
  type IntOrBigInt,
  type SourceCursor,
} from "../contracts/evidence.js";
import { TracefolioError } from "../errors.js";
import { createLogger } from "../logger.js";
import {
  isRelativeTo,
  mandatoryAllowed,
  pathAllowed,
  resolveAllowedPath,
  safeRelative,
} from "../privacy.js";
import {
  computeOutOfScopeBoundaryDirs,
  evaluateScopeDrift,
  hasAllowlistScope,
  isFullSnapshot,
  isPermanentContentError,
  makeCoverage,
  makeEvidence,
  snapshotPathAllowed,
  unscopedPrivacyAllowed,
  type ContextRequest,
  type MakeEvidenceOptions,
  type ScanPathsOptions,
  type SourceProvider,
  type SourceRequest,
} from "./base.js";
import { normalizeText } from "./notebooks.js";
import { isDocumentArtifact } from "./pdfs.js";

const logger = createLogger("local_directory");

/**
 * Racy-filesystem margin (2s): only trust (mtime_ns, size) fast-skip when a file's
 * mtime is safely older than the previous observation timestamp.
 */
export const RACY_MARGIN_NS = 2_000_000_000n;

const CHECK_UPDATES_PATH_LIMIT = 200;
const READ_CHUNK_BYTES = 65_536;
const MAX_SAFE_READ_SIZE = BigInt(Number.MAX_SAFE_INTEGER);

interface LastStatSlot {
  value: [bigint, bigint] | null;
}

const lastStatStore = new AsyncLocalStorage<LastStatSlot>();

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneOwnRecord<T>(source: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(source)) {
    setOwn(out, key, source[key]);
  }
  return out;
}

const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function parseUtcNs(raw: string | null | undefined): bigint | null {
  if (!raw) return null;
  const match = ISO_DATETIME_RE.exec(raw.trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const fracRaw = match[7] ?? "";
  let tz = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  let baseSec: bigint;
  if (tz) {
    if (tz !== "Z" && !tz.includes(":")) {
      tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    }
    const isoWhole = `${match[1]}-${match[2]}-${match[3]}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}${tz}`;
    const ms = Date.parse(isoWhole);
    if (Number.isNaN(ms)) return null;
    baseSec = BigInt(Math.trunc(ms / 1000));
  } else {
    const localDate = new Date(year, month - 1, day, hour, minute, second);
    if (Number.isNaN(localDate.getTime())) return null;
    baseSec = BigInt(Math.trunc(localDate.getTime() / 1000));
  }

  const fracNs = fracRaw ? BigInt(fracRaw.slice(0, 9).padEnd(9, "0")) : 0n;
  return baseSec * 1_000_000_000n + fracNs;
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function resolveConfinedPath(root: string, relPath: string): string {
  const target = resolveAllowedPath(root, relPath);
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync.native(root);
  } catch {
    throw new TracefolioError("unsafe_path");
  }
  const resolvedRel = path.relative(resolvedRoot, target).split(path.sep).join("/");
  if (!resolvedRel || !mandatoryAllowed(resolvedRel)) {
    throw new TracefolioError("unsafe_path");
  }
  const rel = safeRelative(relPath);
  let walkCur = resolvedRoot;
  for (const seg of rel.split("/")) {
    walkCur = path.join(walkCur, seg);
    try {
      const lst = fs.lstatSync(walkCur);
      if (lst.isSymbolicLink()) {
        throw new TracefolioError(
          "symlink_not_followed",
          "Operation could not be completed.",
          3,
        );
      }
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        break;
      }
      throw new TracefolioError("unsafe_path");
    }
  }
  return target;
}

function safeStatPair(root: string, relPath: string): [bigint, bigint] | null {
  try {
    const target = resolveConfinedPath(root, relPath);
    const st = fs.statSync(target, { bigint: true });
    return [st.mtimeNs, st.size];
  } catch {
    return null;
  }
}

function statPairsEqual(
  a: readonly IntOrBigInt[] | null | undefined,
  b: readonly IntOrBigInt[] | null | undefined,
): boolean {
  if (!a || !b || a.length !== 2 || b.length !== 2) return false;
  return BigInt(a[0]) === BigInt(b[0]) && BigInt(a[1]) === BigInt(b[1]);
}

function mtimeNsToWholeSeconds(mtimeNs: bigint): number {
  const wholeSec =
    mtimeNs >= 0n ? mtimeNs / 1_000_000_000n : (mtimeNs - 999_999_999n) / 1_000_000_000n;
  return Number(wholeSec);
}

function directoryMtimeBounds(
  root: string,
  paths: readonly string[],
): [string | null, string | null, ActivitySource | null] {
  const mtimes: string[] = [];
  for (const rel of paths) {
    const pair = safeStatPair(root, rel);
    if (pair === null) {
      continue;
    }
    const ts = toUtc(mtimeNsToWholeSeconds(pair[0]));
    if (ts) {
      mtimes.push(ts);
    }
  }
  if (mtimes.length === 0) {
    return [null, null, null];
  }
  mtimes.sort(compareCodePoints);
  return [mtimes[0], mtimes[mtimes.length - 1], "filesystem_mtime"];
}

interface BoundedReadResult {
  raw: Buffer;
  fdStat: fs.BigIntStats;
}

function readBoundedBytes(
  target: string,
  full: boolean,
  limit: number,
  remaining: number | null,
): BoundedReadResult {
  const fd = fs.openSync(target, "r");
  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (!full && remaining !== null && fdStat.size > BigInt(remaining)) {
      throw new TracefolioError("source_byte_budget", "Operation could not be completed.", 3);
    }
    if (!full && fdStat.size > BigInt(limit)) {
      throw new TracefolioError("content_budget", "Operation could not be completed.", 3);
    }
    if (full && fdStat.size >= MAX_SAFE_READ_SIZE) {
      throw new TracefolioError("content_budget", "Operation could not be completed.", 3);
    }
    const readCap = full ? Number(fdStat.size) : limit;
    const maxBytes = readCap + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const toRead = Math.min(READ_CHUNK_BYTES, maxBytes - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) {
        break;
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
    const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
    return { raw, fdStat };
  } finally {
    fs.closeSync(fd);
  }
}

function extractEvidenceMeta(
  metadata: Record<string, unknown>,
): Pick<MakeEvidenceOptions, "normalization" | "cells"> {
  const out: Pick<MakeEvidenceOptions, "normalization" | "cells"> = {};
  if (
    metadata.normalization === "notebook-source-v1" ||
    metadata.normalization === "pdf-text-v1"
  ) {
    out.normalization = metadata.normalization;
  }
  if (Array.isArray(metadata.cells)) {
    out.cells = metadata.cells as CellProvenance[];
  }
  return out;
}

function cloneFileStats(
  source: Record<string, IntOrBigInt[]>,
): Record<string, IntOrBigInt[]> {
  const cloned: Record<string, IntOrBigInt[]> = {};
  for (const k of Object.keys(source)) {
    const v = source[k];
    setOwn(cloned, k, v.length === 2 ? [BigInt(v[0]), BigInt(v[1])] : [...v]);
  }
  return cloned;
}

export class LocalDirectoryProvider implements SourceProvider {
  checkUpdates(req: SourceRequest, cursor: SourceCursor): Record<string, unknown> {
    const paths = this.scanPaths(req);
    if (!cursor.head) {
      logger.info(`check_updates_completed:status=initial,files=${paths.length}`);
      return { status: "initial", file_count: paths.length };
    }
    const stats = new Map<string, [bigint, bigint]>();
    for (const filePath of paths) {
      const pair = safeStatPair(req.locator, filePath);
      if (pair === null) {
        logger.warn("check_updates_stat_failed", "unstable_observation");
        throw new TracefolioError("unstable_observation", "Operation could not be completed.", 3);
      }
      stats.set(filePath, pair);
    }
    const allPaths = new Set<string>([...stats.keys(), ...Object.keys(cursor.file_stats)]);
    const changed: string[] = [];
    for (const filePath of allPaths) {
      const currentPair = stats.get(filePath);
      const prevPair = Object.hasOwn(cursor.file_stats, filePath)
        ? cursor.file_stats[filePath]
        : undefined;
      if (!statPairsEqual(currentPair, prevPair)) {
        changed.push(filePath);
      }
    }
    changed.sort(compareCodePoints);
    const status = changed.length > 0 ? "changed" : "unchanged";
    const truncated = changed.length > CHECK_UPDATES_PATH_LIMIT;
    logger.info(
      `check_updates_completed:status=${status},files=${paths.length},changed=${changed.length},truncated=${truncated}`,
    );
    const result: Record<string, unknown> = {
      status,
      method: "mtime_size",
      paths: changed.slice(0, CHECK_UPDATES_PATH_LIMIT),
      path_count: changed.length,
      truncated,
    };
    if (hasAllowlistScope(req)) {
      const allPrivacyPaths = this.scanPaths(req, { includeOutOfScope: true });
      const drift = evaluateScopeDrift(
        allPrivacyPaths,
        req,
        cursor.acknowledged_out_of_scope_dirs,
        Object.keys(cursor.inventory).length > 0,
      );
      if (drift.scope_drift) {
        result.scope_drift = true;
        result.out_of_scope_dirs = drift.out_of_scope_dirs;
        result.out_of_scope_path_count = drift.out_of_scope_path_count;
      }
    }
    return result;
  }

  scanPaths(req: SourceRequest, options?: ScanPathsOptions): string[] {
    const includeOutOfScope = options?.includeOutOfScope ?? false;
    let resolvedRoot: string;
    try {
      resolvedRoot = fs.realpathSync.native(req.locator);
      if (!fs.statSync(resolvedRoot).isDirectory()) {
        throw new Error("not_a_directory");
      }
    } catch {
      logger.warn("scan_paths_root_failed", "directory_scan_failed");
      throw new TracefolioError("directory_scan_failed", "Operation could not be completed.", 3);
    }

    const walked: string[] = [];

    const walk = (currentDir: string, relPrefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        logger.warn("scan_paths_readdir_failed", "directory_scan_failed");
        throw new TracefolioError("directory_scan_failed", "Operation could not be completed.", 3);
      }

      const childDirs: Array<{ name: string; relDir: string; fullPath: string }> = [];

      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        const fullPath = path.join(currentDir, entry.name);
        let lst: fs.BigIntStats;
        try {
          lst = fs.lstatSync(fullPath, { bigint: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          logger.warn("scan_paths_lstat_failed", "directory_scan_failed");
          throw new TracefolioError(
            "directory_scan_failed",
            "Operation could not be completed.",
            3,
          );
        }

        // Never follow symlinks or Windows directory junctions (reparse points).
        if (lst.isSymbolicLink()) {
          continue;
        }

        // Defense-in-depth confinement: resolved target must stay inside resolvedRoot.
        let resolvedEntry: string;
        try {
          resolvedEntry = fs.realpathSync.native(fullPath);
        } catch {
          continue;
        }
        if (!isRelativeTo(resolvedEntry, resolvedRoot)) {
          continue;
        }

        if (lst.isDirectory()) {
          const relDir = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (
            (includeOutOfScope || snapshotScopeDescend(req.snapshot_scope, relDir)) &&
            mandatoryAllowed(`${relDir}/scope`)
          ) {
            childDirs.push({ name: entry.name, relDir, fullPath });
          }
        } else if (lst.isFile()) {
          const relFile = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (
            includeOutOfScope
              ? unscopedPrivacyAllowed(req, relFile)
              : snapshotPathAllowed(req, relFile)
          ) {
            walked.push(relFile);
          }
        }
      }

      childDirs.sort((a, b) => compareCodePoints(a.name, b.name));
      for (const child of childDirs) {
        walk(child.fullPath, child.relDir);
      }
    };

    walk(req.locator, "");
    return walked.sort(compareCodePoints);
  }

  async _read(
    req: SourceRequest,
    relPath: string,
    remaining: number | null = null,
  ): Promise<[string, Record<string, unknown>, number]> {
    const slot = lastStatStore.getStore();
    if (slot) {
      slot.value = null;
    }
    const target = resolveConfinedPath(req.locator, relPath);
    const full = isFullSnapshot(req);
    const limit = isDocumentArtifact(relPath)
      ? req.limits.max_notebook_bytes
      : req.limits.max_text_file_bytes;

    try {
      const before = fs.statSync(target, { bigint: true });
      if (!full && remaining !== null && before.size > BigInt(remaining)) {
        throw new TracefolioError("source_byte_budget", "Operation could not be completed.", 3);
      }
      if (!full && before.size > BigInt(limit)) {
        throw new TracefolioError("content_budget", "Operation could not be completed.", 3);
      }
      if (full && before.size >= MAX_SAFE_READ_SIZE) {
        throw new TracefolioError("content_budget", "Operation could not be completed.", 3);
      }
      const { raw, fdStat } = readBoundedBytes(target, full, limit, remaining);
      const after = fs.statSync(target, { bigint: true });
      if (
        before.mtimeNs !== fdStat.mtimeNs ||
        before.size !== fdStat.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.size !== after.size
      ) {
        throw new TracefolioError("unstable_observation", "Operation could not be completed.", 3);
      }
      if (slot) {
        slot.value = [after.mtimeNs, after.size];
      }
      const [text, metadata] = await normalizeText(raw, relPath, req.limits, {
        fullContent: full,
      });
      return [text, metadata, raw.byteLength];
    } catch (err) {
      if (err instanceof TracefolioError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new TracefolioError("source_missing", "Operation could not be completed.", 3);
      }
      logger.warn("read_file_failed", "source_read_failed");
      throw new TracefolioError("source_read_failed", "Operation could not be completed.", 3);
    }
  }

  async readContext(request: ContextRequest): Promise<ContextResult> {
    const req = request.source_request;
    if (!pathAllowed(request.path, req.source.include_paths, req.source.exclude_paths)) {
      throw new TracefolioError("context_out_of_scope");
    }
    const [text, metadata] = await this._read(req, request.path);
    const revision = `sha256:${sha256Utf8(text)}`;
    if (revision !== request.revision) {
      throw new TracefolioError("context_revision_changed");
    }
    const record = makeEvidence(req, revision, request.path, text, {
      origin: "context",
      ...extractEvidenceMeta(metadata),
    });
    return ContextResultSchema.parse({
      evidence: [record],
      coverage: makeCoverage(req, revision, true),
    });
  }

  async collectSource(
    req: SourceRequest,
    previous: SourceCursor | null,
  ): Promise<CollectionResult> {
    const slot: LastStatSlot = { value: null };
    return lastStatStore.run(slot, async () => {
      const prev = previous ?? SourceCursorSchema.parse({});
      let verification = [...prev.verification_pending];
      const resumed = Boolean(
        prev.target !== null || prev.pending.length > 0 || verification.length > 0,
      );

      let names: string[];
      let inventory: Record<string, string>;
      let baseline: Record<string, string>;
      let skipped: Record<string, string>;
      let fileStats: Record<string, IntOrBigInt[]>;

      if (resumed) {
        names = [...prev.pending];
        inventory = cloneOwnRecord(prev.inventory);
        baseline = cloneOwnRecord(prev.baseline);
        skipped = cloneOwnRecord(prev.skipped);
        fileStats = cloneFileStats(prev.file_stats);
      } else {
        const walked = this.scanPaths(req);
        const prevObsNs = parseUtcNs(prev.observed_at);
        names = [];
        inventory = {};
        skipped = {};
        fileStats = {};
        baseline = cloneOwnRecord(prev.inventory);

        for (const filePath of walked) {
          const statPair = safeStatPair(req.locator, filePath);
          const prevStat = Object.hasOwn(prev.file_stats, filePath)
            ? prev.file_stats[filePath]
            : undefined;
          const canFastSkip =
            statPair !== null &&
            prevStat !== undefined &&
            prevStat.length === 2 &&
            BigInt(prevStat[0]) === statPair[0] &&
            BigInt(prevStat[1]) === statPair[1] &&
            prevObsNs !== null &&
            prevObsNs - statPair[0] >= RACY_MARGIN_NS &&
            (Object.hasOwn(prev.inventory, filePath) || Object.hasOwn(prev.skipped, filePath));

          if (canFastSkip) {
            setOwn(fileStats, filePath, statPair);
            if (Object.hasOwn(prev.inventory, filePath)) {
              setOwn(inventory, filePath, prev.inventory[filePath]);
            }
            if (Object.hasOwn(prev.skipped, filePath)) {
              setOwn(skipped, filePath, prev.skipped[filePath]);
            }
          } else {
            names.push(filePath);
          }
        }
        verification = [];
      }

      const full = isFullSnapshot(req);
      const selected = full ? names : names.slice(0, req.limits.max_files_per_source);
      const records: EvidenceRecord[] = [];
      const retry: string[] = [];
      const limitations: string[] = [];
      const invalidated: string[] = [];
      const deletions = new Set<string>();

      const removed = (filePath: string): void => {
        const hadInv = Object.hasOwn(inventory, filePath) ? inventory[filePath] : undefined;
        delete inventory[filePath];
        const last =
          hadInv ?? (Object.hasOwn(baseline, filePath) ? baseline[filePath] : undefined);
        delete fileStats[filePath];
        const hadSkipped = Object.hasOwn(skipped, filePath);
        delete skipped[filePath];
        const wasSkipped = hadSkipped || Object.hasOwn(prev.skipped, filePath);
        if (last && !wasSkipped && !deletions.has(filePath)) {
          records.push(
            makeEvidence(
              req,
              `deleted-${last}`,
              filePath,
              "File deleted from source snapshot.",
            ),
          );
          invalidated.push(filePath);
          deletions.add(filePath);
        }
      };

      let total = 0;
      for (const filePath of selected) {
        try {
          slot.value = null;
          const [text, metadata, size] = await this._read(
            req,
            filePath,
            req.limits.max_total_source_bytes - total,
          );
          total += size;
          if (!full && total > req.limits.max_total_source_bytes) {
            throw new TracefolioError("source_byte_budget", "Operation could not be completed.", 3);
          }
          const contentHash = sha256Utf8(text);
          setOwn(inventory, filePath, contentHash);
          delete skipped[filePath];
          const statPair = slot.value ?? safeStatPair(req.locator, filePath);
          if (statPair !== null) {
            setOwn(fileStats, filePath, statPair);
          }
          if (!verification.includes(filePath)) {
            verification.push(filePath);
          }
          const baselineHash = Object.hasOwn(baseline, filePath) ? baseline[filePath] : undefined;
          if (baselineHash !== contentHash) {
            records.push(
              makeEvidence(
                req,
                `sha256:${contentHash}`,
                filePath,
                text,
                extractEvidenceMeta(metadata),
              ),
            );
            invalidated.push(filePath);
          }
        } catch (err) {
          if (!(err instanceof TracefolioError)) {
            throw err;
          }
          if (err.code === "source_missing") {
            removed(filePath);
            continue;
          }
          if (isPermanentContentError(err.code)) {
            setOwn(skipped, filePath, err.code);
            limitations.push(err.code);
            const statPair = safeStatPair(req.locator, filePath);
            if (statPair !== null) {
              setOwn(fileStats, filePath, statPair);
            }
            continue;
          }
          retry.push(filePath);
          limitations.push(err.code);
        }
      }

      const pending = [...retry, ...names.slice(selected.length)];

      if (pending.length === 0 && verification.length > 0) {
        // Verify only files read during this scan cycle (unchanged fast-skipped files
        // were already verified in a prior complete run).
        const slots = req.limits.max_files_per_source - selected.length;
        let remainingVerification: string[] = [];
        for (let index = 0; index < verification.length; index++) {
          const filePath = verification[index];
          if (!full && index >= slots) {
            remainingVerification = verification.slice(index);
            limitations.push("verification_pending");
            break;
          }
          if (!Object.hasOwn(inventory, filePath)) {
            continue;
          }
          try {
            slot.value = null;
            const [verified, , size] = await this._read(
              req,
              filePath,
              req.limits.max_total_source_bytes - total,
            );
            total += size;
            if (sha256Utf8(verified) !== inventory[filePath]) {
              throw new TracefolioError(
                "unstable_observation",
                "Operation could not be completed.",
                3,
              );
            }
          } catch (err) {
            if (!(err instanceof TracefolioError)) {
              throw err;
            }
            if (err.code === "source_missing") {
              removed(filePath);
              continue;
            }
            if (err.code === "source_byte_budget") {
              remainingVerification = verification.slice(index);
              limitations.push(err.code);
              break;
            }
            if (isPermanentContentError(err.code)) {
              delete inventory[filePath];
              setOwn(skipped, filePath, err.code);
              limitations.push(err.code);
              continue;
            }
            pending.push(filePath);
            limitations.push(err.code);
            // Refresh this file, then verify the new inventory again.
            break;
          }
        }
        verification = remainingVerification;
      }

      const complete = pending.length === 0 && verification.length === 0;
      if (complete) {
        const deletedPaths = Object.keys(baseline)
          .filter((p) => !Object.hasOwn(inventory, p))
          .sort(compareCodePoints);
        for (const deletedPath of deletedPaths) {
          if (
            deletions.has(deletedPath) ||
            Object.hasOwn(skipped, deletedPath) ||
            Object.hasOwn(prev.skipped, deletedPath)
          ) {
            continue;
          }
          records.push(
            makeEvidence(
              req,
              `deleted-${baseline[deletedPath]}`,
              deletedPath,
              "File deleted from source snapshot.",
            ),
          );
          invalidated.push(deletedPath);
        }
        const skippedCodes = [...new Set(Object.values(skipped))].sort(compareCodePoints);
        limitations.push(...skippedCodes);
      } else {
        limitations.push("pending_files");
      }

      const revision = `sha256:${digest(inventory)}`;
      const sortedInventoryKeys = Object.keys(inventory).sort(compareCodePoints);
      let [firstAt, lastAt, activitySrc] = directoryMtimeBounds(req.locator, sortedInventoryKeys);
      if (!complete) {
        const bounds = [prev.first_activity_at, prev.last_activity_at, firstAt, lastAt].filter(
          (d): d is string => Boolean(d),
        );
        if (bounds.length > 0) {
          bounds.sort(compareCodePoints);
          firstAt = bounds[0];
          lastAt = bounds[bounds.length - 1];
        } else {
          firstAt = null;
          lastAt = null;
        }
        activitySrc = activitySrc ?? prev.activity_source;
      }

      const fastPath =
        !resumed &&
        selected.length === 0 &&
        records.length === 0 &&
        complete &&
        prev.head !== null;

      const acknowledgedDirs = complete
        ? hasAllowlistScope(req)
          ? computeOutOfScopeBoundaryDirs(
              this.scanPaths(req, { includeOutOfScope: true }),
              req,
            ).boundaryDirs
          : []
        : prev.acknowledged_out_of_scope_dirs;

      const cursor = SourceCursorSchema.parse({
        fingerprint: prev.fingerprint,
        head: complete ? revision : prev.head,
        target: complete ? null : revision,
        pending,
        verification_pending: verification,
        inventory,
        baseline: complete ? {} : baseline,
        skipped,
        acknowledged_out_of_scope_dirs: acknowledgedDirs,
        file_stats: fileStats,
        observed_at: utcNow(),
        first_activity_at: firstAt,
        last_activity_at: lastAt,
        activity_source: activitySrc,
      });

      logger.info(
        `collect_source_completed:complete=${complete},fast_path=${fastPath},selected=${selected.length},evidence=${records.length},pending=${pending.length},skipped=${Object.keys(skipped).length}`,
      );

      return CollectionResultSchema.parse({
        evidence: records,
        cursor,
        coverage: makeCoverage(req, revision, limitations.length === 0, limitations),
        invalidated_paths: invalidated,
        changed: records.length > 0,
        fast_path: fastPath,
      });
    });
  }
}
