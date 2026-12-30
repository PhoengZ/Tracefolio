import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  LimitsSchema,
  SnapshotScopeSchema,
  SourceCursorSchema,
  SourceRouteSchema,
} from "../src/contracts/index.js";
import { TracefolioError } from "../src/errors.js";
import { createPrivacyPolicy } from "../src/privacy.js";
import type { ContextRequest, SourceRequest } from "../src/sources/base.js";
import {
  LocalGitProvider,
  runLocalGit,
  sanitizedGitEnv,
} from "../src/sources/local_git.js";

function makeTempDir(prefix = "tracefolio-local-git-"): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function testGit(
  repoRoot: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): string {
  const env: NodeJS.ProcessEnv = { ...sanitizedGitEnv(), ...extraEnv };
  return execFileSync("git", ["-C", repoRoot, ...args], {
    env,
    shell: false,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitFile(
  repoRoot: string,
  content: string | Buffer,
  message = "update",
  filename = "main.py",
  extraEnv: Record<string, string> = {},
): string {
  const target = path.join(repoRoot, ...filename.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (typeof content === "string") {
    fs.writeFileSync(target, content, "utf8");
  } else {
    fs.writeFileSync(target, content);
  }
  testGit(repoRoot, ["add", "--", filename], extraEnv);
  testGit(repoRoot, ["commit", "-qm", message], extraEnv);
  return testGit(repoRoot, ["rev-parse", "HEAD"]);
}

function createRepo(t: test.TestContext): string {
  const base = makeTempDir();
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "repo");
  fs.mkdirSync(root, { recursive: true });
  testGit(root, ["init", "-q", "-b", "main"]);
  testGit(root, ["config", "user.name", "Synthetic Author"]);
  testGit(root, ["config", "user.email", "synthetic@example.invalid"]);
  commitFile(root, "value = 1\n", "initial");
  return root;
}

function makeRequest(
  repoRoot: string,
  options: {
    collectionMode?: "commits" | "snapshot";
    includePaths?: string[];
    excludePaths?: string[];
    ref?: string | null;
    ownerEmails?: Iterable<string>;
    limits?: Partial<ReturnType<typeof LimitsSchema.parse>>;
    snapshotScope?: { include_dirs?: string[]; exclude_dirs?: string[] };
  } = {},
): SourceRequest {
  return {
    project_id: "demo",
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "local_git",
      collection_mode: options.collectionMode ?? "commits",
      root_env: "TRACEFOLIO_TEST_ROOT",
      ref: options.ref ?? null,
      include_paths: options.includePaths ?? ["**/*.py", "*.ipynb", "README.md"],
      exclude_paths: options.excludePaths ?? [],
    }),
    locator: repoRoot,
    limits: LimitsSchema.parse(options.limits ?? {}),
    policy: createPrivacyPolicy([repoRoot]),
    owner_emails: new Set(options.ownerEmails ?? ["synthetic@example.invalid"]),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: SnapshotScopeSchema.parse(options.snapshotScope ?? {}),
  };
}

function makeNotebook(source = "checkpoint = 1", output = "FAKE_OUTPUT_SECRET"): string {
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

function commitSymlinkBlob(repoRoot: string, linkPath: string, linkTarget: string, message: string): string {
  // Commit a real mode-120000 symlink entry directly into the git index so this works
  // identically on Windows (even without Developer Mode symlink privileges) and POSIX.
  const blobSha = execFileSync("git", ["-C", repoRoot, "hash-object", "-w", "--stdin"], {
    input: linkTarget,
    env: sanitizedGitEnv(),
    shell: false,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  testGit(repoRoot, ["update-index", "--add", "--cacheinfo", `120000,${blobSha},${linkPath}`]);
  testGit(repoRoot, ["commit", "-qm", message]);
  return testGit(repoRoot, ["rev-parse", "HEAD"]);
}

test("sanitizedGitEnv strips GIT_* case-insensitively and enforces isolation defaults", () => {
  const env = sanitizedGitEnv({
    PATH: "/usr/bin",
    GIT_DIR: "/evil/.git",
    git_work_tree: "/evil",
    Git_Config_Global: "/evil/config",
    GIT_SSH_COMMAND: "evil",
    SAFE_VAR: "ok",
  });
  assert.equal(env.SAFE_VAR, "ok");
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.git_work_tree, undefined);
  assert.equal(env.Git_Config_Global, undefined);
  assert.equal(env.GIT_SSH_COMMAND, undefined);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_CONFIG_GLOBAL, process.platform === "win32" ? "NUL" : "/dev/null");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

test("commits mode reads only endpoint blobs and keeps intermediate commit messages", async (t) => {
  const repo = createRepo(t);
  const base = testGit(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "intermediate = 1\n", "add temporary path");
  commitFile(repo, "intermediate = 2\n", "correct initial change");
  const target = commitFile(repo, "final_value = 3\n", "finish feature");

  const reads: Array<[string | null, string]> = [];
  const provider = new LocalGitProvider();
  const origBlob = (provider as unknown as { _blob: (req: SourceRequest, rev: string | null, p: string) => Promise<[string, Record<string, unknown>]> })._blob.bind(provider);
  (provider as unknown as { _blob: (req: SourceRequest, rev: string | null, p: string) => Promise<[string, Record<string, unknown>]> })._blob = async (req, rev, p) => {
    reads.push([rev, p]);
    return origBlob(req, rev, p);
  };

  const result = await provider.collectSource(
    makeRequest(repo),
    SourceCursorSchema.parse({ head: base }),
  );
  assert.equal(result.cursor.head, target);
  assert.deepEqual(reads, [
    [base, "main.py"],
    [target, "main.py"],
  ]);
  const payloads = result.evidence.map((e) => e.payload);
  assert.equal(payloads.filter((text) => text.includes("@@")).length, 1);
  assert.ok(payloads[0].includes("add temporary path"));
  assert.ok(payloads[1].includes("correct initial change"));
  assert.ok(payloads[payloads.length - 1].includes("final_value = 3"));
  assert.ok(!payloads.join("").includes("intermediate ="));
});

test("reverted path retains commit messages with no net patch", async (t) => {
  const repo = createRepo(t);
  const base = testGit(repo, ["rev-parse", "HEAD"]);
  const original = fs.readFileSync(path.join(repo, "main.py"), "utf8");
  commitFile(repo, "trial = 7\n", "introduce experiment");
  commitFile(repo, original, "revert after evaluation");

  const result = await new LocalGitProvider().collectSource(
    makeRequest(repo),
    SourceCursorSchema.parse({ head: base }),
  );
  assert.equal(result.evidence.length, 2);
  const joined = result.evidence.map((r) => r.payload).join("\n");
  assert.ok(joined.includes("introduce experiment"));
  assert.ok(joined.includes("revert after evaluation"));
  assert.ok(!joined.includes("trial = 7"));
  assert.ok(!joined.includes("@@"));
});

test("uncommitted working tree edits are never collected and status stays untouched", async (t) => {
  const repo = createRepo(t);
  fs.writeFileSync(path.join(repo, "main.py"), "uncommitted_secret_marker = True\n", "utf8");
  const before = testGit(repo, ["status", "--porcelain"]);
  const result = await new LocalGitProvider().collectSource(makeRequest(repo), null);
  assert.ok(result.evidence.every((e) => !e.payload.includes("uncommitted_secret_marker")));
  assert.equal(testGit(repo, ["status", "--porcelain"]), before);
});

test("commit budget resumes partial runs to completion and fast-paths on noop", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, "checkpoint = 1\n", "c1");
  commitFile(repo, "checkpoint = 2\n", "c2");

  const provider = new LocalGitProvider();
  const req = makeRequest(repo, { limits: { max_commits_per_run: 1 } });
  const first = await provider.collectSource(req, null);
  assert.equal(first.coverage.state, "partial");
  assert.equal(first.cursor.head, null);
  assert.ok(first.coverage.sources[0].limitations.includes("pending_commits"));

  const second = await provider.collectSource(req, first.cursor);
  assert.equal(second.coverage.state, "partial");

  const third = await provider.collectSource(req, second.cursor);
  assert.equal(third.coverage.state, "complete");
  assert.equal(third.cursor.pending.length, 0);

  const noop = await provider.collectSource(req, third.cursor);
  assert.equal(noop.fast_path, true);
  assert.deepEqual(noop.evidence, []);
});

test("head_changed limitation emitted when HEAD advances mid-resume", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, "checkpoint = 1\n", "c1");
  const provider = new LocalGitProvider();
  const req = makeRequest(repo, { limits: { max_commits_per_run: 1 } });

  const first = await provider.collectSource(req, null);
  assert.equal(first.coverage.state, "partial");
  commitFile(repo, "checkpoint = 2\n", "c2 after start");

  const second = await provider.collectSource(req, first.cursor);
  assert.ok(second.coverage.sources[0].limitations.includes("head_changed"));
  assert.equal(second.coverage.state, "partial");
});

test("force-push or orphan branch rewrite triggers history_reconciled warning", async (t) => {
  const repo = createRepo(t);
  const provider = new LocalGitProvider();
  const req = makeRequest(repo);
  const old = await provider.collectSource(req, null);

  testGit(repo, ["checkout", "--orphan", "replacement"]);
  commitFile(repo, "replacement = True\n", "orphan commit");
  const res = await provider.collectSource(req, old.cursor);
  assert.ok(res.warnings.includes("history_reconciled"));
  assert.equal(res.coverage.state, "complete");
});

test("merge commit resolution is labeled merge_context with unverified attribution", async (t) => {
  const repo = createRepo(t);
  testGit(repo, ["checkout", "-qb", "feature"]);
  commitFile(repo, "value = 2\n", "feature change");
  testGit(repo, ["checkout", "-q", "main"]);
  commitFile(repo, "value = 3\n", "main change");

  try {
    testGit(repo, ["merge", "feature"]);
  } catch {
    // Expected merge conflict
  }
  commitFile(repo, "resolved_checkpoint = 4\n", "merge resolution");

  const res = await new LocalGitProvider().collectSource(makeRequest(repo), null);
  const mergeRec = res.evidence.find(
    (e) => e.payload.includes("merge_context") && e.payload.includes("resolved_checkpoint"),
  );
  assert.ok(mergeRec, "Expected merge_context record");
  assert.equal(mergeRec.attribution, "unverified");
});

test("multi-file commit deduplicates body, filters noise, handles R100 rename and out-of-scope rename", async (t) => {
  const repo = createRepo(t);
  const baseHead = testGit(repo, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repo, "alpha.py"), "alpha = 1\n", "utf8");
  fs.writeFileSync(path.join(repo, "beta.py"), "beta = 2\n", "utf8");
  fs.writeFileSync(path.join(repo, "poetry.lock"), "lock = 999\n", "utf8");
  testGit(repo, ["add", "alpha.py", "beta.py", "poetry.lock"]);
  testGit(repo, [
    "commit",
    "-qm",
    "multi file feature\n\nDetailed body paragraph only needed once.",
  ]);
  testGit(repo, ["mv", "alpha.py", "renamed_alpha.py"]);
  testGit(repo, ["commit", "-qm", "rename alpha"]);

  const provider = new LocalGitProvider();
  const res = await provider.collectSource(
    makeRequest(repo),
    SourceCursorSchema.parse({ head: baseHead }),
  );
  assert.ok(res.evidence.every((e) => e.source_relative_path !== "poetry.lock"));
  const multi = res.evidence.filter((e) => e.payload.includes("multi file feature"));
  assert.equal(multi.length, 2);
  assert.equal(
    multi.filter((e) => e.payload.includes("Detailed body paragraph only needed once.")).length,
    1,
  );
  const renamed = res.evidence.find((e) => e.source_relative_path === "renamed_alpha.py");
  assert.ok(renamed);
  assert.ok(renamed.payload.includes("change: R100 alpha.py -> renamed_alpha.py"));
  assert.ok(!renamed.payload.includes("alpha = 1"));

  // Out-of-scope rename source (.txt excluded by include_paths -> .py)
  const beforeOutOfScope = testGit(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "secret_note = 1\n", "add txt", "notes.txt");
  testGit(repo, ["mv", "notes.txt", "imported_note.py"]);
  testGit(repo, ["commit", "-qm", "rename txt to py"]);
  const outRes = await provider.collectSource(
    makeRequest(repo),
    SourceCursorSchema.parse({ head: beforeOutOfScope }),
  );
  assert.equal(outRes.coverage.state, "partial");
  assert.ok(outRes.coverage.sources[0].limitations.includes("rename_source_out_of_scope"));
  assert.ok(outRes.coverage.sources[0].limitations.includes("pending_commits"));
});

test("attribution distinguishes self, AI-assisted self, human coauthor shared, peer other, and unverified", async (t) => {
  const repo = createRepo(t);
  const base = testGit(repo, ["rev-parse", "HEAD"]);

  commitFile(
    repo,
    "ai = 1\n",
    "ai assisted\n\nCo-authored-by: Claude <noreply@anthropic.com>",
    "ai_mod.py",
  );
  commitFile(
    repo,
    "pair = 1\n",
    "pair work\n\nCo-authored-by: Teammate <peer@example.invalid>",
    "shared_mod.py",
  );
  commitFile(repo, "peer = 1\n", "peer work", "peer_mod.py", {
    GIT_AUTHOR_EMAIL: "peer@example.invalid",
    GIT_COMMITTER_EMAIL: "peer@example.invalid",
  });

  const provider = new LocalGitProvider();
  const res = await provider.collectSource(
    makeRequest(repo),
    SourceCursorSchema.parse({ head: base }),
  );
  const byPath = new Map(res.evidence.map((e) => [e.source_relative_path, e.attribution]));
  assert.equal(byPath.get("ai_mod.py"), "self");
  assert.equal(byPath.get("shared_mod.py"), "shared");
  assert.equal(byPath.get("peer_mod.py"), "other");

  // Empty owner_emails -> all unverified
  const unverified = await provider.collectSource(
    makeRequest(repo, { ownerEmails: [] }),
    SourceCursorSchema.parse({ head: base }),
  );
  assert.ok(unverified.evidence.every((e) => e.attribution === "unverified"));
});

test("notebook diff normalizes cell sources and strips outputs and metadata", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, makeNotebook("checkpoint = 1"), "add nb", "work.ipynb");
  commitFile(repo, makeNotebook("checkpoint = 2", "OTHER_OUTPUT"), "edit nb", "work.ipynb");

  const res = await new LocalGitProvider().collectSource(makeRequest(repo), null);
  const joined = res.evidence.map((e) => e.payload).join("\n");
  assert.ok(joined.includes("checkpoint = 2"));
  assert.ok(joined.includes("checkpoint = 1"));
  assert.ok(!joined.includes("FAKE_OUTPUT"));
  assert.ok(!joined.includes("OTHER_OUTPUT"));
  assert.ok(!joined.includes("ROOT_SECRET"));
});

test("collects large blob message and diff completely when resuming parked commit", async (t) => {
  const repo = createRepo(t);
  const base = testGit(repo, ["rev-parse", "HEAD"]);
  const longMsg = "big change\n\n" + "long message ".repeat(11000) + "message-end\n";
  const msgPath = path.join(repo, "message.txt");
  fs.writeFileSync(msgPath, longMsg, "utf8");
  fs.writeFileSync(
    path.join(repo, "main.py"),
    `value = '${"x".repeat(540000)}'\nlast_line = 1\n`,
    "utf8",
  );
  testGit(repo, ["add", "main.py"]);
  testGit(repo, ["commit", "-qF", "message.txt"]);
  const sha = testGit(repo, ["rev-parse", "HEAD"]);

  const provider = new LocalGitProvider();
  const req = makeRequest(repo, { limits: { max_total_source_bytes: 10 } });
  const res = await provider.collectSource(
    req,
    SourceCursorSchema.parse({ head: base, target: sha, pending: [sha] }),
  );
  assert.equal(res.coverage.state, "complete");
  assert.equal(res.cursor.head, sha);
  assert.equal(res.evidence.length, 1);
  assert.ok(res.evidence[0].payload.includes("message-end"));
  assert.ok(res.evidence[0].payload.includes("+last_line = 1"));
  assert.ok(res.evidence[0].payload.includes("x".repeat(540000)));
});

test("snapshot mode collects net HEAD, respects snapshot_scope, updates incrementally, and records deletions", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, "def old_retired():\n    return 0\n", "churn", "main.py");
  commitFile(repo, "class ActiveService:\n    pass\n", "final state", "main.py");
  commitFile(repo, "downloaded = True\n", "vendor", "external/third_party.py");

  const provider = new LocalGitProvider();
  const snapReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["**/*.py"],
    snapshotScope: { exclude_dirs: ["external"] },
  });

  assert.deepEqual(await provider.scanPaths(snapReq), ["main.py"]);
  const first = await provider.collectSource(snapReq, null);
  assert.equal(first.coverage.state, "complete");
  assert.equal(first.evidence.length, 1);
  assert.equal(first.evidence[0].origin, "snapshot");
  assert.equal(first.evidence[0].attribution, "self");
  assert.ok(first.evidence[0].payload.includes("class ActiveService"));
  assert.ok(!first.evidence[0].payload.includes("old_retired"));

  // Persist snapshot_scope on cursor just like collection.py does before fast-path
  const settledCursor = SourceCursorSchema.parse({
    ...first.cursor,
    snapshot_scope: snapReq.snapshot_scope,
  });
  const noop = await provider.collectSource(snapReq, settledCursor);
  assert.equal(noop.fast_path, true);
  assert.deepEqual(noop.evidence, []);

  // Reverted edit + new file -> incremental delta reads ONLY feature.py without scanning full tree
  commitFile(repo, "temp = 1\n", "temp", "main.py");
  commitFile(repo, "class ActiveService:\n    pass\n", "revert", "main.py");
  commitFile(repo, "feature = 1\n", "add feature", "feature.py");
  commitFile(repo, "feature = 2\n", "update feature", "feature.py");

  const readPaths: string[] = [];
  const origSnapBlob = (provider as unknown as { _snapshotBlob: (req: SourceRequest, rev: string, p: string) => Promise<[string, Record<string, unknown>]> })._snapshotBlob.bind(provider);
  (provider as unknown as { _snapshotBlob: (req: SourceRequest, rev: string, p: string) => Promise<[string, Record<string, unknown>]> })._snapshotBlob = async (req, rev, p) => {
    readPaths.push(p);
    return origSnapBlob(req, rev, p);
  };
  (provider as unknown as { _snapshotTree: () => never })._snapshotTree = () => {
    throw new Error("should not scan full git tree on incremental snapshot");
  };

  const delta = await provider.collectSource(snapReq, settledCursor);
  assert.deepEqual(readPaths, ["feature.py"]);
  assert.equal(delta.evidence.length, 1);
  assert.ok(delta.evidence[0].payload.includes("feature = 2"));

  // Deletion records pinned commit message
  testGit(repo, ["rm", "-q", "feature.py"]);
  testGit(repo, ["commit", "-qm", "removed after replacing old entry point"]);
  const delHead = testGit(repo, ["rev-parse", "HEAD"]);
  const delCursor = SourceCursorSchema.parse({
    ...delta.cursor,
    snapshot_scope: snapReq.snapshot_scope,
  });
  const delRes = await provider.collectSource(snapReq, delCursor);
  assert.equal(delRes.evidence.length, 1);
  assert.equal(delRes.evidence[0].revision, delHead);
  assert.ok(delRes.evidence[0].payload.includes("removed after replacing old entry point"));
});

test("snapshot mode permanently skips binary files and updates authorship cache incrementally", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, Buffer.from([0x00, 0x01, 0x02, 0x42, 0x49, 0x4e]), "add binary", "blob.custombin");
  const head1 = testGit(repo, ["rev-parse", "HEAD"]);

  const provider = new LocalGitProvider();
  const snapReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["**"],
  });

  const first = await provider.collectSource(snapReq, null);
  assert.equal(first.cursor.head, head1);
  assert.deepEqual(first.cursor.pending, []);
  assert.deepEqual(first.cursor.skipped, { "blob.custombin": "content_budget_or_binary" });
  assert.equal(first.cursor.authorship_head, head1);
  assert.equal(first.cursor.authorship_mode, "solo_owner");
  assert.deepEqual(
    first.evidence.map((e) => e.source_relative_path),
    ["main.py"],
  );
  assert.equal(first.evidence[0].attribution, "self");

  // Fast path preserves skipped limitation
  const second = await provider.collectSource(snapReq, first.cursor);
  assert.equal(second.fast_path, true);
  assert.equal(second.coverage.state, "partial");
  assert.deepEqual(second.coverage.sources[0].limitations, ["content_budget_or_binary"]);

  // Peer edits main.py -> upgrades to shared + mixed
  const head2 = commitFile(repo, "value = 2\n", "peer edit", "main.py", {
    GIT_AUTHOR_EMAIL: "peer@example.invalid",
    GIT_COMMITTER_EMAIL: "peer@example.invalid",
  });
  const third = await provider.collectSource(snapReq, second.cursor);
  assert.equal(third.cursor.head, head2);
  assert.equal(third.cursor.authorship_mode, "mixed");
  assert.deepEqual(third.cursor.skipped, { "blob.custombin": "content_budget_or_binary" });
  assert.equal(third.evidence.length, 1);
  assert.equal(third.evidence[0].attribution, "shared");
});

test("symlink blob (mode 120000) is rejected in context reads and not followed in snapshot tree", async (t) => {
  const repo = createRepo(t);
  const head = commitSymlinkBlob(repo, "link.py", "/etc/passwd", "add symlink");
  const provider = new LocalGitProvider();

  // Snapshot skips 120000 and records symlink_not_followed limitation
  const snapReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["**/*.py"],
  });
  assert.deepEqual(await provider.scanPaths(snapReq), ["main.py"]);
  const snapRes = await provider.collectSource(snapReq, null);
  assert.ok(snapRes.coverage.sources[0].limitations.includes("symlink_not_followed"));
  assert.deepEqual(
    snapRes.evidence.map((e) => e.source_relative_path),
    ["main.py"],
  );

  // readContext / textAt throws symlink_not_followed (exitCode 3)
  const ctxReq: ContextRequest = {
    source_request: makeRequest(repo),
    revision: head,
    path: "link.py",
  };
  await assert.rejects(
    async () => provider.readContext(ctxReq),
    (err: unknown) =>
      err instanceof TracefolioError &&
      err.code === "symlink_not_followed" &&
      err.exitCode === 3,
  );
  await assert.rejects(
    async () => provider.textAt(makeRequest(repo), head, "link.py"),
    (err: unknown) =>
      err instanceof TracefolioError &&
      err.code === "symlink_not_followed" &&
      err.exitCode === 3,
  );
});

test("captures and backfills activity window timestamps in UTC", async (t) => {
  const base = makeTempDir();
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "dated_repo");
  fs.mkdirSync(root, { recursive: true });
  testGit(root, ["init", "-q", "-b", "main"]);
  testGit(root, ["config", "user.name", "Synthetic Author"]);
  testGit(root, ["config", "user.email", "synthetic@example.invalid"]);

  commitFile(root, "v = 1\n", "d1", "main.py", {
    GIT_AUTHOR_DATE: "2025-11-05T10:00:00+07:00",
    GIT_COMMITTER_DATE: "2025-11-05T10:00:00+07:00",
  });
  const head = commitFile(root, "v = 2\n", "d2", "main.py", {
    GIT_AUTHOR_DATE: "2026-02-14T18:30:00+07:00",
    GIT_COMMITTER_DATE: "2026-02-14T18:30:00+07:00",
  });

  const provider = new LocalGitProvider();
  const req = makeRequest(root);
  const res = await provider.collectSource(req, null);
  assert.equal(res.cursor.first_activity_at, "2025-11-05T03:00:00Z");
  assert.equal(res.cursor.last_activity_at, "2026-02-14T11:30:00Z");
  assert.equal(res.cursor.activity_source, "git_commit_dates");

  // Legacy cursor without timestamps backfills with zero new evidence
  const backfill = await provider.collectSource(req, SourceCursorSchema.parse({ head }));
  assert.deepEqual(backfill.evidence, []);
  assert.equal(backfill.fast_path, true);
  assert.equal(backfill.cursor.first_activity_at, "2025-11-05T03:00:00Z");
  assert.equal(backfill.cursor.last_activity_at, "2026-02-14T11:30:00Z");
  assert.equal(backfill.cursor.activity_source, "git_commit_dates");
});

test("checkUpdates handles initial, unchanged, changed, and diverged states", async (t) => {
  const repo = createRepo(t);
  const head1 = testGit(repo, ["rev-parse", "HEAD"]);
  const provider = new LocalGitProvider();
  const req = makeRequest(repo);

  const initial = await provider.checkUpdates(req, SourceCursorSchema.parse({}));
  assert.deepEqual(initial, { status: "initial", current_head: head1 });

  const unchanged = await provider.checkUpdates(req, SourceCursorSchema.parse({ head: head1 }));
  assert.deepEqual(unchanged, {
    status: "unchanged",
    current_head: head1,
    commit_count: 0,
    paths: [],
    path_count: 0,
  });

  commitFile(repo, "a = 1\n", "c2", "a.py");
  const head3 = commitFile(repo, "b = 2\n", "c3", "b.py");
  const changed = await provider.checkUpdates(req, SourceCursorSchema.parse({ head: head1 }));
  assert.deepEqual(changed, {
    status: "changed",
    current_head: head3,
    commit_count: 2,
    paths: ["a.py", "b.py"],
    path_count: 2,
    truncated: false,
  });

  // Diverged after orphan rewrite
  testGit(repo, ["checkout", "--orphan", "alt"]);
  const orphanHead = commitFile(repo, "alt = 1\n", "orphan", "main.py");
  const diverged = await provider.checkUpdates(req, SourceCursorSchema.parse({ head: head3 }));
  assert.deepEqual(diverged, { status: "diverged", current_head: orphanHead });
});

test("readContext checks scope before invoking git and rejects non-root binding", async (t) => {
  const repo = createRepo(t);
  const head = testGit(repo, ["rev-parse", "HEAD"]);

  let gitCalls = 0;
  const spyingProvider = new LocalGitProvider((req, args, opts) => {
    gitCalls += 1;
    return runLocalGit(req, args, opts);
  });

  await assert.rejects(
    async () =>
      spyingProvider.readContext({
        source_request: makeRequest(repo),
        revision: head,
        path: ".env",
      }),
    (err: unknown) => err instanceof TracefolioError && err.code === "context_out_of_scope",
  );
  assert.equal(gitCalls, 0);

  // Valid pinned historical read
  commitFile(repo, "value = 2\n", "second");
  const ctx = await spyingProvider.readContext({
    source_request: makeRequest(repo),
    revision: head,
    path: "main.py",
  });
  assert.equal(ctx.evidence.length, 1);
  assert.equal(ctx.evidence[0].origin, "context");
  assert.ok(ctx.evidence[0].payload.includes("value = 1"));
  assert.equal(ctx.coverage.state, "complete");

  // Enclosing repository escape check (subdirectory binding rejected)
  const sub = path.join(repo, "subdir");
  fs.mkdirSync(sub, { recursive: true });
  commitFile(repo, "sub = 1\n", "sub", "subdir/sub.py");
  const provider = new LocalGitProvider();
  await assert.rejects(
    async () => provider.collectSource(makeRequest(sub), null),
    (err: unknown) => err instanceof TracefolioError && err.code === "git_root_required",
  );
  await assert.rejects(
    async () =>
      provider.readContext({
        source_request: makeRequest(sub),
        revision: head,
        path: "main.py",
      }),
    (err: unknown) => err instanceof TracefolioError && err.code === "git_root_required",
  );
});

test("git argument injection guards reject tampered revisions and produce zero stdout", async (t) => {
  const repo = createRepo(t);
  const provider = new LocalGitProvider();
  const req = makeRequest(repo);

  const stdoutChunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  t.after(() => {
    process.stdout.write = origWrite;
  });

  const maliciousRevs = [
    "--upload-pack=evil",
    "-n1",
    "HEAD@{0}",
    "HEAD..main",
    "HEAD\n--flag",
    "HEAD\0bad",
    "main;whoami",
  ];

  for (const bad of maliciousRevs) {
    await assert.rejects(
      async () => provider.checkUpdates(req, SourceCursorSchema.parse({ head: bad })),
      (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
    );
    await assert.rejects(
      async () =>
        provider.readContext({
          source_request: req,
          revision: bad,
          path: "main.py",
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
    );
    await assert.rejects(
      async () => provider.collectSource(req, SourceCursorSchema.parse({ head: bad })),
      (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
    );
  }

  // Also test normal collectSource produces zero stdout
  await provider.collectSource(req, null);
  assert.equal(stdoutChunks.join(""), "");
});

test("handles mode switch from commits cursor to snapshot, non-default ref, and leading-dash paths", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, "dash = 1\n", "add leading dash file", "-dash.py");
  const provider = new LocalGitProvider();

  // Commits mode captures -dash.py cleanly
  const commitsReq = makeRequest(repo);
  const commitsRes = await provider.collectSource(commitsReq, null);
  assert.ok(commitsRes.evidence.some((e) => e.source_relative_path === "-dash.py"));

  // readContext on -dash.py succeeds without treating filename as git flag
  const dashCtx = await provider.readContext({
    source_request: commitsReq,
    revision: commitsRes.cursor.head!,
    path: "-dash.py",
  });
  assert.ok(dashCtx.evidence[0].payload.includes("dash = 1"));

  // Delete -dash.py and switch to snapshot mode using commits cursor (no inventory)
  testGit(repo, ["rm", "-q", "--", "-dash.py"]);
  testGit(repo, ["commit", "-qm", "drop dash file"]);
  const snapReq = makeRequest(repo, { collectionMode: "snapshot" });
  const switched = await provider.collectSource(snapReq, commitsRes.cursor);
  assert.ok(
    switched.evidence.some(
      (e) =>
        e.source_relative_path === "-dash.py" &&
        e.payload.includes("File deleted from source snapshot.") &&
        e.payload.includes("drop dash file"),
    ),
  );

  // Non-default ref (branch) collection
  testGit(repo, ["checkout", "-qb", "feature/alt"]);
  const branchHead = commitFile(repo, "branch_only = True\n", "branch work", "branch.py");
  testGit(repo, ["checkout", "-q", "main"]);
  const refReq = makeRequest(repo, { ref: "feature/alt" });
  const refRes = await provider.collectSource(refReq, null);
  assert.equal(refRes.cursor.head, branchHead);
  assert.ok(refRes.evidence.some((e) => e.source_relative_path === "branch.py"));
});

test("rejects symlink or NTFS junction repository root before invoking git", async (t) => {
  const repo = createRepo(t);
  const head = testGit(repo, ["rev-parse", "HEAD"]);
  const linkPath = path.join(path.dirname(repo), "repo_link");
  fs.symlinkSync(repo, linkPath, process.platform === "win32" ? "junction" : "dir");

  let gitCalls = 0;
  const provider = new LocalGitProvider((req, args, opts) => {
    gitCalls += 1;
    return runLocalGit(req, args, opts);
  });

  const stderrLines: string[] = [];
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = origStderr;
  });

  for (const candidate of [linkPath, `${linkPath}${path.sep}`]) {
    const req = makeRequest(candidate);
    await assert.rejects(
      async () => provider.collectSource(req, null),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "unsafe_root" && err.exitCode === 2,
    );
    await assert.rejects(
      async () => provider.checkUpdates(req, SourceCursorSchema.parse({})),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "unsafe_root" && err.exitCode === 2,
    );
    await assert.rejects(
      async () => provider.scanPaths(req),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "unsafe_root" && err.exitCode === 2,
    );
    await assert.rejects(
      async () =>
        provider.readContext({
          source_request: req,
          revision: head,
          path: "main.py",
        }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "unsafe_root" && err.exitCode === 2,
    );
  }

  assert.equal(gitCalls, 0);
  const parsedLogs = stderrLines
    .join("")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(
    parsedLogs.some(
      (entry) =>
        entry.module_name === "local_git" &&
        entry.log_level === "WARN" &&
        entry.action === "symlink_locator_rejected" &&
        entry.error_code === "unsafe_root",
    ),
  );
});

test("checkUpdates rejects malformed or unsafe integer rev-list --count output", async (t) => {
  const repo = createRepo(t);
  const head1 = "1".repeat(40);
  const head2 = "2".repeat(40);
  const req = makeRequest(repo);

  for (const badStdout of ["not-a-number\n", "\n", "-3\n", "99999999999999999999999\n", "12abc\n"]) {
    const stubProvider = new LocalGitProvider((_r, args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return Buffer.from(`${repo}\n`, "utf8");
      }
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        return Buffer.from(`${head2}\n`, "utf8");
      }
      if (args[0] === "merge-base") {
        return Buffer.from("", "utf8");
      }
      if (args[0] === "rev-list" && args[1] === "--count") {
        return Buffer.from(badStdout, "utf8");
      }
      return Buffer.from("", "utf8");
    });

    await assert.rejects(
      async () => stubProvider.checkUpdates(req, SourceCursorSchema.parse({ head: head1 })),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "git_read_failed" && err.exitCode === 4,
    );
  }
});

test("handles prototype-named git paths (__proto__, toString, constructor) safely without shadowing", async (t) => {
  const repo = createRepo(t);
  const base = testGit(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "proto_v1 = 1\n", "add __proto__", "__proto__");
  commitFile(repo, "to_string_v1 = 1\n", "add toString", "toString");
  commitFile(repo, "ctor_v1 = 1\n", "add constructor", "constructor");

  const provider = new LocalGitProvider();
  const snapReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["**"],
  });

  // scanPaths and checkUpdates include all three untrusted filenames
  const scanned = await provider.scanPaths(snapReq);
  assert.deepEqual(scanned, ["__proto__", "constructor", "main.py", "toString"]);

  const updates = await provider.checkUpdates(snapReq, SourceCursorSchema.parse({ head: base }));
  assert.equal(updates.status, "changed");
  assert.deepEqual(updates.paths, ["__proto__", "constructor", "toString"]);

  // Initial snapshot captures all three files
  const first = await provider.collectSource(snapReq, null);
  assert.equal(first.coverage.state, "complete");
  assert.deepEqual(
    first.evidence.map((e) => e.source_relative_path).sort(),
    ["__proto__", "constructor", "main.py", "toString"],
  );
  assert.equal(Object.hasOwn(first.cursor.inventory, "__proto__"), true);
  assert.equal(Object.hasOwn(first.cursor.inventory, "toString"), true);
  assert.equal(Object.hasOwn(first.cursor.inventory, "constructor"), true);

  // Incremental update: modify toString, delete constructor -> detects both cleanly
  commitFile(repo, "to_string_v2 = 2\n", "update toString", "toString");
  testGit(repo, ["rm", "-q", "constructor"]);
  testGit(repo, ["commit", "-qm", "drop constructor"]);

  const delta = await provider.collectSource(snapReq, first.cursor);
  assert.equal(delta.coverage.state, "complete");
  const byPath = new Map(delta.evidence.map((e) => [e.source_relative_path, e.payload]));
  assert.ok(byPath.get("toString")?.includes("to_string_v2 = 2"));
  assert.ok(byPath.get("constructor")?.includes("File deleted from source snapshot."));
  assert.equal(Object.hasOwn(delta.cursor.inventory, "__proto__"), true);
  assert.equal(Object.hasOwn(delta.cursor.inventory, "constructor"), false);
});

test("emits zero-PII structured WARN/INFO logs to stderr at operational boundaries with zero stdout", async (t) => {
  const repo = createRepo(t);
  const sub = path.join(repo, "nested");
  fs.mkdirSync(sub, { recursive: true });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  });

  const provider = new LocalGitProvider();
  const req = makeRequest(repo);

  // Normal commits collect + fast-path -> INFO collect_source_completed
  const first = await provider.collectSource(req, null);
  await provider.collectSource(req, first.cursor);

  // Symlink blob -> WARN symlink_blob_rejected
  const symHead = commitSymlinkBlob(repo, "sym.py", "/etc/passwd", "add symlink");
  await assert.rejects(
    async () =>
      provider.readContext({
        source_request: req,
        revision: symHead,
        path: "sym.py",
      }),
    (err: unknown) => err instanceof TracefolioError && err.code === "symlink_not_followed",
  );

  // Non-root subdir -> WARN git_root_mismatch
  await assert.rejects(
    async () => provider.collectSource(makeRequest(sub), null),
    (err: unknown) => err instanceof TracefolioError && err.code === "git_root_required",
  );

  // Orphan rewrite -> WARN history_reconciled
  testGit(repo, ["checkout", "--orphan", "rebuilt_log_test"]);
  commitFile(repo, "rebuilt = 1\n", "orphan", "main.py");
  await provider.collectSource(req, first.cursor);

  assert.equal(stdoutChunks.join(""), "");
  const rawStderr = stderrChunks.join("");
  assert.ok(!rawStderr.includes("synthetic@example.invalid"), "email leaked in stderr logs");
  assert.ok(!rawStderr.includes(repo), "raw repo path leaked in stderr logs");

  const entries = rawStderr
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

  assert.ok(
    entries.some(
      (e) =>
        e.log_level === "INFO" &&
        typeof e.action === "string" &&
        e.action.startsWith("collect_source_completed:mode=commits,fast_path=false,records="),
    ),
  );
  assert.ok(
    entries.some(
      (e) =>
        e.log_level === "INFO" &&
        e.action === "collect_source_completed:mode=commits,fast_path=true,records=0,pending=0",
    ),
  );
  assert.ok(
    entries.some(
      (e) =>
        e.log_level === "WARN" &&
        e.action === "symlink_blob_rejected" &&
        e.error_code === "symlink_not_followed",
    ),
  );
  assert.ok(
    entries.some(
      (e) =>
        e.log_level === "WARN" &&
        e.action === "git_root_mismatch" &&
        e.error_code === "git_root_required",
    ),
  );
  assert.ok(
    entries.some(
      (e) =>
        e.log_level === "WARN" &&
        e.action === "history_reconciled" &&
        e.error_code === null,
    ),
  );
});

test("detects scope_drift across migrations outside include_paths/include_dirs with anti-nagging and privacy guard", async (t) => {
  const repo = createRepo(t);
  commitFile(repo, "def old_py(): return 1\n", "add python impl", "src/py/app.py");
  const provider = new LocalGitProvider();

  // Case 1: narrow include_paths allowlist
  const pyReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["src/py/**"],
  });
  const first = await provider.collectSource(pyReq, null);
  assert.deepEqual(first.cursor.acknowledged_out_of_scope_dirs, ["(root)"]);

  // Major migration: delete src/py/app.py, create packages/mcp-ts/src/server.ts and secret .env
  testGit(repo, ["rm", "-q", "src/py/app.py"]);
  commitFile(repo, "export const ok = true;\n", "migrate to ts", "packages/mcp-ts/src/server.ts");
  commitFile(repo, "SECRET=123\n", "add env", ".env");

  const driftUpdate = await provider.checkUpdates(pyReq, first.cursor);
  assert.equal(driftUpdate.status, "changed");
  assert.equal(driftUpdate.scope_drift, true);
  assert.deepEqual(driftUpdate.out_of_scope_dirs, ["packages"]);
  assert.ok(Number(driftUpdate.out_of_scope_path_count) >= 1);

  // scanPaths with includeOutOfScope sees new TS file while blocking .env
  const unscoped = await provider.scanPaths(pyReq, { includeOutOfScope: true });
  assert.ok(unscoped.includes("packages/mcp-ts/src/server.ts"));
  assert.ok(!unscoped.includes(".env"));

  // Legacy cursor (acknowledged_out_of_scope_dirs: null) at SAME HEAD still triggers drift recovery
  const headNow = testGit(repo, ["rev-parse", "HEAD"]);
  const legacyDrift = await provider.checkUpdates(
    pyReq,
    SourceCursorSchema.parse({ head: headNow, acknowledged_out_of_scope_dirs: null }),
  );
  assert.equal(legacyDrift.status, "unchanged");
  assert.equal(legacyDrift.scope_drift, true);
  assert.deepEqual(legacyDrift.out_of_scope_dirs, ["(root)", "packages"]);

  // Anti-nagging: once packages is acknowledged (and in-scope still has files), edits inside packages/ do not re-trigger drift
  commitFile(repo, "def still_here(): return 2\n", "keep py", "src/py/keep.py");
  const afterAck = await provider.collectSource(pyReq, first.cursor);
  assert.ok(afterAck.cursor.acknowledged_out_of_scope_dirs?.includes("packages"));
  commitFile(repo, "export const more = 2;\n", "more ts under packages", "packages/mcp-ts/src/more.ts");
  const quietUpdate = await provider.checkUpdates(pyReq, afterAck.cursor);
  assert.equal(quietUpdate.scope_drift, undefined);

  // Case 2: Exclude-first (include_paths: ["**"], exclude_dirs: ["vendor"]) captures new dirs automatically and silences excluded dirs
  commitFile(repo, "vendor_code = 1\n", "add vendor", "vendor/lib.py");
  const excludeFirstReq = makeRequest(repo, {
    collectionMode: "snapshot",
    includePaths: ["**"],
    snapshotScope: SnapshotScopeSchema.parse({ exclude_dirs: ["vendor"] }),
  });
  const efFirst = await provider.collectSource(excludeFirstReq, null);
  assert.deepEqual(efFirst.cursor.acknowledged_out_of_scope_dirs, []);
  commitFile(repo, "vendor_code = 2\n", "edit vendor", "vendor/sub/lib2.py");
  const efVendorOnly = await provider.checkUpdates(excludeFirstReq, efFirst.cursor);
  assert.equal(efVendorOnly.scope_drift, undefined);
  assert.deepEqual(efVendorOnly.paths, []);
});
