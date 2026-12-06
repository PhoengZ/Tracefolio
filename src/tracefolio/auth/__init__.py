"""Authentication helpers for Tracefolio."""

from .github_oauth import (
    DEFAULT_GITHUB_CLIENT_ID,
    PRIVATE_SCOPES,
    PUBLIC_SCOPES,
    auth_status,
    complete_device_flow,
    get_github_token,
    get_stored_scopes,
    resolve_client_id,
    start_device_flow,
)

__all__ = [
    "DEFAULT_GITHUB_CLIENT_ID",
    "PRIVATE_SCOPES",
    "PUBLIC_SCOPES",
    "auth_status",
    "complete_device_flow",
    "get_github_token",
    "get_stored_scopes",
    "resolve_client_id",
    "start_device_flow",
]
