"""Cross-language Python <-> TypeScript Wave 2 Workspace Write & Management Parity tests.

Verifies bidirectional parity between ``src/tracefolio/workspace.py`` and
``packages/tracefolio-mcp/src/workspace_ops.ts`` in isolated ``tmp_path`` homes:
- TS writes owner identity, local directory/git sources, GitHub sources, and Thai Unicode
  ``redact_values`` -> Python ``Workspace.open().resolve_config()`` & ``manage_project("list")``
  read identically with exact ``policy.epoch`` and ``route_fingerprint`` parity.
- TS ``manageProject`` policy-change guard & ``resetStateOnPolicyChange`` state archiving
  interoperates cleanly with Python ``StateStore.open()``.
- Python connects projects -> TS ``manageProject("list"|"disable"|"enable"|"update"|"remove")``
  mutates -> Python reads back cleanly with zero errors and exact fingerprint parity.
- Cross-language ``.workspace.lock`` contention works in both directions.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from tracefolio.collection import project_fingerprint, valid_project_fingerprints
from tracefolio.errors import TracefolioError
from tracefolio.state import StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute an ESM snippet against packages/tracefolio-mcp via Node + tsx."""
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS runner exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def test_ts_workspace_writes_read_identically_by_python_with_matching_epoch_and_fingerprints(
    tmp_path: Path,
) -> None:
    """TS connects local dir, git repo, GitHub repos, owner identity, and Thai redact_values -> Python matches 100%."""
    home = tmp_path / "tf-home"
    plain_dir = tmp_path / "plain-notes"
    plain_dir.mkdir()
    (plain_dir / "README.md").write_text("# Plain Notes\n", encoding="utf-8")

    git_dir = tmp_path / "git-service"
    git_dir.mkdir()
    subprocess.run(["git", "-C", str(git_dir), "init", "-q"], check=True, capture_output=True)
    (git_dir / "app.py").write_text("print('ok')\n", encoding="utf-8")

    ts_out = _run_ts(
        r"""
        import fs from "node:fs";
        import { projectFingerprint, validProjectFingerprints } from "./src/fingerprints.ts";
        import { Workspace } from "./src/workspace.ts";
        import {
          connectDirectory,
          connectGithub,
          manageProject,
          updateOwnerIdentity,
        } from "./src/workspace_ops.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);

        const ownerRes = updateOwnerIdentity(ws, {
          githubUserId: 777123,
          githubLogin: "synthetic-dev",
          authorEmails: [
            "  Dev@Example.INVALID ",
            "ไทย@example.invalid",
            "straße@example.invalid",
            "dev@example.invalid",
          ],
        });

        const plainRes = connectDirectory(ws, {
          path: input.plain_dir,
          projectId: "plain-notes",
          title: "Plain Notes",
          collectionMode: "commits", // forced to snapshot for non-git
        });

        const gitRes = connectDirectory(ws, {
          path: input.git_dir,
          projectId: "git-service",
          title: "Git Service",
          context: "Core service in Python and TypeScript.",
          collectionMode: "commits",
          measurementPaths: ["benchmarks/**"],
        });

        const ghPubRes = connectGithub(ws, {
          repository: "octo-org/public-tool",
          projectId: "gh-public",
          title: "Public Tool",
        });

        const ghPrivRes = connectGithub(ws, {
          repository: "octo-org/private-core",
          projectId: "gh-private",
          title: "Private Core",
          allowPrivate: true,
          collectionMode: "commits",
          ref: "main",
          includePaths: ["src/**"],
          excludePaths: ["dist/**"],
        });

        const privacyRes = manageProject(ws, "update", {
          redactValues: [
            "secret-internal.invalid",
            "รหัสลับ-ไทย",
            "ab",
            "acme-corp-token",
          ],
        });

        const listed = manageProject(ws, "list");
        const cfg = ws.resolveConfig();
        const fingerprints = {};
        const validFps = {};
        for (const p of cfg.registry.projects) {
          fingerprints[p.project_id] = projectFingerprint(cfg, p);
          validFps[p.project_id] = [...validProjectFingerprints(cfg, p)].sort();
        }

        process.stdout.write(JSON.stringify({
          ownerRes,
          plainRes,
          gitRes,
          ghPubRes,
          ghPrivRes,
          privacyRes,
          listed,
          epoch: cfg.policy.epoch,
          author_emails: [...cfg.author_emails].sort(),
          fingerprints,
          validFps,
        }));
        """,
        {
            "home": str(home),
            "plain_dir": str(plain_dir),
            "git_dir": str(git_dir),
        },
    )

    assert ts_out["plainRes"]["kind"] == "local_directory"
    assert ts_out["plainRes"]["collection_mode"] == "snapshot"
    assert ts_out["gitRes"]["kind"] == "local_git"
    assert ts_out["gitRes"]["collection_mode"] == "commits"
    assert ts_out["ghPubRes"]["visibility"] == "public"
    assert ts_out["ghPrivRes"]["visibility"] == "private"
    assert ts_out["privacyRes"] == {"status": "updated", "redact_value_count": 3}

    # Python reads workspace.json written by TS
    py_ws = Workspace.open(home, read_only=True)
    py_listed = py_ws.manage_project("list")
    assert py_listed == ts_out["listed"]

    py_cfg = py_ws.resolve_config()
    assert py_cfg.github_user_id == 777123
    assert py_cfg.github_login == "synthetic-dev"
    assert sorted(py_cfg.author_emails) == ts_out["author_emails"]
    assert py_cfg.policy.epoch == ts_out["epoch"]

    for proj in py_cfg.registry.projects:
        assert project_fingerprint(py_cfg, proj) == ts_out["fingerprints"][proj.project_id]
        assert sorted(valid_project_fingerprints(py_cfg, proj)) == ts_out["validFps"][
            proj.project_id
        ]

    # Python initializes state/policy.json -> TS enforces policy guard & state archiving
    StateStore.open(py_cfg)
    assert (py_ws.state_root / "policy.json").is_file()

    ts_policy_out = _run_ts(
        r"""
        import fs from "node:fs";
        import { TracefolioError } from "./src/errors.ts";
        import { Workspace } from "./src/workspace.ts";
        import { manageProject } from "./src/workspace_ops.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);

        let blockedCode = null;
        try {
          manageProject(ws, "update", {
            redactValues: ["ความลับเพิ่มเติม-ไทย"],
          });
        } catch (err) {
          blockedCode = err instanceof TracefolioError ? err.code : "other";
        }

        const resetRes = manageProject(ws, "update", {
          redactValues: ["ความลับเพิ่มเติม-ไทย"],
          resetStateOnPolicyChange: true,
        });
        const newEpoch = ws.resolveConfig().policy.epoch;

        process.stdout.write(JSON.stringify({ blockedCode, resetRes, newEpoch }));
        """,
        {"home": str(home)},
    )

    assert ts_policy_out["blockedCode"] == "privacy_policy_changed"
    assert ts_policy_out["resetRes"]["status"] == "updated"
    assert ts_policy_out["resetRes"]["redact_value_count"] == 4
    archived_dir = Path(ts_policy_out["resetRes"]["archived_state_dir"])
    assert archived_dir.is_dir()
    assert archived_dir.parent == py_ws.home
    assert (archived_dir / "policy.json").is_file()

    # Python re-opens state cleanly under the new policy epoch
    py_cfg_after = py_ws.resolve_config()
    assert py_cfg_after.policy.epoch == ts_policy_out["newEpoch"]
    assert py_cfg_after.policy.epoch != ts_out["epoch"]
    StateStore.open(py_cfg_after)
    assert (py_ws.state_root / "policy.json").is_file()


def test_python_writes_then_ts_manages_all_actions_and_python_reads_cleanly(
    tmp_path: Path,
) -> None:
    """Python connects projects -> TS list/disable/enable/update/remove -> Python reads identically."""
    home = tmp_path / "tf-home"
    proj_a = tmp_path / "proj-a"
    proj_a.mkdir()
    (proj_a / "main.py").write_text("x = 1\n", encoding="utf-8")

    py_ws = Workspace.open(home)
    py_ws.update_owner_identity(
        github_user_id=555,
        github_login="py-owner",
        author_emails=["Owner@Example.invalid"],
    )
    py_ws.connect_directory(
        path=str(proj_a),
        project_id="proj-a",
        title="Project A",
        context="Initial Python context",
    )
    py_ws.connect_github(
        repository="org/proj-b",
        project_id="proj-b",
        title="Project B",
        collection_mode="commits",
    )

    py_list_before = py_ws.manage_project("list")

    ts_steps = _run_ts(
        r"""
        import fs from "node:fs";
        import { projectFingerprint } from "./src/fingerprints.ts";
        import { Workspace } from "./src/workspace.ts";
        import { manageProject } from "./src/workspace_ops.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);

        const listBefore = manageProject(ws, "list");
        const disabled = manageProject(ws, "disable", { projectId: "proj-a" });
        const enabled = manageProject(ws, "enable", { projectId: "proj-a" });
        const updated = manageProject(ws, "update", {
          projectId: "proj-a",
          title: "Project A Renamed",
          context: "Updated via TS manageProject",
        });

        const cfgMid = ws.resolveConfig();
        const fpA = projectFingerprint(
          cfgMid,
          cfgMid.registry.projects.find((p) => p.project_id === "proj-a"),
        );

        const removed = manageProject(ws, "remove", { projectId: "proj-b" });
        const listAfter = manageProject(ws, "list");

        process.stdout.write(JSON.stringify({
          listBefore,
          disabled,
          enabled,
          updated,
          fpA,
          removed,
          listAfter,
        }));
        """,
        {"home": str(home)},
    )

    assert ts_steps["listBefore"] == py_list_before
    assert ts_steps["disabled"] == {
        "status": "disable",
        "project_id": "proj-a",
        "enabled": False,
        "title": "Project A",
    }
    assert ts_steps["enabled"] == {
        "status": "enable",
        "project_id": "proj-a",
        "enabled": True,
        "title": "Project A",
    }
    assert ts_steps["updated"] == {
        "status": "update",
        "project_id": "proj-a",
        "enabled": True,
        "title": "Project A Renamed",
    }
    assert ts_steps["removed"] == {"status": "removed", "project_id": "proj-b"}

    # Python reads mutated workspace back cleanly
    py_list_after = py_ws.manage_project("list")
    assert py_list_after == ts_steps["listAfter"]
    assert py_list_after["project_count"] == 1
    assert py_list_after["projects"][0]["project_id"] == "proj-a"
    assert py_list_after["projects"][0]["title"] == "Project A Renamed"
    assert py_list_after["projects"][0]["context"] == "Updated via TS manageProject"

    py_cfg = py_ws.resolve_config()
    assert project_fingerprint(py_cfg, py_cfg.registry.projects[0]) == ts_steps["fpA"]


def test_cross_language_workspace_lock_contention(tmp_path: Path) -> None:
    """Python and TS honor the shared .workspace.lock directory in both directions."""
    home = tmp_path / "tf-home"
    py_ws = Workspace.open(home)
    py_ws.connect_github(repository="org/lock-repo", project_id="lock-proj", title="Lock Proj")

    # 1. Python holds _lock() -> TS write fails with workspace_locked, TS list succeeds
    with py_ws._lock():
        ts_lock_res = _run_ts(
            r"""
            import fs from "node:fs";
            import { TracefolioError } from "./src/errors.ts";
            import { Workspace } from "./src/workspace.ts";
            import { manageProject, updateOwnerIdentity } from "./src/workspace_ops.ts";

            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const ws = Workspace.open(input.home);

            let ownerErr = null;
            try {
              updateOwnerIdentity(ws, { githubLogin: "blocked" });
            } catch (err) {
              ownerErr = err instanceof TracefolioError ? [err.code, err.exitCode] : null;
            }

            let disableErr = null;
            try {
              manageProject(ws, "disable", { projectId: "lock-proj" });
            } catch (err) {
              disableErr = err instanceof TracefolioError ? [err.code, err.exitCode] : null;
            }

            const listed = manageProject(ws, "list");
            process.stdout.write(JSON.stringify({
              ownerErr,
              disableErr,
              listCount: listed.project_count,
            }));
            """,
            {"home": str(home)},
        )

    assert ts_lock_res["ownerErr"] == ["workspace_locked", 3]
    assert ts_lock_res["disableErr"] == ["workspace_locked", 3]
    assert ts_lock_res["listCount"] == 1

    # 2. Simulated active .workspace.lock created externally -> Python raises workspace_locked
    lock_dir = py_ws.home / ".workspace.lock"
    lock_dir.mkdir()
    try:
        with pytest.raises(TracefolioError) as exc_info:
            py_ws.update_owner_identity(github_login="blocked-py")
        assert exc_info.value.code == "workspace_locked"
        assert exc_info.value.exit_code == 3
    finally:
        lock_dir.rmdir()
