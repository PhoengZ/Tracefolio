from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Literal, Protocol

from ..contracts.common import Coverage, SourceCoverage
from ..contracts.evidence import (
    CollectionResult,
    ContextResult,
    EvidenceRecord,
    SnapshotScope,
    SourceCursor,
)
from ..contracts.routes import Limits, SourceRoute
from ..privacy import PrivacyPolicy, _match, path_allowed, sanitize_text

_CODE_SUFFIXES = frozenset({
    ".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".go", ".java", ".kt", ".kts", ".rs", ".c", ".h", ".cpp", ".hpp", ".cc",
    ".cs", ".rb", ".php", ".swift", ".scala", ".r", ".sh", ".bash", ".zsh",
    ".ps1", ".bat", ".cmd", ".sql", ".proto", ".graphql", ".gql", ".ipynb",
    ".toml", ".ini", ".cfg", ".conf", ".lock", ".css", ".scss", ".less",
    ".vue", ".svelte", ".tf", ".hcl",
})

_MEASUREMENT_PATH_RE = re.compile(
    r"(?:^|[/_.-])(?:experiment|experiments|benchmark|benchmarks|eval|evals|"
    r"evaluation|report|reports|execution-report|metric|metrics|ablation|"
    r"result|results|score|scores|load[-_]?test|perf|performance|summary)"
    r"(?:$|[/_.-])",
    re.IGNORECASE,
)

_MEASUREMENT_SIGNAL_RE = re.compile(
    r"(?:"
    r"\b\d+(?:\.\d+)?\s*%"
    r"|\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|req/s|rps|qps|tokens/s|tps)\b"
    r"|\b(?:p50|p90|p95|p99|f1|precision|recall|accuracy|faithfulness|"
    r"pass[_\s-]?rate|latency|throughput|rmse|mae|auc|roc|map|ndcg|mrr)\b"
    r"[^.\n]{0,40}\d+(?:\.\d+)?"
    r"|\b\d+(?:\.\d+)?\s*/\s*\d+\b"
    r")",
    re.IGNORECASE,
)


def classify_evidence_type(
    request: SourceRequest,
    path: str | None,
    payload: str,
) -> Literal["code", "measurement"]:
    if not path:
        return "code"
    if any(_match(path, pattern) for pattern in request.source.measurement_paths):
        return "measurement"
    suffix = PurePosixPath(path).suffix.lower()
    if suffix in _CODE_SUFFIXES:
        return "code"
    if not _MEASUREMENT_SIGNAL_RE.search(payload):
        return "code"
    if suffix == ".pdf" or _MEASUREMENT_PATH_RE.search(path):
        return "measurement"
    return "code"


def canonical(value) -> bytes:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def digest(value) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def evidence_storage_dict(record: EvidenceRecord) -> dict:
    """Canonical JSON representation for evidence hashing and persistence.

    Omit optional `supersedes_evidence_id` when None so content-addressed IDs
    remain backward-compatible with pre-v0.2.3 evidence records.
    """
    data = record.model_dump(mode="json")
    if data.get("supersedes_evidence_id") is None:
        data.pop("supersedes_evidence_id", None)
    return data


def evidence_digest_body(record: EvidenceRecord) -> dict:
    return {
        k: v for k, v in evidence_storage_dict(record).items()
        if k not in {"evidence_id", "content_digest"}
    }


@dataclass(repr=False)
class SourceRequest:
    project_id: str
    source: SourceRoute
    locator: str
    limits: Limits
    policy: PrivacyPolicy
    owner_emails: frozenset[str] = field(default_factory=frozenset)
    owner_github_id: int | None = None
    owner_github_login: str | None = None
    snapshot_scope: SnapshotScope = field(default_factory=SnapshotScope)

    @property
    def full_snapshot(self) -> bool:
        return self.source.collection_mode == "snapshot"

    def snapshot_path(self, path: str) -> bool:
        return ((not self.full_snapshot or self.snapshot_scope.allows(path))
                and path_allowed(path, self.source.include_paths, self.source.exclude_paths)
                and sanitize_text(path, self.policy).text == path)


@dataclass(repr=False)
class ContextRequest:
    source_request: SourceRequest
    revision: str
    path: str
    packet_id: str = ""


class SourceProvider(Protocol):
    def check_updates(self, request: SourceRequest, cursor: SourceCursor) -> dict: ...
    def scan_paths(self, request: SourceRequest) -> list[str]: ...
    def collect_source(self, request: SourceRequest,
                       previous: SourceCursor | None) -> CollectionResult: ...
    def read_context(self, request: ContextRequest) -> ContextResult: ...


PERMANENT_CONTENT_ERRORS = frozenset({
    "content_budget_or_binary",
    "binary_not_supported",
    "non_utf8_content",
    "invalid_utf8",
    "pdf_no_extractable_text",
    "pdf_encrypted",
    "invalid_pdf",
    "invalid_notebook",
    "normalized_text_budget",
    "content_budget",
    "github_content_unavailable",
    "symlink_not_followed",
    "rename_source_out_of_scope",
})


def is_permanent_content_error(code: str) -> bool:
    """Return True when an error is deterministic for the current blob/file content."""
    return code in PERMANENT_CONTENT_ERRORS


def coverage(request: SourceRequest, revision: str | None, complete: bool,
             limitations=()) -> Coverage:
    state = "complete" if complete else "partial"
    return Coverage(state=state, sources=[SourceCoverage(
        source_id=request.source.source_id, revision=revision, collection_state=state,
        limitations=sorted(set(limitations)),
    )])


def evidence(request: SourceRequest, revision: str, path: str | None, payload: str,
             *, origin="snapshot", attribution="unverified", completeness="complete",
             normalization=None, cells=None, evidence_type: str | None = None
             ) -> EvidenceRecord:
    clean = sanitize_text(payload, request.policy)
    safe_path = sanitize_text(path, request.policy).text if path else None
    resolved_type = (
        evidence_type
        if evidence_type is not None
        else classify_evidence_type(request, path, clean.text)
    )
    body = {"project_id": request.project_id, "source_id": request.source.source_id,
            "origin": origin, "revision": revision, "source_relative_path": safe_path,
            "payload": clean.text, "attribution": attribution, "evidence_type": resolved_type,
            "completeness": completeness, "normalization": normalization, "cells": cells or []}
    record = EvidenceRecord(evidence_id="pending", content_digest="pending",
                            redactions=clean.redactions, **body)
    hashed = digest(evidence_digest_body(record))
    record.evidence_id = "ev-" + hashed
    record.content_digest = hashed
    return record

