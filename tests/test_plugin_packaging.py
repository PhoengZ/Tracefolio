"""Validation tests for cross-platform plugin manifests, skills, commands, and rules."""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
KEBAB_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def _split_frontmatter(path: Path) -> tuple[dict, str]:
    text = path.read_text(encoding="utf-8")
    assert text.startswith("---\n"), f"{path} must start with YAML frontmatter"
    _, rest = text.split("---\n", 1)
    raw_fm, body = rest.split("\n---\n", 1)
    data = yaml.safe_load(raw_fm)
    assert isinstance(data, dict), f"{path} frontmatter must parse to a dict"
    return data, body


def test_cross_platform_manifests_present_and_consistent():
    required_manifests = [
        ROOT / "plugin.json",
        ROOT / "mcp.json",
        ROOT / ".claude-plugin" / "plugin.json",
        ROOT / ".claude-plugin" / "marketplace.json",
        ROOT / ".cursor-plugin" / "plugin.json",
        ROOT / "mcp_config.json",
        ROOT / ".mcp.json",
    ]
    for path in required_manifests:
        assert path.is_file(), f"Missing manifest: {path}"
        parsed = json.loads(path.read_text(encoding="utf-8"))
        assert isinstance(parsed, dict)

    # Plugin root isolation: .claude-plugin must contain only manifest JSONs
    claude_entries = {p.name for p in (ROOT / ".claude-plugin").iterdir()}
    assert claude_entries == {"plugin.json", "marketplace.json"}

    # MCP configs across Agent Plugins 1.0, Antigravity, and Claude/Cursor target npm-hosted npx @phaolap/tracefolio-mcp
    for mcp_path in (ROOT / "mcp.json", ROOT / "mcp_config.json", ROOT / ".mcp.json"):
        cfg = json.loads(mcp_path.read_text(encoding="utf-8"))
        server = cfg["mcpServers"]["tracefolio"]
        assert server["command"] == "npx"
        assert server["args"] == ["-y", "@phaolap/tracefolio-mcp"]
    agent_mcp = json.loads((ROOT / "mcp.json").read_text(encoding="utf-8"))
    assert agent_mcp["$schema"] == "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
    assert agent_mcp["mcpServers"]["tracefolio"]["type"] == "stdio"

    # Root plugin.json and cross-platform manifests share the same version as packages/tracefolio-mcp/package.json
    pkg_version = json.loads(
        (ROOT / "packages" / "tracefolio-mcp" / "package.json").read_text(encoding="utf-8")
    )["version"]
    root_manifest = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
    assert root_manifest["name"] == "tracefolio"
    assert root_manifest["$schema"].startswith("https://")
    assert root_manifest["version"] == pkg_version
    for rel in (".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"):
        manifest = json.loads((ROOT / rel).read_text(encoding="utf-8"))
        assert manifest["version"] == pkg_version
    marketplace = json.loads(
        (ROOT / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8")
    )
    assert marketplace["plugins"][0]["version"] == pkg_version


def test_skills_frontmatter_progressive_disclosure_and_references():
    skills_dir = ROOT / "skills"
    assert skills_dir.is_dir()
    expected_skills = {
        "portfolio-onboarding",
        "evidence-analysis",
        "snapshot-reading",
        "check-updates",
        "authorship-audit",
        "resume-builder",
    }
    found = {p.name for p in skills_dir.iterdir() if p.is_dir()}
    assert found == expected_skills

    for skill_name in expected_skills:
        skill_md = skills_dir / skill_name / "SKILL.md"
        assert skill_md.is_file()
        fm, body = _split_frontmatter(skill_md)
        assert fm["name"] == skill_name
        assert KEBAB_RE.fullmatch(fm["name"])
        desc = fm["description"]
        assert isinstance(desc, str) and 20 <= len(desc) <= 1024
        lines = skill_md.read_text(encoding="utf-8").splitlines()
        assert len(lines) < 500, f"{skill_md} exceeds 500-line progressive disclosure limit"
        assert body.strip()

    assert (skills_dir / "evidence-analysis" / "references" / "commit-reading.md").is_file()
    assert (skills_dir / "evidence-analysis" / "references" / "measurement-rubric.md").is_file()
    assert (skills_dir / "evidence-analysis" / "references" / "proposal-schema.md").is_file()
    assert (skills_dir / "resume-builder" / "references" / "rendercv-spec.md").is_file()
    assert (skills_dir / "resume-builder" / "references" / "writing-standards.md").is_file()
    assert (skills_dir / "resume-builder" / "references" / "judge-rubric.md").is_file()


def test_commands_rules_and_legacy_cli_removed():
    rules_md = ROOT / "rules" / "AGENTS.md"
    assert rules_md.is_file()
    assert len(rules_md.read_text(encoding="utf-8").splitlines()) < 100

    expected_commands = {
        "setup.md",
        "connect.md",
        "sync.md",
        "check-updates.md",
        "edit-evidence.md",
        "summary.md",
        "audit.md",
        "resume.md",
    }
    found_cmds = {p.name for p in (ROOT / "commands").glob("*.md")}
    assert found_cmds == expected_commands
    for cmd_file in (ROOT / "commands").glob("*.md"):
        fm, body = _split_frontmatter(cmd_file)
        assert isinstance(fm.get("description"), str) and fm["description"].strip()
        assert body.strip()

    # Legacy CLI files removed
    assert not (ROOT / "src" / "tracefolio" / "cli.py").exists()
    assert not (ROOT / "load-config.ps1").exists()
    assert not (ROOT / "tools" / "check_resume_layout.py").exists()
    assert not (ROOT / "src" / "tracefolio" / "sources" / "github_public.py").exists()

    # pyproject exposes only tracefolio-mcp
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert 'tracefolio-mcp = "tracefolio.mcp_server:main"' in pyproject
    assert 'tracefolio = "tracefolio.cli:main"' not in pyproject
