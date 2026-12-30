import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_EXCLUDE_PATHS } from "../src/contracts/routes.js";
import { TracefolioError } from "../src/errors.js";
import { DEFAULT_INCLUDE_PATHS, Workspace } from "../src/workspace.js";
import {
  connectDirectory,
  connectGithub,
  manageProject,
  updateOwnerIdentity,
} from "../src/workspace_ops.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function createDirLink(targetDir: string, linkPath: string): void {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(targetDir, linkPath, linkType);
}

test("updateOwnerIdentity normalizes, deduplicates, merges/replaces emails with code-point sorting", () => {
  const dir = makeTempDir("tf-ws-owner-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));

    const first = updateOwnerIdentity(ws, {
      githubUserId: 777123,
      githubLogin: "synthetic-dev",
      authorEmails: [
        "  Dev@Example.INVALID ",
        "",
        "   ",
        "zeta@example.invalid",
        "dev@example.invalid",
        "straße@example.invalid",
      ],
    });

    assert.deepEqual(first, {
      github_user_id: 777123,
      github_login: "synthetic-dev",
      author_email_count: 3,
    });

    const loaded1 = ws.load();
    assert.equal(loaded1.owner.github_user_id, 777123);
    assert.equal(loaded1.owner.github_login, "synthetic-dev");
    assert.deepEqual(loaded1.owner.author_emails, [
      "dev@example.invalid",
      "strasse@example.invalid",
      "zeta@example.invalid",
    ]);

    // Merge mode (default true) preserves existing emails and sorts by Unicode code point
    const merged = updateOwnerIdentity(ws, {
      authorEmails: ["Alpha@Example.invalid", "ไทย@example.invalid"],
    });
    assert.equal(merged.github_user_id, 777123);
    assert.equal(merged.github_login, "synthetic-dev");
    assert.equal(merged.author_email_count, 5);
    assert.deepEqual(ws.load().owner.author_emails, [
      "alpha@example.invalid",
      "dev@example.invalid",
      "strasse@example.invalid",
      "zeta@example.invalid",
      "ไทย@example.invalid",
    ]);

    // Replace mode (mergeEmails: false) replaces existing emails
    const replaced = updateOwnerIdentity(ws, {
      authorEmails: ["Only@Example.invalid"],
      mergeEmails: false,
    });
    assert.equal(replaced.author_email_count, 1);
    assert.deepEqual(ws.load().owner.author_emails, ["only@example.invalid"]);

    // Invalid githubUserId rejected cleanly
    assert.throws(
      () => updateOwnerIdentity(ws, { githubUserId: 0 }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updateOwnerIdentity fails with workspace_locked when .workspace.lock exists", () => {
  const dir = makeTempDir("tf-ws-owner-lock-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    fs.mkdirSync(path.join(ws.home, ".workspace.lock"));
    assert.throws(
      () => updateOwnerIdentity(ws, { githubLogin: "blocked" }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "workspace_locked" && err.exitCode === 3,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("connectDirectory auto-detects local_git vs local_directory, enforces snapshot, and upserts cleanly", () => {
  const dir = makeTempDir("tf-ws-dir-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));

    // 1. Plain directory -> local_directory, forces snapshot even when commits requested
    const plainDir = path.join(dir, "notes-proj");
    fs.mkdirSync(plainDir);
    fs.writeFileSync(path.join(plainDir, "README.md"), "# Notes\n", "utf8");

    const plainRes = connectDirectory(ws, {
      path: plainDir,
      projectId: "notes-proj",
      title: "  Notes Project  ",
      collectionMode: "commits",
    });
    assert.deepEqual(plainRes, {
      status: "created",
      project_id: "notes-proj",
      source_id: "main",
      kind: "local_directory",
      visibility: null,
      collection_mode: "snapshot",
    });

    const reg1 = ws.load();
    assert.equal(reg1.projects.length, 1);
    assert.equal(reg1.projects[0].title, "Notes Project");
    assert.equal(reg1.projects[0].context, "Work from local directory for Notes Project.");
    assert.deepEqual(reg1.projects[0].sources[0].include_paths, [...DEFAULT_INCLUDE_PATHS]);
    assert.deepEqual(reg1.projects[0].sources[0].exclude_paths, [...DEFAULT_EXCLUDE_PATHS]);

    // 2. Git directory (.git folder) -> local_git, respects commits mode and explicit empty excludePaths
    const gitDir = path.join(dir, "git-proj");
    fs.mkdirSync(path.join(gitDir, ".git"), { recursive: true });
    const gitRes = connectDirectory(ws, {
      path: gitDir,
      projectId: "git-proj",
      title: "Git Project",
      context: "Custom git context.",
      collectionMode: "commits",
      includePaths: ["src/**"],
      excludePaths: [],
      measurementPaths: ["benchmarks/**"],
    });
    assert.deepEqual(gitRes, {
      status: "created",
      project_id: "git-proj",
      source_id: "main",
      kind: "local_git",
      visibility: null,
      collection_mode: "commits",
    });

    // 3. Attaching a second source without context preserves custom context
    const extraDir = path.join(dir, "git-extra");
    fs.mkdirSync(extraDir);
    const extraRes = connectDirectory(ws, {
      path: extraDir,
      projectId: "git-proj",
      title: "Git Project",
      sourceId: "extra",
      context: "",
    });
    assert.equal(extraRes.status, "updated");
    assert.equal(extraRes.source_id, "extra");

    // 4. Replacing existing source_id updates in place without duplicating sources
    const replacedRes = connectDirectory(ws, {
      path: gitDir,
      projectId: "git-proj",
      title: "Git Project",
      sourceId: "main",
      collectionMode: "snapshot",
    });
    assert.equal(replacedRes.status, "updated");
    assert.equal(replacedRes.collection_mode, "snapshot");

    const reg2 = ws.load();
    const gitProj = reg2.projects.find((p) => p.project_id === "git-proj")!;
    assert.equal(gitProj.context, "Custom git context.");
    assert.equal(gitProj.sources.length, 2);
    assert.equal(gitProj.sources[0].source_id, "main");
    assert.equal(gitProj.sources[0].collection_mode, "snapshot");
    assert.equal(gitProj.sources[1].source_id, "extra");

    // Verify explicit empty excludePaths was preserved on creation (check a fresh connect)
    const emptyExclDir = path.join(dir, "empty-excl");
    fs.mkdirSync(emptyExclDir);
    connectDirectory(ws, {
      path: emptyExclDir,
      projectId: "empty-excl",
      title: "Empty Excl",
      excludePaths: [],
      measurementPaths: ["evals/**"],
    });
    const exclProj = ws.load().projects.find((p) => p.project_id === "empty-excl")!;
    assert.deepEqual(exclProj.sources[0].exclude_paths, []);
    assert.deepEqual(exclProj.sources[0].measurement_paths, ["evals/**"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("connectDirectory rejects relative, missing, root, home, overlapping, symlink, and locked paths", () => {
  const dir = makeTempDir("tf-ws-dir-guards-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const realTarget = path.join(dir, "real-target");
    fs.mkdirSync(realTarget);
    const linkTarget = path.join(dir, "linked-target");
    createDirLink(realTarget, linkTarget);

    const fileInsteadOfDir = path.join(dir, "plain.txt");
    fs.writeFileSync(fileInsteadOfDir, "hello", "utf8");

    const childOfHome = path.join(ws.home, "nested-sub");
    fs.mkdirSync(childOfHome, { recursive: true });

    const unsafePaths = [
      "relative/dir",
      path.join(dir, "does-not-exist"),
      fileInsteadOfDir,
      path.parse(dir).root,
      os.homedir(),
      ws.home,
      childOfHome,
      dir, // parent of ws.home overlaps!
      linkTarget,
    ];

    for (const badPath of unsafePaths) {
      assert.throws(
        () =>
          connectDirectory(ws, {
            path: badPath,
            projectId: "bad-proj",
            title: "Bad",
          }),
        (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_root",
        `Expected unsafe_root for path: ${badPath}`,
      );
    }

    // Invalid identifier & empty title
    assert.throws(
      () => connectDirectory(ws, { path: realTarget, projectId: "Bad_ID", title: "Valid" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_identifier",
    );
    assert.throws(
      () =>
        connectDirectory(ws, {
          path: realTarget,
          projectId: "valid-id",
          sourceId: "Bad_Source",
          title: "Valid",
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_identifier",
    );
    assert.throws(
      () => connectDirectory(ws, { path: realTarget, projectId: "valid-id", title: "   " }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () =>
        connectDirectory(ws, {
          path: realTarget,
          projectId: "valid-id",
          title: "Valid",
          includePaths: ["../escape"],
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );

    // Lock contention
    fs.mkdirSync(path.join(ws.home, ".workspace.lock"));
    assert.throws(
      () => connectDirectory(ws, { path: realTarget, projectId: "valid-id", title: "Valid" }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "workspace_locked" && err.exitCode === 3,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("connectGithub enforces public-first default, private opt-in, and REPOSITORY_RE validation", () => {
  const dir = makeTempDir("tf-ws-gh-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));

    // Public-first default
    const pub = connectGithub(ws, {
      repository: "  octo-org/demo.repo_1  ",
      projectId: "gh-pub",
      title: "Demo Public",
    });
    assert.deepEqual(pub, {
      status: "created",
      project_id: "gh-pub",
      source_id: "main",
      kind: "github",
      visibility: "public",
      collection_mode: "snapshot",
    });
    const pubProj = ws.load().projects[0];
    assert.equal(pubProj.context, "Work from GitHub repository octo-org/demo.repo_1.");
    assert.equal(pubProj.sources[0].repository, "octo-org/demo.repo_1");
    assert.equal(pubProj.sources[0].visibility, "public");
    assert.equal(pubProj.sources[0].ref, null);

    // Private opt-in with commits mode and ref
    const priv = connectGithub(ws, {
      repository: "octo-org/private-app",
      projectId: "gh-priv",
      title: "Private App",
      context: "Internal backend",
      allowPrivate: true,
      collectionMode: "commits",
      ref: "main",
      includePaths: ["src/**"],
      excludePaths: ["dist/**"],
      measurementPaths: ["evals/**"],
    });
    assert.deepEqual(priv, {
      status: "created",
      project_id: "gh-priv",
      source_id: "main",
      kind: "github",
      visibility: "private",
      collection_mode: "commits",
    });
    const privProj = ws.load().projects.find((p) => p.project_id === "gh-priv")!;
    assert.equal(privProj.sources[0].ref, "main");
    assert.equal(privProj.sources[0].visibility, "private");
    assert.deepEqual(privProj.sources[0].measurement_paths, ["evals/**"]);

    // Invalid repositories (including owner/. and owner/..)
    const badRepos = [
      "",
      "noslash",
      "owner/.",
      "owner/..",
      "-badowner/repo",
      "owner/repo/extra",
      "owner/repo with space",
      "https://github.com/owner/repo",
    ];
    for (const bad of badRepos) {
      assert.throws(
        () => connectGithub(ws, { repository: bad, projectId: "gh-bad", title: "Bad" }),
        (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
        `Expected invalid_repository for: ${bad}`,
      );
    }

    // Unsafe ref & blank title
    assert.throws(
      () =>
        connectGithub(ws, {
          repository: "octo/repo",
          projectId: "gh-badref",
          title: "Bad Ref",
          ref: "--upload-pack=evil",
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () => connectGithub(ws, { repository: "octo/repo", projectId: "gh-badtitle", title: " " }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );

    // Lock contention
    fs.mkdirSync(path.join(ws.home, ".workspace.lock"));
    assert.throws(
      () => connectGithub(ws, { repository: "octo/repo", projectId: "gh-lock", title: "Locked" }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "workspace_locked" && err.exitCode === 3,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manageProject supports list, disable, enable, update, remove, and error guards", () => {
  const dir = makeTempDir("tf-ws-manage-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const projDir = path.join(dir, "alpha");
    fs.mkdirSync(projDir);

    updateOwnerIdentity(ws, {
      githubUserId: 42,
      githubLogin: "owner-42",
      authorEmails: ["owner@example.invalid"],
    });
    connectDirectory(ws, { path: projDir, projectId: "alpha", title: "Alpha" });
    connectGithub(ws, { repository: "org/beta", projectId: "beta", title: "Beta" });

    // List works even if .workspace.lock is held (read-only)
    fs.mkdirSync(path.join(ws.home, ".workspace.lock"));
    const listed = manageProject(ws, "list");
    fs.rmdirSync(path.join(ws.home, ".workspace.lock"));

    assert.equal(listed.project_count, 2);
    assert.equal(listed.github_connected, true);
    assert.equal(listed.github_login, "owner-42");
    assert.equal(listed.author_email_count, 1);
    assert.equal(listed.projects[0].project_id, "alpha");
    assert.equal(listed.projects[0].sources[0].visibility, null);
    assert.equal(listed.projects[1].project_id, "beta");
    assert.equal(listed.projects[1].sources[0].visibility, "public");
    // Raw root_path and repository are never exposed in list output
    assert.equal("root_path" in listed.projects[0].sources[0], false);
    assert.equal("repository" in listed.projects[1].sources[0], false);

    // Disable / Enable / Update
    assert.deepEqual(manageProject(ws, "disable", { projectId: "alpha" }), {
      status: "disable",
      project_id: "alpha",
      enabled: false,
      title: "Alpha",
    });
    assert.deepEqual(manageProject(ws, "enable", { projectId: "alpha" }), {
      status: "enable",
      project_id: "alpha",
      enabled: true,
      title: "Alpha",
    });
    assert.deepEqual(
      manageProject(ws, "update", {
        projectId: "alpha",
        title: "  Alpha Prime  ",
        context: "  Updated context  ",
      }),
      {
        status: "update",
        project_id: "alpha",
        enabled: true,
        title: "Alpha Prime",
      },
    );
    assert.equal(ws.load().projects[0].context, "Updated context");

    // Validation errors
    assert.throws(
      () => manageProject(ws, "update", { projectId: "alpha", title: "   " }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () => manageProject(ws, "update", { projectId: "alpha", context: "" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () => manageProject(ws, "disable"),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () => manageProject(ws, "remove", { projectId: "nonexistent" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unknown_project",
    );

    // Remove
    assert.deepEqual(manageProject(ws, "remove", { projectId: "alpha" }), {
      status: "removed",
      project_id: "alpha",
    });
    assert.equal(manageProject(ws, "list").project_count, 1);

    // Lock contention on mutating action
    fs.mkdirSync(path.join(ws.home, ".workspace.lock"));
    assert.throws(
      () => manageProject(ws, "disable", { projectId: "beta" }),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "workspace_locked" && err.exitCode === 3,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manageProject enforces redact_values >= 4 filter, policy.json guard, and state archiving", () => {
  const dir = makeTempDir("tf-ws-privacy-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const projDir = path.join(dir, "proj-a");
    fs.mkdirSync(projDir);
    connectDirectory(ws, { path: projDir, projectId: "proj-a", title: "Proj A" });

    // Before state/policy.json exists: updating redact_values works directly, filters len < 4
    const initial = manageProject(ws, "update", {
      redactValues: ["abc", "secret-alpha", "รหัสลับ-ไทย", "x", 12345 as unknown as string],
    });
    assert.deepEqual(initial, {
      status: "updated",
      redact_value_count: 2,
    });
    assert.deepEqual(ws.load().privacy.redact_values, ["secret-alpha", "รหัสลับ-ไทย"]);

    // Seed state/policy.json to simulate active state
    fs.mkdirSync(ws.stateRoot, { recursive: true });
    fs.writeFileSync(path.join(ws.stateRoot, "policy.json"), '{"epoch":"old"}\n', "utf8");
    fs.writeFileSync(path.join(ws.stateRoot, "marker.txt"), "keep-in-archive", "utf8");

    // No-op redact_values (duplicate or < 4 chars) must NOT raise privacy_policy_changed
    const noop = manageProject(ws, "update", {
      redactValues: ["secret-alpha", "zz"],
    });
    assert.deepEqual(noop, {
      status: "updated",
      redact_value_count: 2,
    });
    assert.equal(fs.existsSync(path.join(ws.stateRoot, "policy.json")), true);

    // Changing redact_values without resetStateOnPolicyChange raises privacy_policy_changed
    assert.throws(
      () =>
        manageProject(ws, "update", {
          redactValues: ["new-secret-domain.invalid"],
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "privacy_policy_changed",
    );
    assert.deepEqual(ws.load().privacy.redact_values, ["secret-alpha", "รหัสลับ-ไทย"]);

    // Passing resetStateOnPolicyChange with unknown projectId must NOT archive state!
    assert.throws(
      () =>
        manageProject(ws, "update", {
          projectId: "does-not-exist",
          redactValues: ["new-secret-domain.invalid"],
          resetStateOnPolicyChange: true,
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unknown_project",
    );
    assert.equal(fs.existsSync(path.join(ws.stateRoot, "policy.json")), true);

    // With resetStateOnPolicyChange: true, state/ is archived to state-archived-<12hex>
    const reset = manageProject(ws, "update", {
      redactValues: ["new-secret-domain.invalid"],
      resetStateOnPolicyChange: true,
    });
    assert.equal(reset.status, "updated");
    assert.equal(reset.redact_value_count, 3);
    assert.equal(typeof reset.archived_state_dir, "string");
    assert.match(path.basename(reset.archived_state_dir!), /^state-archived-[0-9a-f]{12}$/);
    assert.equal(path.dirname(reset.archived_state_dir!), ws.home);
    assert.equal(fs.existsSync(ws.stateRoot), false);
    assert.equal(
      fs.readFileSync(path.join(reset.archived_state_dir!, "marker.txt"), "utf8"),
      "keep-in-archive",
    );
    assert.deepEqual(ws.load().privacy.redact_values, [
      "new-secret-domain.invalid",
      "secret-alpha",
      "รหัสลับ-ไทย",
    ]);

    // Combined project update + redactValues updates both project and privacy
    const combined = manageProject(ws, "update", {
      projectId: "proj-a",
      title: "Proj A Updated",
      redactValues: ["combined-secret-token"],
    });
    assert.deepEqual(combined, {
      status: "update",
      project_id: "proj-a",
      enabled: true,
      title: "Proj A Updated",
    });
    assert.ok(ws.load().privacy.redact_values.includes("combined-secret-token"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("connectDirectory detects .git file (worktree/submodule) as local_git", () => {
  const dir = makeTempDir("tf-ws-gitfile-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const wtDir = path.join(dir, "wt-proj");
    fs.mkdirSync(wtDir);
    fs.writeFileSync(path.join(wtDir, ".git"), "gitdir: ../real/.git/worktrees/wt\n", "utf8");

    const res = connectDirectory(ws, {
      path: wtDir,
      projectId: "wt-proj",
      title: "Worktree Proj",
      collectionMode: "commits",
    });
    assert.equal(res.kind, "local_git");
    assert.equal(res.collection_mode, "commits");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_ops writes zero stdout and leaks no raw paths, emails, or secrets to stderr", () => {
  const dir = makeTempDir("tf-ws-logging-");
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const secretDir = path.join(dir, "super-secret-folder-xyz");
    fs.mkdirSync(secretDir);

    updateOwnerIdentity(ws, {
      githubUserId: 9001,
      githubLogin: "secret-login-9001",
      authorEmails: ["private-user-9001@corp.invalid"],
    });
    connectDirectory(ws, {
      path: secretDir,
      projectId: "sec-proj",
      title: "Secret Project",
    });
    connectGithub(ws, {
      repository: "secret-org-9001/secret-repo-9001",
      projectId: "gh-sec",
      title: "GH Secret",
    });
    manageProject(ws, "update", {
      redactValues: ["ultra-secret-value-9001"],
    });

    assert.equal(stdoutChunks.join(""), "");
    const stderrOut = stderrChunks.join("");
    assert.ok(stderrOut.includes('"module_name":"workspace_ops"'));
    assert.equal(stderrOut.includes("super-secret-folder-xyz"), false);
    assert.equal(stderrOut.includes("private-user-9001@corp.invalid"), false);
    assert.equal(stderrOut.includes("secret-login-9001"), false);
    assert.equal(stderrOut.includes("secret-repo-9001"), false);
    assert.equal(stderrOut.includes("ultra-secret-value-9001"), false);
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manageProject update modifies source include_paths, exclude_paths, and measurement_paths safely", () => {
  const dir = makeTempDir("tf-ws-scope-update-");
  try {
    const ws = Workspace.open(path.join(dir, "tf-home"));
    const dirA = path.join(dir, "repo-a");
    const dirB = path.join(dir, "repo-b");
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    connectDirectory(ws, {
      path: dirA,
      projectId: "demo",
      title: "Demo",
      includePaths: ["src/py/**"],
    });

    // Single-source project auto-resolves source without explicit sourceId
    const res = manageProject(ws, "update", {
      projectId: "demo",
      includePaths: ["**"],
      excludePaths: ["legacy/**"],
      measurementPaths: ["benchmarks/**"],
    });
    assert.equal(res.status, "update");
    assert.deepEqual(res.updated_source?.include_paths, ["**"]);
    assert.deepEqual(res.updated_source?.exclude_paths, ["legacy/**"]);
    assert.deepEqual(res.updated_source?.measurement_paths, ["benchmarks/**"]);
    assert.deepEqual(ws.load().projects[0].sources[0].include_paths, ["**"]);

    // Reject empty includePaths
    assert.throws(
      () => manageProject(ws, "update", { projectId: "demo", includePaths: [] }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );

    // Multi-source project requires explicit sourceId
    connectDirectory(ws, {
      path: dirB,
      projectId: "demo",
      title: "Demo",
      sourceId: "extra",
    });
    assert.throws(
      () => manageProject(ws, "update", { projectId: "demo", includePaths: ["packages/**"] }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_arguments",
    );
    assert.throws(
      () =>
        manageProject(ws, "update", {
          projectId: "demo",
          sourceId: "missing",
          includePaths: ["packages/**"],
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "unknown_source",
    );
    const updatedExtra = manageProject(ws, "update", {
      projectId: "demo",
      sourceId: "extra",
      includePaths: ["packages/**"],
    });
    assert.equal(updatedExtra.updated_source?.source_id, "extra");
    assert.deepEqual(updatedExtra.updated_source?.include_paths, ["packages/**"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
