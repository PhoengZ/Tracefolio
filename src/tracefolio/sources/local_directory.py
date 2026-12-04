import hashlib
import os
from pathlib import Path

from ..contracts.common import to_utc, utc_now
from ..contracts.evidence import CollectionResult, ContextResult, SourceCursor
from ..errors import TracefolioError
from ..privacy import mandatory_allowed, path_allowed, resolve_allowed_path, sanitize_text
from ..semantic import semantic_outline_payload
from .base import ContextRequest, SourceRequest, coverage, digest, evidence
from .notebooks import normalize_text
from .pdfs import is_document_artifact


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
    def _read(self, req, path, remaining=None):
        target = resolve_allowed_path(Path(req.locator), path)
        limit = (req.limits.max_notebook_bytes if is_document_artifact(path)
                 else req.limits.max_text_file_bytes)
        try:
            before = target.stat()
            if remaining is not None and before.st_size > remaining:
                raise TracefolioError("source_byte_budget", exit_code=3)
            allow_outline = (req.source.collection_mode == "snapshot"
                             and not is_document_artifact(path))
            if before.st_size > limit and not allow_outline:
                raise TracefolioError("content_budget", exit_code=3)
            read_cap = before.st_size if allow_outline else limit
            with target.open("rb") as handle:
                raw = handle.read(read_cap + 1)
            after = target.stat()
            if (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size):
                raise TracefolioError("unstable_observation", exit_code=3)
            if before.st_size > limit and allow_outline:
                if b"\x00" in raw:
                    raise TracefolioError("binary_not_supported", exit_code=3)
                try:
                    full_text = raw.decode("utf-8")
                except UnicodeDecodeError:
                    raise TracefolioError("invalid_utf8", exit_code=3) from None
                return semantic_outline_payload(path, full_text, limit), {}, len(raw)
            text, metadata = normalize_text(raw, path, req.limits)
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
        if previous.target is not None or previous.pending or verification:
            names = list(previous.pending)
            inventory = dict(previous.inventory)
            baseline = dict(previous.baseline)
        else:
            names = []
            for current, directories, files in os.walk(req.locator, followlinks=False):
                relative = Path(current).relative_to(req.locator)
                directories[:] = sorted(d for d in directories
                    if mandatory_allowed((relative / d / "scope").as_posix())
                    and not (Path(current) / d).is_symlink()
                    and not (hasattr(Path(current) / d, "is_junction")
                             and (Path(current) / d).is_junction()))
                for name in sorted(files):
                    path = (relative / name).as_posix()
                    if (path_allowed(path, req.source.include_paths, req.source.exclude_paths)
                            and sanitize_text(path, req.policy).text == path):
                        names.append(path)
            names.sort()
            inventory = {}
            baseline = dict(previous.inventory)
        selected = names[:req.limits.max_files_per_source]
        records, retry, limitations, invalidated = [], [], [], []
        deletions = set()

        def removed(path):
            last = inventory.pop(path, None) or baseline.get(path)
            if last and path not in deletions:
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
                if total > req.limits.max_total_source_bytes:
                    raise TracefolioError("source_byte_budget", exit_code=3)
                content_hash = hashlib.sha256(text.encode()).hexdigest()
                inventory[path] = content_hash
                if baseline.get(path) != content_hash:
                    records.append(evidence(req, "sha256:" + content_hash, path, text, **metadata))
                    invalidated.append(path)
            except TracefolioError as error:
                if error.code == "source_missing":
                    removed(path)
                    continue
                retry.append(path)
                limitations.append(error.code)
        pending = retry + names[len(selected):]
        if not pending:
            # Verify the pinned inventory incrementally too. A whole-inventory
            # reread in every run would never finish under a small byte budget.
            verification = verification or sorted(inventory)
            slots = req.limits.max_files_per_source - len(selected)
            remaining_verification = []
            for index, path in enumerate(verification):
                if index >= slots:
                    remaining_verification = verification[index:]
                    limitations.append("verification_pending")
                    break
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
                    pending.append(path)
                    limitations.append(error.code)
                    # Refresh this file, then verify the new inventory again.
                    break
            verification = remaining_verification
        complete = not pending and not verification
        if complete:
            for deleted_path in sorted(baseline.keys() - inventory.keys()):
                if deleted_path not in deletions:
                    records.append(evidence(req, "deleted-" + baseline[deleted_path], deleted_path,
                                            "File deleted from source snapshot."))
                    invalidated.append(deleted_path)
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
        cursor = SourceCursor(
            fingerprint=previous.fingerprint,
            head=previous.head if not complete else revision,
            target=revision if not complete else None, pending=pending,
            verification_pending=verification,
            inventory=inventory, baseline=baseline if not complete else {},
            observed_at=utc_now(),
            first_activity_at=first_at,
            last_activity_at=last_at,
            activity_source=activity_src,
        )
        return CollectionResult(evidence=records, cursor=cursor,
                                coverage=coverage(req, revision, not limitations, limitations),
                                invalidated_paths=invalidated, changed=bool(records))

