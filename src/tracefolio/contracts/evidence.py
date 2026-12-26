from typing import Literal

from pydantic import Field

from .common import Artifact, Coverage, Id, StrictModel, Utc, utc_now


class CellProvenance(StrictModel):
    cell_index: int = Field(ge=0)
    cell_type: Literal["code", "markdown"]
    source_digest: str


class EvidenceRecord(Artifact):
    evidence_id: str
    project_id: Id
    source_id: Id
    origin: Literal["git_commit", "snapshot", "context", "user_note"]
    revision: str
    source_relative_path: str | None = None
    content_digest: str
    payload: str
    attribution: Literal["self", "shared", "other", "unverified"] = "unverified"
    evidence_type: Literal["code", "measurement", "deployment", "user_note"] = "code"
    completeness: Literal["complete", "partial", "unavailable"] = "complete"
    redactions: list[str] = Field(default_factory=list)
    normalization: Literal["notebook-source-v1", "pdf-text-v1"] | None = None
    cells: list[CellProvenance] = Field(default_factory=list)
    supersedes_evidence_id: str | None = None


class SnapshotScope(StrictModel):
    include_dirs: list[str] = Field(default_factory=list)
    exclude_dirs: list[str] = Field(default_factory=list)

    def allows(self, path: str) -> bool:
        parents = path.split("/")[:-1]
        directories = {"/".join(parents[:i]) for i in range(1, len(parents) + 1)}
        return (not directories.intersection(self.exclude_dirs)
                and (not self.include_dirs or bool(directories.intersection(self.include_dirs))))

    def descend(self, directory: str) -> bool:
        if directory in self.exclude_dirs:
            return False
        return (self.allows(directory + "/file")
                or any(d.startswith(directory + "/") for d in self.include_dirs))


class SourceCursor(Artifact):
    seen_pulls: list[int] = Field(default_factory=list)
    snapshot_scope: SnapshotScope = Field(default_factory=SnapshotScope)
    collection_mode: Literal['commits', 'snapshot'] | None = None
    fingerprint: str = ""
    head: str | None = None
    target: str | None = None
    pending: list[str] = Field(default_factory=list)
    verification_pending: list[str] = Field(default_factory=list)
    processed: list[str] = Field(default_factory=list)
    inventory: dict[str, str] = Field(default_factory=dict)
    baseline: dict[str, str] = Field(default_factory=dict)
    skipped: dict[str, str] = Field(default_factory=dict)
    file_stats: dict[str, list[int]] = Field(default_factory=dict)
    authorship_head: str | None = None
    authorship_mode: Literal["solo_owner", "other_only", "mixed"] | None = None
    path_attributions: dict[str, str] = Field(default_factory=dict)
    page: int = Field(default=1, ge=1)
    listed_complete: bool = True
    base_head: str | None = None
    observed_at: Utc | None = None
    first_activity_at: Utc | None = None
    last_activity_at: Utc | None = None
    activity_source: Literal[
        "git_commit_dates", "github_repo_and_head_dates", "filesystem_mtime"
    ] | None = None


class CollectionResult(StrictModel):
    evidence: list[EvidenceRecord] = Field(default_factory=list)
    cursor: SourceCursor
    coverage: Coverage
    invalidated_paths: list[str] = Field(default_factory=list)
    changed: bool = False
    fast_path: bool = False
    warnings: list[str] = Field(default_factory=list)


class CollectionManifest(Artifact):
    collection_id: Id
    project_id: Id
    collection_revision: int = Field(ge=0)
    evidence_ids: list[str] = Field(default_factory=list)
    coverage: Coverage
    generated_at: Utc = Field(default_factory=utc_now)


class ContextResult(StrictModel):
    evidence: list[EvidenceRecord] = Field(default_factory=list)
    coverage: Coverage

