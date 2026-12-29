"""Cross-language Python <-> TypeScript Wave 3 Authorship Parity tests.

Verifies exact JSON parity of ``audit_projects()`` (ignoring only ``generated_at``),
``export_audit()``, ``parse_coauthor_trailers()``, ``classify_commit_attribution()``,
``component_key()``, and ``_derive_support_assessment()`` across synthetic solo AI-assisted
and mixed multi-author local Git repositories plus non-Git directories and error states.
"""

from __future__ import annotations

import copy
import json
import os
import re
import subprocess
from collections import Counter
from pathlib import Path

from tracefolio.authorship import (
    _derive_support_assessment,
    audit_projects,
    classify_commit_attribution,
    component_key,
    export_audit,
    parse_coauthor_trailers,
)
from tracefolio.collection import collect_projects
from tracefolio.contracts.audit import AuthorshipAuditReport
from tracefolio.contracts.knowledge import (
    Claim,
    Metric,
    ProjectRecord,
    Provenance,
    Skill,
    WorkRecord,
)
from tracefolio.contracts.routes import ProjectRoute, RouteRegistry, SourceRoute
from tracefolio.sources.base import canonical
from tracefolio.state import StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"
UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")
PINNED_UTC = "2026-01-01T00:00:00.000000Z"

OWNER_EMAIL = "owner@example.invalid"
PEER_EMAIL = "peer@example.invalid"
TEAMMATE_EMAIL = "teammate@example.invalid"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute a small ESM snippet against packages/tracefolio-mcp via Node + tsx."""
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS runner exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def _git(root: Path, *args: str, email: str | None = None, name: str | None = None) -> str:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
    )
    if email:
        env["GIT_AUTHOR_EMAIL"] = email
        env["GIT_COMMITTER_EMAIL"] = email
    if name:
        env["GIT_AUTHOR_NAME"] = name
        env["GIT_COMMITTER_NAME"] = name
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        env=env,
        capture_output=True,
        check=True,
    )
    return res.stdout.decode("utf-8", "replace").strip()


def _commit(
    root: Path,
    rel_path: str,
    content: str,
    message: str,
    *,
    email: str = OWNER_EMAIL,
    name: str = "Synthetic User",
) -> str:
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    _git(root, "add", rel_path, email=email, name=name)
    _git(root, "commit", "-qm", message, email=email, name=name)
    return _git(root, "rev-parse", "HEAD", email=email, name=name)


def _normalize_report(report: dict) -> dict:
    cloned = copy.deepcopy(report)
    assert UTC_RE.match(cloned["generated_at"]), f"Invalid UTC: {cloned['generated_at']}"
    cloned["generated_at"] = PINNED_UTC
    return cloned


def _build_synthetic_repos_and_workspace(tmp_path: Path) -> tuple[Workspace, StateStore, dict]:
    # 1. Solo repo with AI Co-authored-by trailers (Claude, Codex, Gemini)
    solo_repo = tmp_path / "solo-ai-repo"
    solo_repo.mkdir()
    _git(solo_repo, "init", "-q", "-b", "main")
    _commit(
        solo_repo,
        "engine/parser.py",
        "def parse(x):\n    return x.strip()\n",
        "feat: parser\n\nCo-authored-by: Claude <noreply@anthropic.com>",
        email=OWNER_EMAIL,
    )
    _commit(
        solo_repo,
        "engine/validator.py",
        "def validate(x):\n    return bool(x)\n",
        "feat: validator\n\nCo-authored-by: OpenAI Codex <noreply@openai.com>",
        email=OWNER_EMAIL,
    )
    _commit(
        solo_repo,
        "bench/eval.md",
        "# Eval\naccuracy: 98.5%\n",
        "docs: eval metrics\n\n"
        "Co-authored-by: gemini-code-assist[bot] "
        "<gemini-code-assist[bot]@users.noreply.github.com>",
        email=OWNER_EMAIL,
    )

    # 2. Mixed team repo with owner-only, peer-only, human co-authored, merge commit, and README anti-taint
    team_repo = tmp_path / "team-mixed-repo"
    team_repo.mkdir()
    _git(team_repo, "init", "-q", "-b", "main")
    _commit(
        team_repo,
        "analytics/engine.py",
        "def aggregate(rows):\n    return len(rows)\n",
        "feat: analytics engine",
        email=OWNER_EMAIL,
    )
    _commit(
        team_repo,
        "gateway/proxy.py",
        "def forward(req):\n    return req\n",
        "feat: api gateway",
        email=PEER_EMAIL,
    )
    _commit(
        team_repo,
        "shared/protocol.py",
        "VERSION = 1\ndef encode(x):\n    return str(x)\n",
        "feat: shared protocol\n\nCo-authored-by: Teammate <teammate@example.invalid>",
        email=OWNER_EMAIL,
    )
    _commit(
        team_repo,
        "shared/protocol.py",
        "VERSION = 2\ndef encode(x):\n    return str(x)\ndef decode(s):\n    return s\n",
        "feat: peer adds decoder",
        email=PEER_EMAIL,
    )
    # Create a real merge commit (2 parents) to verify merge_context counting
    _git(team_repo, "checkout", "-qb", "feature-frontend", email=PEER_EMAIL, name="Peer")
    _commit(
        team_repo,
        "frontend/App.tsx",
        "export function App() { return 'ok'; }\n",
        "feat: frontend app",
        email=PEER_EMAIL,
    )
    _git(team_repo, "checkout", "-q", "main", email=OWNER_EMAIL, name="Owner")
    _commit(
        team_repo,
        "README.md",
        "# Team Project\nOverview\n",
        "docs: update readme",
        email=OWNER_EMAIL,
    )
    _git(
        team_repo,
        "merge",
        "--no-ff",
        "-m",
        "Merge branch 'feature-frontend'",
        "feature-frontend",
        email=OWNER_EMAIL,
        name="Owner",
    )

    # 3. Non-git local directory
    notes_dir = tmp_path / "notes-dir"
    notes_dir.mkdir()
    (notes_dir / "architecture.md").write_text("# Architecture\n", encoding="utf-8")

    home = tmp_path / "tf-home"
    ws = Workspace.open(home)
    registry = RouteRegistry(
        state_dir_env=None,
        owner={"author_emails": [OWNER_EMAIL]},
        privacy={"redact_values": [OWNER_EMAIL, PEER_EMAIL, TEAMMATE_EMAIL]},
        projects=[
            ProjectRoute(
                project_id="solo-proj",
                title="Solo AI Assisted Project",
                context="Solo project with AI assistant trailers.",
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="local_git",
                        collection_mode="snapshot",
                        root_path=str(solo_repo.resolve()),
                        include_paths=["**/*.py", "**/*.md"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="team-proj",
                title="Team Mixed Project",
                context="Multi-author team project.",
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="local_git",
                        collection_mode="snapshot",
                        root_path=str(team_repo.resolve()),
                        include_paths=["**/*.py", "**/*.tsx", "README.md"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="notes-proj",
                title="Non-Git Notes",
                context="Plain local directory.",
                sources=[
                    SourceRoute(
                        source_id="docs",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_path=str(notes_dir.resolve()),
                        include_paths=["*.md"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="disabled-proj",
                title="Disabled Project",
                context="Disabled project context.",
                enabled=False,
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="local_git",
                        collection_mode="snapshot",
                        root_path=str(solo_repo.resolve()),
                        include_paths=["**/*.py"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="pending-proj",
                title="Pending Uncollected Project",
                context="Not yet collected.",
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="local_git",
                        collection_mode="snapshot",
                        root_path=str(solo_repo.resolve()),
                        include_paths=["**/*.py"],
                    )
                ],
            ),
            ProjectRoute(
                project_id="broken-proj",
                title="Broken Project",
                context="Corrupt pointer project.",
                sources=[
                    SourceRoute(
                        source_id="repo",
                        kind="local_git",
                        collection_mode="snapshot",
                        root_path=str(solo_repo.resolve()),
                        include_paths=["**/*.py"],
                    )
                ],
            ),
        ],
    )
    ws.save(registry)
    cfg = ws.resolve_config()

    # Collect solo-proj, team-proj, notes-proj via Python collectors
    collect_projects(cfg, ["solo-proj", "team-proj", "notes-proj"])
    store = StateStore.open(cfg)

    # Publish verified work for solo-proj
    solo_ledger = store.read_state("solo-proj")
    solo_ev = {
        store.read_evidence(eid).source_relative_path: eid for eid in solo_ledger.evidence_ids
    }
    solo_work = WorkRecord(
        project_id="solo-proj",
        work_id="parser-engine",
        record_revision=1,
        title="Parser Engine",
        actions=["Built parser and validator"],
        skills=[Skill(name="Python", evidence_refs=[solo_ev["engine/parser.py"]])],
        claims=[
            Claim(
                claim_id="c-parser",
                statement="Implemented parser and validator.",
                status="observed",
                evidence_refs=[solo_ev["engine/parser.py"], solo_ev["engine/validator.py"]],
            ),
            Claim(
                claim_id="c-eval",
                statement="Achieved 98.5% accuracy on synthetic eval.",
                status="observed",
                evidence_refs=[solo_ev["bench/eval.md"]],
                metric=Metric(
                    value="98.5",
                    unit="%",
                    scope="synthetic eval",
                    evidence_refs=[solo_ev["bench/eval.md"]],
                ),
            ),
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        provenance=Provenance(
            source_ids=["repo"],
            evidence_refs=[
                solo_ev["engine/parser.py"],
                solo_ev["engine/validator.py"],
                solo_ev["bench/eval.md"],
            ],
        ),
    )
    solo_proj_rec = ProjectRecord(
        project_id="solo-proj",
        record_revision=1,
        title="Solo AI Assisted Project",
        summary="Solo parser project.",
        review_status="user_reviewed",
        source_ids=["repo"],
        work_ids=["parser-engine"],
        evidence_ids=solo_ledger.evidence_ids,
        coverage=solo_ledger.coverage(),
    )
    solo_ledger.pending_analysis = []
    store.publish("solo-proj", None, solo_proj_rec, [solo_work], solo_ledger)

    # Publish 2 works for team-proj (multi-claim mixed + active-ref isolated work)
    team_ledger = store.read_state("team-proj")
    team_ev = {
        store.read_evidence(eid).source_relative_path: eid for eid in team_ledger.evidence_ids
    }
    team_work_mixed = WorkRecord(
        project_id="team-proj",
        work_id="platform-services",
        record_revision=1,
        title="Platform Services",
        actions=["Implemented analytics and co-authored protocol"],
        skills=[Skill(name="Python", evidence_refs=[team_ev["analytics/engine.py"]])],
        claims=[
            Claim(
                claim_id="c-analytics",
                statement="Built analytics aggregation engine.",
                status="observed",
                evidence_refs=[team_ev["analytics/engine.py"]],
            ),
            Claim(
                claim_id="c-shared",
                statement="Co-authored wire protocol encoder.",
                status="observed",
                evidence_refs=[team_ev["shared/protocol.py"]],
            ),
            Claim(
                claim_id="c-readme-taint",
                statement="Frontend application with README documentation.",
                status="observed",
                evidence_refs=[team_ev["frontend/App.tsx"], team_ev["README.md"]],
            ),
        ],
        contribution="collaborative",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        provenance=Provenance(
            source_ids=["repo"],
            evidence_refs=[
                team_ev["analytics/engine.py"],
                team_ev["shared/protocol.py"],
                team_ev["frontend/App.tsx"],
                team_ev["README.md"],
            ],
        ),
    )
    team_work_isolated = WorkRecord(
        project_id="team-proj",
        work_id="analytics-only",
        record_revision=2,
        title="Analytics Module",
        actions=["Owned analytics engine"],
        skills=[Skill(name="Python", evidence_refs=[team_ev["analytics/engine.py"]])],
        claims=[
            Claim(
                claim_id="c-own",
                statement="Solely authored analytics engine.",
                status="observed",
                evidence_refs=[team_ev["analytics/engine.py"]],
            )
        ],
        contribution="self_authored",
        implementation_status="implemented",
        analysis_status="ready",
        review_status="user_reviewed",
        # Historical provenance retains peer file; active claims/skills cite only owner's file
        provenance=Provenance(
            source_ids=["repo"],
            evidence_refs=[team_ev["analytics/engine.py"], team_ev["gateway/proxy.py"]],
        ),
    )
    team_proj_rec = ProjectRecord(
        project_id="team-proj",
        record_revision=1,
        title="Team Mixed Project",
        summary="Multi-author platform.",
        review_status="user_reviewed",
        source_ids=["repo"],
        work_ids=["platform-services", "analytics-only"],
        evidence_ids=team_ledger.evidence_ids,
        coverage=team_ledger.coverage(),
    )
    team_ledger.pending_analysis = []
    store.publish(
        "team-proj",
        None,
        team_proj_rec,
        [team_work_mixed, team_work_isolated],
        team_ledger,
    )

    # Corrupt broken-proj pointer
    store._atomic_json(
        store._path("projects", "broken-proj", "CURRENT"),
        {"revision_id": "missing-rev"},
    )

    return ws, store, {"solo_repo": str(solo_repo), "team_repo": str(team_repo)}


def test_wave3_authorship_audit_exact_json_parity(tmp_path: Path) -> None:
    """Python audit_projects() and TS auditProjects() produce identical AuthorshipAuditReport JSON."""
    ws, py_store, paths = _build_synthetic_repos_and_workspace(tmp_path)
    py_cfg = ws.resolve_config()

    py_report = audit_projects(py_store, py_cfg.registry, github_user_override=(None, None))
    ts_export_path = py_cfg.state_root / "exports" / "ts-audit.json"
    py_export_path = py_cfg.state_root / "exports" / "py-audit.json"

    ts_out = _run_ts(
        """
        import fs from "node:fs";
        import { Workspace, StateStore } from "./src/index.ts";
        import { auditProjects, exportAudit } from "./src/authorship.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg, { readOnly: true });
        const report = await auditProjects(store, cfg.registry, {
          githubUserOverride: [null, null],
        });
        exportAudit(store, report, input.exportPath);

        process.stdout.write(JSON.stringify({ report }));
        """,
        {"home": str(ws.home), "exportPath": str(ts_export_path)},
    )

    # Sanity-check key semantic assertions on the report
    by_proj = {p.project_id: p for p in py_report.projects}
    assert by_proj["solo-proj"].assessment == "self_only"
    assert by_proj["solo-proj"].sources[0].self_commits == 3
    assert sum(c.ai_assisted_commits for c in by_proj["solo-proj"].sources[0].components) == 3
    assert sum(c.human_coauthored_commits for c in by_proj["solo-proj"].sources[0].components) == 0
    assert by_proj["solo-proj"].works[0].assessment == "self_supported"

    assert by_proj["team-proj"].assessment == "mixed_or_shared"
    assert by_proj["team-proj"].sources[0].merge_context_commits == 1
    team_works = {w.work_id: w for w in by_proj["team-proj"].works}
    assert team_works["platform-services"].assessment == "shared_supported"
    team_claims = {c.claim_id: c for c in team_works["platform-services"].claims}
    assert team_claims["c-analytics"].support_verdict == "self_supported"
    assert team_claims["c-shared"].support_verdict == "shared_supported"
    assert team_claims["c-readme-taint"].support_verdict == "unmatched_local_only"
    assert team_works["analytics-only"].assessment == "self_supported"
    assert team_works["analytics-only"].self_share == 1.0

    assert by_proj["notes-proj"].assessment == "unverifiable_non_git"
    assert by_proj["disabled-proj"].status == "disabled"
    assert by_proj["pending-proj"].status == "pending"
    assert by_proj["broken-proj"].status == "error"

    # 1. Exact JSON dict parity (ignoring only generated_at)
    py_norm = _normalize_report(py_report.model_dump(mode="json"))
    ts_norm = _normalize_report(ts_out["report"])
    assert ts_norm == py_norm

    # 2. TS report validates cleanly with Python Pydantic and canonicalizes identically
    ts_validated = AuthorshipAuditReport.model_validate(ts_out["report"])
    ts_validated_norm = _normalize_report(ts_validated.model_dump(mode="json"))
    assert canonical(ts_validated_norm) == canonical(py_norm)

    # 3. Export parity & zero PII/path leakage
    ts_exported_raw = ts_export_path.read_text(encoding="utf-8")
    for secret in (OWNER_EMAIL, PEER_EMAIL, TEAMMATE_EMAIL, paths["solo_repo"], paths["team_repo"]):
        assert secret not in ts_exported_raw
    parsed_export = AuthorshipAuditReport.model_validate_json(ts_exported_raw)
    export_audit(py_store, parsed_export, py_export_path)
    assert _normalize_report(json.loads(ts_exported_raw)) == _normalize_report(
        json.loads(py_export_path.read_text(encoding="utf-8"))
    )


def test_wave3_authorship_helper_functions_parity() -> None:
    """Verify exact Python <-> TS parity for trailers, attribution, component_key, and banker's rounding."""
    owners = frozenset({OWNER_EMAIL})
    trailer_cases = [
        "feat: solo",
        "feat: claude\n\nCo-authored-by: Claude <noreply@anthropic.com>",
        "feat: codex\n\nCo-authored-by: OpenAI Codex <noreply@openai.com>",
        "feat: copilot\n\nCo-authored-by: GitHub Copilot <copilot@github.com>",
        "feat: gemini\n\nCo-authored-by: Gemini CLI <gemini-cli@google.com>",
        "feat: bot\n\nCo-authored-by: dependabot[bot] <1+dependabot[bot]@users.noreply.github.com>",
        "feat: human claude\n\nCo-authored-by: Claude Dupont <claude@company.invalid>",
        f"feat: self trailer\n\nCo-authored-by: Owner <{OWNER_EMAIL}>",
        "feat: both\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Peer <peer@example.invalid>",
    ]
    comp_cases = [None, "", "README.md", "/src/api/main.ts", "analytics-service/worker.go"]
    support_cases = [
        # Banker's rounding edge cases: 1/8 = 0.125 -> 0.12, 3/8 = 0.375 -> 0.38, 5/8 = 0.625 -> 0.62
        ({"self": 1, "other_account": 7}, []),
        ({"self": 3, "other_account": 5}, []),
        ({"self": 5, "other_account": 3}, []),
        # README anti-taint
        (
            {"other_account": 10},
            [
                ("other_account", "app/page.tsx", 0.0),
                ("shared", "README.md", 0.25),
            ],
        ),
        # Minor touch (< 20%, <= 1 self commit)
        (
            {"unmatched_local_author": 4},
            [
                ("unmatched_local_author", "src/a.ts", 0.0),
                ("unmatched_local_author", "src/b.ts", 0.0),
                ("shared", "src/c.ts", 0.4),
            ],
        ),
    ]

    py_trailers = [list(parse_coauthor_trailers(m, owners)) for m in trailer_cases]
    py_classify = [
        list(classify_commit_attribution(OWNER_EMAIL, parent_count=1, message=m, owner_emails=owners))
        for m in trailer_cases
    ] + [
        list(classify_commit_attribution(OWNER_EMAIL, parent_count=2, message="Merge", owner_emails=owners)),
        list(classify_commit_attribution(PEER_EMAIL, parent_count=1, message="peer", owner_emails=owners)),
        list(
            classify_commit_attribution(
                "other@x.invalid",
                parent_count=1,
                message="gh",
                owner_emails=frozenset(),
                github_author_id=42,
                owner_github_id=42,
            )
        ),
        list(classify_commit_attribution(OWNER_EMAIL, parent_count=1, message="anon", owner_emails=frozenset())),
    ]
    py_comps = [component_key(p) for p in comp_cases]
    py_support = [
        list(_derive_support_assessment(Counter(c), p)) for c, p in support_cases
    ]

    ts_res = _run_ts(
        """
        import fs from "node:fs";
        import {
          classifyCommitAttribution,
          componentKey,
          deriveSupportAssessment,
          parseCoauthorTrailers,
        } from "./src/authorship.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const owners = new Set([input.ownerEmail]);
        const trailers = input.trailerCases.map((m) => parseCoauthorTrailers(m, owners));
        const classify = [
          ...input.trailerCases.map((m) =>
            classifyCommitAttribution(input.ownerEmail, {
              parentCount: 1,
              message: m,
              ownerEmails: owners,
            }),
          ),
          classifyCommitAttribution(input.ownerEmail, {
            parentCount: 2,
            message: "Merge",
            ownerEmails: owners,
          }),
          classifyCommitAttribution(input.peerEmail, {
            parentCount: 1,
            message: "peer",
            ownerEmails: owners,
          }),
          classifyCommitAttribution("other@x.invalid", {
            parentCount: 1,
            message: "gh",
            ownerEmails: new Set(),
            githubAuthorId: 42,
            ownerGithubId: 42,
          }),
          classifyCommitAttribution(input.ownerEmail, {
            parentCount: 1,
            message: "anon",
            ownerEmails: new Set(),
          }),
        ];
        const comps = input.compCases.map((p) => componentKey(p));
        const support = input.supportCases.map(([c, p]) =>
          deriveSupportAssessment(new Map(Object.entries(c)), p),
        );
        process.stdout.write(JSON.stringify({ trailers, classify, comps, support }));
        """,
        {
            "ownerEmail": OWNER_EMAIL,
            "peerEmail": PEER_EMAIL,
            "trailerCases": trailer_cases,
            "compCases": comp_cases,
            "supportCases": support_cases,
        },
    )

    assert ts_res["trailers"] == py_trailers
    assert ts_res["classify"] == py_classify
    assert ts_res["comps"] == py_comps
    assert ts_res["support"] == py_support


def test_wave3_round_half_to_even_exhaustive_parity() -> None:
    """Verify exact IEEE-754 parity of roundHalfToEven vs Python round(x, 2) across all k/n (1<=n<=50)."""
    values: list[float] = []
    for n in range(1, 51):
        for k in range(n + 1):
            values.append(k / n)
    # Include negative fractions and tricky decimals
    values.extend([-1 / 40, -3 / 40, -7 / 40, -9 / 40, -0.125, -0.375, 0.285, 0.265, 2.675])
    py_rounded = [round(v, 2) for v in values]

    ts_res = _run_ts(
        """
        import fs from "node:fs";
        import { roundHalfToEven } from "./src/authorship.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const rounded = input.values.map((v) => roundHalfToEven(v, 2));
        process.stdout.write(JSON.stringify({ rounded }));
        """,
        {"values": values},
    )

    mismatches = [
        (v, py_r, ts_r)
        for v, py_r, ts_r in zip(values, py_rounded, ts_res["rounded"], strict=True)
        if py_r != ts_r
    ]
    assert mismatches == [], f"Rounding mismatches: {mismatches[:10]}"
