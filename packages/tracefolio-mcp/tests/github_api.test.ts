import assert from "node:assert/strict";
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
  GitHubApiProvider,
  GitHubHttpClient,
  GitHubPublicProvider,
  MAX_COMMIT_FILE_PAGES,
  MAX_PULL_CONTEXT_PAGES,
  MAX_RESPONSE_BYTES,
  listRepositories,
  type ApiResponse,
  type FetchFn,
  type GitHubTransport,
} from "../src/sources/github_api.js";

const SHA = "a".repeat(40);
const OLDER = "b".repeat(40);

function apiResp(
  data: unknown,
  headers: Record<string, string> = {},
  byteCount = 0,
): ApiResponse {
  return { data, headers, byte_count: byteCount };
}

function b64(content: string | Buffer): string {
  return (Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")).toString("base64");
}

class FakeGitHub implements GitHubTransport {
  privateRepo = false;
  failDetail = false;
  binary = false;
  historyPages: Array<Array<{ sha: string }>> = [[{ sha: SHA }]];
  filesPages: Array<Array<Record<string, unknown>>> = [
    [
      {
        filename: "main.py",
        status: "added",
        patch: "@@ -0,0 +1 @@\n+checkpoint = 1",
      },
    ],
  ];
  calls: Array<[string, Record<string, string>]> = [];
  customHandler:
    | ((
        path: string,
        params: Record<string, string>,
        defaultFn: (p: string, q: Record<string, string>) => ApiResponse,
      ) => ApiResponse)
    | null = null;

  private defaultGetJson(reqPath: string, params: Record<string, string>): ApiResponse {
    this.calls.push([reqPath, { ...params }]);
    if (reqPath.endsWith("/pulls")) {
      return apiResp([]);
    }
    const page = Number.parseInt(params.page ?? "1", 10);
    if (reqPath === "/repos/example/demo") {
      return apiResp({
        private: this.privateRepo,
        default_branch: "main",
        full_name: "example/demo",
      });
    }
    if (reqPath === "/repos/example/demo/commits/main") {
      return apiResp({ sha: SHA });
    }
    if (reqPath === "/repos/example/demo/commits") {
      const values = this.historyPages[page - 1];
      const headers: Record<string, string> =
        page < this.historyPages.length
          ? { link: '<https://api.github.com/next>; rel="next"' }
          : {};
      return apiResp(values, headers);
    }
    if (reqPath.endsWith(`/commits/${SHA}`) || reqPath.endsWith(`/commits/${OLDER}`)) {
      if (this.failDetail) {
        throw new TracefolioError("github_rate_limited", "Operation could not be completed.", 3);
      }
      const files = structuredClone(this.filesPages[page - 1]);
      if (this.binary && files[0]) {
        delete files[0].patch;
      }
      const headers: Record<string, string> =
        page < this.filesPages.length
          ? { link: '<https://api.github.com/next>; rel="next"' }
          : {};
      return apiResp(
        {
          sha: reqPath.slice(reqPath.lastIndexOf("/") + 1),
          commit: {
            message: "vague update",
            author: { email: "author@example.invalid" },
          },
          parents: [],
          files,
        },
        headers,
      );
    }
    if (reqPath.includes("/contents/")) {
      const text = Buffer.from("checkpoint = 1\n", "utf8");
      return apiResp({
        type: "file",
        size: text.byteLength,
        encoding: "base64",
        content: b64(text),
      });
    }
    if (reqPath.includes("/git/trees/")) {
      return apiResp({
        sha: SHA,
        truncated: false,
        tree: [
          {
            path: "main.py",
            mode: "100644",
            type: "blob",
            sha: "blob-main-1",
            size: 32,
          },
          {
            path: "ignored.txt",
            mode: "100644",
            type: "blob",
            sha: "blob-ign",
            size: 10,
          },
        ],
      });
    }
    if (reqPath.endsWith("/git/blobs/blob-main-1")) {
      const text = Buffer.from("def run_pipeline(items):\n    return len(items)\n", "utf8");
      return apiResp({
        sha: "blob-main-1",
        size: text.byteLength,
        encoding: "base64",
        content: b64(text),
      });
    }
    throw new Error(`Unexpected fake API request: ${reqPath}`);
  }

  getJson(reqPath: string, params: Record<string, string> = {}): ApiResponse {
    if (this.customHandler) {
      return this.customHandler(reqPath, params, (p, q) => this.defaultGetJson(p, q));
    }
    return this.defaultGetJson(reqPath, params);
  }
}

function makeReq(overrides: Partial<SourceRequest> = {}): SourceRequest {
  return {
    project_id: "demo",
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py", "*.ipynb"],
    }),
    locator: "example/demo",
    limits: LimitsSchema.parse({}),
    policy: createPrivacyPolicy([], "redaction-v2"),
    owner_emails: new Set<string>(),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: SnapshotScopeSchema.parse({}),
    ...overrides,
  };
}

// ============================================================================
// Ported tests from tests/test_github_source.py
// ============================================================================

test("checkUpdates compares pinned head, filters paths, and avoids blob/pull calls", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      assert.ok(reqPath.endsWith(`${OLDER}...${SHA}`));
      return apiResp({
        status: "ahead",
        total_commits: 3,
        files: [{ filename: "main.py" }, { filename: ".env" }, { filename: "ignored.txt" }],
      });
    }
    return orig(reqPath, params);
  };
  const provider = new GitHubPublicProvider(api);
  const initial = await provider.checkUpdates(makeReq(), SourceCursorSchema.parse({}));
  assert.deepEqual(initial, { status: "initial", current_head: SHA });

  const unchanged = await provider.checkUpdates(makeReq(), SourceCursorSchema.parse({ head: SHA }));
  assert.equal(unchanged.status, "unchanged");

  const result = await provider.checkUpdates(makeReq(), SourceCursorSchema.parse({ head: OLDER }));
  assert.equal(result.status, "changed");
  assert.equal(result.commit_count, 3);
  assert.deepEqual(result.paths, ["main.py"]);
  assert.equal(result.path_count, 1);
  assert.equal(result.truncated, false);
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/blobs/") || p.endsWith("/pulls")),
    false,
  );
});

test("snapshot delta only fetches changed content and records deletion context", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      return apiResp({
        status: "ahead",
        files: [
          { filename: "main.py", status: "modified" },
          { filename: "old.py", status: "removed" },
        ],
      });
    }
    if (reqPath.endsWith("/commits") && params.path === "old.py") {
      assert.equal(params.sha, SHA);
      return apiResp([{ sha: SHA, commit: { message: "Retire old adapter" } }]);
    }
    if (reqPath.endsWith("/pulls")) {
      return apiResp([{ number: 9, title: "Cleanup", body: "Moved to new adapter." }]);
    }
    return orig(reqPath, params);
  };

  const request = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py", "*.ipynb"],
    }),
  });
  const cursor = SourceCursorSchema.parse({
    head: OLDER,
    inventory: { "main.py": "old-main", "old.py": "deleted", "untouched.py": "stable" },
  });
  const result = await new GitHubPublicProvider(api).collectSource(request, cursor);
  assert.equal(result.cursor.inventory["untouched.py"], "stable");
  assert.equal(result.cursor.head, SHA);
  const deleted = result.evidence.find((e) => e.source_relative_path === "old.py");
  assert.ok(deleted);
  assert.ok(deleted.payload.includes("Retire old adapter"));
  assert.ok(deleted.payload.includes("Moved to new adapter."));
  assert.equal(api.calls.filter(([p]) => p.includes("/git/blobs/")).length, 1);
  assert.equal(
    api.calls.some(([, params]) => Boolean(params.recursive)),
    false,
  );
});

test("snapshot falls back to recursive tree when compare hits 300-file cap", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      return apiResp({
        status: "ahead",
        files: Array.from({ length: 300 }, (_, i) => ({
          filename: `file${i}.py`,
          status: "removed",
        })),
      });
    }
    return orig(reqPath, params);
  };
  const request = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py", "*.ipynb"],
    }),
  });
  const older = SourceCursorSchema.parse({
    head: OLDER,
    inventory: { "main.py": "blob-main-1" },
  });
  const result = await new GitHubPublicProvider(api).collectSource(request, older);
  assert.equal(result.cursor.head, SHA);
  assert.deepEqual(result.evidence, []);
  assert.equal(
    api.calls.some(([, params]) => Boolean(params.recursive)),
    true,
  );
});

test("shared pull context included once across commits/runs and optional failure warns", async () => {
  const api = new FakeGitHub();
  api.historyPages = [[{ sha: SHA }, { sha: OLDER }]];
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith("/pulls")) {
      return apiResp([
        {
          number: 42,
          title: "Remove legacy path",
          body: "Superseded by pipeline. person@example.invalid",
        },
      ]);
    }
    return orig(reqPath, params);
  };

  const result = await new GitHubPublicProvider(api).collectSource(makeReq(), null);
  const text = result.evidence.map((r) => r.payload).join("\n");
  assert.equal(text.split("PR #42").length - 1, 1);
  assert.equal(text.split("Superseded by pipeline").length - 1, 1);
  assert.equal(text.includes("person@example.invalid"), false);
  assert.deepEqual(new Set(result.evidence.map((r) => r.revision)), new Set([SHA, OLDER]));

  const limitedReq = makeReq({ limits: LimitsSchema.parse({ max_commits_per_run: 1 }) });
  const provider = new GitHubPublicProvider(api);
  const first = await provider.collectSource(limitedReq, null);
  const second = await provider.collectSource(limitedReq, first.cursor);
  assert.equal(second.cursor.head, SHA);
  const prCount = [...first.evidence, ...second.evidence].filter((r) =>
    r.payload.includes("PR #42"),
  ).length;
  assert.equal(prCount, 1);

  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith("/pulls")) {
      throw new TracefolioError("github_not_found", "Operation could not be completed.", 3);
    }
    return orig(reqPath, params);
  };
  const fallback = await new GitHubPublicProvider(api).collectSource(makeReq(), null);
  assert.ok(fallback.warnings.includes("pull_request_context_unavailable"));
  assert.equal(fallback.cursor.head, SHA);
  assert.ok(fallback.evidence.length > 0);
});

test("public commit message, diff, and unverified authorship", async () => {
  const result = await new GitHubPublicProvider(new FakeGitHub()).collectSource(makeReq(), null);
  assert.equal(result.coverage.state, "complete");
  assert.ok(result.evidence[0].payload.includes("vague update"));
  assert.ok(result.evidence[0].payload.includes("checkpoint = 1"));
  assert.equal(result.evidence[0].attribution, "unverified");
  assert.equal(result.cursor.head, SHA);
});

test("rate limit 429 and 403 retain safe retryAfter without leaking HTTP body or token", async () => {
  const fakeFetch429: FetchFn = async () =>
    new Response('{"message":"PRIVATE_HTTP_BODY"}', {
      status: 429,
      headers: { "Retry-After": "60" },
    });

  const client429 = new GitHubHttpClient({
    token: "gho_SECRET_TOKEN_VALUE",
    fetchFn: fakeFetch429,
  });
  await assert.rejects(
    () => client429.getJson("/repos/example/demo", {}),
    (err: unknown) => {
      assert.ok(err instanceof TracefolioError);
      assert.equal(err.code, "github_rate_limited");
      assert.equal(err.exitCode, 3);
      assert.equal((err as { retryAfter?: number | null }).retryAfter, 60);
      assert.equal((err as { retry_after?: number | null }).retry_after, 60);
      assert.equal(String(err).includes("PRIVATE_HTTP_BODY"), false);
      assert.equal(String(err).includes("gho_SECRET_TOKEN_VALUE"), false);
      return true;
    },
  );

  // 403 with x-ratelimit-remaining: 0 and x-ratelimit-reset
  const fakeFetch403Reset: FetchFn = async () =>
    new Response('{"message":"API rate limit exceeded"}', {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1700000120",
      },
    });
  const client403 = new GitHubHttpClient({
    token: "gho_SECRET_TOKEN_VALUE",
    fetchFn: fakeFetch403Reset,
    nowSeconds: () => 1700000000,
  });
  await assert.rejects(
    () => client403.getJson("/repos/example/demo", {}),
    (err: unknown) => {
      assert.ok(err instanceof TracefolioError);
      assert.equal(err.code, "github_rate_limited");
      assert.equal(err.exitCode, 3);
      assert.equal((err as { retryAfter?: number | null }).retryAfter, 120);
      return true;
    },
  );

  // 403 secondary rate limit via body text without remaining=0
  const fakeFetchSecondary: FetchFn = async () =>
    new Response('{"message":"You have exceeded a secondary rate limit"}', {
      status: 403,
      headers: { "retry-after": "30" },
    });
  const clientSecondary = new GitHubHttpClient({
    token: "gho_SECRET_TOKEN_VALUE",
    fetchFn: fakeFetchSecondary,
  });
  await assert.rejects(
    () => clientSecondary.getJson("/repos/example/demo", {}),
    (err: unknown) => {
      assert.ok(err instanceof TracefolioError);
      assert.equal(err.code, "github_rate_limited");
      assert.equal((err as { retryAfter?: number | null }).retryAfter, 30);
      return true;
    },
  );
});

test("history and detail pagination preserve coverage", async () => {
  const api = new FakeGitHub();
  api.historyPages = [[{ sha: SHA }], [{ sha: OLDER }]];
  const provider = new GitHubPublicProvider(api);
  const first = await provider.collectSource(makeReq(), null);
  assert.equal(first.coverage.state, "partial");
  assert.equal(first.cursor.head, null);
  const second = await provider.collectSource(makeReq(), first.cursor);
  assert.equal(second.cursor.head, SHA);
  assert.deepEqual(new Set(second.evidence.map((e) => e.revision)), new Set([SHA, OLDER]));

  const api2 = new FakeGitHub();
  api2.filesPages.push([
    { filename: "second.py", status: "added", patch: "@@ -0,0 +1 @@\n+second = 2" },
  ]);
  const res2 = await new GitHubPublicProvider(api2).collectSource(makeReq(), null);
  assert.deepEqual(
    new Set(res2.evidence.map((e) => e.source_relative_path)),
    new Set(["main.py", "second.py"]),
  );
});

test("rate limit preserves pending commit and last checkpoint", async () => {
  const api = new FakeGitHub();
  api.failDetail = true;
  const first = await new GitHubPublicProvider(api).collectSource(makeReq(), null);
  assert.equal(first.coverage.state, "partial");
  assert.equal(first.cursor.head, null);
  assert.ok(first.cursor.pending.includes(SHA));

  api.failDetail = false;
  const second = await new GitHubPublicProvider(api).collectSource(makeReq(), first.cursor);
  assert.equal(second.cursor.head, SHA);
});

test("public repository becoming private raises github_not_public with exitCode 2", async () => {
  const api = new FakeGitHub();
  const provider = new GitHubPublicProvider(api);
  const first = await provider.collectSource(makeReq(), null);
  api.privateRepo = true;
  await assert.rejects(
    () => provider.collectSource(makeReq(), first.cursor),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "github_not_public" && err.exitCode === 2,
  );
  assert.equal(first.cursor.head, SHA);
});

test("commit content can exceed HTTP metadata responseLimit", async () => {
  const api = new FakeGitHub();
  api.filesPages[0][0].patch = `@@ -0,0 +1 @@\n+${"y".repeat(8192)}end-marker`;

  const fakeFetch: FetchFn = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const params: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      params[k] = v;
    });
    const resp = api.getJson(url.pathname, params);
    return new Response(JSON.stringify(resp.data), {
      status: 200,
      headers: { "content-type": "application/json", ...resp.headers },
    });
  };

  const client = new GitHubHttpClient({
    token: "test-only",
    responseLimit: 1024,
    fetchFn: fakeFetch,
  });
  const result = await new GitHubPublicProvider(client).collectSource(makeReq(), null);
  assert.equal(result.cursor.head, SHA);
  assert.ok(result.evidence[0].payload.endsWith("end-marker"));
});

test("github commits ignore previous diff and total byte limits", async () => {
  const api = new FakeGitHub();
  api.filesPages[0][0].patch = `@@ -0,0 +1 @@\n+${"x".repeat(540_000)}end-marker`;
  const request = makeReq({
    limits: LimitsSchema.parse({
      max_diff_bytes_per_commit: 10,
      max_total_source_bytes: 10,
    }),
  });
  const provider = new GitHubPublicProvider(api);
  const result = await provider.collectSource(request, null);
  assert.equal(result.cursor.head, SHA);
  assert.deepEqual(result.cursor.pending, []);
  assert.ok(result.evidence[0].payload.endsWith("end-marker"));
  const second = await provider.collectSource(request, result.cursor);
  assert.equal(second.fast_path, true);
});

test("missing text patch is rebuilt from pinned revisions", async () => {
  const api = new FakeGitHub();
  api.filesPages = [[{ filename: "main.py", status: "modified", changes: 2 }]];
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/contents/")) {
      assert.ok(params.ref === SHA || params.ref === OLDER);
      const raw = Buffer.from(params.ref === OLDER ? "old = 1\n" : "new = 2\n", "utf8");
      return apiResp({
        type: "file",
        size: raw.byteLength,
        encoding: "base64",
        content: b64(raw),
      });
    }
    const resp = orig(reqPath, params);
    if (reqPath.endsWith(`/commits/${SHA}`)) {
      (resp.data as Record<string, unknown>).parents = [{ sha: OLDER }];
    }
    return resp;
  };
  const request = makeReq({ limits: LimitsSchema.parse({ max_text_file_bytes: 1 }) });
  const result = await new GitHubPublicProvider(api).collectSource(request, null);
  assert.equal(result.cursor.head, SHA);
  assert.deepEqual(result.cursor.pending, []);
  assert.ok(result.evidence[0].payload.includes("-old = 1"));
  assert.ok(result.evidence[0].payload.includes("+new = 2"));
});

test("binary missing patch is recorded as a partial coverage gap", async () => {
  const api = new FakeGitHub();
  api.binary = true;
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/contents/")) {
      const raw = Buffer.from([0x61, 0x00, 0x62]);
      return apiResp({
        type: "file",
        size: raw.byteLength,
        encoding: "base64",
        content: b64(raw),
      });
    }
    return orig(reqPath, params);
  };
  const result = await new GitHubPublicProvider(api).collectSource(makeReq(), null);
  assert.equal(result.coverage.state, "partial");
  assert.equal(result.cursor.head, null);
});

test("invalid repository locators are rejected", async () => {
  for (const locator of [
    "https://evil.invalid/repo",
    "example/demo?token=x",
    "example/../secret",
    "example/demo:443",
  ]) {
    const request = makeReq({ locator });
    await assert.rejects(
      () => new GitHubPublicProvider(new FakeGitHub()).collectSource(request, null),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
    );
  }
});

test("GitHubHttpClient parses headers, sends bearer auth, and enforces URL/path hardening", async () => {
  // SSRF / path smuggling rejection
  const client = new GitHubHttpClient({ token: "gho_test" });
  const badPaths = [
    "https://evil.invalid/secret",
    "//evil.invalid/repos/example/demo",
    "/repos/example/../secret",
    "/repos/example/%2e%2e/secret",
    "/repos/example/%252e%252e/secret",
    "/repos/example/demo?token=leak",
    "/repos/example/demo#fragment",
    "/repos/example\\demo",
    "/repos/example/demo\r\nX-Injected: 1",
    "/repos/example/demo with space",
    "/repos/example/demo/commits/..%2Fsecret",
    "/repos/example/%25252e%25252e/secret",
    "/repos/example/%252525252e%252525252e/secret",
    "/user/repos", // getJson requires /repos/ prefix
  ];
  for (const bad of badPaths) {
    await assert.rejects(
      () => client.getJson(bad, {}),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
      `Expected invalid_repository for ${JSON.stringify(bad)}`,
    );
  }

  // Non-GitHub apiBase rejected
  assert.throws(
    () => new GitHubHttpClient({ apiBase: "https://evil.invalid" }),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
  );
  assert.throws(
    () => new GitHubHttpClient({ apiBase: "http://api.github.com" }),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
  );

  // Valid request checks headers, redirect: "error", and response parsing
  let capturedInit: RequestInit | undefined;
  let capturedUrl = "";
  const okFetch: FetchFn = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response('[{"sha":"abc"}]', {
      status: 200,
      headers: { Link: '<https://api.github.com/next>; rel="next"' },
    });
  };
  const okClient = new GitHubHttpClient({ token: "gho_test", fetchFn: okFetch });
  const response = await okClient.getJson("/repos/example/demo/commits", { page: "1" });
  assert.equal(capturedUrl, "https://api.github.com/repos/example/demo/commits?page=1");
  assert.equal(capturedInit?.redirect, "error");
  assert.equal(
    (capturedInit?.headers as Record<string, string>).Authorization,
    "Bearer gho_test",
  );
  assert.deepEqual(response.data, [{ sha: "abc" }]);
  assert.ok(response.headers.link.includes('rel="next"'));

  // Mocked 302 redirect never followed and cancels unread body
  let redirectCanceled = false;
  const redirectFetch: FetchFn = async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        redirectCanceled = true;
      },
    });
    return new Response(body, {
      status: 302,
      headers: { location: "https://evil.invalid/steal-token" },
    });
  };
  const redirectClient = new GitHubHttpClient({ token: "gho_test", fetchFn: redirectFetch });
  await assert.rejects(
    () => redirectClient.getJson("/repos/example/demo", {}),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "github_unavailable" && err.exitCode === 3,
  );
  assert.equal(redirectCanceled, true);

  // Offline / network failure
  const failFetch: FetchFn = async () => {
    throw new TypeError("fetch failed");
  };
  const offlineClient = new GitHubHttpClient({ token: "gho_test", fetchFn: failFetch });
  await assert.rejects(
    () => offlineClient.getJson("/repos/example/demo", {}),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "github_unavailable" && err.exitCode === 3,
  );
});

test("bounded HTTP I/O enforces MAX_RESPONSE_BYTES (16 MiB) and cancels overflow streams", async () => {
  assert.equal(MAX_RESPONSE_BYTES, 16 * 1024 * 1024);

  // Case 1: Declared Content-Length exceeds budget -> canceled cleanly
  let declaredCanceled = false;
  const declaredFetch: FetchFn = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32));
      },
      cancel() {
        declaredCanceled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
    });
  };
  const client1 = new GitHubHttpClient({ token: "gho_test", fetchFn: declaredFetch });
  await assert.rejects(
    () => client1.getJson("/repos/example/demo", {}),
    (err: unknown) =>
      err instanceof TracefolioError &&
      err.code === "github_response_budget" &&
      err.exitCode === 3,
  );
  assert.equal(declaredCanceled, true);

  // Case 2: Chunked streaming without Content-Length exceeds budget -> canceled mid-stream
  let streamCanceled = false;
  let chunksPulled = 0;
  const chunkedFetch: FetchFn = async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        streamCanceled = true;
      },
    });
    return new Response(stream, { status: 200 });
  };
  const client2 = new GitHubHttpClient({
    token: "gho_test",
    responseLimit: 2048,
    fetchFn: chunkedFetch,
  });
  await assert.rejects(
    () => client2.getJson("/repos/example/demo", {}),
    (err: unknown) =>
      err instanceof TracefolioError &&
      err.code === "github_response_budget" &&
      err.exitCode === 3,
  );
  assert.equal(streamCanceled, true);
  assert.ok(chunksPulled <= 4, `Expected early abort, pulled ${chunksPulled} chunks`);
});

test("private repo requires explicit opt-in", async () => {
  const api = new FakeGitHub();
  api.privateRepo = true;

  const publicReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github",
      visibility: "public",
      repository: "example/demo",
      include_paths: ["**/*.py"],
    }),
  });
  await assert.rejects(
    () => new GitHubApiProvider(api).collectSource(publicReq, null),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "github_not_public" && err.exitCode === 2,
  );

  const privateReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github",
      visibility: "private",
      repository: "example/demo",
      include_paths: ["**/*.py"],
    }),
  });
  const res = await new GitHubApiProvider(api).collectSource(privateReq, null);
  assert.equal(res.coverage.state, "complete");
  assert.equal(res.cursor.head, SHA);
});

test("repository full_name mismatch raises github_repository_moved", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath === "/repos/example/demo") {
      return apiResp({
        private: false,
        default_branch: "main",
        full_name: "other-org/demo",
      });
    }
    return orig(reqPath, params);
  };
  await assert.rejects(
    () => new GitHubApiProvider(api).collectSource(makeReq(), null),
    (err: unknown) => err instanceof TracefolioError && err.code === "github_repository_moved",
  );
});

test("rate limit stops further commit detail requests and preserves remaining queue", async () => {
  const api = new FakeGitHub();
  api.historyPages = [[{ sha: SHA }, { sha: OLDER }]];
  api.failDetail = true;
  const result = await new GitHubPublicProvider(api).collectSource(makeReq(), null);
  const details = api.calls.filter(([p]) => p.endsWith(SHA) || p.endsWith(OLDER));
  assert.equal(details.length, 1);
  assert.deepEqual(new Set(result.cursor.pending), new Set([SHA, OLDER]));
});

test("inaccessible comparison base reconciles from pinned history", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      throw new TracefolioError("github_not_found", "Operation could not be completed.", 3);
    }
    return orig(reqPath, params);
  };
  const result = await new GitHubPublicProvider(api).collectSource(
    makeReq(),
    SourceCursorSchema.parse({ head: OLDER }),
  );
  assert.ok(result.warnings.includes("history_reconciled"));
  assert.equal(result.cursor.head, SHA);
});

test("shared head and snapshot delta after commits mode", async () => {
  const api = new FakeGitHub();
  const provider = new GitHubPublicProvider(api);
  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py", "*.ipynb"],
    }),
  });

  const atHead = await provider.collectSource(
    snapReq,
    SourceCursorSchema.parse({ head: SHA, collection_mode: "commits" }),
  );
  assert.equal(atHead.fast_path, true);
  assert.deepEqual(atHead.evidence, []);
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/trees/")),
    false,
  );

  api.customHandler = (reqPath, params, orig) => {
    const resp = orig(reqPath, params);
    if (reqPath.endsWith(`/git/trees/${OLDER}`)) {
      const data = structuredClone(resp.data) as { tree: Array<Record<string, unknown>> };
      data.tree.push({ path: "removed.py", type: "blob", sha: "old-blob" });
      return apiResp(data, resp.headers);
    }
    return resp;
  };
  const delta = await provider.collectSource(
    snapReq,
    SourceCursorSchema.parse({ head: OLDER, collection_mode: "commits" }),
  );
  assert.deepEqual(
    delta.evidence.map((e) => e.source_relative_path),
    ["removed.py"],
  );
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/blobs/")),
    false,
  );

  const commitsReq = makeReq();
  const same = await provider.collectSource(commitsReq, delta.cursor);
  assert.equal(same.fast_path, true);
  assert.deepEqual(same.evidence, []);
});

test("snapshot mode uses tree and blobs without commit patches and rejects symlinks", async () => {
  const api = new FakeGitHub();
  api.binary = true;
  api.customHandler = (reqPath, params, orig) => {
    const resp = orig(reqPath, params);
    if (reqPath.includes("/git/trees/")) {
      const data = structuredClone(resp.data) as { tree: Array<Record<string, unknown>> };
      data.tree.push({
        path: "external/generated.py",
        mode: "100644",
        type: "blob",
        sha: "blob-generated",
        size: 60,
      });
      data.tree.push({
        path: "link.py",
        mode: "120000",
        type: "blob",
        sha: "blob-symlink",
        size: 12,
      });
      return apiResp(data, resp.headers);
    }
    return resp;
  };

  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py"],
    }),
  });
  const provider = new GitHubPublicProvider(api);
  assert.deepEqual(await provider.scanPaths(snapReq), ["external/generated.py", "main.py"]);
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/blobs/") || p.includes("/contents/")),
    false,
  );

  const scopedReq = makeReq({
    ...snapReq,
    snapshot_scope: SnapshotScopeSchema.parse({ exclude_dirs: ["external"] }),
    limits: LimitsSchema.parse({ max_text_file_bytes: 8, max_total_source_bytes: 10 }),
  });
  const first = await provider.collectSource(scopedReq, null);
  assert.equal(first.coverage.state, "partial");
  assert.ok(first.coverage.sources[0].limitations.includes("symlink_not_followed"));
  assert.equal(first.evidence.length, 1);
  assert.equal(first.evidence[0].source_relative_path, "main.py");
  assert.equal(first.evidence[0].origin, "snapshot");
  assert.ok(first.evidence[0].payload.includes("def run_pipeline"));
  assert.equal(
    api.calls.some(([p]) => p.includes("blob-symlink") || p.endsWith(`/commits/${SHA}`)),
    false,
  );

  // Second run at same HEAD (raw cursor before collection.py stamps snapshot_scope): zero blob requests
  api.calls.length = 0;
  const secondRaw = await provider.collectSource(scopedReq, first.cursor);
  assert.deepEqual(secondRaw.evidence, []);
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/blobs/")),
    false,
  );

  // Second run with persisted snapshot_scope hits fast-path with zero tree/blob requests
  api.calls.length = 0;
  const persistedCursor = SourceCursorSchema.parse({
    ...first.cursor,
    snapshot_scope: scopedReq.snapshot_scope,
  });
  const secondFast = await provider.collectSource(scopedReq, persistedCursor);
  assert.equal(secondFast.fast_path, true);
  assert.deepEqual(secondFast.evidence, []);
  assert.equal(
    api.calls.some(([p]) => p.includes("/git/trees/") || p.includes("/git/blobs/")),
    false,
  );
});

test("incremental snapshot tree rejects symlink mode 120000 without reading blob", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      return apiResp({
        status: "ahead",
        files: [{ filename: "sub/link.py", status: "added" }],
      });
    }
    if (reqPath === `/repos/example/demo/git/trees/${SHA}` && !params.recursive) {
      return apiResp({
        sha: SHA,
        truncated: false,
        tree: [{ path: "sub", mode: "040000", type: "tree", sha: "tree-sub-1" }],
      });
    }
    if (reqPath === "/repos/example/demo/git/trees/tree-sub-1") {
      return apiResp({
        sha: "tree-sub-1",
        truncated: false,
        tree: [{ path: "link.py", mode: "120000", type: "blob", sha: "blob-sym-1" }],
      });
    }
    return orig(reqPath, params);
  };
  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py"],
    }),
  });
  const prev = SourceCursorSchema.parse({
    head: OLDER,
    inventory: { "main.py": "blob-main-1" },
  });
  const res = await new GitHubApiProvider(api).collectSource(snapReq, prev);
  assert.equal(res.coverage.state, "partial");
  assert.ok(res.coverage.sources[0].limitations.includes("symlink_not_followed"));
  assert.equal(Object.hasOwn(res.cursor.inventory, "sub/link.py"), false);
  assert.equal(
    api.calls.some(([p]) => p.includes("blob-sym-1")),
    false,
  );
});

test("captures and backfills activity window on legacy cursor", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    const resp = orig(reqPath, params);
    const data = structuredClone(resp.data) as Record<string, unknown>;
    if (reqPath === "/repos/example/demo") {
      data.created_at = "2025-09-10T08:00:00Z";
    } else if (reqPath === "/repos/example/demo/commits/main") {
      data.commit = { author: { date: "2026-03-01T15:45:00Z" } };
    }
    return apiResp(data, resp.headers);
  };
  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py"],
    }),
  });
  const legacy = SourceCursorSchema.parse({
    head: SHA,
    inventory: { "main.py": "blob-main-1" },
  });
  const res = await new GitHubPublicProvider(api).collectSource(snapReq, legacy);
  assert.deepEqual(res.evidence, []);
  assert.equal(res.cursor.first_activity_at, "2025-09-10T08:00:00Z");
  assert.equal(res.cursor.last_activity_at, "2026-03-01T15:45:00Z");
  assert.equal(res.cursor.activity_source, "github_repo_and_head_dates");
  assert.equal(res.fast_path, true);
});

test("snapshot permanent binary skip advances head, hits fast-path, and never re-fetches skipped blob", async () => {
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  let head = sha1;
  let mainBlob = "blob-main-1";
  const calls: Array<[string, Record<string, string>]> = [];

  const api: GitHubTransport = {
    getJson(reqPath, params = {}) {
      calls.push([reqPath, { ...params }]);
      if (reqPath === "/repos/example/demo") {
        return apiResp({ private: false, default_branch: "main", full_name: "example/demo" });
      }
      if (reqPath === "/repos/example/demo/commits/main") {
        return apiResp({ sha: head });
      }
      if (reqPath.includes("/compare/")) {
        return apiResp({
          status: "ahead",
          files: [{ filename: "main.py", status: "modified", sha: mainBlob }],
        });
      }
      if (reqPath === `/repos/example/demo/git/trees/${head}`) {
        return apiResp({
          sha: head,
          truncated: false,
          tree: [
            { path: "main.py", mode: "100644", type: "blob", sha: mainBlob, size: 24 },
            {
              path: "assets/data.custombin",
              mode: "100644",
              type: "blob",
              sha: "blob-bin-1",
              size: 16,
            },
          ],
        });
      }
      if (reqPath.endsWith(`/git/blobs/${mainBlob}`)) {
        const body = Buffer.from(`value = '${mainBlob}'\n`, "utf8");
        return apiResp({ sha: mainBlob, size: body.byteLength, encoding: "base64", content: b64(body) });
      }
      if (reqPath.endsWith("/git/blobs/blob-bin-1")) {
        const body = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from("BINARY_PAYLOAD")]);
        return apiResp({
          sha: "blob-bin-1",
          size: body.byteLength,
          encoding: "base64",
          content: b64(body),
        });
      }
      throw new Error(`Unexpected call: ${reqPath}`);
    },
  };

  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**"],
    }),
  });
  const provider = new GitHubPublicProvider(api);

  const first = await provider.collectSource(snapReq, null);
  assert.equal(first.cursor.head, sha1);
  assert.equal(first.cursor.target, null);
  assert.deepEqual(first.cursor.pending, []);
  assert.deepEqual(first.cursor.skipped, { "assets/data.custombin": "content_budget_or_binary" });
  assert.deepEqual(
    first.evidence.map((e) => e.source_relative_path),
    ["main.py"],
  );
  assert.equal(first.coverage.state, "partial");

  calls.length = 0;
  const second = await provider.collectSource(snapReq, first.cursor);
  assert.equal(second.fast_path, true);
  assert.deepEqual(second.evidence, []);
  assert.equal(
    calls.some(([p]) => p.includes("/git/trees/") || p.includes("/git/blobs/")),
    false,
  );

  head = sha2;
  mainBlob = "blob-main-2";
  calls.length = 0;
  const third = await provider.collectSource(snapReq, second.cursor);
  assert.equal(third.cursor.head, sha2);
  assert.deepEqual(third.cursor.pending, []);
  assert.deepEqual(third.cursor.skipped, { "assets/data.custombin": "content_budget_or_binary" });
  assert.deepEqual(
    third.evidence.map((e) => e.source_relative_path),
    ["main.py"],
  );
  assert.equal(
    calls.some(([p]) => p.includes("blob-bin-1")),
    false,
  );
});

test("snapshot authorship cache uses single compare on incremental update", async () => {
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const sha3 = "c".repeat(40);
  const ownerId = 777;
  const peerId = 888;
  let head = sha1;
  let mainBlob = "blob-main-1";
  const calls: Array<[string, Record<string, string>]> = [];

  const api: GitHubTransport = {
    getJson(reqPath, params = {}) {
      calls.push([reqPath, { ...params }]);
      if (reqPath === "/repos/example/demo") {
        return apiResp({ private: false, default_branch: "main", full_name: "example/demo" });
      }
      if (reqPath === "/repos/example/demo/commits/main") {
        return apiResp({ sha: head });
      }
      if (reqPath === `/repos/example/demo/git/trees/${head}`) {
        return apiResp({
          sha: head,
          truncated: false,
          tree: [
            { path: "main.py", mode: "100644", type: "blob", sha: mainBlob, size: 24 },
            { path: "other/util.py", mode: "100644", type: "blob", sha: "blob-util-1", size: 24 },
          ],
        });
      }
      if (reqPath.includes("/git/blobs/")) {
        const blobId = reqPath.slice(reqPath.lastIndexOf("/") + 1);
        const body = Buffer.from(`blob = '${blobId}'\n`, "utf8");
        return apiResp({ sha: blobId, size: body.byteLength, encoding: "base64", content: b64(body) });
      }
      if (reqPath === "/repos/example/demo/commits") {
        return apiResp([
          {
            sha: sha1,
            author: { id: ownerId },
            commit: { message: "initial owner commit", author: { email: "owner@example.invalid" } },
            parents: [],
          },
        ]);
      }
      if (reqPath === `/repos/example/demo/compare/${sha1}...${sha2}`) {
        return apiResp({
          status: "ahead",
          total_commits: 1,
          commits: [
            {
              sha: sha2,
              author: { id: ownerId },
              commit: { message: "owner follow-up", author: { email: "owner@example.invalid" } },
              parents: [{ sha: sha1 }],
            },
          ],
        });
      }
      if (reqPath === `/repos/example/demo/compare/${sha2}...${sha3}`) {
        return apiResp({
          status: "ahead",
          total_commits: 1,
          commits: [
            {
              sha: sha3,
              author: { id: peerId },
              commit: { message: "peer edits main", author: { email: "peer@example.invalid" } },
              parents: [{ sha: sha2 }],
            },
          ],
        });
      }
      if (reqPath === `/repos/example/demo/commits/${sha3}`) {
        return apiResp({
          sha: sha3,
          author: { id: peerId },
          commit: { message: "peer edits main", author: { email: "peer@example.invalid" } },
          parents: [{ sha: sha2 }],
          files: [{ filename: "main.py", status: "modified" }],
        });
      }
      throw new Error(`Unexpected call: ${reqPath}`);
    },
  };

  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py"],
    }),
    owner_github_id: ownerId,
    owner_github_login: "synthetic-owner",
  });
  const provider = new GitHubPublicProvider(api);

  const first = await provider.collectSource(snapReq, null);
  assert.equal(first.cursor.authorship_head, sha1);
  assert.equal(first.cursor.authorship_mode, "solo_owner");
  assert.ok(first.evidence.every((e) => e.attribution === "self"));

  head = sha2;
  mainBlob = "blob-main-2";
  calls.length = 0;
  const second = await provider.collectSource(snapReq, first.cursor);
  assert.equal(second.cursor.authorship_head, sha2);
  assert.equal(second.cursor.authorship_mode, "solo_owner");
  assert.deepEqual(
    second.evidence.map((e) => e.source_relative_path),
    ["main.py"],
  );
  assert.equal(second.evidence[0].attribution, "self");
  assert.ok(calls.some(([p]) => p.includes(`/compare/${sha1}...${sha2}`)));
  assert.equal(
    calls.some(([p]) => p === "/repos/example/demo/commits"),
    false,
  );

  head = sha3;
  mainBlob = "blob-main-3";
  calls.length = 0;
  const third = await provider.collectSource(snapReq, second.cursor);
  assert.equal(third.cursor.authorship_head, sha3);
  assert.equal(third.cursor.authorship_mode, "mixed");
  assert.equal(third.evidence[0].attribution, "shared");
  assert.equal(
    calls.some(([p]) => p === "/repos/example/demo/commits"),
    false,
  );
});

// ============================================================================
// readContext, listRepositories, getAuthenticatedUser, stdio cleanliness
// ============================================================================

test("readContext reads base64 contents, falls back to git blob for large files, and enforces scope", async () => {
  const api = new FakeGitHub();
  const provider = new GitHubApiProvider(api);
  const ctxReq: ContextRequest = {
    source_request: makeReq(),
    revision: SHA,
    path: "main.py",
  };
  const res = await provider.readContext(ctxReq);
  assert.equal(res.coverage.state, "complete");
  assert.equal(res.evidence.length, 1);
  assert.equal(res.evidence[0].origin, "context");
  assert.equal(res.evidence[0].payload, "checkpoint = 1\n");

  // Fallback to /git/blobs/ when encoding is not base64
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/contents/")) {
      return apiResp({ type: "file", encoding: "none", sha: "blob-main-1" });
    }
    return orig(reqPath, params);
  };
  const largeRes = await provider.readContext(ctxReq);
  assert.ok(largeRes.evidence[0].payload.includes("def run_pipeline"));

  // Out-of-scope path rejected
  await assert.rejects(
    () => provider.readContext({ ...ctxReq, path: "ignored.txt" }),
    (err: unknown) => err instanceof TracefolioError && err.code === "context_out_of_scope",
  );
});

test("listRepositories enforces public-first filtering, params clamping, and auth requirement", async () => {
  const capturedUrls: string[] = [];
  const fakeRepos = [
    {
      full_name: "owner/public-app",
      private: false,
      default_branch: "main",
      description: "A".repeat(260),
      language: "TypeScript",
      updated_at: "2026-03-01T00:00:00Z",
      archived: false,
      fork: false,
    },
    {
      full_name: "owner/secret-repo",
      private: true,
      default_branch: "main",
      description: "Private work",
      language: "Python",
      updated_at: "2026-03-02T00:00:00Z",
      archived: false,
      fork: true,
    },
    {
      full_name: "invalid/../../repo",
      private: false,
      default_branch: "main",
    },
  ];
  const fakeFetch: FetchFn = async (input) => {
    capturedUrls.push(String(input));
    return new Response(JSON.stringify(fakeRepos), { status: 200 });
  };

  // Public-first filters out private repo even if upstream returns it
  const pubList = await listRepositories({
    token: "gho_test",
    fetchFn: fakeFetch,
    includePrivate: false,
    includeContributed: false,
    perPage: 500,
  });
  assert.equal(pubList.length, 1);
  assert.equal(pubList[0].repository, "owner/public-app");
  assert.equal(pubList[0].description.length, 200);
  assert.equal(pubList[0].private, false);
  assert.ok(capturedUrls[0].includes("visibility=public"));
  assert.ok(capturedUrls[0].includes("affiliation=owner"));
  assert.ok(capturedUrls[0].includes("per_page=100"));

  // Explicit includePrivate: true keeps private repo
  const allList = await listRepositories({
    token: "gho_test",
    fetchFn: fakeFetch,
    includePrivate: true,
    includeContributed: true,
    perPage: 0,
  });
  assert.equal(allList.length, 2);
  assert.equal(allList[1].repository, "owner/secret-repo");
  assert.equal(allList[1].private, true);
  assert.equal(allList[1].fork, true);
  assert.ok(capturedUrls[1].includes("visibility=all"));
  assert.ok(capturedUrls[1].includes("affiliation=owner%2Ccollaborator%2Corganization_member"));
  assert.ok(capturedUrls[1].includes("per_page=1"));

  // Injectable transport on listRepositories
  const transport: GitHubTransport = {
    getJson(reqPath) {
      assert.equal(reqPath, "/user/repos");
      return apiResp(fakeRepos);
    },
  };
  const viaTransport = await listRepositories({ transport, includePrivate: false });
  assert.deepEqual(
    viaTransport.map((r) => r.repository),
    ["owner/public-app"],
  );

  // Missing token fails with github_auth_required
  const origGh = process.env.GITHUB_TOKEN;
  const origGhCli = process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  try {
    const noAuthClient = new GitHubHttpClient({ keyring: null, fetchFn: fakeFetch });
    await assert.rejects(
      () => noAuthClient.listRepositories(),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "github_auth_required" && err.exitCode === 3,
    );
    await assert.rejects(
      () => noAuthClient.getAuthenticatedUser(),
      (err: unknown) =>
        err instanceof TracefolioError && err.code === "github_auth_required" && err.exitCode === 3,
    );
  } finally {
    if (origGh !== undefined) process.env.GITHUB_TOKEN = origGh;
    if (origGhCli !== undefined) process.env.GH_TOKEN = origGhCli;
  }
});

test("getAuthenticatedUser validates response shape", async () => {
  const okClient = new GitHubHttpClient({
    token: "gho_test",
    fetchFn: async () => new Response(JSON.stringify({ id: 42, login: "octocat" }), { status: 200 }),
  });
  assert.deepEqual(await okClient.getAuthenticatedUser(), { id: 42, login: "octocat" });

  const badClient = new GitHubHttpClient({
    token: "gho_test",
    fetchFn: async () => new Response(JSON.stringify({ id: "not-an-int" }), { status: 200 }),
  });
  await assert.rejects(
    () => badClient.getAuthenticatedUser(),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "github_invalid_json" && err.exitCode === 3,
  );
});

test("stdio cleanliness: zero stdout writes across success and error paths", async () => {
  let stdoutWritten = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    stdoutWritten += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const api = new FakeGitHub();
    const provider = new GitHubApiProvider(api);
    await provider.collectSource(makeReq(), null);
    api.failDetail = true;
    await provider.collectSource(makeReq(), null);
    const failClient = new GitHubHttpClient({
      token: "gho_SUPER_SECRET",
      fetchFn: async () => {
        throw new Error("network down");
      },
    });
    await assert.rejects(() => failClient.getJson("/repos/example/demo", {}));
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(stdoutWritten, "");
});

// ============================================================================
// Auditor hardening tests (pagination bounds, percent smuggling, prototype keys,
// defensive inputs, structured stderr logs)
// ============================================================================

test("pullContext terminates cleanly on endless rel=next and empty pages", async () => {
  assert.equal(MAX_PULL_CONTEXT_PAGES, 10);

  // Case 1: Endless non-empty PR pages with rel="next" hit MAX_PULL_CONTEXT_PAGES cap
  const apiCap = new FakeGitHub();
  let pullCalls = 0;
  apiCap.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith("/pulls")) {
      pullCalls += 1;
      return apiResp(
        [{ number: pullCalls, title: `PR ${pullCalls}`, body: "notes" }],
        { link: '<https://api.github.com/next>; rel="next"' },
      );
    }
    return orig(reqPath, params);
  };
  const capRes = await new GitHubApiProvider(apiCap).collectSource(makeReq(), null);
  assert.equal(pullCalls, MAX_PULL_CONTEXT_PAGES);
  assert.ok(capRes.warnings.includes("pull_request_context_unavailable"));
  assert.equal(capRes.cursor.head, SHA);

  // Case 2: Empty PR page with rel="next" stops immediately after 1 call
  const apiEmpty = new FakeGitHub();
  let emptyPullCalls = 0;
  apiEmpty.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith("/pulls")) {
      emptyPullCalls += 1;
      return apiResp([], { link: '<https://api.github.com/next>; rel="next"' });
    }
    return orig(reqPath, params);
  };
  const emptyRes = await new GitHubApiProvider(apiEmpty).collectSource(makeReq(), null);
  assert.equal(emptyPullCalls, 1);
  assert.equal(emptyRes.warnings.includes("pull_request_context_unavailable"), false);
  assert.equal(emptyRes.cursor.head, SHA);
});

test("commit file pagination caps at MAX_COMMIT_FILE_PAGES and breaks on empty page", async () => {
  assert.equal(MAX_COMMIT_FILE_PAGES, 35);

  // Case 1: Endless non-empty file pages with rel="next" throw github_file_cap
  const apiEndless = new FakeGitHub();
  let detailCalls = 0;
  apiEndless.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith(`/commits/${SHA}`)) {
      detailCalls += 1;
      return apiResp(
        {
          sha: SHA,
          commit: { message: "huge commit", author: { email: "author@example.invalid" } },
          parents: [],
          files: [
            {
              filename: `file_${detailCalls}.py`,
              status: "added",
              patch: "@@ -0,0 +1 @@\n+x = 1",
            },
          ],
        },
        { link: '<https://api.github.com/next>; rel="next"' },
      );
    }
    return orig(reqPath, params);
  };
  const capRes = await new GitHubApiProvider(apiEndless).collectSource(makeReq(), null);
  assert.equal(detailCalls, MAX_COMMIT_FILE_PAGES);
  assert.equal(capRes.coverage.state, "partial");
  assert.ok(capRes.coverage.sources[0].limitations.includes("github_file_cap"));

  // Case 2: Empty file page on page 2 with rel="next" stops immediately cleanly
  const apiEmpty = new FakeGitHub();
  let emptyDetailCalls = 0;
  apiEmpty.customHandler = (reqPath, params, orig) => {
    if (reqPath.endsWith(`/commits/${SHA}`)) {
      emptyDetailCalls += 1;
      const files =
        emptyDetailCalls === 1
          ? [{ filename: "main.py", status: "added", patch: "@@ -0,0 +1 @@\n+x = 1" }]
          : [];
      return apiResp(
        {
          sha: SHA,
          commit: { message: "bounded", author: { email: "author@example.invalid" } },
          parents: [],
          files,
        },
        { link: '<https://api.github.com/next>; rel="next"' },
      );
    }
    return orig(reqPath, params);
  };
  const okRes = await new GitHubApiProvider(apiEmpty).collectSource(makeReq(), null);
  assert.equal(emptyDetailCalls, 2);
  assert.equal(okRes.coverage.state, "complete");
  assert.equal(okRes.cursor.head, SHA);
});

test("assertSafePathSegment rejects percent-encoded segment injection in /compare and blobs", async () => {
  const api = new FakeGitHub();
  const provider = new GitHubApiProvider(api);

  // %2f segment injection via cursor.head in checkUpdates (/compare/)
  await assert.rejects(
    () =>
      provider.checkUpdates(
        makeReq(),
        SourceCursorSchema.parse({ head: "abc%2f..%2fsecret" }),
      ),
    (err: unknown) =>
      err instanceof TracefolioError && err.code === "invalid_repository" && err.exitCode === 2,
  );

  // %2f injection via blob sha in readContext fallback
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/contents/")) {
      return apiResp({ type: "file", encoding: "none", sha: "blob%2f..%2fsecret" });
    }
    return orig(reqPath, params);
  };
  await assert.rejects(
    () =>
      provider.readContext({
        source_request: makeReq(),
        revision: SHA,
        path: "main.py",
      }),
    (err: unknown) =>
      err instanceof TracefolioError &&
      err.code === "github_content_unavailable" &&
      err.exitCode === 3,
  );
});

test("snapshot mode safely handles prototype-key file paths (__proto__, constructor, toString)", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/git/trees/")) {
      return apiResp({
        sha: SHA,
        truncated: false,
        tree: [
          { path: "constructor", mode: "100644", type: "blob", sha: "blob-ctor" },
          { path: "toString", mode: "100644", type: "blob", sha: "blob-tostr" },
          { path: "__proto__", mode: "100644", type: "blob", sha: "blob-proto" },
        ],
      });
    }
    if (reqPath.endsWith("/git/blobs/blob-ctor")) {
      return apiResp({ encoding: "base64", content: b64("ctor = 1\n") });
    }
    if (reqPath.endsWith("/git/blobs/blob-tostr")) {
      return apiResp({ encoding: "base64", content: b64("tostr = 2\n") });
    }
    if (reqPath.endsWith("/git/blobs/blob-proto")) {
      return apiResp({ encoding: "base64", content: b64("proto = 3\n") });
    }
    return orig(reqPath, params);
  };

  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**"],
    }),
  });
  const res = await new GitHubApiProvider(api).collectSource(snapReq, null);
  assert.equal(res.coverage.state, "complete");
  assert.equal(Object.prototype.hasOwnProperty.call(res.cursor.inventory, "__proto__"), true);
  assert.equal(res.cursor.inventory["__proto__"], "blob-proto");
  assert.equal(res.cursor.inventory["constructor"], "blob-ctor");
  assert.equal(res.cursor.inventory["toString"], "blob-tostr");
  assert.deepEqual(
    res.evidence.map((e) => e.source_relative_path).sort(),
    ["__proto__", "constructor", "toString"],
  );
  // Ensure Object.prototype was never polluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("defensive input validation: checkUpdates handles files: null and listRepositories handles perPage: NaN", async () => {
  const api = new FakeGitHub();
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      return apiResp({ status: "ahead", total_commits: 2, files: null });
    }
    return orig(reqPath, params);
  };
  const check = await new GitHubApiProvider(api).checkUpdates(
    makeReq(),
    SourceCursorSchema.parse({ head: OLDER }),
  );
  assert.equal(check.status, "changed");
  assert.equal(check.truncated, true);
  assert.equal(check.path_count, null);

  let capturedUrl = "";
  const nanFetch: FetchFn = async (input) => {
    capturedUrl = String(input);
    return new Response("[]", { status: 200 });
  };
  await listRepositories({ token: "gho_test", fetchFn: nanFetch, perPage: Number.NaN });
  assert.ok(capturedUrl.includes("per_page=50"));

  let transportParams: Record<string, string> = {};
  await listRepositories({
    transport: {
      getJson(_p, params = {}) {
        transportParams = params;
        return apiResp([]);
      },
    },
    perPage: Number.NaN,
  });
  assert.equal(transportParams.per_page, "50");
});

test("structured stderr logs emitted on degraded/fallback and completion boundaries without leaking secrets", async () => {
  const stderrLines: string[] = [];
  const origErrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  try {
    const api = new FakeGitHub();
    const provider = new GitHubApiProvider(api);
    await provider.collectSource(makeReq(), null);

    const snapReq = makeReq({
      source: SourceRouteSchema.parse({
        source_id: "code",
        kind: "github_public",
        collection_mode: "snapshot",
        repository_env: "TRACEFOLIO_DEMO_REPO",
        include_paths: ["**/*.py"],
      }),
    });
    await provider.collectSource(snapReq, null);

    api.privateRepo = true;
    await assert.rejects(() => provider.collectSource(makeReq(), null));
  } finally {
    process.stderr.write = origErrWrite;
  }

  const parsed = stderrLines
    .flatMap((l) => l.split("\n"))
    .filter((l) => l.trim().startsWith("{"))
    .map((l) => JSON.parse(l) as { module_name: string; action: string; error_code: string | null })
    .filter((e) => e.module_name === "github_api");
  const actions = new Set(parsed.map((e) => e.action));
  assert.ok(actions.has("github_collect_completed"));
  assert.ok(actions.has("github_snapshot_completed"));
  assert.ok(actions.has("github_repo_not_public"));
});

test("GitHub checkUpdates detects scope_drift outside include_paths with anti-nagging and includeOutOfScope scan", async () => {
  const api = new FakeGitHub();
  let hasTsDir = false;
  api.customHandler = (reqPath, params, orig) => {
    if (reqPath.includes("/compare/")) {
      return apiResp({
        status: "ahead",
        total_commits: 1,
        files: hasTsDir
          ? [{ filename: "packages/mcp-ts/server.ts", status: "added" }]
          : [{ filename: "main.py", status: "modified" }],
      });
    }
    if (reqPath.includes("/git/trees/")) {
      const tree: Array<Record<string, unknown>> = [
        { path: "main.py", mode: "100644", type: "blob", sha: "blob-main-1", size: 20 },
        { path: ".env", mode: "100644", type: "blob", sha: "blob-env", size: 10 },
      ];
      if (hasTsDir) {
        tree.push({
          path: "packages/mcp-ts/server.ts",
          mode: "100644",
          type: "blob",
          sha: "blob-ts",
          size: 30,
        });
      }
      return apiResp({ sha: SHA, truncated: false, tree });
    }
    return orig(reqPath, params);
  };

  const snapReq = makeReq({
    source: SourceRouteSchema.parse({
      source_id: "code",
      kind: "github_public",
      collection_mode: "snapshot",
      repository_env: "TRACEFOLIO_DEMO_REPO",
      include_paths: ["**/*.py"],
    }),
  });
  const provider = new GitHubApiProvider(api);
  const first = await provider.collectSource(snapReq, null);
  assert.deepEqual(first.cursor.acknowledged_out_of_scope_dirs, []);

  // Migrate: add packages/mcp-ts/server.ts outside **/*.py
  hasTsDir = true;
  const drift = await provider.checkUpdates(
    snapReq,
    SourceCursorSchema.parse({ ...first.cursor, head: OLDER }),
  );
  assert.equal(drift.status, "changed");
  assert.deepEqual(drift.paths, []);
  assert.equal(drift.scope_drift, true);
  assert.deepEqual(drift.out_of_scope_dirs, ["packages"]);

  // scanPaths with includeOutOfScope exposes packages/mcp-ts/server.ts while still blocking .env
  const unscoped = await provider.scanPaths(snapReq, { includeOutOfScope: true });
  assert.deepEqual(unscoped, ["main.py", "packages/mcp-ts/server.ts"]);

  // Anti-nagging: once packages is acknowledged, checkUpdates no longer flags scope_drift
  const ackedCursor = SourceCursorSchema.parse({
    ...first.cursor,
    acknowledged_out_of_scope_dirs: ["packages"],
  });
  const quiet = await provider.checkUpdates(snapReq, ackedCursor);
  assert.equal(quiet.status, "unchanged");
  assert.equal(quiet.scope_drift, undefined);
});
