"""Build one pinned text comparison per path while retaining commit provenance."""

import difflib
from dataclasses import dataclass

from ..errors import TracefolioError
from .base import evidence
from .notebooks import filter_changed_cells


@dataclass(frozen=True)
class FileChange:
    sha: str
    parent: str | None
    path: str
    old_path: str
    status: str
    message: str
    attribution: str
    patch: str | None = None


def _net_diff(changes, read):
    first, last = changes[0], changes[-1]
    if len(changes) == 1 and last.patch is not None and not last.path.endswith(".ipynb"):
        return last.patch, {}
    before, old_meta = "", {}
    if first.parent and first.status not in {"A", "added"}:
        before, old_meta = read(first.parent, first.old_path)
    elif not first.parent and len(changes) > 1:
        # Initial imports have no saved base. Use the oldest available content
        # so removals from the root commit are still visible and redacted.
        before, old_meta = read(first.sha, first.path)
    after, new_meta = "", {}
    if last.status not in {"D", "removed"}:
        after, new_meta = read(last.sha, last.path)
    patch = "".join(difflib.unified_diff(
        before.splitlines(True), after.splitlines(True),
        fromfile="before", tofile="after", n=1))
    return patch, filter_changed_cells(old_meta, new_meta)


def collect_deltas(req, changes, read, limitations):
    """Keep every scoped message pinned to its own SHA, with a single diff at the last touch."""
    groups = {}
    for change in changes:
        # Notebook cell provenance is pinned to the immediate parent revision.
        key = (change.path, change.sha if change.path.endswith(".ipynb") else None)
        groups.setdefault(key, []).append(change)

    records, paths, retry = [], set(), set()
    grouped = list(groups.values())
    for index, group in enumerate(grouped):
        first, last = group[0], group[-1]
        try:
            patch, metadata = _net_diff(group, read)
        except TracefolioError as error:
            limitations.append(error.code)
            if getattr(error, "retry_after", None) is not None:
                limitations.append(f"retry_after_seconds:{error.retry_after}")
            retry.update(item.sha for item in group)
            if error.code in {"github_rate_limited", "github_unavailable"}:
                retry.update(item.sha for values in grouped[index + 1:] for item in values)
                break
            continue
        for change in group:
            paths.update((change.path, change.old_path))
            detail = change.status
            if change.old_path != change.path:
                detail += f" {change.old_path} -> {change.path}"
            payload = f"{change.message}\nchange: {detail}\n"
            attribution = change.attribution
            if change is last:
                if len(group) > 1:
                    base = first.parent or first.sha
                    summary = "net diff" if patch else "no net text change"
                    payload += f"{summary}: {base}..{last.sha}\n"
                    if any(item.attribution != attribution for item in group):
                        attribution = "unverified"
                payload += patch
            else:
                payload += f"intermediate change; net diff at {last.sha}"
            records.append(evidence(req, change.sha, change.path, payload, origin="git_commit",
                                    attribution=attribution, **(metadata if change is last else {})))
    return records, sorted(paths), retry
