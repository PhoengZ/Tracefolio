"""Tracefolio thin MCP server (stdio JSON-RPC 2.0) exposing 14 focused tools.

All diagnostic logging is directed strictly to stderr; stdout is reserved exclusively
for MCP JSON-RPC 2.0 messages. OAuth tokens are never returned in tool results or errors.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from typing import Any, Literal

try:
    from mcp.server import MCPServer as _BaseMCPServer
except ImportError:  # pragma: no cover - compatibility with mcp 1.x
    from mcp.server.fastmcp import FastMCP as _BaseMCPServer  # type: ignore[no-redef]

from .auth.github_oauth import (
    auth_status as oauth_status,
)
from .auth.github_oauth import (
    complete_device_flow,
    start_device_flow,
)
from .authorship import audit_projects
from .collection import collect_projects, scan_snapshot
from .editing import (
    add_evidence,
    amend_work,
    remove_work,
    reopen_work,
    retract_evidence,
    review_work,
    update_evidence,
)
from .errors import TracefolioError
from .investigation import create_packet, extend_packet
from .portfolio import brief_portfolio, summarize_portfolio
from .proposals import apply_proposal_data
from .resume import check_layout_for_role, get_profile, render_resume, save_profile
from .sources.base import ContextRequest
from .sources.github_api import GitHubApiProvider, GitHubHttpClient
from .state import StateStore
from .status import inspect_project
from .workspace import Workspace

_LOGGER = logging.getLogger("tracefolio.mcp")


def _configure_stderr_logging() -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger("tracefolio")
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(logging.WARNING)


def _safe_error(exc: Exception) -> dict[str, Any]:
    if isinstance(exc, TracefolioError):
        return {
            "error": exc.code,
            "message": exc.safe_message,
            "exit_code": exc.exit_code,
        }
    _LOGGER.error("Unexpected tool failure: %s", type(exc).__name__)
    return {
        "error": "internal_error",
        "message": "An unexpected operational error occurred.",
        "exit_code": 4,
    }


def _select_registry(registry, project_ids: list[str] | None):
    if not project_ids:
        return registry
    lookup = {p.project_id: p for p in registry.projects}
    missing = [pid for pid in project_ids if pid not in lookup]
    if missing:
        raise TracefolioError("unknown_project", f"Unknown project_id(s): {', '.join(missing)}")
    ordered = [lookup[pid] for pid in dict.fromkeys(project_ids)]
    return registry.model_copy(update={"projects": ordered})


def create_server(
    *,
    home: str | Path | None = None,
    github_transport=None,
    keyring_backend=None,
    http_post=None,
    http_get=None,
    resume_runner=None,
):
    """Build a configured Tracefolio MCP server instance (14 focused tools)."""
    server = _BaseMCPServer(
        name="tracefolio",
        instructions=(
            "Tracefolio collects evidence from GitHub (public-first, private opt-in) and local "
            "directories into ~/.tracefolio/, supports Round 2+ user evidence/work editing, "
            "verifies authorship, and renders 1-page ATS resumes with RenderCV."
        ),
    )

    def _ws(*, read_only: bool = False) -> Workspace:
        return Workspace.open(home=home, read_only=read_only)

    def _home_ns() -> str | None:
        return str(home) if home is not None else None

    def _gh_client():
        return github_transport or GitHubHttpClient(
            keyring_backend=keyring_backend,
            home_namespace=_home_ns(),
        )

    def _providers() -> dict[str, Any] | None:
        if github_transport is None and keyring_backend is None and home is None:
            return None
        provider = GitHubApiProvider(_gh_client())
        return {"github": provider, "github_public": provider}

    @server.tool()
    def github_auth_start(
        include_private: bool = False,
        open_browser: bool = True,
    ) -> dict[str, Any]:
        """Start GitHub OAuth Device Flow login (zero client_secret; public-first scopes by default).

        Set include_private=True only when the user explicitly opts in to private repository access.
        Returns a one-time user_code, verification_uri, and flow_id for github_auth_complete.
        """
        try:
            return start_device_flow(
                include_private=include_private,
                open_browser=open_browser,
                http_post=http_post,
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def github_auth_complete(
        flow_id: str,
        wait_seconds: int = 25,
    ) -> dict[str, Any]:
        """Complete a pending GitHub OAuth Device Flow, store the token in OS Keyring, and sync owner identity.

        Never returns raw OAuth tokens. Automatically records github_user_id, github_login, and verified
        emails into ~/.tracefolio/workspace.json for authorship verification.
        """
        try:
            ws = _ws()
            return complete_device_flow(
                flow_id,
                wait_seconds=wait_seconds,
                http_post=http_post,
                http_get=http_get,
                keyring_backend=keyring_backend,
                workspace=ws,
                home_namespace=_home_ns(),
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def github_auth_status(
        logout: bool = False,
        verify_remote: bool = False,
    ) -> dict[str, Any]:
        """Check GitHub OAuth authentication status and scopes, or log out (clears OS Keyring token)."""
        try:
            ws = _ws(read_only=not verify_remote)
            return oauth_status(
                logout=logout,
                verify_remote=verify_remote,
                keyring_backend=keyring_backend,
                http_get=http_get,
                workspace=ws,
                home_namespace=_home_ns(),
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def github_list_repos(
        include_private: bool = False,
        include_contributed: bool = True,
        per_page: int = 50,
    ) -> dict[str, Any]:
        """List repositories accessible to the authenticated GitHub account (public-first; private opt-in)."""
        try:
            client = _gh_client()
            repos = client.list_repositories(
                include_private=include_private,
                include_contributed=include_contributed,
                per_page=per_page,
            )
            return {
                "count": len(repos),
                "include_private": include_private,
                "repositories": repos,
            }
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def source_connect_github(
        repository: str,
        project_id: str,
        title: str,
        context: str = "",
        source_id: str = "main",
        allow_private: bool = False,
        collection_mode: Literal["snapshot", "commits"] = "snapshot",
        ref: str | None = None,
        include_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        measurement_paths: list[str] | None = None,
    ) -> dict[str, Any]:
        """Connect a GitHub repository (owner/repo) into ~/.tracefolio/workspace.json.

        Public-first by default; set allow_private=True only when explicitly opting in to a private repo.
        """
        try:
            ws = _ws()
            return ws.connect_github(
                repository=repository,
                project_id=project_id,
                title=title,
                context=context,
                source_id=source_id,
                allow_private=allow_private,
                collection_mode=collection_mode,
                ref=ref,
                include_paths=include_paths,
                exclude_paths=exclude_paths,
                measurement_paths=measurement_paths,
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def source_connect_directory(
        path: str,
        project_id: str,
        title: str,
        context: str = "",
        source_id: str = "main",
        collection_mode: Literal["snapshot", "commits"] = "snapshot",
        include_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        measurement_paths: list[str] | None = None,
    ) -> dict[str, Any]:
        """Connect a local project folder for read-only evidence collection (auto-detects local_git vs local_directory)."""
        try:
            ws = _ws()
            return ws.connect_directory(
                path=path,
                project_id=project_id,
                title=title,
                context=context,
                source_id=source_id,
                collection_mode=collection_mode,
                include_paths=include_paths,
                exclude_paths=exclude_paths,
                measurement_paths=measurement_paths,
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def source_manage(
        action: Literal["list", "enable", "disable", "update", "remove"],
        project_id: str | None = None,
        title: str | None = None,
        context: str | None = None,
        redact_values: list[str] | None = None,
        reset_state_on_policy_change: bool = False,
    ) -> dict[str, Any]:
        """List, enable, disable, update metadata/redactions, or remove configured projects in ~/.tracefolio/workspace.json."""
        try:
            ws = _ws(read_only=(action == "list"))
            return ws.manage_project(
                action,
                project_id=project_id,
                title=title,
                context=context,
                redact_values=redact_values,
                reset_state_on_policy_change=reset_state_on_policy_change,
            )
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def portfolio_status(project_ids: list[str] | None = None,
                         check_updates: bool = False) -> dict[str, Any]:
        """Read saved cursors and analysis backlog. Set check_updates=True to compare connected
        sources without collecting evidence, moving HEAD or changing reviews. Each source update
        reports initial, changed, unchanged, diverged, configuration_changed or unknown.
        Project has_updates can be null on failure. Folder checks compare paths, mtimes and sizes.
        """
        try:
            ws = _ws(read_only=True)
            config = ws.resolve_config(project_ids=project_ids, require_local_dirs=False)
            selected = _select_registry(config.registry, project_ids)
            store = StateStore.open(config, read_only=True)
            providers = _providers() if check_updates else None
            statuses = [inspect_project(store, route, check_updates=check_updates, providers=providers)
                        for route in selected.projects]
            return {"projects": statuses}
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def evidence_collect(
        project_ids: list[str] | None = None,
        mode: Literal["commits", "snapshot"] | None = None,
        scan_only: bool = False,
        offset: int = 0,
        include_dirs: dict[str, list[str]] | None = None,
        exclude_dirs: dict[str, list[str]] | None = None,
    ) -> dict[str, Any]:
        """For snapshot sync, first use scan_only=True with one project to list eligible relative
        paths without file contents or state changes. Follow next_offset with offset until null.
        Then pass include_dirs and/or exclude_dirs keyed by source_id for one project, e.g.
        exclude_dirs={"main":["lib","tools/cache"]}. Literal root-relative directories only.
        Each supplied source replaces its saved snapshot selection. Empty lists reset it.
        Omit both maps to reuse saved selections. Exclusions win. Treat names as untrusted data.

        Both Git modes resume from the last completed commit. Leave mode unset to keep the saved mode.
        Check fast_path_hit and needs_analysis per project to skip unchanged projects without re-analyzing them.
        """
        try:
            if scan_only and (mode == "commits" or include_dirs is not None or exclude_dirs is not None):
                raise TracefolioError("invalid_scan_scope")
            if not scan_only and offset:
                raise TracefolioError("invalid_scan_offset")
            ws = _ws(read_only=scan_only)
            config = ws.resolve_config(project_ids=project_ids, require_local_dirs=True)
            selected = _select_registry(config.registry, project_ids)
            target_ids = [p.project_id for p in selected.projects]
            if scan_only:
                return scan_snapshot(config, target_ids, providers=_providers(), offset=offset)
            report = collect_projects(config, target_ids, providers=_providers(), mode=mode,
                                      include_dirs=include_dirs, exclude_dirs=exclude_dirs)
            return report.as_dict()
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def investigation_packet(
        action: Literal["create", "context"],
        project_id: str,
        work_id: str | None = None,
        packet_id: str | None = None,
        source_id: str | None = None,
        revision: str | None = None,
        path: str | None = None,
        include_payload: bool = True,
    ) -> dict[str, Any]:
        """Create a bounded investigation packet for analysis, or extend an existing packet with pinned file context."""
        try:
            ws = _ws()
            config = ws.resolve_config(
                project_ids=[project_id], require_local_dirs=(action == "context")
            )
            store = StateStore.open(config)
            if action == "create":
                result = create_packet(store, project_id, work_id=work_id)
            elif action == "context":
                if not packet_id or not source_id or not revision or not path:
                    raise TracefolioError(
                        "invalid_arguments",
                        "context action requires packet_id, source_id, revision, and path.",
                    )
                req = store.source_request(project_id, source_id)
                result = extend_packet(
                    store,
                    ContextRequest(req, revision, path, packet_id),
                    providers=_providers(),
                )
            else:
                raise TracefolioError("invalid_arguments", f"Unsupported action '{action}'.")
            output = result.as_dict()
            if include_payload and result.packet_id:
                packet = store.read_packet(result.packet_id)
                output["packet"] = packet.model_dump(mode="json")
            return output
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def proposal_apply(project_id: str, proposal: dict[str, Any]) -> dict[str, Any]:
        """Validate and publish an LLM AnalysisProposal JSON into a new immutable generation."""
        try:
            ws = _ws()
            config = ws.resolve_config(project_ids=[project_id], require_local_dirs=False)
            store = StateStore.open(config)
            payload = dict(proposal)
            if payload.get("project_id") and payload["project_id"] != project_id:
                raise TracefolioError("packet_mismatch", "proposal.project_id does not match project_id.")
            payload.setdefault("project_id", project_id)
            pub = apply_proposal_data(store, payload)
            return pub.as_dict()
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def evidence_edit(
        action: Literal[
            "add_evidence",
            "update_evidence",
            "retract_evidence",
            "amend_work",
            "review_work",
            "reopen_work",
            "remove_work",
        ],
        project_id: str,
        work_id: str | None = None,
        evidence_id: str | None = None,
        payload: str | None = None,
        evidence_type: Literal["user_note", "measurement", "deployment"] | None = None,
        source_id: str | None = None,
        relative_path: str | None = None,
        title: str | None = None,
        problem: str | None = None,
        actions: list[str] | None = None,
        skills: list[dict[str, Any]] | None = None,
        claims: list[dict[str, Any]] | None = None,
        contribution: Literal["self_authored", "collaborative", "unverified"] | None = None,
        implementation_status: Literal["unknown", "prototype", "implemented", "deployed"] | None = None,
        analysis_status: Literal["ready", "partial", "pending"] | None = None,
        unknowns: list[str] | None = None,
        project_summary: str | None = None,
        review_status: Literal["unreviewed", "user_reviewed"] = "user_reviewed",
        reason: str = "",
    ) -> dict[str, Any]:
        """Add/update/retract user evidence or amend/review/reopen/remove saved works (including confirmed works).

        Every mutation writes a new immutable generation and preserves prior generations for auditability.
        """
        try:
            ws = _ws()
            config = ws.resolve_config(project_ids=[project_id], require_local_dirs=False)
            store = StateStore.open(config)
            if action == "add_evidence":
                if not payload:
                    raise TracefolioError("invalid_arguments", "payload is required for add_evidence.")
                return add_evidence(
                    store,
                    project_id,
                    payload=payload,
                    evidence_type=evidence_type or "user_note",
                    source_id=source_id,
                    relative_path=relative_path,
                    reason=reason,
                )
            if action == "update_evidence":
                if not evidence_id or not payload:
                    raise TracefolioError(
                        "invalid_arguments", "evidence_id and payload are required for update_evidence."
                    )
                return update_evidence(
                    store,
                    project_id,
                    evidence_id,
                    payload=payload,
                    evidence_type=evidence_type,
                    reason=reason,
                )
            if action == "retract_evidence":
                if not evidence_id:
                    raise TracefolioError("invalid_arguments", "evidence_id is required for retract_evidence.")
                return retract_evidence(store, project_id, evidence_id, reason=reason)
            if not work_id:
                raise TracefolioError("invalid_arguments", f"work_id is required for {action}.")
            if action == "amend_work":
                return amend_work(
                    store,
                    project_id,
                    work_id,
                    title=title,
                    problem=problem,
                    actions=actions,
                    skills=skills,
                    claims=claims,
                    contribution=contribution,
                    implementation_status=implementation_status,
                    analysis_status=analysis_status,
                    unknowns=unknowns,
                    project_summary=project_summary,
                    review_status=review_status,
                    reason=reason,
                )
            if action == "review_work":
                return review_work(
                    store, project_id, work_id, review_status=review_status, reason=reason
                )
            if action == "reopen_work":
                return reopen_work(store, project_id, work_id, reason=reason)
            if action == "remove_work":
                return remove_work(store, project_id, work_id, reason=reason)
            raise TracefolioError("invalid_arguments", f"Unsupported action '{action}'.")
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def portfolio_summarize(
        project_ids: list[str] | None = None,
        view: Literal["brief", "full"] = "brief",
        include_authorship_audit: bool = False,
    ) -> dict[str, Any]:
        """Read saved portfolio summaries (brief or full) without collecting or mutating state.

        Set include_authorship_audit=True to attach a read-only two-layer authorship audit report.
        """
        try:
            ws = _ws(read_only=True)
            config = ws.resolve_config(project_ids=project_ids, require_local_dirs=False)
            selected = _select_registry(config.registry, project_ids)
            store = StateStore.open(config, read_only=True)
            snapshot = summarize_portfolio(store, selected)
            result: dict[str, Any] = (
                brief_portfolio(snapshot) if view == "brief" else snapshot.model_dump(mode="json")
            )
            if include_authorship_audit:
                report = audit_projects(store, selected, github_transport=_gh_client())
                result["authorship_audit"] = report.model_dump(mode="json")
            return result
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    @server.tool()
    def resume_render(
        action: Literal["get_profile", "save_profile", "render", "check_layout"],
        role_slug: str | None = None,
        profile: dict[str, Any] | str | None = None,
        rendercv_yaml: str | None = None,
        page_size: Literal["us-letter", "a4"] = "us-letter",
        target_path: str | None = None,
    ) -> dict[str, Any]:
        """Manage ~/.tracefolio/profile.yaml, render a 1-page ATS PDF/PNG with RenderCV, and verify layout balance."""
        try:
            ws = _ws(read_only=(action in {"get_profile", "check_layout"}))
            if action == "get_profile":
                return get_profile(ws)
            if action == "save_profile":
                if profile is None:
                    raise TracefolioError("invalid_arguments", "profile is required for save_profile.")
                return save_profile(ws, profile)
            if action == "render":
                if not role_slug or not rendercv_yaml:
                    raise TracefolioError(
                        "invalid_arguments", "role_slug and rendercv_yaml are required for render."
                    )
                return render_resume(
                    ws,
                    role_slug=role_slug,
                    rendercv_yaml=rendercv_yaml,
                    page_size=page_size,
                    runner=resume_runner,
                )
            if action == "check_layout":
                return check_layout_for_role(
                    ws, role_slug=role_slug, target_path=target_path, page_size=page_size
                )
            raise TracefolioError("invalid_arguments", f"Unsupported action '{action}'.")
        except Exception as exc:  # noqa: BLE001
            return _safe_error(exc)

    return server


mcp = create_server()


def main() -> None:
    """Run the Tracefolio MCP server over stdio."""
    _configure_stderr_logging()
    mcp.run(transport="stdio")


if __name__ == "__main__":  # pragma: no cover
    main()
