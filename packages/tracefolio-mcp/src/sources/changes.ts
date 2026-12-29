import { compareCodePoints } from "../canonical.js";
import type { CellProvenance, EvidenceRecord } from "../contracts/evidence.js";
import { TracefolioError } from "../errors.js";
import { createLogger } from "../logger.js";
import { makeEvidence, type MakeEvidenceOptions, type SourceRequest } from "./base.js";
import { filterChangedCells } from "./notebooks.js";

const logger = createLogger("doc_parsers");

export interface FileChange {
  readonly sha: string;
  readonly parent: string | null;
  readonly path: string;
  readonly old_path: string;
  readonly status: string;
  readonly message: string;
  readonly attribution: EvidenceRecord["attribution"];
  readonly patch?: string | null;
}

export type RevisionReader = (
  revision: string,
  filePath: string,
) => Promise<[string, Record<string, unknown>]> | [string, Record<string, unknown>];

export interface CollectDeltasResult {
  readonly records: EvidenceRecord[];
  readonly paths: string[];
  readonly retry: Set<string>;
}

const PY_SPLITLINES_RE =
  /(?:[^\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029])|[^\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]+)/g;

/**
 * Matches Python `str.splitlines(keepends=True)` including `\r\n`, `\n`, `\r`,
 * and Unicode line boundaries.
 */
export function splitLinesKeepEnds(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.match(PY_SPLITLINES_RE) ?? [];
}

type OpcodeTag = "replace" | "delete" | "insert" | "equal";
type Opcode = [OpcodeTag, number, number, number, number];
type MatchBlock = [number, number, number];

class SequenceMatcher {
  private readonly a: readonly string[];
  private readonly b: readonly string[];
  private readonly b2j = new Map<string, number[]>();

  constructor(a: readonly string[], b: readonly string[], autojunk = true) {
    this.a = a;
    this.b = b;
    this.chainB(autojunk);
  }

  private chainB(autojunk: boolean): void {
    const b = this.b;
    const n = b.length;
    for (let i = 0; i < n; i++) {
      const elt = b[i];
      const list = this.b2j.get(elt);
      if (list) {
        list.push(i);
      } else {
        this.b2j.set(elt, [i]);
      }
    }

    if (autojunk && n >= 200) {
      const ntest = Math.floor(n / 100) + 1;
      for (const [elt, idxs] of this.b2j.entries()) {
        if (idxs.length > ntest) {
          this.b2j.delete(elt);
        }
      }
    }
  }

  private findLongestMatch(alo: number, ahi: number, blo: number, bhi: number): MatchBlock {
    const a = this.a;
    const b = this.b;
    const b2j = this.b2j;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();

    for (let i = alo; i < ahi; i++) {
      const indices = b2j.get(a[i]);
      if (!indices) {
        if (j2len.size > 0) {
          j2len = new Map<number, number>();
        }
        continue;
      }
      const newj2len = new Map<number, number>();
      for (const j of indices) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }

    // Extend match over adjacent equal elements (including autojunk popular lines).
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (
      besti + bestsize < ahi &&
      bestj + bestsize < bhi &&
      a[besti + bestsize] === b[bestj + bestsize]
    ) {
      bestsize += 1;
    }

    return [besti, bestj, bestsize];
  }

  getMatchingBlocks(): MatchBlock[] {
    const la = this.a.length;
    const lb = this.b.length;
    const queue: [number, number, number, number][] = [[0, la, 0, lb]];
    const matchingBlocks: MatchBlock[] = [];

    while (queue.length > 0) {
      const [alo, ahi, blo, bhi] = queue.pop()!;
      const [i, j, k] = this.findLongestMatch(alo, ahi, blo, bhi);
      if (k > 0) {
        matchingBlocks.push([i, j, k]);
        if (alo < i && blo < j) {
          queue.push([alo, i, blo, j]);
        }
        if (i + k < ahi && j + k < bhi) {
          queue.push([i + k, ahi, j + k, bhi]);
        }
      }
    }

    matchingBlocks.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);

    const nonAdjacent: MatchBlock[] = [];
    let i1 = 0;
    let j1 = 0;
    let k1 = 0;
    for (const [i2, j2, k2] of matchingBlocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) {
        k1 += k2;
      } else {
        if (k1 > 0) {
          nonAdjacent.push([i1, j1, k1]);
        }
        i1 = i2;
        j1 = j2;
        k1 = k2;
      }
    }
    if (k1 > 0) {
      nonAdjacent.push([i1, j1, k1]);
    }
    nonAdjacent.push([la, lb, 0]);
    return nonAdjacent;
  }

  getOpcodes(): Opcode[] {
    let i = 0;
    let j = 0;
    const answer: Opcode[] = [];
    for (const [ai, bj, size] of this.getMatchingBlocks()) {
      let tag: OpcodeTag | null = null;
      if (i < ai && j < bj) {
        tag = "replace";
      } else if (i < ai) {
        tag = "delete";
      } else if (j < bj) {
        tag = "insert";
      }
      if (tag !== null) {
        answer.push([tag, i, ai, j, bj]);
      }
      i = ai + size;
      j = bj + size;
      if (size > 0) {
        answer.push(["equal", ai, i, bj, j]);
      }
    }
    return answer;
  }

  getGroupedOpcodes(n = 3): Opcode[][] {
    let codes = this.getOpcodes();
    if (codes.length === 0) {
      codes = [["equal", 0, 1, 0, 1]];
    }
    if (codes[0][0] === "equal") {
      const [tag, i1, i2, j1, j2] = codes[0];
      codes[0] = [tag, Math.max(i1, i2 - n), i2, Math.max(j1, j2 - n), j2];
    }
    if (codes[codes.length - 1][0] === "equal") {
      const lastIdx = codes.length - 1;
      const [tag, i1, i2, j1, j2] = codes[lastIdx];
      codes[lastIdx] = [tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)];
    }

    const nn = n + n;
    const groups: Opcode[][] = [];
    let group: Opcode[] = [];
    for (const [tag, rawI1, i2, rawJ1, j2] of codes) {
      let i1 = rawI1;
      let j1 = rawJ1;
      if (tag === "equal" && i2 - i1 > nn) {
        group.push([tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)]);
        groups.push(group);
        group = [];
        i1 = Math.max(i1, i2 - n);
        j1 = Math.max(j1, j2 - n);
      }
      group.push([tag, i1, i2, j1, j2]);
    }
    if (group.length > 0 && !(group.length === 1 && group[0][0] === "equal")) {
      groups.push(group);
    }
    return groups;
  }
}

function formatRangeUnified(start: number, stop: number): string {
  let beginning = start + 1;
  const length = stop - start;
  if (length === 1) {
    return `${beginning}`;
  }
  if (length === 0) {
    beginning -= 1;
  }
  return `${beginning},${length}`;
}

export interface UnifiedDiffOptions {
  fromfile?: string;
  tofile?: string;
  fromfiledate?: string;
  tofiledate?: string;
  n?: number;
  lineterm?: string;
}

/**
 * Pure TypeScript port of Python's `difflib.unified_diff` with byte-for-byte parity.
 */
export function unifiedDiff(
  a: readonly string[],
  b: readonly string[],
  options: UnifiedDiffOptions = {},
): string[] {
  const {
    fromfile = "",
    tofile = "",
    fromfiledate = "",
    tofiledate = "",
    n = 3,
    lineterm = "\n",
  } = options;

  let started = false;
  const out: string[] = [];
  const matcher = new SequenceMatcher(a, b, true);

  for (const group of matcher.getGroupedOpcodes(n)) {
    if (!started) {
      started = true;
      const fromdate = fromfiledate ? `\t${fromfiledate}` : "";
      const todate = tofiledate ? `\t${tofiledate}` : "";
      out.push(`--- ${fromfile}${fromdate}${lineterm}`);
      out.push(`+++ ${tofile}${todate}${lineterm}`);
    }
    const first = group[0];
    const last = group[group.length - 1];
    const file1Range = formatRangeUnified(first[1], last[2]);
    const file2Range = formatRangeUnified(first[3], last[4]);
    out.push(`@@ -${file1Range} +${file2Range} @@${lineterm}`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === "equal") {
        for (let i = i1; i < i2; i++) {
          out.push(" " + a[i]);
        }
        continue;
      }
      if (tag === "replace" || tag === "delete") {
        for (let i = i1; i < i2; i++) {
          out.push("-" + a[i]);
        }
      }
      if (tag === "replace" || tag === "insert") {
        for (let j = j1; j < j2; j++) {
          out.push("+" + b[j]);
        }
      }
    }
  }
  return out;
}

async function netDiff(
  changes: readonly FileChange[],
  read: RevisionReader,
): Promise<[string, Record<string, unknown>]> {
  const first = changes[0];
  const last = changes[changes.length - 1];
  if (changes.length === 1 && last.patch != null && !last.path.endsWith(".ipynb")) {
    return [last.patch, {}];
  }

  let before = "";
  let oldMeta: Record<string, unknown> = {};
  if (first.parent && first.status !== "A" && first.status !== "added") {
    [before, oldMeta] = await read(first.parent, first.old_path);
  } else if (!first.parent && changes.length > 1) {
    // Initial imports have no saved base. Use the oldest available content
    // so removals from the root commit are still visible and redacted.
    [before, oldMeta] = await read(first.sha, first.path);
  }

  let after = "";
  let newMeta: Record<string, unknown> = {};
  if (last.status !== "D" && last.status !== "removed") {
    [after, newMeta] = await read(last.sha, last.path);
  }

  const patch = unifiedDiff(splitLinesKeepEnds(before), splitLinesKeepEnds(after), {
    fromfile: "before",
    tofile: "after",
    n: 1,
  }).join("");

  return [patch, filterChangedCells(oldMeta, newMeta)];
}

/**
 * Keep every scoped commit message pinned to its own SHA, with a single net diff at the last touch.
 */
export async function collectDeltas(
  req: SourceRequest,
  changes: readonly FileChange[],
  read: RevisionReader,
  limitations: string[],
): Promise<CollectDeltasResult> {
  const groups = new Map<string, FileChange[]>();
  for (const change of changes) {
    // Notebook cell provenance is pinned to the immediate parent revision.
    const key = change.path.endsWith(".ipynb") ? `${change.path}\0${change.sha}` : `${change.path}\0`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(change);
    } else {
      groups.set(key, [change]);
    }
  }

  const records: EvidenceRecord[] = [];
  const paths = new Set<string>();
  const retry = new Set<string>();
  const grouped = [...groups.values()];

  for (let index = 0; index < grouped.length; index++) {
    const group = grouped[index];
    const first = group[0];
    const last = group[group.length - 1];
    let patch: string;
    let metadata: Record<string, unknown>;
    try {
      [patch, metadata] = await netDiff(group, read);
    } catch (error) {
      if (error instanceof TracefolioError) {
        limitations.push(error.code);
        const retryObj = error as TracefolioError & {
          retryAfter?: number | null;
          retry_after?: number | null;
        };
        const retryAfter = retryObj.retryAfter ?? retryObj.retry_after;
        if (retryAfter !== undefined && retryAfter !== null) {
          limitations.push(`retry_after_seconds:${retryAfter}`);
        }
        for (const item of group) {
          retry.add(item.sha);
        }
        if (error.code === "github_rate_limited" || error.code === "github_unavailable") {
          logger.warn("collect_deltas_aborted", error.code);
          for (let rest = index + 1; rest < grouped.length; rest++) {
            for (const item of grouped[rest]) {
              retry.add(item.sha);
            }
          }
          break;
        }
        continue;
      }
      throw error;
    }

    for (let i = 0; i < group.length; i++) {
      const change = group[i];
      const isLast = i === group.length - 1;
      paths.add(change.path);
      paths.add(change.old_path);
      let detail = change.status;
      if (change.old_path !== change.path) {
        detail += ` ${change.old_path} -> ${change.path}`;
      }
      let payload = `${change.message}\nchange: ${detail}\n`;
      let attribution = change.attribution;
      if (isLast) {
        if (group.length > 1) {
          const base = first.parent || first.sha;
          const summary = patch ? "net diff" : "no net text change";
          payload += `${summary}: ${base}..${last.sha}\n`;
          if (group.some((item) => item.attribution !== attribution)) {
            attribution = "unverified";
          }
        }
        payload += patch;
      } else {
        payload += `intermediate change; net diff at ${last.sha}`;
      }

      const evOptions: MakeEvidenceOptions = {
        origin: "git_commit",
        attribution,
      };
      if (isLast) {
        if (metadata.normalization !== undefined) {
          evOptions.normalization = metadata.normalization as EvidenceRecord["normalization"];
        }
        if (metadata.cells !== undefined) {
          evOptions.cells = metadata.cells as CellProvenance[];
        }
      }
      records.push(makeEvidence(req, change.sha, change.path, payload, evOptions));
    }
  }

  return {
    records,
    paths: [...paths].sort(compareCodePoints),
    retry,
  };
}
