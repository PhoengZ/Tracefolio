"""Tests for GitHub OAuth Device Flow, OS Keyring storage, and dynamic Workspace management."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from tracefolio.auth.github_oauth import (
    auth_status,
    complete_device_flow,
    get_github_token,
    start_device_flow,
)
from tracefolio.errors import TracefolioError
from tracefolio.workspace import Workspace


class FakeKeyring:
    def __init__(self):
        self.store: dict[tuple[str, str], str] = {}

    def set_password(self, service: str, key: str, value: str) -> None:
        self.store[(service, key)] = value

    def get_password(self, service: str, key: str) -> str | None:
        return self.store.get((service, key))

    def delete_password(self, service: str, key: str) -> None:
        self.store.pop((service, key), None)


def test_oauth_default_client_id_and_placeholder_guard(monkeypatch):
    from tracefolio.auth.github_oauth import DEFAULT_GITHUB_CLIENT_ID, resolve_client_id

    monkeypatch.delenv("TRACEFOLIO_GITHUB_CLIENT_ID", raising=False)
    assert resolve_client_id() == DEFAULT_GITHUB_CLIENT_ID
    with pytest.raises(TracefolioError, match="github_oauth_not_configured"):
        start_device_flow(client_id="PLACEHOLDER_UNCONFIGURED", open_browser=False)


def test_oauth_device_flow_public_first_keyring_and_identity_sync(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.setenv("TRACEFOLIO_GITHUB_CLIENT_ID", "Ov23liTestClientId123")
    kr = FakeKeyring()
    ws = Workspace.open(tmp_path / "tf-home")

    posted: list[tuple[str, dict]] = []
    poll_calls = 0

    def fake_post(url: str, payload: dict) -> dict:
        nonlocal poll_calls
        posted.append((url, payload))
        if url.endswith("/login/device/code"):
            assert payload["client_id"] == "Ov23liTestClientId123"
            assert "client_secret" not in payload
            assert "public_repo" in payload["scope"]
            assert " repo" not in f" {payload['scope']} "
            return {
                "device_code": "dev-code-secret-123",
                "user_code": "WDJB-MJHT",
                "verification_uri": "https://github.com/login/device",
                "expires_in": 900,
                "interval": 1,
            }
        poll_calls += 1
        if poll_calls == 1:
            return {"error": "authorization_pending"}
        if poll_calls == 2:
            return {"error": "slow_down"}
        return {
            "access_token": "gho_SUPER_SECRET_TOKEN_999",
            "token_type": "bearer",
            "scope": "public_repo,read:user,user:email",
        }

    def fake_get(url: str, token: str):
        assert token == "gho_SUPER_SECRET_TOKEN_999"
        if url.endswith("/user"):
            return (
                {"id": 777123, "login": "synthetic-dev", "email": "dev@example.invalid"},
                {"x-oauth-scopes": "public_repo, read:user, user:email"},
            )
        if url.endswith("/user/emails"):
            return (
                [
                    {"email": "dev@example.invalid", "verified": True},
                    {"email": "unverified@example.invalid", "verified": False},
                ],
                {},
            )
        raise AssertionError(f"Unexpected URL: {url}")

    started = start_device_flow(include_private=False, open_browser=False, http_post=fake_post)
    assert started["status"] == "authorization_required"
    assert started["user_code"] == "WDJB-MJHT"
    assert started["include_private"] is False
    assert "dev-code-secret-123" not in json.dumps(started)

    completed = complete_device_flow(
        started["flow_id"],
        wait_seconds=30,
        http_post=fake_post,
        http_get=fake_get,
        sleep_fn=lambda _: None,
        keyring_backend=kr,
        workspace=ws,
        home_namespace=str(ws.home),
    )
    assert completed["status"] == "authenticated"
    assert completed["github_user_id"] == 777123
    assert completed["github_login"] == "synthetic-dev"
    assert completed["private_repos_enabled"] is False
    assert completed["author_email_count"] == 2  # dev@example.invalid + noreply
    # Token MUST NEVER appear in return payload or workspace.json
    assert "gho_SUPER_SECRET_TOKEN_999" not in json.dumps(completed)
    assert "gho_SUPER_SECRET_TOKEN_999" not in ws.config_path.read_text(encoding="utf-8")

    # Token stored securely in OS Keyring
    tok, src = get_github_token(keyring_backend=kr, home_namespace=str(ws.home))
    assert tok == "gho_SUPER_SECRET_TOKEN_999"
    assert src == "keyring"

    # Status check & logout
    st = auth_status(keyring_backend=kr, workspace=ws, home_namespace=str(ws.home))
    assert st["authenticated"] is True
    assert st["private_repos_enabled"] is False

    logged_out = auth_status(logout=True, keyring_backend=kr, home_namespace=str(ws.home))
    assert logged_out["authenticated"] is False
    assert logged_out["keyring_token_removed"] is True
    assert get_github_token(keyring_backend=kr, home_namespace=str(ws.home)) == (None, "none")


def test_oauth_private_opt_in_requests_repo_scope(monkeypatch):
    monkeypatch.setenv("TRACEFOLIO_GITHUB_CLIENT_ID", "Ov23liTestClientId123")
    seen_scope = None

    def fake_post(url: str, payload: dict) -> dict:
        nonlocal seen_scope
        seen_scope = payload["scope"]
        return {
            "device_code": "dev-priv-1",
            "user_code": "PRIV-1234",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 5,
        }

    started = start_device_flow(include_private=True, open_browser=False, http_post=fake_post)
    assert started["include_private"] is True
    assert "repo" in (seen_scope or "").split()


def test_oauth_env_token_precedence_and_denied_error(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("TRACEFOLIO_GITHUB_CLIENT_ID", "Ov23liTestClientId123")
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_ENV_FALLBACK_TOKEN")
    kr = FakeKeyring()
    tok, src = get_github_token(keyring_backend=kr)
    assert tok == "ghp_ENV_FALLBACK_TOKEN"
    assert src == "env"

    def start_post(url: str, payload: dict) -> dict:
        return {
            "device_code": "dev-deny",
            "user_code": "DENY-0001",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 1,
        }

    started = start_device_flow(open_browser=False, http_post=start_post)
    with pytest.raises(TracefolioError, match="github_oauth_denied"):
        complete_device_flow(
            started["flow_id"],
            http_post=lambda u, p: {"error": "access_denied"},
            sleep_fn=lambda _: None,
            keyring_backend=kr,
        )


def test_workspace_connect_directory_auto_detects_git_and_enforces_path_guards(tmp_path: Path):
    ws = Workspace.open(tmp_path / "tf-home")

    # Plain directory -> local_directory
    plain_dir = tmp_path / "notes-proj"
    plain_dir.mkdir()
    (plain_dir / "README.md").write_text("# Notes\n", encoding="utf-8")
    res_plain = ws.connect_directory(
        path=str(plain_dir), project_id="notes-proj", title="Notes Project"
    )
    assert res_plain["kind"] == "local_directory"
    assert res_plain["collection_mode"] == "snapshot"

    # Git directory -> local_git
    git_dir = tmp_path / "git-proj"
    git_dir.mkdir()
    subprocess.run(["git", "-C", str(git_dir), "init", "-q"], check=True, capture_output=True)
    res_git = ws.connect_directory(
        path=str(git_dir), project_id="git-proj", title="Git Project", collection_mode="commits"
    )
    assert res_git["kind"] == "local_git"
    assert res_git["collection_mode"] == "commits"

    # Relative path rejected
    with pytest.raises(TracefolioError, match="unsafe_root"):
        ws.connect_directory(path="relative/dir", project_id="bad", title="Bad")

    # System root and home root rejected
    with pytest.raises(TracefolioError, match="unsafe_root"):
        ws.connect_directory(path=str(Path(tmp_path.anchor)), project_id="bad-root", title="Bad")
    with pytest.raises(TracefolioError, match="unsafe_root"):
        ws.connect_directory(path=str(Path.home()), project_id="bad-home", title="Bad")

    # Overlapping Tracefolio home rejected
    with pytest.raises(TracefolioError, match="unsafe_root"):
        ws.connect_directory(path=str(ws.home), project_id="bad-self", title="Bad")

    # Manage project: list / disable / enable / update / remove
    listed = ws.manage_project("list")
    assert listed["project_count"] == 2
    assert ws.manage_project("disable", project_id="notes-proj")["enabled"] is False
    assert ws.manage_project("enable", project_id="notes-proj")["enabled"] is True
    assert ws.manage_project("update", project_id="notes-proj", title="Updated Notes")["title"] == "Updated Notes"
    assert ws.manage_project("remove", project_id="notes-proj")["status"] == "removed"
    assert ws.manage_project("list")["project_count"] == 1


def test_oauth_pending_timeout_expired_and_keyring_unavailable(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.setenv("TRACEFOLIO_GITHUB_CLIENT_ID", "Ov23liTestClientId123")

    def start_post(url: str, payload: dict) -> dict:
        return {
            "device_code": "dev-code-edge",
            "user_code": "EDGE-1111",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 5,
        }

    # Pending timeout returns status="pending" cleanly
    s1 = start_device_flow(open_browser=False, http_post=start_post)
    pending = complete_device_flow(
        s1["flow_id"],
        wait_seconds=0,
        http_post=lambda u, p: {"error": "authorization_pending"},
        sleep_fn=lambda _: None,
        keyring_backend=FakeKeyring(),
    )
    assert pending["status"] == "pending"

    # Expired token raises github_oauth_expired
    with pytest.raises(TracefolioError, match="github_oauth_expired"):
        complete_device_flow(
            s1["flow_id"],
            http_post=lambda u, p: {"error": "expired_token"},
            sleep_fn=lambda _: None,
            keyring_backend=FakeKeyring(),
        )

    # Broken keyring backend raises structured keyring_unavailable
    class BrokenKeyring:
        def set_password(self, service: str, key: str, value: str) -> None:
            raise RuntimeError("No D-Bus session")

        def get_password(self, service: str, key: str) -> str | None:
            return None

    s2 = start_device_flow(open_browser=False, http_post=start_post)
    with pytest.raises(TracefolioError, match="keyring_unavailable"):
        complete_device_flow(
            s2["flow_id"],
            http_post=lambda u, p: {"access_token": "gho_BROKEN_KR_TEST", "scope": "public_repo"},
            http_get=lambda u, t: ({"id": 12, "login": "u"}, {}) if u.endswith("/user") else ([], {}),
            sleep_fn=lambda _: None,
            keyring_backend=BrokenKeyring(),
        )


def test_oauth_home_namespace_flows_into_github_http_client(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("TRACEFOLIO_HOME", raising=False)
    monkeypatch.setenv("TRACEFOLIO_GITHUB_CLIENT_ID", "Ov23liTestClientId123")

    from tracefolio.sources.github_api import GitHubHttpClient

    kr = FakeKeyring()
    home = tmp_path / "isolated-home"
    ws = Workspace.open(home)

    started = start_device_flow(
        open_browser=False,
        http_post=lambda u, p: {
            "device_code": "dev-ns-1",
            "user_code": "NS01-2222",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 1,
        },
    )
    complete_device_flow(
        started["flow_id"],
        http_post=lambda u, p: {"access_token": "gho_NS_TOKEN_42", "scope": "public_repo"},
        http_get=lambda u, t: ({"id": 42, "login": "ns-user"}, {}) if u.endswith("/user") else ([], {}),
        sleep_fn=lambda _: None,
        keyring_backend=kr,
        workspace=ws,
        home_namespace=str(home),
    )

    client = GitHubHttpClient(keyring_backend=kr, home_namespace=str(home))
    assert client._resolve_token() == "gho_NS_TOKEN_42"


def test_workspace_redact_values_policy_guard_and_missing_dir_isolation(tmp_path: Path):
    from tracefolio.state import StateStore

    ws = Workspace.open(tmp_path / "tf-home")
    dir_a = tmp_path / "proj-a"
    dir_b = tmp_path / "proj-b"
    dir_a.mkdir()
    dir_b.mkdir()
    (dir_a / "a.py").write_text("a = 1\n", encoding="utf-8")
    (dir_b / "b.py").write_text("b = 1\n", encoding="utf-8")

    ws.connect_directory(path=str(dir_a), project_id="proj-a", title="Proj A", context="Custom A context.")
    # Attaching a second source without context preserves custom context
    ws.connect_directory(path=str(dir_b), project_id="proj-a", title="Proj A", source_id="extra", context="")
    assert ws.load().projects[0].context == "Custom A context."

    ws.connect_directory(path=str(dir_b), project_id="proj-b", title="Proj B")
    # Initialize state/policy.json
    StateStore.open(ws.resolve_config())

    # Updating redact_values after state exists refuses without explicit reset
    with pytest.raises(TracefolioError, match="privacy_policy_changed"):
        ws.manage_project("update", redact_values=["secret-internal.invalid"])
    assert ws.load().privacy.redact_values == []

    # With reset_state_on_policy_change=True, old state is archived and workspace stays healthy
    updated = ws.manage_project(
        "update", redact_values=["secret-internal.invalid"], reset_state_on_policy_change=True
    )
    assert updated["redact_value_count"] == 1
    assert "archived_state_dir" in updated
    assert Path(updated["archived_state_dir"]).is_dir()
    StateStore.open(ws.resolve_config())

    # Deleting dir_b does not break read-only resolve_config for proj-a
    (dir_b / "b.py").unlink()
    dir_b.rmdir()
    cfg_ro = ws.resolve_config(project_ids=["proj-a"], require_local_dirs=False)
    assert ("proj-a", "main") in cfg_ro.locators
