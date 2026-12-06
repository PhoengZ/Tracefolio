"""User-home workspace manager for Tracefolio plugin state and dynamic sources."""

from __future__ import annotations

import hashlib
import json
import os
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Literal

from pydantic import ValidationError

from .contracts.routes import (
    DEFAULT_EXCLUDE_PATHS,
    REPOSITORY_RE,
    ProjectRoute,
    RouteRegistry,
    SourceRoute,
)
from .errors import TracefolioError
from .privacy import PrivacyPolicy, secure_private_root
from .private_config import ResolvedConfig, reject_links
from .state import logical_id

WORKSPACE_FILENAME = "workspace.json"
DEFAULT_INCLUDE_PATHS = ["**"]


def _validate_absolute_dir(raw_path: str | Path, *, allow_missing: bool = False) -> Path:
    path = Path(raw_path)
    if not path.is_absolute():
        raise TracefolioError("unsafe_root", "Path must be an absolute path.")
    reject_links(path)
    try:
        resolved = path.resolve()
    except OSError:
        raise TracefolioError("unsafe_root", "Could not resolve path safely.") from None
    home = Path.home().resolve()
    if resolved == Path(resolved.anchor) or resolved == home:
        raise TracefolioError("unsafe_root", "System root or user home root cannot be linked directly.")
    if not allow_missing and not resolved.is_dir():
        raise TracefolioError("unsafe_root", "Target directory does not exist.")
    return resolved


def resolve_tracefolio_home(explicit_home: str | Path | None = None) -> Path:
    """Resolve the user-local Tracefolio home directory (~/.tracefolio or TRACEFOLIO_HOME)."""
    raw = explicit_home or os.environ.get("TRACEFOLIO_HOME")
    if raw:
        return _validate_absolute_dir(raw, allow_missing=True)
    home = Path.home().resolve() / ".tracefolio"
    reject_links(home)
    return home


def _atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex)
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except OSError:
        raise TracefolioError("state_write_failed", exit_code=4) from None
    finally:
        if temp.exists():
            temp.unlink()


class Workspace:
    """Manages ~/.tracefolio/workspace.json, state/, profile.yaml, and resumes/."""

    def __init__(self, home: Path):
        self.home = home
        self.config_path = home / WORKSPACE_FILENAME
        self.state_root = home / "state"
        self.profile_path = home / "profile.yaml"
        self.resumes_dir = home / "resumes"

    @classmethod
    def open(cls, home: str | Path | None = None, *, read_only: bool = False) -> Workspace:
        resolved = resolve_tracefolio_home(home)
        if not read_only:
            secure_private_root(resolved)
        ws = cls(resolved)
        if not read_only and not ws.config_path.exists():
            ws.save(RouteRegistry(state_dir_env=None, projects=[]))
        return ws

    @contextmanager
    def _lock(self):
        lock_dir = self.home / ".workspace.lock"
        self.home.mkdir(parents=True, exist_ok=True)
        try:
            lock_dir.mkdir()
        except FileExistsError:
            raise TracefolioError(
                "workspace_locked",
                "Another operation is modifying workspace configuration.",
                exit_code=3,
            ) from None
        try:
            yield
        finally:
            if lock_dir.exists():
                lock_dir.rmdir()

    def load(self) -> RouteRegistry:
        if not self.config_path.exists():
            return RouteRegistry(state_dir_env=None, projects=[])
        try:
            raw = self.config_path.read_text(encoding="utf-8")
            return RouteRegistry.model_validate_json(raw)
        except (OSError, ValidationError):
            raise TracefolioError("invalid_config", "Workspace configuration is invalid.") from None

    def save(self, registry: RouteRegistry) -> None:
        secure_private_root(self.home)
        _atomic_write_json(self.config_path, registry.model_dump(mode="json"))

    def resolve_config(
        self,
        *,
        project_ids: list[str] | None = None,
        require_local_dirs: bool = True,
    ) -> ResolvedConfig:
        registry = self.load()
        state = self.state_root.resolve()
        reject_links(self.state_root)
        target_ids = set(project_ids) if project_ids is not None else None
        locators: dict[tuple[str, str], str] = {}
        private_values: list[str] = [str(self.home), str(state), str(self.config_path)]
        identities = [e.strip() for e in registry.owner.author_emails if e.strip()]
        private_values.extend(identities)
        extra_redactions = [v for v in registry.privacy.redact_values if len(v) >= 4]
        private_values.extend(extra_redactions)

        source_roots: list[Path] = []
        for project in registry.projects:
            if not project.enabled:
                continue
            must_exist = require_local_dirs and (
                target_ids is None or project.project_id in target_ids
            )
            for source in project.sources:
                if source.is_github:
                    value = source.repository or ""
                    if not REPOSITORY_RE.fullmatch(value) or value.split("/")[1] in {".", ".."}:
                        raise TracefolioError("invalid_repository")
                else:
                    if not source.root_path:
                        raise TracefolioError("missing_binding")
                    root = _validate_absolute_dir(source.root_path, allow_missing=not must_exist)
                    source_roots.append(root)
                    value = str(root)
                locators[(project.project_id, source.source_id)] = value
                private_values.extend((value, value.replace("\\", "/"), value.replace("/", "\\")))

        for root in source_roots:
            if (
                state.is_relative_to(root)
                or root.is_relative_to(state)
                or self.home.resolve().is_relative_to(root)
                or root.is_relative_to(self.home.resolve())
            ):
                raise TracefolioError(
                    "unsafe_root",
                    "Linked source directory must not overlap with Tracefolio workspace/state.",
                )

        epoch = "redaction-v2-" + hashlib.sha256(
            json.dumps(sorted(extra_redactions)).encode()
        ).hexdigest()
        policy = PrivacyPolicy(tuple(v for v in private_values if v), epoch)
        return ResolvedConfig(
            registry=registry,
            state_root=state,
            config_paths=[self.config_path],
            locators=locators,
            policy=policy,
            author_emails=frozenset(v.casefold() for v in identities),
            local_state_checkout=None,
            github_user_id=registry.owner.github_user_id,
            github_login=registry.owner.github_login,
        )

    def update_owner_identity(
        self,
        *,
        github_user_id: int | None = None,
        github_login: str | None = None,
        author_emails: list[str] | None = None,
        merge_emails: bool = True,
    ) -> dict:
        with self._lock():
            registry = self.load()
            owner = registry.owner.model_copy(deep=True)
            if github_user_id is not None:
                owner.github_user_id = github_user_id
            if github_login is not None:
                owner.github_login = github_login
            if author_emails is not None:
                clean = [e.strip().casefold() for e in author_emails if e and e.strip()]
                if merge_emails:
                    existing = [e.strip().casefold() for e in owner.author_emails if e.strip()]
                    owner.author_emails = sorted(set(existing) | set(clean))
                else:
                    owner.author_emails = sorted(set(clean))
            updated = registry.model_copy(update={"owner": owner})
            self.save(updated)
            return {
                "github_user_id": owner.github_user_id,
                "github_login": owner.github_login,
                "author_email_count": len(owner.author_emails),
            }

    def connect_directory(
        self,
        *,
        path: str,
        project_id: str,
        title: str,
        context: str = "",
        source_id: str = "main",
        collection_mode: Literal["snapshot", "commits"] = "snapshot",
        include_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        measurement_paths: list[str] | None = None,
    ) -> dict:
        logical_id(project_id)
        logical_id(source_id)
        clean_title = title.strip()
        if not clean_title:
            raise TracefolioError("invalid_arguments", "title must be non-empty.")
        root = _validate_absolute_dir(path)
        home_resolved = self.home.resolve()
        if root.is_relative_to(home_resolved) or home_resolved.is_relative_to(root):
            raise TracefolioError(
                "unsafe_root",
                "Cannot link a directory that overlaps with Tracefolio home.",
            )
        is_git = (root / ".git").exists()
        kind: Literal["local_git", "local_directory"] = "local_git" if is_git else "local_directory"
        effective_mode: Literal["snapshot", "commits"] = (
            collection_mode if is_git else "snapshot"
        )
        route_source = SourceRoute(
            source_id=source_id,
            kind=kind,
            collection_mode=effective_mode,
            root_path=str(root),
            include_paths=list(include_paths) if include_paths else list(DEFAULT_INCLUDE_PATHS),
            exclude_paths=(
                list(exclude_paths) if exclude_paths is not None else list(DEFAULT_EXCLUDE_PATHS)
            ),
            measurement_paths=list(measurement_paths) if measurement_paths else [],
        )
        return self._upsert_project_source(
            project_id=project_id,
            title=clean_title,
            context=context.strip(),
            default_context=f"Work from local directory for {clean_title}.",
            source=route_source,
        )

    def connect_github(
        self,
        *,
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
    ) -> dict:
        logical_id(project_id)
        logical_id(source_id)
        clean_title = title.strip()
        if not clean_title:
            raise TracefolioError("invalid_arguments", "title must be non-empty.")
        repo = repository.strip()
        if not REPOSITORY_RE.fullmatch(repo) or repo.split("/")[1] in {".", ".."}:
            raise TracefolioError("invalid_repository", "Expected GitHub repository in owner/repo format.")
        visibility: Literal["public", "private"] = "private" if allow_private else "public"
        route_source = SourceRoute(
            source_id=source_id,
            kind="github",
            collection_mode=collection_mode,
            visibility=visibility,
            repository=repo,
            ref=ref,
            include_paths=list(include_paths) if include_paths else list(DEFAULT_INCLUDE_PATHS),
            exclude_paths=(
                list(exclude_paths) if exclude_paths is not None else list(DEFAULT_EXCLUDE_PATHS)
            ),
            measurement_paths=list(measurement_paths) if measurement_paths else [],
        )
        return self._upsert_project_source(
            project_id=project_id,
            title=clean_title,
            context=context.strip(),
            default_context=f"Work from GitHub repository {repo}.",
            source=route_source,
        )

    def _upsert_project_source(
        self,
        *,
        project_id: str,
        title: str,
        context: str,
        default_context: str,
        source: SourceRoute,
    ) -> dict:
        with self._lock():
            registry = self.load()
            projects = [p.model_copy(deep=True) for p in registry.projects]
            existing = next((p for p in projects if p.project_id == project_id), None)
            if existing is None:
                project = ProjectRoute(
                    project_id=project_id,
                    title=title,
                    context=context or default_context,
                    enabled=True,
                    sources=[source],
                )
                projects.append(project)
                action = "created"
            else:
                existing.title = title or existing.title
                if context:
                    existing.context = context
                replaced = False
                for idx, old_src in enumerate(existing.sources):
                    if old_src.source_id == source.source_id:
                        existing.sources[idx] = source
                        replaced = True
                        break
                if not replaced:
                    existing.sources.append(source)
                action = "updated"
            updated = registry.model_copy(update={"projects": projects})
            self.save(updated)
            return {
                "status": action,
                "project_id": project_id,
                "source_id": source.source_id,
                "kind": source.kind,
                "visibility": source.visibility if source.is_github else None,
                "collection_mode": source.collection_mode,
            }

    def manage_project(
        self,
        action: Literal["list", "enable", "disable", "update", "remove"],
        *,
        project_id: str | None = None,
        title: str | None = None,
        context: str | None = None,
        redact_values: list[str] | None = None,
        reset_state_on_policy_change: bool = False,
    ) -> dict:
        if action == "list":
            registry = self.load()
            items = []
            for p in registry.projects:
                items.append({
                    "project_id": p.project_id,
                    "title": p.title,
                    "context": p.context,
                    "enabled": p.enabled,
                    "sources": [
                        {
                            "source_id": s.source_id,
                            "kind": s.kind,
                            "collection_mode": s.collection_mode,
                            "visibility": s.visibility if s.is_github else None,
                            "include_paths": s.include_paths,
                            "exclude_paths": s.exclude_paths,
                            "measurement_paths": s.measurement_paths,
                            "ref": s.ref,
                        }
                        for s in p.sources
                    ],
                })
            return {
                "project_count": len(items),
                "github_connected": registry.owner.github_user_id is not None,
                "github_login": registry.owner.github_login,
                "author_email_count": len(registry.owner.author_emails),
                "projects": items,
            }

        with self._lock():
            registry = self.load()
            archived_state_dir: str | None = None
            if redact_values is not None:
                clean_redacts = [v for v in redact_values if isinstance(v, str) and len(v) >= 4]
                next_redacts = sorted(set(registry.privacy.redact_values) | set(clean_redacts))
                if next_redacts != sorted(set(registry.privacy.redact_values)):
                    policy_file = self.state_root / "policy.json"
                    if policy_file.exists():
                        if not reset_state_on_policy_change:
                            raise TracefolioError(
                                "privacy_policy_changed",
                                "State already exists under a previous redaction policy. Pass "
                                "reset_state_on_policy_change=True to archive old state and start fresh "
                                "under the updated redaction policy.",
                            )
                        archive_name = f"state-archived-{uuid.uuid4().hex[:12]}"
                        archive_path = self.home / archive_name
                        os.replace(self.state_root, archive_path)
                        archived_state_dir = str(archive_path)
                    privacy = registry.privacy.model_copy(update={"redact_values": next_redacts})
                    registry = registry.model_copy(update={"privacy": privacy})
                if project_id is None and action == "update":
                    self.save(registry)
                    resp: dict = {
                        "status": "updated",
                        "redact_value_count": len(registry.privacy.redact_values),
                    }
                    if archived_state_dir:
                        resp["archived_state_dir"] = archived_state_dir
                    return resp

            if not project_id:
                raise TracefolioError("invalid_arguments", "project_id is required.")
            logical_id(project_id)
            projects = [p.model_copy(deep=True) for p in registry.projects]
            idx = next((i for i, p in enumerate(projects) if p.project_id == project_id), None)
            if idx is None:
                raise TracefolioError("unknown_project", f"Project '{project_id}' not found.")

            if action == "remove":
                projects.pop(idx)
                self.save(registry.model_copy(update={"projects": projects}))
                return {"status": "removed", "project_id": project_id}

            target = projects[idx]
            if action == "enable":
                target.enabled = True
            elif action == "disable":
                target.enabled = False
            elif action == "update":
                if title is not None:
                    if not title.strip():
                        raise TracefolioError("invalid_arguments", "title must be non-empty.")
                    target.title = title.strip()
                if context is not None:
                    if not context.strip():
                        raise TracefolioError("invalid_arguments", "context must be non-empty.")
                    target.context = context.strip()
            self.save(registry.model_copy(update={"projects": projects}))
            return {
                "status": action,
                "project_id": project_id,
                "enabled": target.enabled,
                "title": target.title,
            }
