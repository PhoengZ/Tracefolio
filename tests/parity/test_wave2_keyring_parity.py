"""Cross-language Python <-> TypeScript Wave 2 OS Keyring & OAuth Parity tests (K1-K7).

Safety & isolation invariants:
- NEVER touches real ``~/.tracefolio/`` or the default ``tracefolio-github-oauth`` keyring entry.
- Every real OS Keyring test uses a random ``tracefolio-test-<uuid>`` namespace, synthetic fake
  tokens, and guaranteed ``try...finally`` cleanup from both Python and TypeScript.
- On macOS (``darwin``), handles per-binary Keychain ACL fail-fast (ADR §6.1) cleanly without
  hanging unattended test runs.
"""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest

from tracefolio.auth.github_oauth import (
    _delete_token,
    _keyring_service,
    _save_token,
    auth_status,
    get_github_token,
    get_stored_scopes,
)
from tracefolio.errors import TracefolioError
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _clean_env() -> dict[str, str]:
    env = dict(os.environ)
    env.pop("GITHUB_TOKEN", None)
    env.pop("GH_TOKEN", None)
    env.pop("TRACEFOLIO_HOME", None)
    return env


def _run_ts(script: str, payload: dict, *, timeout: int = 30) -> tuple[dict, str]:
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=_clean_env(),
        timeout=timeout,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS runner exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout), proc.stderr


def _has_real_keyring() -> bool:
    """Probe whether Python's OS Keyring backend is operational using a random namespace."""
    probe_ns = f"tracefolio-test-probe-{uuid.uuid4().hex}"
    try:
        _save_token("gho_SYNTHETIC_PROBE_000", ["public_repo"], home_namespace=probe_ns)
        return True
    except TracefolioError:
        return False
    finally:
        with contextlib.suppress(Exception):
            _delete_token(home_namespace=probe_ns)


def _cleanup_namespace(home_namespace: str) -> None:
    """Best-effort guaranteed cleanup (TS first; skip Python delete on macOS per ADR §6.1)."""
    with contextlib.suppress(Exception):
        _run_ts(
            """
            import fs from "node:fs";
            import { deleteToken } from "./src/github_oauth.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const removed = deleteToken({ homeNamespace: input.homeNamespace });
            process.stdout.write(JSON.stringify({ removed }));
            """,
            {"homeNamespace": home_namespace},
            timeout=20,
        )
    # On macOS (darwin), Python's _delete_token() calls kr.get_password() with no timeout
    # and deadlocks on /usr/bin/security-owned Keychain items; TS deleteToken uses
    # `/usr/bin/security delete-generic-password` without a pre-read and removes both.
    if sys.platform != "darwin":
        with contextlib.suppress(Exception):
            _delete_token(home_namespace=home_namespace)


# =============================================================================
# K1: Service Name & Namespace Hash Parity
# =============================================================================


def test_k1_keyring_service_name_parity(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TRACEFOLIO_HOME", raising=False)
    namespaces = [
        None,
        f"tracefolio-test-{uuid.uuid4().hex}",
        "/tmp/tracefolio-unicode-ทดสอบ-home",
        r"C:\Users\Synthetic\AppData\Local\tracefolio-test",
    ]
    ts_res, _ = _run_ts(
        """
        import fs from "node:fs";
        import { keyringService } from "./src/github_oauth.ts";
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const out = input.namespaces.map((ns) => keyringService(ns));
        process.stdout.write(JSON.stringify({ services: out }));
        """,
        {"namespaces": namespaces},
    )
    py_services = [_keyring_service(ns) for ns in namespaces]
    assert ts_res["services"] == py_services
    assert py_services[0] == "tracefolio-github-oauth"
    for svc in py_services[1:]:
        assert svc.startswith("tracefolio-github-oauth-")
        assert len(svc) == len("tracefolio-github-oauth-") + 12


# =============================================================================
# K2-K5: Real OS Keyring Bidirectional Interop, Update, Delete & Session Cache
# =============================================================================


def test_k2_k3_k4_k5_real_os_keyring_bidirectional_parity(monkeypatch: pytest.MonkeyPatch) -> None:
    if not _has_real_keyring():
        pytest.skip("Real OS Keyring backend is unavailable in this environment.")

    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("TRACEFOLIO_HOME", raising=False)

    ns = f"tracefolio-test-{uuid.uuid4().hex}"
    py_token = f"gho_PY_SYNTHETIC_{uuid.uuid4().hex[:12]}"
    ts_token = f"gho_TS_SYNTHETIC_{uuid.uuid4().hex[:12]}"
    updated_token = f"gho_UPDATED_SYNTHETIC_{uuid.uuid4().hex[:12]}"
    py_scopes = ["public_repo", "read:user", "user:email"]
    ts_scopes = ["read:user", "repo", "user:email"]

    try:
        # --- K2: Python write -> TS read ---
        _save_token(py_token, py_scopes, home_namespace=ns)

        t0 = time.monotonic()
        ts_read_k2, ts_stderr_k2 = _run_ts(
            """
            import fs from "node:fs";
            import { authStatus, getGithubToken, getStoredScopes } from "./src/github_oauth.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const [token, source] = getGithubToken({ homeNamespace: input.ns });
            const scopes = getStoredScopes({ homeNamespace: input.ns });
            const status = await authStatus({ homeNamespace: input.ns });
            process.stdout.write(JSON.stringify({ token, source, scopes, status }));
            """,
            {"ns": ns},
        )
        elapsed_k2 = time.monotonic() - t0
        assert py_token not in ts_stderr_k2
        assert py_token not in json.dumps(ts_read_k2["status"])

        if sys.platform == "darwin":
            # ADR §6.1: macOS Keychain per-binary ACL either succeeds or fails fast (~4s per lookup) cleanly.
            # This snippet performs up to 3 uncached Keychain lookups (token, scopes, authStatus) plus Node startup.
            assert elapsed_k2 < 20.0
            if ts_read_k2["source"] == "keyring":
                assert ts_read_k2["token"] == py_token
                assert ts_read_k2["scopes"] == py_scopes
                assert ts_read_k2["status"]["authenticated"] is True
            else:
                assert ts_read_k2["token"] is None
                assert ts_read_k2["source"] == "none"
                assert ts_read_k2["status"]["authenticated"] is False
        else:
            # Windows (WinVaultKeyring UTF-16LE) and Linux (SecretStorage): exact 100% parity!
            assert ts_read_k2["token"] == py_token
            assert ts_read_k2["source"] == "keyring"
            assert ts_read_k2["scopes"] == py_scopes
            assert ts_read_k2["status"]["authenticated"] is True
            assert ts_read_k2["status"]["token_source"] == "keyring"
            assert ts_read_k2["status"]["scopes"] == py_scopes
            assert ts_read_k2["status"]["scopes_verified"] is True
            assert ts_read_k2["status"]["private_repos_enabled"] is False

        # --- K4 (part 1): TS overwrites Python-written entry -> both TS and Python see updated value ---
        ts_overwrite, ts_stderr_ow = _run_ts(
            """
            import fs from "node:fs";
            import { getGithubToken, getStoredScopes, saveToken } from "./src/github_oauth.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            saveToken(input.token, input.scopes, { homeNamespace: input.ns });
            const [token, source] = getGithubToken({ homeNamespace: input.ns });
            const scopes = getStoredScopes({ homeNamespace: input.ns });
            process.stdout.write(JSON.stringify({ token, source, scopes }));
            """,
            {"ns": ns, "token": updated_token, "scopes": ts_scopes},
        )
        assert updated_token not in ts_stderr_ow
        assert ts_overwrite["token"] == updated_token
        assert ts_overwrite["source"] == "keyring"
        assert ts_overwrite["scopes"] == sorted(ts_scopes)

        if sys.platform != "darwin":
            assert get_github_token(home_namespace=ns) == (updated_token, "keyring")
            assert get_stored_scopes(home_namespace=ns) == sorted(ts_scopes)

        # --- K4 (part 2): TS logout deletes without pre-read -> both TS and Python see none ---
        ts_logout, _ = _run_ts(
            """
            import fs from "node:fs";
            import { authStatus, getGithubToken } from "./src/github_oauth.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const logout = await authStatus({ logout: true, homeNamespace: input.ns });
            const [token, source] = getGithubToken({ homeNamespace: input.ns });
            process.stdout.write(JSON.stringify({ logout, token, source }));
            """,
            {"ns": ns},
        )
        assert ts_logout["logout"]["authenticated"] is False
        assert ts_logout["logout"]["logged_out"] is True
        assert ts_logout["logout"]["keyring_token_removed"] is True
        assert ts_logout["token"] is None
        assert ts_logout["source"] == "none"
        if sys.platform != "darwin":
            assert get_github_token(home_namespace=ns) == (None, "none")
            assert get_stored_scopes(home_namespace=ns) == []

        # --- K3 & K5: TS fresh write -> TS cached session read -> Python read -> delete ---
        ts_fresh, ts_stderr_k3 = _run_ts(
            """
            import fs from "node:fs";
            import { createCachedPlatformKeyring } from "./src/keyring.ts";
            import { authStatus, clearTokenCache, getGithubToken, getStoredScopes, saveToken } from "./src/github_oauth.ts";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const kr = createCachedPlatformKeyring();
            saveToken(input.token, input.scopes, { keyring: kr, homeNamespace: input.ns });
            const [tok1, src1] = getGithubToken({ keyring: kr, homeNamespace: input.ns });
            const sc1 = getStoredScopes({ keyring: kr, homeNamespace: input.ns });
            // Cached second read inside same session
            const st = await authStatus({ keyring: kr, homeNamespace: input.ns });
            clearTokenCache(kr);
            const [tok2, src2] = getGithubToken({ keyring: kr, homeNamespace: input.ns });
            process.stdout.write(JSON.stringify({ tok1, src1, sc1, st, tok2, src2 }));
            """,
            {"ns": ns, "token": ts_token, "scopes": py_scopes},
        )
        assert ts_token not in ts_stderr_k3
        assert ts_token not in json.dumps(ts_fresh["st"])
        assert ts_fresh["tok1"] == ts_token
        assert ts_fresh["src1"] == "keyring"
        assert ts_fresh["sc1"] == sorted(py_scopes)
        assert ts_fresh["tok2"] == ts_token
        assert ts_fresh["src2"] == "keyring"
        assert ts_fresh["st"]["authenticated"] is True
        assert ts_fresh["st"]["scopes"] == sorted(py_scopes)

        if sys.platform != "darwin":
            assert get_github_token(home_namespace=ns) == (ts_token, "keyring")
            assert get_stored_scopes(home_namespace=ns) == sorted(py_scopes)
            py_status = auth_status(home_namespace=ns)
            assert py_status == ts_fresh["st"]
    finally:
        _cleanup_namespace(ns)


# =============================================================================
# K6 & K7: Mock Device Flow, Workspace Identity Sync, Auth Status & Zero-Leak
# =============================================================================


def test_k6_k7_device_flow_workspace_and_status_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("TRACEFOLIO_HOME", raising=False)

    home = tmp_path / "tf-home"
    ws = Workspace.open(home)
    ws.update_owner_identity(
        github_user_id=777123,
        github_login="synthetic-dev",
        author_emails=["dev@example.invalid", "777123+synthetic-dev@users.noreply.github.com"],
        merge_emails=False,
    )

    secret_token = f"gho_ZERO_LEAK_PARITY_{uuid.uuid4().hex[:12]}"

    ts_res, ts_stderr = _run_ts(
        """
        import fs from "node:fs";
        import { Workspace } from "./src/workspace.ts";
        import { authStatus, completeDeviceFlow, startDeviceFlow } from "./src/github_oauth.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const store = new Map();
        const memKr = {
          getPassword: (s, u) => store.get(`${s}\\0${u}`) ?? null,
          setPassword: (s, u, p) => { store.set(`${s}\\0${u}`, p); },
          deletePassword: (s, u) => store.delete(`${s}\\0${u}`),
        };

        const started = await startDeviceFlow({
          includePrivate: false,
          clientId: "Ov23liParityTest123",
          openBrowser: false,
          httpPost: async () => ({
            device_code: "dev-code-parity-1",
            user_code: "PARI-9999",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 1,
          }),
        });

        let polls = 0;
        const completed = await completeDeviceFlow(started.flow_id, {
          waitSeconds: 20,
          httpPost: async () => {
            polls += 1;
            if (polls === 1) return { error: "authorization_pending" };
            return { access_token: input.secretToken, scope: "public_repo,read:user,user:email" };
          },
          httpGet: async (url) => {
            if (url.endsWith("/user")) {
              return [
                { id: 777123, login: "synthetic-dev", email: "dev@example.invalid" },
                { "x-oauth-scopes": "public_repo, read:user, user:email" },
              ];
            }
            return [[{ email: "dev@example.invalid", verified: true }], {}];
          },
          sleepFn: async () => undefined,
          keyring: memKr,
          homeNamespace: input.home,
        });

        const ws = Workspace.open(input.home, { readOnly: true });
        const status = await authStatus({
          keyring: memKr,
          workspace: ws,
          homeNamespace: input.home,
        });
        const loggedOut = await authStatus({
          logout: true,
          keyring: memKr,
          homeNamespace: input.home,
        });
        const unauth = await authStatus({
          keyring: memKr,
          workspace: ws,
          homeNamespace: input.home,
        });
        process.stdout.write(JSON.stringify({ started, completed, status, loggedOut, unauth }));
        """,
        {"home": str(home), "secretToken": secret_token},
    )

    # Zero-leak checks across stdout JSON, stderr logs, and workspace.json
    assert secret_token not in json.dumps(ts_res)
    assert secret_token not in ts_stderr
    assert "dev-code-parity-1" not in json.dumps(ts_res["started"])
    assert secret_token not in ws.config_path.read_text(encoding="utf-8")

    # Compare against Python auth_status using an identical in-memory keyring
    class _MemKeyring:
        def __init__(self) -> None:
            self.data: dict[tuple[str, str], str] = {}

        def set_password(self, service: str, key: str, value: str) -> None:
            self.data[(service, key)] = value

        def get_password(self, service: str, key: str) -> str | None:
            return self.data.get((service, key))

        def delete_password(self, service: str, key: str) -> None:
            self.data.pop((service, key), None)

    py_kr = _MemKeyring()
    _save_token(
        secret_token,
        ["public_repo", "read:user", "user:email"],
        keyring_backend=py_kr,
        home_namespace=str(home),
    )
    py_status = auth_status(keyring_backend=py_kr, workspace=ws, home_namespace=str(home))
    py_logged_out = auth_status(logout=True, keyring_backend=py_kr, home_namespace=str(home))
    py_unauth = auth_status(keyring_backend=py_kr, workspace=ws, home_namespace=str(home))

    assert ts_res["status"] == py_status
    assert ts_res["loggedOut"] == py_logged_out
    assert ts_res["unauth"] == py_unauth
