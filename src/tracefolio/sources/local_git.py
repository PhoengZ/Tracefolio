import os
import subprocess
from pathlib import Path

from ..authorship import (
    classify_commit_attribution,
    update_local_git_paths_incremental,
)
from ..contracts.common import to_utc
from ..contracts.evidence import CollectionResult, ContextResult, SourceCursor
from ..errors import TracefolioError
from ..privacy import path_allowed, safe_relative
from .base import (
    ContextRequest,
    SourceRequest,
    coverage,
    evidence,
    is_permanent_content_error,
)
from .changes import FileChange, collect_deltas
from .notebooks import normalize_text


def git(request: SourceRequest, *args: str, optional=False) -> bytes | None:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0")
    try:
        result = subprocess.run(
            ["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false",
             "-c", "diff.external=", "-c", "core.quotepath=false", "-C", request.locator, *args],
            env=env, capture_output=True, timeout=30, check=False,
        )
        if result.returncode:
            if optional:
                return None
            raise TracefolioError("git_read_failed", exit_code=4)
        return result.stdout
    except (OSError, subprocess.SubprocessError):
        raise TracefolioError("git_read_failed", exit_code=4) from None


class LocalGitProvider:
    def _require_root(self, req):
        top = git(req, "rev-parse", "--show-toplevel").decode("utf-8", "replace").strip()
        if Path(top).resolve() != Path(req.locator).resolve():
            raise TracefolioError("git_root_required",
                                  "Bind the repository root and narrow scope using include paths.")

    def _blob(self, req, revision, path):
        if revision is None:
            return "", {}
        safe_relative(path)
        spec = f"{revision}:{path}"
        if git(req, "cat-file", "-e", spec, optional=True) is None:
            return "", {}
        mode = git(req, "ls-tree", revision, "--", path) or b""
        if mode.startswith(b"120000"):
            raise TracefolioError("symlink_not_followed", exit_code=3)
        raw = git(req, "cat-file", "blob", spec)
        return normalize_text(raw, path, req.limits, full_content=True)

    def text_at(self, req, revision, path):
        if not path_allowed(path, req.source.include_paths, req.source.exclude_paths):
            raise TracefolioError("context_out_of_scope")
        self._require_root(req)
        return self._blob(req, revision, path)[0]

    def read_context(self, request: ContextRequest) -> ContextResult:
        req = request.source_request
        if not path_allowed(request.path, req.source.include_paths, req.source.exclude_paths):
            raise TracefolioError("context_out_of_scope")
        self._require_root(req)
        text, metadata = self._blob(req, request.revision, request.path)
        return ContextResult(
            evidence=[evidence(req, request.revision, request.path, text, origin="context",
                               **metadata)],
            coverage=coverage(req, request.revision, True),
        )

    def _snapshot_blob(self, req: SourceRequest, revision: str, path: str):
        safe_relative(path)
        raw = git(req, "cat-file", "blob", f"{revision}:{path}")
        return normalize_text(raw, path, req.limits, full_content=True)

    def _activity_bounds(self, req: SourceRequest, target: str,
                         previous: SourceCursor) -> tuple[str | None, str | None, str | None]:
        candidates: list[str] = [
            d for d in (previous.first_activity_at, previous.last_activity_at) if d
        ]
        head_raw = git(req, "show", "-s", "--format=%aI", target, optional=True)
        if head_raw:
            head_dt = to_utc(head_raw.decode("utf-8", "replace").strip())
            if head_dt:
                candidates.append(head_dt)
        roots_raw = git(req, "rev-list", "--max-parents=0", "--format=%aI", target, optional=True)
        if roots_raw:
            for line in roots_raw.decode("utf-8", "replace").splitlines():
                if line.startswith("commit "):
                    continue
                parsed = to_utc(line)
                if parsed:
                    candidates.append(parsed)
        if not candidates:
            return previous.first_activity_at, previous.last_activity_at, previous.activity_source
        return min(candidates), max(candidates), "git_commit_dates"

    def _resolve_head(self, req):
        self._require_root(req)
        return git(req, "rev-parse", "--verify", "--end-of-options",
                   f"{req.source.ref or 'HEAD'}^{{commit}}").decode().strip()

    def _changed_blobs(self, req, base, target):
        """Return the new blob IDs for the net delta, with None for removals."""
        raw = git(req, "diff", "--raw", "--no-abbrev", "-z", "--no-renames",
                  "--no-ext-diff", "--no-textconv", base, target, "--")
        fields = raw.decode("utf-8", "replace").split("\0")
        changed = {}
        for header, path in zip(fields[:-1:2], fields[1::2], strict=True):
            if not req.snapshot_path(path):
                continue
            _, mode, _, sha, _ = header.split()
            changed[path] = sha if mode.startswith("100") else None
        return changed

    def check_updates(self, req, cursor):
        current = self._resolve_head(req)
        if current == cursor.head:
            return {"status": "unchanged", "current_head": current, "commit_count": 0,
                    "paths": [], "path_count": 0}
        info = {"current_head": current}
        if not cursor.head:
            return {**info, "status": "initial"}
        if git(req, "merge-base", "--is-ancestor", cursor.head, current, optional=True) is None:
            return {**info, "status": "diverged"}
        count = int(git(req, "rev-list", "--count", f"{cursor.head}..{current}"))
        paths = sorted(self._changed_blobs(req, cursor.head, current))
        return {**info, "status": "changed", "commit_count": count,
                "paths": paths[:200], "path_count": len(paths), "truncated": len(paths) > 200}

    def _snapshot_tree(self, req, target):
        raw_tree = git(req, "ls-tree", "-r", "-z", target).decode("utf-8", "replace").split("\0")
        tree_blobs: dict[str, str] = {}
        limitations: list[str] = []
        for entry in raw_tree:
            if not entry or "\t" not in entry:
                continue
            header, path = entry.split("\t", 1)
            if not req.snapshot_path(path):
                continue
            parts = header.split()
            if len(parts) < 3:
                continue
            mode, _, blob_sha = parts[0], parts[1], parts[2]
            if parts[1] != "blob":
                continue
            if mode == "120000":
                limitations.append("symlink_not_followed")
                continue
            tree_blobs[path] = blob_sha
        return tree_blobs, limitations

    def scan_paths(self, req: SourceRequest) -> list[str]:
        current = self._resolve_head(req)
        blobs, _ = self._snapshot_tree(req, current)
        return sorted(blobs)

    def _collect_snapshot(self, req: SourceRequest,
                          previous: SourceCursor | None) -> CollectionResult:
        previous = previous or SourceCursor()
        current = self._resolve_head(req)
        if (previous.head == current and not previous.pending and not previous.target
                and previous.snapshot_scope == req.snapshot_scope):
            cursor = previous
            if previous.first_activity_at is None or previous.last_activity_at is None:
                first_at, last_at, src = self._activity_bounds(req, current, previous)
                if first_at or last_at:
                    cursor = previous.model_copy(update={
                        "first_activity_at": first_at,
                        "last_activity_at": last_at,
                        "activity_source": src,
                    })
            skipped_lims = sorted(set(cursor.skipped.values()))
            return CollectionResult(
                cursor=cursor,
                coverage=coverage(req, current, not skipped_lims, skipped_lims),
                fast_path=True,
            )
        target = previous.target if (previous.target and previous.pending) else current
        limitations = []
        baseline = dict(previous.baseline if (previous.target == target and previous.pending)
                        else previous.inventory)
        # A commits cursor has the completed SHA but no per-file inventory.
        # Read its tree metadata once to recognize deletions across mode switches.
        base_available = (previous.head and not previous.target
                          and git(req, "cat-file", "-e", previous.head, optional=True) is not None)
        if base_available and not baseline:
            before, _ = self._snapshot_tree(req, previous.head)
            baseline = {p: sha for p, sha in before.items() if previous.snapshot_scope.allows(p)}
        if base_available and previous.snapshot_scope == req.snapshot_scope:
            tree_blobs = dict(baseline)
            for path, sha in self._changed_blobs(req, previous.head, target).items():
                if sha is None:
                    tree_blobs.pop(path, None)
                else:
                    tree_blobs[path] = sha
        else:
            tree_blobs, limitations = self._snapshot_tree(req, target)
        if previous.target == target and previous.pending:
            selected = [p for p in previous.pending if p in tree_blobs]
            inventory = dict(previous.inventory)
            skipped = {p: r for p, r in previous.skipped.items() if p in tree_blobs}
        else:
            selected = [p for p, sha in sorted(tree_blobs.items()) if baseline.get(p) != sha]
            inventory = {p: sha for p, sha in tree_blobs.items() if baseline.get(p) == sha}
            skipped = {
                p: r
                for p, r in previous.skipped.items()
                if p in tree_blobs and baseline.get(p) == tree_blobs[p]
            }

        if selected and req.owner_emails:
            path_attributions, authorship_mode = update_local_git_paths_incremental(
                req,
                previous.authorship_head,
                target,
                git,
                tree_paths=sorted(tree_blobs),
                selected_paths=selected,
                previous_mode=previous.authorship_mode,
                previous_attributions=previous.path_attributions,
            )
            authorship_head = target
        else:
            path_attributions = {
                p: v for p, v in previous.path_attributions.items() if p in tree_blobs
            }
            authorship_mode = previous.authorship_mode
            authorship_head = previous.authorship_head

        records, retry, invalidated = [], [], []
        for path in selected:
            try:
                text, metadata = self._snapshot_blob(req, target, path)
                attr = path_attributions.get(path, "unverified")
                records.append(evidence(req, target, path, text, origin="snapshot",
                                        attribution=attr, **metadata))
                inventory[path] = tree_blobs[path]
                skipped.pop(path, None)
                invalidated.append(path)
            except TracefolioError as error:
                limitations.append(error.code)
                if is_permanent_content_error(error.code):
                    inventory[path] = tree_blobs[path]
                    skipped[path] = error.code
                    continue
                retry.append(path)

        pending = retry
        if not pending:
            for deleted_path in sorted(baseline.keys() - tree_blobs.keys()):
                if deleted_path in previous.skipped:
                    continue
                deleted = git(req, "log", "-1", "--no-renames", "--diff-filter=D",
                              "--format=%H%n%B", target, "--", ":(literal)" + deleted_path,
                              optional=True)
                message = "File deleted from source snapshot."
                if deleted:
                    message += "\nDeletion commit: " + deleted.decode("utf-8", "replace").strip()
                records.append(evidence(req, target, deleted_path, message, origin="snapshot"))
                invalidated.append(deleted_path)
        else:
            limitations.append("pending_files")
        if target != current:
            limitations.append("head_changed")
        limitations.extend(sorted(set(skipped.values())))
        complete = not pending and not limitations
        first_at, last_at, activity_src = self._activity_bounds(req, target, previous)
        cursor = SourceCursor(
            fingerprint=previous.fingerprint,
            head=previous.head if pending else target,
            target=target if pending else None,
            pending=pending,
            inventory=inventory,
            baseline=baseline if pending else {},
            skipped=skipped,
            authorship_head=authorship_head,
            authorship_mode=authorship_mode,
            path_attributions=path_attributions,
            first_activity_at=first_at,
            last_activity_at=last_at,
            activity_source=activity_src,
        )
        return CollectionResult(
            evidence=records, cursor=cursor,
            coverage=coverage(req, target, complete, limitations),
            invalidated_paths=sorted(set(invalidated)),
            changed=bool(records),
        )

    def collect_source(self, req: SourceRequest, previous: SourceCursor | None) -> CollectionResult:
        if req.source.collection_mode == "snapshot":
            return self._collect_snapshot(req, previous)
        previous = previous or SourceCursor()
        current = self._resolve_head(req)
        warnings = []
        if previous.pending:
            target, remaining = previous.target, list(previous.pending)
        else:
            target = current
            base = previous.head
            if base == target:
                cursor = previous
                if previous.first_activity_at is None or previous.last_activity_at is None:
                    first_at, last_at, src = self._activity_bounds(req, target, previous)
                    if first_at or last_at:
                        cursor = previous.model_copy(update={
                            "first_activity_at": first_at,
                            "last_activity_at": last_at,
                            "activity_source": src,
                        })
                return CollectionResult(
                    cursor=cursor,
                    coverage=coverage(req, target, True),
                    fast_path=True,
                )
            if base and git(req, "merge-base", "--is-ancestor", base, target,
                            optional=True) is None:
                base = None
                warnings.append("history_reconciled")
            revision_range = f"{base}..{target}" if base else target
            remaining = git(req, "rev-list", "--topo-order", "--reverse",
                            revision_range).decode().splitlines()
        pending, limitations = [], []
        selected = remaining[:req.limits.max_commits_per_run]
        changes = []
        for sha in selected:
            meta = git(req, "show", "-s", "--format=%ae%n%P%n%B", sha).decode("utf-8", "replace")
            email, parents_line, message = meta.split("\n", 2)
            parents = parents_line.split()
            parent = parents[0] if parents else None
            attribution, _, _ = classify_commit_attribution(
                email,
                parent_count=len(parents),
                message=message,
                owner_emails=req.owner_emails,
            )
            delta_args = [parent, sha] if parent else ["--root", sha]
            raw_paths = git(req, "diff-tree", "--no-commit-id", "--name-status", "-r", "-z",
                            "-M", *delta_args).decode("utf-8", "replace").split("\0")
            commit_ok = True
            first_in_commit = True
            full_msg = message.strip()
            subject = full_msg.splitlines()[0] if full_msg else ""
            index = 0
            while index < len(raw_paths) - 1:
                status = raw_paths[index]
                if not status:
                    index += 1
                    continue
                if status.startswith(("R", "C")):
                    old_path, path = raw_paths[index + 1], raw_paths[index + 2]
                    index += 3
                else:
                    old_path = path = raw_paths[index + 1]
                    index += 2
                if not path_allowed(path, req.source.include_paths, req.source.exclude_paths):
                    continue
                try:
                    if old_path != path and not path_allowed(
                            old_path, req.source.include_paths, req.source.exclude_paths):
                        raise TracefolioError("rename_source_out_of_scope", exit_code=3)
                    label = "merge_context" if len(parents) > 1 else "commit"
                    msg_text = full_msg if first_in_commit else subject
                    first_in_commit = False
                    changes.append(FileChange(
                        sha, parent, path, old_path, status, f"{label}: {msg_text}", attribution,
                        patch="" if status == "R100" else None,
                    ))
                except TracefolioError as error:
                    commit_ok = False
                    limitations.append(error.code)
            if not commit_ok:
                pending.append(sha)
        records, paths, failed = collect_deltas(
            req, changes, lambda revision, path: self._blob(req, revision, path), limitations)
        pending = [sha for sha in selected if sha in failed or sha in pending]
        pending.extend(remaining[len(selected):])
        if pending:
            limitations.append("pending_commits")
        if target != current:
            limitations.append("head_changed")
        bounds_prev = SourceCursor() if "history_reconciled" in warnings else previous
        first_at, last_at, activity_src = self._activity_bounds(req, target, bounds_prev)
        cursor = SourceCursor(
            fingerprint=previous.fingerprint, head=previous.head if pending else target,
            target=target if pending else None, pending=pending,
            first_activity_at=first_at, last_activity_at=last_at, activity_source=activity_src,
        )
        return CollectionResult(evidence=records, cursor=cursor,
                                coverage=coverage(req, target, not limitations, limitations),
                                invalidated_paths=sorted(set(paths)), changed=bool(records),
                                warnings=warnings)

