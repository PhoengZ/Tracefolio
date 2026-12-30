import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { TracefolioError } from "../src/errors.js";
import {
  ACCESS_TOKEN_URL,
  DEFAULT_GITHUB_CLIENT_ID,
  DEVICE_CODE_URL,
  GITHUB_API_BASE,
  PRIVATE_SCOPES,
  PUBLIC_SCOPES,
  authStatus,
  clearTokenCache,
  completeDeviceFlow,
  defaultHttpGet,
  defaultHttpPost,
  deleteToken,
  getGithubToken,
  getStoredScopes,
  keyringService,
  resolveClientId,
  saveToken,
  startDeviceFlow,
  validateGitHubVerificationUri,
  type WorkspaceOwnerReader,
  type WorkspaceOwnerUpdater,
} from "../src/github_oauth.js";
import {
  CachedKeyringBackend,
  LinuxKeyringBackend,
  MacOSKeyringBackend,
  WindowsKeyringBackend,
  createCachedPlatformKeyring,
  createPlatformKeyring,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
  type KeyringBackend,
} from "../src/keyring.js";

interface CapturedCommand {
  command: string;
  args: readonly string[];
  options: CommandRunOptions;
}

class InMemoryKeyring implements KeyringBackend {
  readonly store = new Map<string, string>();
  getCalls = 0;
  getMultipleCalls = 0;
  setCalls = 0;
  deleteCalls = 0;

  private key(service: string, username: string): string {
    return `${service}\0${username}`;
  }

  getPassword(service: string, username: string): string | null {
    this.getCalls += 1;
    return this.store.get(this.key(service, username)) ?? null;
  }

  getMultiple(service: string, usernames: readonly string[]): Record<string, string | null> {
    this.getMultipleCalls += 1;
    const out: Record<string, string | null> = {};
    for (const u of usernames) {
      out[u] = this.store.get(this.key(service, u)) ?? null;
    }
    return out;
  }

  setPassword(service: string, username: string, password: string): void {
    this.setCalls += 1;
    this.store.set(this.key(service, username), password);
  }

  deletePassword(service: string, username: string): boolean {
    this.deleteCalls += 1;
    return this.store.delete(this.key(service, username));
  }
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    });
}

function extractWinPayload(stdinScript: string): Record<string, unknown> {
  const match = /\$payloadB64\s*=\s*'([A-Za-z0-9+/=]+)'/.exec(stdinScript);
  assert.ok(match, "Expected Base64 payload assignment in Windows PowerShell stdin script");
  return JSON.parse(Buffer.from(match[1], "base64").toString("utf8")) as Record<string, unknown>;
}

// ============================================================================
// 1. Platform Keyring Backend Contract Tests
// ============================================================================

test("WindowsKeyringBackend uses PowerShell stdin-only Base64 JSON, Advapi32 UTF-16LE, compound target, shell:false, and single-call batch getMultiple", () => {
  const calls: CapturedCommand[] = [];
  const secretToken = "gho_WIN_SECRET_TOKEN_XYZ_987";
  const scopesJson = '["public_repo", "read:user"]';

  const runner: CommandRunner = (command, args, options) => {
    calls.push({ command, args, options });
    const payload = extractWinPayload(options.input ?? "");
    if (payload.op === "set") {
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    }
    if (payload.op === "get") {
      return {
        status: 0,
        stdout: JSON.stringify({
          found: true,
          valueB64: Buffer.from(secretToken, "utf8").toString("base64"),
        }),
        stderr: "",
      };
    }
    if (payload.op === "get_multiple") {
      return {
        status: 0,
        stdout: JSON.stringify({
          values: {
            access_token: Buffer.from(secretToken, "utf8").toString("base64"),
            token_scopes: Buffer.from(scopesJson, "utf8").toString("base64"),
          },
        }),
        stderr: "",
      };
    }
    if (payload.op === "delete") {
      return { status: 0, stdout: JSON.stringify({ deleted: true }), stderr: "" };
    }
    throw new Error(`Unexpected op: ${String(payload.op)}`);
  };

  const kr = new WindowsKeyringBackend({ runner });

  kr.setPassword("tracefolio-test-svc", "access_token", secretToken);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "powershell.exe");
  assert.deepEqual(calls[0].args, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))",
  ]);
  assert.equal(calls[0].options.shell, false);
  // Zero secrets or identifiers in argv
  assert.equal(calls[0].args.join(" ").includes(secretToken), false);
  assert.equal(calls[0].args.join(" ").includes("tracefolio-test-svc"), false);
  // Script uses Win32 Advapi32.dll + UTF-16LE (Encoding.Unicode) + compound username@service
  const stdin = calls[0].options.input ?? "";
  assert.match(stdin, /Advapi32\.dll/);
  assert.match(stdin, /CredReadW/);
  assert.match(stdin, /CredWriteW/);
  assert.match(stdin, /CredDeleteW/);
  assert.match(stdin, /Encoding\]::Unicode|Encoding\.Unicode/);
  assert.match(stdin, /@/);
  assert.deepEqual(extractWinPayload(stdin), {
    op: "set",
    service: "tracefolio-test-svc",
    username: "access_token",
    password: secretToken,
  });

  // Single getPassword
  assert.equal(kr.getPassword("tracefolio-test-svc", "access_token"), secretToken);
  assert.equal(calls.length, 2);

  // Batch read: 2 keys in a SINGLE PowerShell call
  const batch = kr.getMultiple("tracefolio-test-svc", ["access_token", "token_scopes"]);
  assert.equal(calls.length, 3);
  assert.deepEqual(batch, {
    access_token: secretToken,
    token_scopes: scopesJson,
  });
  assert.deepEqual(extractWinPayload(calls[2].options.input ?? ""), {
    op: "get_multiple",
    service: "tracefolio-test-svc",
    usernames: ["access_token", "token_scopes"],
  });

  // Empty batch makes 0 calls
  assert.deepEqual(kr.getMultiple("tracefolio-test-svc", []), {});
  assert.equal(calls.length, 3);

  // Delete directly
  assert.equal(kr.deletePassword("tracefolio-test-svc", "access_token"), true);
  assert.equal(calls.length, 4);
});

test("WindowsKeyringBackend surfaces keyring_unavailable on subprocess failure without leaking secret", () => {
  const secret = "gho_NEVER_LEAK_WIN_ERR_123";
  const runner: CommandRunner = () => ({
    status: 1,
    stdout: "",
    stderr: `PowerShell failed while handling ${secret}`,
  });
  const kr = new WindowsKeyringBackend({ runner });
  assert.throws(
    () => kr.setPassword("svc", "access_token", secret),
    (err: unknown) => {
      assert.ok(err instanceof TracefolioError);
      assert.equal(err.code, "keyring_unavailable");
      assert.equal(err.message.includes(secret), false);
      return true;
    },
  );
});

test("MacOSKeyringBackend uses /usr/bin/security -i via stdin with single quotes, delete-before-add, -T /usr/bin/security, shell:false, and 4000ms timeout", () => {
  const calls: CapturedCommand[] = [];
  const scopesJson = '["public_repo", "read:user", "user:email"]';
  const secretToken = "gho_MAC_SECRET_999";

  const runner: CommandRunner = (command, args, options) => {
    calls.push({ command, args, options });
    const input = options.input ?? "";
    if (input.includes("find-generic-password")) {
      return { status: 0, stdout: `${secretToken}\n`, stderr: "" };
    }
    if (input.includes("add-generic-password")) {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (input.includes("delete-generic-password")) {
      if (calls.length === 1) {
        // Simulate real macOS exit 44 when deleting a not-yet-existing item before fresh add
        return {
          status: 44,
          stdout: "",
          stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
        };
      }
      return { status: 0, stdout: "", stderr: "password has been deleted.\n" };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };

  const kr = new MacOSKeyringBackend({ runner });

  // setPassword: delete-before-add (2 separate `security -i` calls) + single-quoted args + -T '/usr/bin/security' + 4000ms timeout
  kr.setPassword("tracefolio-test-mac", "token_scopes", scopesJson);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, "/usr/bin/security");
  assert.deepEqual(calls[0].args, ["-i"]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.timeoutMs, 4000);
  assert.equal(calls[1].command, "/usr/bin/security");
  assert.deepEqual(calls[1].args, ["-i"]);
  assert.equal(calls[1].options.shell, false);
  assert.equal(calls[1].options.timeoutMs, 4000);
  // Zero secrets in argv
  assert.equal(calls[1].args.join(" ").includes(scopesJson), false);

  assert.equal(
    (calls[0].options.input ?? "").trim(),
    "delete-generic-password -s 'tracefolio-test-mac' -a 'token_scopes'",
  );
  const addLine = (calls[1].options.input ?? "").trim();
  assert.equal(
    addLine,
    `add-generic-password -s 'tracefolio-test-mac' -a 'token_scopes' -w '${scopesJson}' -T '/usr/bin/security'`,
  );
  // Must NOT use -U (triggers ACL prompts on macOS)
  assert.equal(addLine.includes(" -U"), false);

  // getPassword
  assert.equal(kr.getPassword("tracefolio-test-mac", "access_token"), secretToken);
  assert.equal(calls[2].options.timeoutMs, 4000);
  assert.equal(
    (calls[2].options.input ?? "").trim(),
    "find-generic-password -s 'tracefolio-test-mac' -a 'access_token' -w",
  );

  // deletePassword (no pre-read!)
  assert.equal(kr.deletePassword("tracefolio-test-mac", "access_token"), true);
  assert.equal(calls.length, 4);
  assert.equal(
    (calls[3].options.input ?? "").trim(),
    "delete-generic-password -s 'tracefolio-test-mac' -a 'access_token'",
  );

  // Single quotes inside password are safely escaped
  kr.setPassword("tracefolio-test-mac", "access_token", "tok'with'quotes");
  assert.equal(calls.length, 6);
  assert.equal(
    (calls[5].options.input ?? "").trim(),
    "add-generic-password -s 'tracefolio-test-mac' -a 'access_token' -w 'tok'\\''with'\\''quotes' -T '/usr/bin/security'",
  );
});

test("MacOSKeyringBackend handles not-found, ACL fail-fast timeout, and rejects newline injection", () => {
  const notFoundKr = new MacOSKeyringBackend({
    runner: () => ({
      status: 0,
      stdout: "",
      stderr:
        "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n" +
        "delete-generic-password: -25300\n",
    }),
  });
  assert.equal(notFoundKr.getPassword("svc", "missing"), null);
  assert.equal(notFoundKr.deletePassword("svc", "missing"), false);

  const timeoutKr = new MacOSKeyringBackend({
    runner: () => ({
      status: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      errorCode: "ETIMEDOUT",
    }),
  });
  assert.throws(
    () => timeoutKr.getPassword("svc", "access_token"),
    (err: unknown) => err instanceof TracefolioError && err.code === "keyring_unavailable",
  );

  const injectionKr = new MacOSKeyringBackend({
    runner: () => {
      throw new Error("Runner must not be called for newline-injected input");
    },
  });
  assert.throws(
    () => injectionKr.setPassword("svc", "user", "tok\ndelete-generic-password -s 'other'"),
    (err: unknown) => err instanceof TracefolioError && err.code === "keyring_unavailable",
  );

  // Security regression: macOS deletePassword with exit 0 + ACL error stderr must throw, never return true
  const blockedDeleteKr = new MacOSKeyringBackend({
    runner: () => ({
      status: 0,
      stdout: "",
      stderr: "security: SecKeychainItemDelete: User interaction is not allowed.\n",
    }),
  });
  assert.throws(
    () => blockedDeleteKr.deletePassword("svc", "access_token"),
    (err: unknown) => err instanceof TracefolioError && err.code === "keyring_unavailable",
  );
});

test("LinuxKeyringBackend uses secret-tool lookup/store/clear with stdin-only secret and shell:false", () => {
  const calls: CapturedCommand[] = [];
  const secretToken = "gho_LINUX_SECRET_555";

  const runner: CommandRunner = (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "lookup") {
      if (args[4] === "missing") {
        return { status: 1, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: `${secretToken}\n`, stderr: "" };
    }
    if (args[0] === "clear") {
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };

  const kr = new LinuxKeyringBackend({ runner });

  kr.setPassword("tracefolio-test-linux", "access_token", secretToken);
  assert.equal(calls[0].command, "secret-tool");
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.input, secretToken);
  assert.equal(calls[0].args.includes(secretToken), false);
  assert.deepEqual(calls[0].args, [
    "store",
    "--label=tracefolio-test-linux:access_token",
    "service",
    "tracefolio-test-linux",
    "username",
    "access_token",
  ]);

  assert.equal(kr.getPassword("tracefolio-test-linux", "access_token"), secretToken);
  assert.deepEqual(calls[1].args, [
    "lookup",
    "service",
    "tracefolio-test-linux",
    "username",
    "access_token",
  ]);
  assert.equal(calls[1].options.shell, false);

  assert.equal(kr.getPassword("tracefolio-test-linux", "missing"), null);

  assert.equal(kr.deletePassword("tracefolio-test-linux", "access_token"), true);
  assert.deepEqual(calls[3].args, [
    "clear",
    "service",
    "tracefolio-test-linux",
    "username",
    "access_token",
  ]);
  assert.equal(calls[3].options.shell, false);
});

test("CachedKeyringBackend caches reads/batch reads and invalidates on setPassword, deletePassword, and clearCache", () => {
  const inner = new InMemoryKeyring();
  inner.store.set("svc\0access_token", "tok-1");
  inner.store.set("svc\0token_scopes", '["public_repo"]');

  const cached = new CachedKeyringBackend(inner);

  // Batch read hits inner.getMultiple ONCE and populates cache for both keys
  const batch = cached.getMultiple("svc", ["access_token", "token_scopes"]);
  assert.deepEqual(batch, {
    access_token: "tok-1",
    token_scopes: '["public_repo"]',
  });
  assert.equal(inner.getMultipleCalls, 1);
  assert.equal(inner.getCalls, 0);

  // Subsequent getPassword calls hit in-memory cache (0 inner calls!)
  assert.equal(cached.getPassword("svc", "access_token"), "tok-1");
  assert.equal(cached.getPassword("svc", "token_scopes"), '["public_repo"]');
  assert.equal(inner.getMultipleCalls, 1);
  assert.equal(inner.getCalls, 0);

  // setPassword invalidates cached entry so next read reflects updated value
  cached.setPassword("svc", "access_token", "tok-2");
  assert.equal(cached.getPassword("svc", "access_token"), "tok-2");
  assert.equal(inner.getCalls, 1);
  // Repeated read is cached again
  assert.equal(cached.getPassword("svc", "access_token"), "tok-2");
  assert.equal(inner.getCalls, 1);

  // deletePassword invalidates cached entry
  assert.equal(cached.deletePassword("svc", "access_token"), true);
  assert.equal(cached.getPassword("svc", "access_token"), null);
  assert.equal(inner.getCalls, 2);

  // clearCache invalidates all remaining entries (including token_scopes)
  inner.store.set("svc\0token_scopes", '["repo"]');
  assert.equal(cached.getPassword("svc", "token_scopes"), '["public_repo"]'); // still cached
  cached.clearCache();
  assert.equal(cached.getPassword("svc", "token_scopes"), '["repo"]');
  assert.equal(inner.getCalls, 3);

  // Delimiter-free isolation: keys containing NUL bytes never collide in nested Map cache
  const nestedInner = new Map<string, Map<string, string>>();
  const rawKr: KeyringBackend = {
    getPassword(s, u) {
      return nestedInner.get(s)?.get(u) ?? null;
    },
    setPassword(s, u, p) {
      let bucket = nestedInner.get(s);
      if (!bucket) {
        bucket = new Map();
        nestedInner.set(s, bucket);
      }
      bucket.set(u, p);
    },
    deletePassword(s, u) {
      return nestedInner.get(s)?.delete(u) ?? false;
    },
  };
  const isoCached = new CachedKeyringBackend(rawKr);
  isoCached.setPassword("a\0b", "c", "val-1");
  isoCached.setPassword("a", "b\0c", "val-2");
  assert.equal(isoCached.getPassword("a\0b", "c"), "val-1");
  assert.equal(isoCached.getPassword("a", "b\0c"), "val-2");
});

test("createPlatformKeyring and createCachedPlatformKeyring dispatch by platform and reject unsupported OS", () => {
  const noopRunner: CommandRunner = () => ({ status: 0, stdout: "", stderr: "" });
  assert.ok(createPlatformKeyring({ platform: "win32", runner: noopRunner }) instanceof WindowsKeyringBackend);
  assert.ok(createPlatformKeyring({ platform: "darwin", runner: noopRunner }) instanceof MacOSKeyringBackend);
  assert.ok(createPlatformKeyring({ platform: "linux", runner: noopRunner }) instanceof LinuxKeyringBackend);
  assert.ok(createCachedPlatformKeyring({ platform: "win32", runner: noopRunner }) instanceof CachedKeyringBackend);
  assert.throws(
    () => createPlatformKeyring({ platform: "freebsd" as NodeJS.Platform, runner: noopRunner }),
    (err: unknown) => err instanceof TracefolioError && err.code === "keyring_unavailable",
  );
});

// ============================================================================
// 2. GitHub OAuth Device Flow & Token Management Tests
// ============================================================================

test("constants, keyringService namespace hashing, and resolveClientId parity with Python", async () => {
  assert.equal(DEFAULT_GITHUB_CLIENT_ID, "Ov23ctyN3T5eCdLuyvfR");
  assert.deepEqual([...PUBLIC_SCOPES], ["read:user", "user:email", "public_repo"]);
  assert.deepEqual([...PRIVATE_SCOPES], ["read:user", "user:email", "repo"]);
  assert.equal(DEVICE_CODE_URL, "https://github.com/login/device/code");
  assert.equal(ACCESS_TOKEN_URL, "https://github.com/login/oauth/access_token");
  assert.equal(GITHUB_API_BASE, "https://api.github.com");

  await withEnv({ TRACEFOLIO_HOME: undefined, TRACEFOLIO_GITHUB_CLIENT_ID: undefined }, () => {
    assert.equal(keyringService(), "tracefolio-github-oauth");
    const ns = "/tmp/isolated-tf-home";
    const expectedDigest = createHash("sha256").update(ns, "utf8").digest("hex").slice(0, 12);
    assert.equal(keyringService(ns), `tracefolio-github-oauth-${expectedDigest}`);

    assert.equal(resolveClientId(), DEFAULT_GITHUB_CLIENT_ID);
    assert.equal(resolveClientId("Ov23CustomId"), "Ov23CustomId");
    assert.throws(
      () => resolveClientId("PLACEHOLDER_UNCONFIGURED"),
      (err: unknown) => err instanceof TracefolioError && err.code === "github_oauth_not_configured",
    );
  });

  await withEnv({ TRACEFOLIO_GITHUB_CLIENT_ID: "Ov23EnvClientId" }, () => {
    assert.equal(resolveClientId(), "Ov23EnvClientId");
  });
});

test("saveToken uses pythonDefaultJsonDumps scopes, deleteToken deletes without pre-read, and getGithubToken prefers env then batch-reads keyring", async () => {
  const inner = new InMemoryKeyring();
  const cached = new CachedKeyringBackend(inner);
  const ns = "test-ns-batch-1";

  await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, () => {
    saveToken("gho_TOKEN_BATCH_1", ["user:email", "public_repo", "read:user", "public_repo"], {
      keyring: cached,
      homeNamespace: ns,
    });

    const svc = keyringService(ns);
    // Exact Python json.dumps(sorted(set(scopes))) with ", " separator!
    assert.equal(
      inner.store.get(`${svc}\0token_scopes`),
      '["public_repo", "read:user", "user:email"]',
    );

    // getGithubToken uses batch read (getMultiple) when available, warming cache for getStoredScopes
    const [tok, src] = getGithubToken({ keyring: cached, homeNamespace: ns });
    assert.equal(tok, "gho_TOKEN_BATCH_1");
    assert.equal(src, "keyring");
    assert.equal(inner.getMultipleCalls, 1);
    assert.equal(inner.getCalls, 0);

    // getStoredScopes hits cache warmed by batch read (0 additional inner calls!)
    const scopes = getStoredScopes({ keyring: cached, homeNamespace: ns });
    assert.deepEqual(scopes, ["public_repo", "read:user", "user:email"]);
    assert.equal(inner.getMultipleCalls, 1);
    assert.equal(inner.getCalls, 0);

    // clearTokenCache clears cached wrapper
    clearTokenCache(cached);
    assert.deepEqual(getStoredScopes({ keyring: cached, homeNamespace: ns }), [
      "public_repo",
      "read:user",
      "user:email",
    ]);
    assert.equal(inner.getCalls, 1);

    // deleteToken calls deletePassword directly WITHOUT pre-read!
    const getCallsBeforeDelete = inner.getCalls;
    const getMultiBeforeDelete = inner.getMultipleCalls;
    const removed = deleteToken({ keyring: cached, homeNamespace: ns });
    assert.equal(removed, true);
    assert.equal(inner.deleteCalls, 2);
    assert.equal(inner.getCalls, getCallsBeforeDelete);
    assert.equal(inner.getMultipleCalls, getMultiBeforeDelete);
    assert.deepEqual(getGithubToken({ keyring: cached, homeNamespace: ns }), [null, "none"]);
  });

  // Env precedence: GITHUB_TOKEN > GH_TOKEN > keyring
  saveToken("gho_FROM_KEYRING", ["public_repo"], { keyring: cached, homeNamespace: ns });
  await withEnv({ GITHUB_TOKEN: "ghp_PRIMARY_ENV", GH_TOKEN: "ghp_SECONDARY_ENV" }, () => {
    assert.deepEqual(getGithubToken({ keyring: cached, homeNamespace: ns }), [
      "ghp_PRIMARY_ENV",
      "env",
    ]);
  });
  await withEnv({ GITHUB_TOKEN: "", GH_TOKEN: "ghp_SECONDARY_ENV" }, () => {
    assert.deepEqual(getGithubToken({ keyring: cached, homeNamespace: ns }), [
      "ghp_SECONDARY_ENV",
      "env",
    ]);
  });
});

test("startDeviceFlow + completeDeviceFlow full public-first flow with authorization_pending, slow_down, identity sync, and zero token leak", async () => {
  const secretToken = "gho_SUPER_SECRET_LEAK_GUARD_999";
  const kr = new InMemoryKeyring();
  const ns = "test-ns-full-flow";
  const sleptIntervals: number[] = [];
  const ownerUpdates: Array<Record<string, unknown>> = [];
  const workspaceUpdater: WorkspaceOwnerUpdater = {
    updateOwnerIdentity(opts) {
      ownerUpdates.push(opts);
      return opts;
    },
  };
  const workspaceReader: WorkspaceOwnerReader = {
    load() {
      const last = ownerUpdates[ownerUpdates.length - 1];
      return {
        owner: {
          github_user_id: (last?.github_user_id as number | null) ?? null,
          github_login: (last?.github_login as string | null) ?? null,
          author_emails: (last?.author_emails as string[] | null) ?? [],
        },
      };
    },
  };

  // Capture stderr writes during entire flow to verify zero-leak
  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    await withEnv(
      { GITHUB_TOKEN: undefined, GH_TOKEN: undefined, TRACEFOLIO_GITHUB_CLIENT_ID: "Ov23liTestClientId123" },
      async () => {
        let pollCount = 0;
        const fakePost = async (url: string, payload: Record<string, unknown>) => {
          if (url === DEVICE_CODE_URL) {
            assert.equal(payload.client_id, "Ov23liTestClientId123");
            assert.equal("client_secret" in payload, false);
            assert.equal(payload.scope, "read:user user:email public_repo");
            return {
              device_code: "dev-code-secret-123",
              user_code: "WDJB-MJHT",
              verification_uri: "https://github.com/login/device",
              expires_in: 900,
              interval: 1,
            };
          }
          assert.equal(url, ACCESS_TOKEN_URL);
          assert.equal(payload.device_code, "dev-code-secret-123");
          assert.equal(payload.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
          pollCount += 1;
          if (pollCount === 1) return { error: "authorization_pending" };
          if (pollCount === 2) return { error: "slow_down" };
          return {
            access_token: secretToken,
            token_type: "bearer",
            scope: "public_repo,read:user,user:email",
          };
        };

        const fakeGet = async (url: string, token: string): Promise<[unknown, Record<string, string>]> => {
          assert.equal(token, secretToken);
          if (url === `${GITHUB_API_BASE}/user`) {
            return [
              { id: 777123, login: "synthetic-dev", email: "Dev@Example.Invalid" },
              { "x-oauth-scopes": "public_repo, read:user, user:email" },
            ];
          }
          if (url === `${GITHUB_API_BASE}/user/emails`) {
            return [
              [
                { email: "dev@example.invalid", verified: true },
                { email: "unverified@example.invalid", verified: false },
                { email: "alt@example.invalid", verified: true },
              ],
              {},
            ];
          }
          throw new Error(`Unexpected GET URL: ${url}`);
        };

        let openedUrl: string | null = null;
        const started = await startDeviceFlow({
          includePrivate: false,
          openBrowser: true,
          httpPost: fakePost,
          openBrowserFn: (u) => {
            openedUrl = u;
            return true;
          },
        });
        assert.equal(started.status, "authorization_required");
        assert.equal(started.user_code, "WDJB-MJHT");
        assert.equal(started.include_private, false);
        assert.equal(started.browser_opened, true);
        assert.equal(openedUrl, "https://github.com/login/device");
        assert.equal(JSON.stringify(started).includes("dev-code-secret-123"), false);

        const completed = await completeDeviceFlow(started.flow_id, {
          waitSeconds: 30,
          httpPost: fakePost,
          httpGet: fakeGet,
          sleepFn: async (sec) => {
            sleptIntervals.push(sec);
          },
          keyring: kr,
          workspaceUpdater,
          homeNamespace: ns,
        });

        assert.deepEqual(sleptIntervals, [1, 6]); // initial 1s, then slow_down adds +5s -> 6s
        assert.deepEqual(completed, {
          status: "authenticated",
          token_storage: "keyring",
          github_user_id: 777123,
          github_login: "synthetic-dev",
          scopes: ["public_repo", "read:user", "user:email"],
          private_repos_enabled: false,
          author_email_count: 3, // noreply + dev@example.invalid + alt@example.invalid
        });
        assert.equal(JSON.stringify(completed).includes(secretToken), false);

        assert.equal(ownerUpdates.length, 1);
        assert.deepEqual(ownerUpdates[0], {
          github_user_id: 777123,
          github_login: "synthetic-dev",
          author_emails: [
            "777123+synthetic-dev@users.noreply.github.com",
            "alt@example.invalid",
            "dev@example.invalid",
          ],
          merge_emails: true,
        });

        // authStatus via keyring
        const st = await authStatus({
          keyring: kr,
          workspace: workspaceReader,
          homeNamespace: ns,
        });
        assert.deepEqual(st, {
          authenticated: true,
          token_source: "keyring",
          scopes: ["public_repo", "read:user", "user:email"],
          scopes_verified: true,
          private_repos_enabled: false,
          github_user_id: 777123,
          github_login: "synthetic-dev",
          author_email_count: 3,
        });
        assert.equal(JSON.stringify(st).includes(secretToken), false);

        // logout
        const out = await authStatus({ logout: true, keyring: kr, homeNamespace: ns });
        assert.deepEqual(out, {
          authenticated: false,
          logged_out: true,
          keyring_token_removed: true,
        });
        assert.equal(JSON.stringify(out).includes(secretToken), false);
      },
    );
  } finally {
    process.stderr.write = origStderrWrite;
  }

  // Zero-leak assertion on stderr logs + safe INFO audit events emitted
  const stderrAll = stderrChunks.join("");
  assert.equal(stderrAll.includes(secretToken), false);
  assert.equal(stderrAll.includes("dev-code-secret-123"), false);
  assert.equal(stderrAll.includes("WDJB-MJHT"), false);
  assert.match(stderrAll, /"action":"device_flow_started"/);
  assert.match(stderrAll, /"action":"device_flow_authenticated"/);
  assert.match(stderrAll, /"action":"auth_logout"/);
});

test("startDeviceFlow includePrivate requests repo scope, and completeDeviceFlow handles pending timeout, expired_token, access_denied, invalid_flow, and broken keyring", async () => {
  const secretToken = "gho_BROKEN_KR_SECRET_007";
  await withEnv(
    { GITHUB_TOKEN: undefined, GH_TOKEN: undefined, TRACEFOLIO_GITHUB_CLIENT_ID: "Ov23liTestClientId123" },
    async () => {
      let seenScope = "";
      const startPost = async (_url: string, payload: Record<string, unknown>) => {
        seenScope = String(payload.scope);
        return {
          device_code: "dev-edge",
          user_code: "EDGE-1111",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        };
      };

      const s1 = await startDeviceFlow({ includePrivate: true, openBrowser: false, httpPost: startPost });
      assert.equal(s1.include_private, true);
      assert.ok(seenScope.split(" ").includes("repo"));

      // Pending timeout returns status: "pending" without deleting flow
      const pending = await completeDeviceFlow(s1.flow_id, {
        waitSeconds: 0,
        httpPost: async () => ({ error: "authorization_pending" }),
        sleepFn: async () => undefined,
        keyring: new InMemoryKeyring(),
      });
      assert.equal(pending.status, "pending");

      // slow_down timeout also returns status: "pending"
      const slowPending = await completeDeviceFlow(s1.flow_id, {
        waitSeconds: 0,
        httpPost: async () => ({ error: "slow_down" }),
        sleepFn: async () => undefined,
        keyring: new InMemoryKeyring(),
      });
      assert.equal(slowPending.status, "pending");

      // expired_token throws github_oauth_expired and clears flow
      await assert.rejects(
        () =>
          completeDeviceFlow(s1.flow_id, {
            httpPost: async () => ({ error: "expired_token" }),
            sleepFn: async () => undefined,
            keyring: new InMemoryKeyring(),
          }),
        (err: unknown) => err instanceof TracefolioError && err.code === "github_oauth_expired",
      );

      // Reusing cleared flow throws invalid_flow
      await assert.rejects(
        () => completeDeviceFlow(s1.flow_id, { keyring: new InMemoryKeyring() }),
        (err: unknown) => err instanceof TracefolioError && err.code === "invalid_flow",
      );

      // access_denied throws github_oauth_denied
      const s2 = await startDeviceFlow({ openBrowser: false, httpPost: startPost });
      await assert.rejects(
        () =>
          completeDeviceFlow(s2.flow_id, {
            httpPost: async () => ({ error: "access_denied" }),
            sleepFn: async () => undefined,
            keyring: new InMemoryKeyring(),
          }),
        (err: unknown) => err instanceof TracefolioError && err.code === "github_oauth_denied",
      );

      // Broken keyring throws keyring_unavailable and never leaks token
      const brokenKr: KeyringBackend = {
        getPassword: () => {
          throw new Error(`boom ${secretToken}`);
        },
        setPassword: () => {
          throw new Error(`cannot store ${secretToken}`);
        },
        deletePassword: () => {
          throw new Error("cannot delete");
        },
      };
      const s3 = await startDeviceFlow({ openBrowser: false, httpPost: startPost });
      await assert.rejects(
        () =>
          completeDeviceFlow(s3.flow_id, {
            httpPost: async () => ({ access_token: secretToken, scope: "public_repo" }),
            httpGet: async (u) => (u.endsWith("/user") ? [{ id: 12, login: "u" }, {}] : [[], {}]),
            sleepFn: async () => undefined,
            keyring: brokenKr,
          }),
        (err: unknown) => {
          assert.ok(err instanceof TracefolioError);
          assert.equal(err.code, "keyring_unavailable");
          assert.equal(err.message.includes(secretToken), false);
          return true;
        },
      );
    },
  );
});

test("authStatus handles env override, verifyRemote identity sync, and graceful keyring_unavailable degradation", async () => {
  const brokenKr: KeyringBackend = {
    getPassword: () => {
      throw new TracefolioError("keyring_unavailable", "Keychain timed out");
    },
    setPassword: () => {
      throw new TracefolioError("keyring_unavailable", "Keychain timed out");
    },
    deletePassword: () => {
      throw new TracefolioError("keyring_unavailable", "Keychain timed out");
    },
  };

  // Keyring unavailable degrades gracefully to unauthenticated
  await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
    const st = await authStatus({ keyring: brokenKr });
    assert.deepEqual(st, {
      authenticated: false,
      token_source: "none",
      scopes: [],
      private_repos_enabled: false,
      github_user_id: null,
      github_login: null,
    });
  });

  // Env token without verifyRemote -> scopes_verified: false; with verifyRemote -> true + updates owner identity
  const synced: Array<Record<string, unknown>> = [];
  await withEnv({ GITHUB_TOKEN: "ghp_ENV_VERIFY_TEST_999" }, async () => {
    const stLocal = await authStatus({ keyring: brokenKr });
    assert.equal(stLocal.authenticated, true);
    assert.equal(stLocal.token_source, "env");
    assert.equal(stLocal.scopes_verified, false);
    assert.equal(JSON.stringify(stLocal).includes("ghp_ENV_VERIFY_TEST_999"), false);

    const stRemote = await authStatus({
      keyring: brokenKr,
      verifyRemote: true,
      httpGet: async (url, token) => {
        assert.equal(token, "ghp_ENV_VERIFY_TEST_999");
        if (url.endsWith("/user")) {
          return [{ id: 901, login: "env-dev", email: null }, { "x-oauth-scopes": "repo, read:user" }];
        }
        return [[{ email: "env@example.invalid", verified: true }], {}];
      },
      workspaceUpdater: {
        updateOwnerIdentity(opts) {
          synced.push(opts);
        },
      },
    });
    assert.deepEqual(stRemote, {
      authenticated: true,
      token_source: "env",
      scopes: ["read:user", "repo"],
      scopes_verified: true,
      private_repos_enabled: true,
      github_user_id: 901,
      github_login: "env-dev",
      author_email_count: 2,
    });
    assert.equal(synced.length, 1);
    assert.equal(JSON.stringify(stRemote).includes("ghp_ENV_VERIFY_TEST_999"), false);
  });
});

test("defaultHttpPost and defaultHttpGet enforce 1 MiB response byte budget and map HTTP errors cleanly", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Oversized response (> 1 MiB) triggers github_response_budget
    const oversized = new Uint8Array(1_048_577).fill(0x61);
    globalThis.fetch = (async () => new Response(oversized, { status: 200 })) as typeof fetch;

    await assert.rejects(
      () => defaultHttpPost(DEVICE_CODE_URL, { client_id: "x" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "github_response_budget",
    );
    await assert.rejects(
      () => defaultHttpGet(`${GITHUB_API_BASE}/user`, "gho_NEVER_LEAK_HTTP_1"),
      (err: unknown) => {
        assert.ok(err instanceof TracefolioError);
        assert.equal(err.code, "github_response_budget");
        assert.equal(err.message.includes("gho_NEVER_LEAK_HTTP_1"), false);
        return true;
      },
    );

    // 2. 401/403 on GET maps to github_auth_failed
    globalThis.fetch = (async () => new Response('{"message":"Bad credentials"}', { status: 401 })) as typeof fetch;
    await assert.rejects(
      () => defaultHttpGet(`${GITHUB_API_BASE}/user`, "gho_NEVER_LEAK_HTTP_2"),
      (err: unknown) => {
        assert.ok(err instanceof TracefolioError);
        assert.equal(err.code, "github_auth_failed");
        assert.equal(err.message.includes("gho_NEVER_LEAK_HTTP_2"), false);
        return true;
      },
    );

    // 3. HTTP 400 with OAuth JSON error on POST returns parsed dict instead of throwing
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 })) as typeof fetch;
    const oauthErr = await defaultHttpPost(ACCESS_TOKEN_URL, { client_id: "x" });
    assert.deepEqual(oauthErr, { error: "authorization_pending" });

    // 4. Mid-stream body abort/error maps to github_unavailable (not raw AbortError/TypeError)
    const makeAbortingResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
            controller.error(new DOMException("The operation was aborted", "AbortError"));
          },
        }),
        { status: 200 },
      );

    globalThis.fetch = (async () => makeAbortingResponse()) as typeof fetch;
    await assert.rejects(
      () => defaultHttpPost(DEVICE_CODE_URL, { client_id: "x" }),
      (err: unknown) => err instanceof TracefolioError && err.code === "github_unavailable",
    );

    globalThis.fetch = (async () => makeAbortingResponse()) as typeof fetch;
    await assert.rejects(
      () => defaultHttpGet(`${GITHUB_API_BASE}/user`, "gho_NEVER_LEAK_STREAM_ERR"),
      (err: unknown) => {
        assert.ok(err instanceof TracefolioError);
        assert.equal(err.code, "github_unavailable");
        assert.equal(err.message.includes("gho_NEVER_LEAK_STREAM_ERR"), false);
        return true;
      },
    );

    // 5. Non-OK response body is cancelled before throwing in defaultHttpGet
    let bodyCancelled = false;
    globalThis.fetch = (async () => {
      const resp = new Response('{"message":"Server Error"}', { status: 500 });
      const origBody = resp.body!;
      const origCancel = origBody.cancel.bind(origBody);
      origBody.cancel = (...args: Parameters<typeof origCancel>) => {
        bodyCancelled = true;
        return origCancel(...args);
      };
      return resp;
    }) as typeof fetch;
    await assert.rejects(
      () => defaultHttpGet(`${GITHUB_API_BASE}/user`, "gho_NEVER_LEAK_CANCEL"),
      (err: unknown) => err instanceof TracefolioError && err.code === "github_unavailable",
    );
    assert.equal(bodyCancelled, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("validateGitHubVerificationUri strictly enforces https://github.com/ and rejects injection payloads", () => {
  assert.equal(
    validateGitHubVerificationUri("https://github.com/login/device"),
    "https://github.com/login/device",
  );
  assert.equal(
    validateGitHubVerificationUri("https://github.com/login/device?user_code=ABCD-1234"),
    "https://github.com/login/device?user_code=ABCD-1234",
  );

  const rejected = [
    "",
    "http://github.com/login/device",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://evil.example/login/device",
    "https://github.com.evil.com/login/device",
    "https://user@github.com/login/device",
    "https://user:pass@github.com/login/device",
    "https://github.com:8443/login/device",
    "https://github.com/login/device --flag",
    'https://github.com/login/"device"',
    "https://github.com/login/'device'",
    "https://github.com/login\\device",
    "https://github.com/login/`id`",
    "https://github.com/login\n/device",
    "https://github.com/login\x00/device",
  ];
  for (const bad of rejected) {
    assert.equal(validateGitHubVerificationUri(bad), null, `Expected rejection for: ${JSON.stringify(bad)}`);
  }
});

test("startDeviceFlow defaults falsy interval=0/expires_in=0 like Python and rejects unsafe browser URLs", async () => {
  await withEnv({ TRACEFOLIO_GITHUB_CLIENT_ID: "Ov23liTestClientId123" }, async () => {
    const started = await startDeviceFlow({
      openBrowser: true,
      httpPost: async () => ({
        device_code: "dev-falsy-0",
        user_code: "ZERO-0000",
        verification_uri: "https://evil.example/phish",
        interval: 0,
        expires_in: 0,
      }),
    });
    assert.equal(started.interval, 5);
    assert.equal(started.expires_in, 900);
    // defaultOpenBrowser refuses non-github.com verification_uri without spawning
    assert.equal(started.browser_opened, false);
  });
});
