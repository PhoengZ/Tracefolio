"""GitHub OAuth Device Flow (RFC 8628) + OS Keyring storage.

Zero-backend OAuth for open-source local plugins:
- Uses only a public GitHub OAuth App Client ID (no client_secret required).
- Public-first default scopes: ``read:user user:email public_repo``.
- Private repository access is strictly opt-in (``include_private=True`` -> ``repo``).
- Access tokens are stored in the OS Keyring (never plaintext files, never returned to LLM).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from collections.abc import Callable
from dataclasses import dataclass

from ..errors import TracefolioError

_LOGGER = logging.getLogger("tracefolio.auth")

DEFAULT_GITHUB_CLIENT_ID = "PLACEHOLDER_TRACEFOLIO_GITHUB_CLIENT_ID"
PUBLIC_SCOPES = ("read:user", "user:email", "public_repo")
PRIVATE_SCOPES = ("read:user", "user:email", "repo")

DEVICE_CODE_URL = "https://github.com/login/device/code"
ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
GITHUB_API_BASE = "https://api.github.com"

_KEYRING_SERVICE_BASE = "tracefolio-github-oauth"
_TOKEN_KEY = "access_token"
_SCOPES_KEY = "token_scopes"
_HTTP_TIMEOUT = 20
_MAX_RESPONSE_BYTES = 1048576


@dataclass
class _PendingDeviceFlow:
    flow_id: str
    device_code: str
    user_code: str
    verification_uri: str
    interval: int
    expires_at: float
    requested_scopes: tuple[str, ...]
    include_private: bool
    client_id: str


_PENDING_FLOWS: dict[str, _PendingDeviceFlow] = {}


def _keyring_service(home_namespace: str | None = None) -> str:
    ns = home_namespace or os.environ.get("TRACEFOLIO_HOME", "")
    if not ns:
        return _KEYRING_SERVICE_BASE
    digest = hashlib.sha256(ns.encode("utf-8")).hexdigest()[:12]
    return f"{_KEYRING_SERVICE_BASE}-{digest}"


def _load_keyring_module():
    try:
        import keyring
        return keyring
    except ImportError:
        return None


def resolve_client_id(explicit: str | None = None) -> str:
    cid = (explicit or os.environ.get("TRACEFOLIO_GITHUB_CLIENT_ID") or DEFAULT_GITHUB_CLIENT_ID).strip()
    if not cid or cid.startswith("PLACEHOLDER_"):
        raise TracefolioError(
            "github_oauth_not_configured",
            "Set TRACEFOLIO_GITHUB_CLIENT_ID (a public GitHub OAuth App Client ID with Device Flow enabled) "
            "or set GITHUB_TOKEN for token-based access. See README.md for the 2-minute OAuth App setup.",
        )
    return cid


def _default_http_post(url: str, payload: dict, *, timeout: int = _HTTP_TIMEOUT) -> dict:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "User-Agent": "tracefolio-mcp/0.2.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(_MAX_RESPONSE_BYTES + 1)
            if len(raw) > _MAX_RESPONSE_BYTES:
                raise TracefolioError("github_response_budget", exit_code=3)
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            err_raw = exc.read(_MAX_RESPONSE_BYTES)
            parsed = json.loads(err_raw.decode("utf-8")) if err_raw else {}
            if isinstance(parsed, dict) and parsed.get("error"):
                return parsed
        except (OSError, ValueError):
            pass
        raise TracefolioError("github_unavailable", exit_code=3) from None
    except (urllib.error.URLError, OSError, ValueError):
        raise TracefolioError("github_unavailable", exit_code=3) from None


def _default_http_get(url: str, token: str, *, timeout: int = _HTTP_TIMEOUT) -> tuple[object, dict[str, str]]:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "tracefolio-mcp/0.2.0",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(_MAX_RESPONSE_BYTES + 1)
            if len(raw) > _MAX_RESPONSE_BYTES:
                raise TracefolioError("github_response_budget", exit_code=3)
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return json.loads(raw.decode("utf-8")), headers
    except urllib.error.HTTPError as exc:
        if exc.code in {401, 403}:
            raise TracefolioError("github_auth_failed", exit_code=3) from None
        raise TracefolioError("github_unavailable", exit_code=3) from None
    except (urllib.error.URLError, OSError, ValueError):
        raise TracefolioError("github_unavailable", exit_code=3) from None


def _save_token(token: str, scopes: list[str], *, keyring_backend=None, home_namespace: str | None = None) -> None:
    kr = keyring_backend if keyring_backend is not None else _load_keyring_module()
    if kr is None:
        raise TracefolioError(
            "keyring_unavailable",
            "OS Keyring is unavailable. Install keyring or set GITHUB_TOKEN in your environment.",
        )
    service = _keyring_service(home_namespace)
    try:
        kr.set_password(service, _TOKEN_KEY, token)
        kr.set_password(service, _SCOPES_KEY, json.dumps(sorted(set(scopes))))
    except Exception:  # noqa: BLE001 - keyring backends raise platform-specific exceptions
        raise TracefolioError(
            "keyring_unavailable",
            "Could not store GitHub token in OS Keyring. Set GITHUB_TOKEN as a fallback.",
        ) from None


def _delete_token(*, keyring_backend=None, home_namespace: str | None = None) -> bool:
    kr = keyring_backend if keyring_backend is not None else _load_keyring_module()
    if kr is None:
        return False
    service = _keyring_service(home_namespace)
    removed = False
    for key in (_TOKEN_KEY, _SCOPES_KEY):
        try:
            existing = kr.get_password(service, key)
            if existing is not None:
                kr.delete_password(service, key)
                removed = True
        except Exception as exc:  # noqa: BLE001
            _LOGGER.debug("Keyring delete skipped: %s", type(exc).__name__)
    return removed


def get_github_token(*, keyring_backend=None, home_namespace: str | None = None) -> tuple[str | None, str]:
    """Return ``(token, source)`` where source is ``env``, ``keyring``, or ``none``.

    Internal helper only — NEVER pass the returned token into MCP responses, logs, or state files.
    """
    for env_name in ("GITHUB_TOKEN", "GH_TOKEN"):
        val = os.environ.get(env_name, "").strip()
        if val:
            return val, "env"
    kr = keyring_backend if keyring_backend is not None else _load_keyring_module()
    if kr is None:
        return None, "none"
    service = _keyring_service(home_namespace)
    try:
        stored = kr.get_password(service, _TOKEN_KEY)
        if stored and stored.strip():
            return stored.strip(), "keyring"
    except Exception as exc:  # noqa: BLE001
        _LOGGER.debug("Keyring read unavailable: %s", type(exc).__name__)
    return None, "none"


def get_stored_scopes(*, keyring_backend=None, home_namespace: str | None = None) -> list[str]:
    kr = keyring_backend if keyring_backend is not None else _load_keyring_module()
    if kr is None:
        return []
    service = _keyring_service(home_namespace)
    try:
        raw = kr.get_password(service, _SCOPES_KEY)
        if not raw:
            return []
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(s) for s in parsed if isinstance(s, str)]
    except Exception as exc:  # noqa: BLE001
        _LOGGER.debug("Keyring scope read unavailable: %s", type(exc).__name__)
    return []


def _parse_scopes(raw: str | list[str] | None) -> list[str]:
    if not raw:
        return []
    if isinstance(raw, list):
        return sorted({s.strip() for s in raw if isinstance(s, str) and s.strip()})
    parts = [p.strip() for chunk in str(raw).split(",") for p in chunk.split()]
    return sorted({p for p in parts if p})


def start_device_flow(
    *,
    include_private: bool = False,
    client_id: str | None = None,
    open_browser: bool = True,
    http_post: Callable[[str, dict], dict] | None = None,
) -> dict:
    """Initiate GitHub OAuth Device Flow (RFC 8628) with zero client_secret."""
    cid = resolve_client_id(client_id)
    scopes = PRIVATE_SCOPES if include_private else PUBLIC_SCOPES
    post_fn = http_post or _default_http_post
    data = post_fn(DEVICE_CODE_URL, {"client_id": cid, "scope": " ".join(scopes)})
    if not isinstance(data, dict) or data.get("error"):
        err = data.get("error") if isinstance(data, dict) else "invalid_response"
        raise TracefolioError(
            "github_oauth_failed",
            f"GitHub device flow start failed ({err}). Ensure Device Flow is enabled on the OAuth App.",
        )
    device_code = data.get("device_code")
    user_code = data.get("user_code")
    verification_uri = data.get("verification_uri") or "https://github.com/login/device"
    if not device_code or not user_code:
        raise TracefolioError("github_oauth_failed", "Incomplete response from GitHub device endpoint.")
    interval = max(1, int(data.get("interval") or 5))
    expires_in = max(60, int(data.get("expires_in") or 900))
    flow_id = "ghflow-" + uuid.uuid4().hex[:16]
    _PENDING_FLOWS[flow_id] = _PendingDeviceFlow(
        flow_id=flow_id,
        device_code=str(device_code),
        user_code=str(user_code),
        verification_uri=str(verification_uri),
        interval=interval,
        expires_at=time.monotonic() + expires_in,
        requested_scopes=scopes,
        include_private=include_private,
        client_id=cid,
    )
    browser_opened = False
    if open_browser:
        try:
            browser_opened = bool(webbrowser.open(verification_uri))
        except Exception:  # noqa: BLE001 - headless environments may lack a browser
            browser_opened = False
    return {
        "status": "authorization_required",
        "flow_id": flow_id,
        "user_code": str(user_code),
        "verification_uri": str(verification_uri),
        "expires_in": expires_in,
        "interval": interval,
        "requested_scopes": list(scopes),
        "include_private": include_private,
        "browser_opened": browser_opened,
        "next_step": (
            f"Open {verification_uri}, enter code {user_code}, approve access, "
            f"then call github_auth_complete(flow_id='{flow_id}')."
        ),
    }


def _fetch_identity(
    token: str,
    http_get: Callable[[str, str], tuple[object, dict[str, str]]],
) -> tuple[int | None, str | None, list[str], list[str]]:
    user_data, headers = http_get(f"{GITHUB_API_BASE}/user", token)
    if not isinstance(user_data, dict) or not isinstance(user_data.get("id"), int):
        raise TracefolioError("github_invalid_json", exit_code=3)
    user_id: int = user_data["id"]
    login: str | None = user_data.get("login") if isinstance(user_data.get("login"), str) else None
    header_scopes = _parse_scopes(headers.get("x-oauth-scopes"))
    emails: set[str] = set()
    if login:
        emails.add(f"{user_id}+{login}@users.noreply.github.com".casefold())
    if isinstance(user_data.get("email"), str) and user_data["email"].strip():
        emails.add(user_data["email"].strip().casefold())
    try:
        emails_data, _ = http_get(f"{GITHUB_API_BASE}/user/emails", token)
        if isinstance(emails_data, list):
            for entry in emails_data:
                if (
                    isinstance(entry, dict)
                    and entry.get("verified") is True
                    and isinstance(entry.get("email"), str)
                    and entry["email"].strip()
                ):
                    emails.add(entry["email"].strip().casefold())
    except TracefolioError:
        pass
    return user_id, login, sorted(emails), header_scopes


def complete_device_flow(
    flow_id: str,
    *,
    wait_seconds: int = 25,
    http_post: Callable[[str, dict], dict] | None = None,
    http_get: Callable[[str, str], tuple[object, dict[str, str]]] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    keyring_backend=None,
    workspace=None,
    home_namespace: str | None = None,
) -> dict:
    """Poll GitHub until the user approves the device flow, store token in OS Keyring, and sync identity."""
    flow = _PENDING_FLOWS.get(flow_id)
    if flow is None:
        raise TracefolioError(
            "invalid_flow",
            "Unknown or expired device flow ID. Call github_auth_start() to begin login.",
        )
    post_fn = http_post or _default_http_post
    get_fn = http_get or _default_http_get
    deadline = min(flow.expires_at, time.monotonic() + max(0, min(wait_seconds, 90)))
    interval = flow.interval
    access_token: str | None = None
    granted_scopes: list[str] = list(flow.requested_scopes)

    while True:
        if time.monotonic() >= flow.expires_at:
            _PENDING_FLOWS.pop(flow_id, None)
            raise TracefolioError("github_oauth_expired", "Device code expired. Start login again.")
        resp = post_fn(
            ACCESS_TOKEN_URL,
            {
                "client_id": flow.client_id,
                "device_code": flow.device_code,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            },
        )
        if isinstance(resp, dict) and resp.get("access_token"):
            access_token = str(resp["access_token"])
            if resp.get("scope"):
                granted_scopes = _parse_scopes(resp["scope"])
            break
        error = resp.get("error") if isinstance(resp, dict) else "unknown_error"
        if error == "authorization_pending":
            if time.monotonic() + interval > deadline:
                return {
                    "status": "pending",
                    "flow_id": flow_id,
                    "user_code": flow.user_code,
                    "verification_uri": flow.verification_uri,
                    "message": "Authorization still pending in browser. Complete approval and call github_auth_complete again.",
                }
            sleep_fn(interval)
            continue
        if error == "slow_down":
            interval += 5
            flow.interval = interval
            if time.monotonic() + interval > deadline:
                return {
                    "status": "pending",
                    "flow_id": flow_id,
                    "user_code": flow.user_code,
                    "verification_uri": flow.verification_uri,
                    "message": "Rate-limited polling; try github_auth_complete again in a few seconds.",
                }
            sleep_fn(interval)
            continue
        _PENDING_FLOWS.pop(flow_id, None)
        if error == "expired_token":
            raise TracefolioError("github_oauth_expired", "Device code expired. Start login again.")
        if error == "access_denied":
            raise TracefolioError("github_oauth_denied", "User cancelled GitHub authorization.")
        raise TracefolioError("github_oauth_failed", f"GitHub OAuth failed ({error}).")

    assert access_token is not None
    _PENDING_FLOWS.pop(flow_id, None)

    user_id, login, emails, header_scopes = _fetch_identity(access_token, get_fn)
    effective_scopes = header_scopes or granted_scopes
    _save_token(access_token, effective_scopes, keyring_backend=keyring_backend, home_namespace=home_namespace)

    if workspace is not None:
        workspace.update_owner_identity(
            github_user_id=user_id,
            github_login=login,
            author_emails=emails,
            merge_emails=True,
        )

    return {
        "status": "authenticated",
        "token_storage": "keyring",
        "github_user_id": user_id,
        "github_login": login,
        "scopes": effective_scopes,
        "private_repos_enabled": "repo" in effective_scopes,
        "author_email_count": len(emails),
    }


def auth_status(
    *,
    logout: bool = False,
    verify_remote: bool = False,
    keyring_backend=None,
    http_get: Callable[[str, str], tuple[object, dict[str, str]]] | None = None,
    workspace=None,
    home_namespace: str | None = None,
) -> dict:
    """Inspect current GitHub authentication status or log out by clearing the OS Keyring."""
    if logout:
        removed = _delete_token(keyring_backend=keyring_backend, home_namespace=home_namespace)
        return {
            "authenticated": False,
            "logged_out": True,
            "keyring_token_removed": removed,
        }

    token, source = get_github_token(keyring_backend=keyring_backend, home_namespace=home_namespace)
    if not token:
        return {
            "authenticated": False,
            "token_source": "none",
            "scopes": [],
            "private_repos_enabled": False,
            "github_user_id": None,
            "github_login": None,
        }

    scopes = get_stored_scopes(keyring_backend=keyring_backend, home_namespace=home_namespace)
    user_id = None
    login = None
    email_count = 0
    if workspace is not None:
        reg = workspace.load()
        user_id = reg.owner.github_user_id
        login = reg.owner.github_login
        email_count = len(reg.owner.author_emails)

    if verify_remote:
        get_fn = http_get or _default_http_get
        user_id, login, emails, header_scopes = _fetch_identity(token, get_fn)
        if header_scopes:
            scopes = header_scopes
        email_count = max(email_count, len(emails))
        if workspace is not None:
            workspace.update_owner_identity(
                github_user_id=user_id,
                github_login=login,
                author_emails=emails,
                merge_emails=True,
            )

    scopes_verified = verify_remote or source == "keyring"
    return {
        "authenticated": True,
        "token_source": source,
        "scopes": scopes,
        "scopes_verified": scopes_verified,
        "private_repos_enabled": "repo" in scopes,
        "github_user_id": user_id,
        "github_login": login,
        "author_email_count": email_count,
    }
