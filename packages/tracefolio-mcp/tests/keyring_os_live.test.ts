/**
 * Pure-Node live OS Keyring verification suite (Ubuntu secret-tool/gnome-keyring,
 * macOS Keychain via /usr/bin/security -i, Windows Credential Manager via Advapi32).
 *
 * Opt-in via `TRACEFOLIO_RUN_REAL_KEYRING_TESTS=1` (enabled in 3-OS CI).
 * Safety & isolation invariants:
 * - NEVER touches real ~/.tracefolio/ or the default `tracefolio-github-oauth` entry.
 * - Uses a random `tracefolio-test-<uuid>` namespace, synthetic fake tokens,
 *   and guaranteed `try...finally` cleanup.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  authStatus,
  clearTokenCache,
  deleteToken,
  getGithubToken,
  getStoredScopes,
  keyringService,
  saveToken,
} from "../src/github_oauth.js";
import { createCachedPlatformKeyring } from "../src/keyring.js";

const LIVE_ENABLED = process.env.TRACEFOLIO_RUN_REAL_KEYRING_TESTS === "1";

test(
  "real OS Keyring round-trip: save, read, overwrite, session cache, zero-leak, and logout delete",
  { skip: !LIVE_ENABLED },
  async () => {
    const ns = `tracefolio-test-${crypto.randomUUID()}`;
    const initialToken = `gho_SYNTHETIC_LIVE_1_${crypto.randomBytes(6).toString("hex")}`;
    const updatedToken = `gho_SYNTHETIC_LIVE_2_${crypto.randomBytes(6).toString("hex")}`;
    const initialScopes = ["public_repo", "read:user", "user:email"];
    const updatedScopes = ["read:user", "repo", "user:email"];

    const savedEnv = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GH_TOKEN: process.env.GH_TOKEN,
      TRACEFOLIO_HOME: process.env.TRACEFOLIO_HOME,
    };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.TRACEFOLIO_HOME;

    assert.match(keyringService(ns), /^tracefolio-github-oauth-[0-9a-f]{12}$/);

    try {
      // 1. Fresh write & read (uncached)
      saveToken(initialToken, initialScopes, { homeNamespace: ns });
      const [tok1, src1] = getGithubToken({ homeNamespace: ns });
      const sc1 = getStoredScopes({ homeNamespace: ns });
      assert.equal(tok1, initialToken);
      assert.equal(src1, "keyring");
      assert.deepEqual(sc1, [...initialScopes].sort());

      const st1 = await authStatus({ homeNamespace: ns });
      assert.equal(st1.authenticated, true);
      if (st1.authenticated) {
        assert.equal(st1.token_source, "keyring");
        assert.deepEqual(st1.scopes, [...initialScopes].sort());
        assert.equal(st1.private_repos_enabled, false);
      }
      assert.ok(!JSON.stringify(st1).includes(initialToken));

      // 2. Overwrite existing entry (verifies delete-before-add on macOS & update on Windows/Linux)
      const cachedKr = createCachedPlatformKeyring();
      saveToken(updatedToken, updatedScopes, {
        keyring: cachedKr,
        homeNamespace: ns,
      });
      const [tok2, src2] = getGithubToken({
        keyring: cachedKr,
        homeNamespace: ns,
      });
      assert.equal(tok2, updatedToken);
      assert.equal(src2, "keyring");

      // Session cache hit + cache clear re-read from OS Keyring
      const st2 = await authStatus({
        keyring: cachedKr,
        homeNamespace: ns,
      });
      assert.equal(st2.authenticated, true);
      if (st2.authenticated) {
        assert.equal(st2.private_repos_enabled, true);
        assert.deepEqual(st2.scopes, [...updatedScopes].sort());
      }
      assert.ok(!JSON.stringify(st2).includes(updatedToken));

      clearTokenCache(cachedKr);
      const [tok3, src3] = getGithubToken({
        keyring: cachedKr,
        homeNamespace: ns,
      });
      assert.equal(tok3, updatedToken);
      assert.equal(src3, "keyring");

      // 3. Logout deletes without pre-read and leaves keyring empty
      const logout = await authStatus({
        logout: true,
        keyring: cachedKr,
        homeNamespace: ns,
      });
      assert.equal(logout.authenticated, false);
      assert.ok("logged_out" in logout && logout.logged_out === true);
      assert.ok("keyring_token_removed" in logout && logout.keyring_token_removed === true);

      const [tokAfter, srcAfter] = getGithubToken({
        keyring: cachedKr,
        homeNamespace: ns,
      });
      assert.equal(tokAfter, null);
      assert.equal(srcAfter, "none");
      assert.deepEqual(getStoredScopes({ keyring: cachedKr, homeNamespace: ns }), []);

      // 4. Deleting a nonexistent entry is idempotent and returns false
      assert.equal(deleteToken({ homeNamespace: ns }), false);
    } finally {
      try {
        deleteToken({ homeNamespace: ns });
      } catch {
        // Best-effort cleanup
      }
      if (savedEnv.GITHUB_TOKEN !== undefined) process.env.GITHUB_TOKEN = savedEnv.GITHUB_TOKEN;
      else delete process.env.GITHUB_TOKEN;
      if (savedEnv.GH_TOKEN !== undefined) process.env.GH_TOKEN = savedEnv.GH_TOKEN;
      else delete process.env.GH_TOKEN;
      if (savedEnv.TRACEFOLIO_HOME !== undefined) process.env.TRACEFOLIO_HOME = savedEnv.TRACEFOLIO_HOME;
      else delete process.env.TRACEFOLIO_HOME;
    }
  },
);
