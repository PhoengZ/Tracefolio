import hashlib
import os
from datetime import datetime
from pathlib import Path

from ..contracts.common import to_utc, utc_now
from ..contracts.evidence import CollectionResult, ContextResult, SourceCursor
from ..errors import TracefolioError
from ..privacy import mandatory_allowed, path_allowed, resolve_allowed_path
from .base import (
    ContextRequest,
    SourceRequest,
    coverage,
    digest,
    evidence,
    is_permanent_content_error,
)
from .notebooks import normalize_text
from .pdfs import is_document_artifact

# Racy-filesystem margin (2s): only trust (mtime_ns, size) fast-skip when a file's
# mtime is safely older than the previous observation timestamp.
_RACY_MARGIN_NS = 2_000_000_000


def _parse_utc_ns(raw: str | None) -> int | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return int(dt.timestamp() * 1_000_000_000)
    except ValueError:
        return None


def _safe_stat_pair(root: str, path: str) -> list[int] | None:
    try:
        st = resolve_allowed_path(Path(root), path).stat()
        return [st.st_mtime_ns, st.st_size]
    except (OSError, TracefolioError):
        return None


def _directory_mtime_bounds(root: str, paths) -> tuple[str | None, str | None, str | None]:
    mtimes: list[str] = []
    base = Path(root)
    for rel in paths:
        try:
            ts = to_utc((base / rel).stat().st_mtime)
            if ts:
                mtimes.append(ts)
        except OSError:
            continue
    if not mtimes:
        return None, None, None
    return min(mtimes), max(mtimes), "filesystem_mtime"


class LocalDirectoryProvider:
    def check_updates(self, req, cursor):
        paths = self.scan_paths(req)
        if not cursor.head:
            return {"status": "initial", "file_count": len(paths)}
        stats = {path: _safe_stat_pair(req.locator, path) for path in paths}
        if any(pair is None for pair in stats.values()):
            raise TracefolioError("unstable_observation", exit_code=3)
        changed = sorted(p for p in stats.keys() | cursor.file_stats.keys()
                         if stats.get(p) != cursor.file_stats.get(p))
        return {"status": "changed" if changed else "unchanged", "method": "mtime_size",
                "paths": changed[:200], "path_count": len(changed), "truncated": len(changed) > 200}

    def scan_paths(self, req: SourceRequest) -> list[str]:
        walked = []
        def walk_failed(_error):
            raise TracefolioError("directory_scan_failed", exit_code=3)

        for current, directories, files in os.walk(
            req.locator, followlinks=False, onerror=walk_failed,
        ):
            relative = Path(current).relative_to(req.locator)
            directories[:] = sorted(d for d in directories
                if req.snapshot_scope.descend((relative / d).as_posix())
                and mandatory_allowed((relative / d / "scope").as_posix())
                and not (Path(current) / d).is_symlink()
                and not (hasattr(Path(current) / d, "is_junction")
                         and (Path(current) / d).is_junction()))
            for name in files:
                path = (relative / name).as_posix()
                if req.snapshot_path(path) and not (Path(current) / name).is_symlink():
                    walked.append(path)
        return sorted(walked)

    def __init__(self):
        self._last_stat: list[int] | None = None

    def _read(self, req, path, remaining=None):
        self._last_stat = None
        target = resolve_allowed_path(Path(req.locator), path)
        limit = (req.limits.max_notebook_bytes if is_document_artifact(path)
                 else req.limits.max_text_file_bytes)
        try:
            before = target.stat()
            if not req.full_snapshot and remaining is not None and before.st_size > remaining:
                raise TracefolioError("source_byte_budget", exit_code=3)
            if not req.full_snapshot and before.st_size > limit:
                raise TracefolioError("content_budget", exit_code=3)
            read_cap = before.st_size if req.full_snapshot else limit
            with target.open("rb") as handle:
                raw = handle.read(read_cap + 1)
            after = target.stat()
            if (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size):
                raise TracefolioError("unstable_observation", exit_code=3)
            self._last_stat = [after.st_mtime_ns, after.st_size]
            text, metadata = normalize_text(raw, path, req.limits, full_content=req.full_snapshot)
            return text, metadata, len(raw)
        except FileNotFoundError:
            raise TracefolioError("source_missing", exit_code=3) from None
        except OSError:
            raise TracefolioError("source_read_failed", exit_code=3) from None

    def read_context(self, request: ContextRequest) -> ContextResult:
        req = request.source_request
        if not path_allowed(request.path, req.source.include_paths, req.source.exclude_paths):
            raise TracefolioError("context_out_of_scope")
        text, metadata, _ = self._read(req, request.path)
        revision = "sha256:" + hashlib.sha256(text.encode()).hexdigest()
        if revision != request.revision:
            raise TracefolioError("context_revision_changed")
        return ContextResult(evidence=[evidence(req, revision, request.path, text,
                                               origin="context", **metadata)],
                             coverage=coverage(req, revision, True))

    def collect_source(self, req: SourceRequest, previous: SourceCursor | None) -> CollectionResult:
        previous = previous or SourceCursor()
        verification = list(previous.verification_pending)
        resumed = bool(previous.target is not None or previous.pending or verification)
        if resumed:
            names = list(previous.pending)
            inventory = dict(previous.inventory)
            baseline = dict(previous.baseline)
            skipped = dict(previous.skipped)
            file_stats = dict(previous.file_stats)
        else:
            walked = self.scan_paths(req)
            prev_obs_ns = _parse_utc_ns(previous.observed_at)
            names = []
            inventory = {}
            skipped = {}
            file_stats = {}
            baseline = dict(previous.inventory)
            for path in walked:
                stat_pair = _safe_stat_pair(req.locator, path)
                prev_stat = previous.file_stats.get(path)
                can_fast_skip = (
                    stat_pair is not None
                    and prev_stat is not None
                    and len(prev_stat) == 2
                    and prev_stat[0] == stat_pair[0]
                    and prev_stat[1] == stat_pair[1]
                    and prev_obs_ns is not None
                    and (prev_obs_ns - stat_pair[0]) >= _RACY_MARGIN_NS
                    and (path in previous.inventory or path in previous.skipped)
                )
                if can_fast_skip:
                    file_stats[path] = stat_pair
                    if path in previous.inventory:
                        inventory[path] = previous.inventory[path]
                    if path in previous.skipped:
                        skipped[path] = previous.skipped[path]
                else:
                    names.append(path)
            verification = []
        selected = names if req.full_snapshot else names[:req.limits.max_files_per_source]
        records, retry, limitations, invalidated = [], [], [], []
        deletions = set()

        def removed(path):
            last = inventory.pop(path, None) or baseline.get(path)
            file_stats.pop(path, None)
            was_skipped = skipped.pop(path, None) is not None or path in previous.skipped
            if last and not was_skipped and path not in deletions:
                records.append(evidence(req, "deleted-" + last, path,
                                        "File deleted from source snapshot."))
                invalidated.append(path)
                deletions.add(path)

        total = 0
        for path in selected:
            try:
                text, metadata, size = self._read(
                    req, path, remaining=req.limits.max_total_source_bytes - total)
                total += size
                if not req.full_snapshot and total > req.limits.max_total_source_bytes:
                    raise TracefolioError("source_byte_budget", exit_code=3)
                content_hash = hashlib.sha256(text.encode()).hexdigest()
                inventory[path] = content_hash
                skipped.pop(path, None)
                stat_pair = self._last_stat or _safe_stat_pair(req.locator, path)
                if stat_pair is not None:
                    file_stats[path] = stat_pair
                if path not in verification:
                    verification.append(path)
                if baseline.get(path) != content_hash:
                    records.append(evidence(req, "sha256:" + content_hash, path, text, **metadata))
                    invalidated.append(path)
            except TracefolioError as error:
                if error.code == "source_missing":
                    removed(path)
                    continue
                if is_permanent_content_error(error.code):
                    skipped[path] = error.code
                    limitations.append(error.code)
                    stat_pair = _safe_stat_pair(req.locator, path)
                    if stat_pair is not None:
                        file_stats[path] = stat_pair
                    continue
                retry.append(path)
                limitations.append(error.code)
        pending = retry + names[len(selected):]
        if not pending and verification:
            # Verify only files read during this scan cycle (unchanged fast-skipped files
            # were already verified in a prior complete run).
            slots = req.limits.max_files_per_source - len(selected)
            remaining_verification = []
            for index, path in enumerate(verification):
                if not req.full_snapshot and index >= slots:
                    remaining_verification = verification[index:]
                    limitations.append("verification_pending")
                    break
                if path not in inventory:
                    continue
                try:
                    verified, _, size = self._read(
                        req, path, remaining=req.limits.max_total_source_bytes - total)
                    total += size
                    if hashlib.sha256(verified.encode()).hexdigest() != inventory[path]:
                        raise TracefolioError("unstable_observation", exit_code=3)
                except TracefolioError as error:
                    if error.code == "source_missing":
                        removed(path)
                        continue
                    if error.code == "source_byte_budget":
                        remaining_verification = verification[index:]
                        limitations.append(error.code)
                        break
                    if is_permanent_content_error(error.code):
                        inventory.pop(path, None)
                        skipped[path] = error.code
                        limitations.append(error.code)
                        continue
                    pending.append(path)
                    limitations.append(error.code)
                    # Refresh this file, then verify the new inventory again.
                    break
            verification = remaining_verification
        complete = not pending and not verification
        if complete:
            for deleted_path in sorted(baseline.keys() - inventory.keys()):
                if deleted_path in deletions or deleted_path in skipped or deleted_path in previous.skipped:
                    continue
                records.append(evidence(req, "deleted-" + baseline[deleted_path], deleted_path,
                                        "File deleted from source snapshot."))
                invalidated.append(deleted_path)
            limitations.extend(sorted(set(skipped.values())))
        else:
            limitations.append("pending_files")
        revision = "sha256:" + digest(inventory)
        first_at, last_at, activity_src = _directory_mtime_bounds(req.locator, sorted(inventory))
        if not complete:
            bounds = [d for d in (previous.first_activity_at, previous.last_activity_at,
                                  first_at, last_at) if d]
            first_at = min(bounds) if bounds else None
            last_at = max(bounds) if bounds else None
            activity_src = activity_src or previous.activity_source
        fast_path = bool(
            not resumed and not selected and not records and complete and previous.head is not None
        )
        cursor = SourceCursor(
            fingerprint=previous.fingerprint,
            head=previous.head if not complete else revision,
            target=revision if not complete else None, pending=pending,
            verification_pending=verification,
            inventory=inventory, baseline=baseline if not complete else {},
            skipped=skipped, file_stats=file_stats,
            observed_at=utc_now(),
            first_activity_at=first_at,
            last_activity_at=last_at,
            activity_source=activity_src,
        )
        return CollectionResult(
            evidence=records, cursor=cursor,
            coverage=coverage(req, revision, not limitations, limitations),
            invalidated_paths=invalidated, changed=bool(records), fast_path=fast_path,
        )

