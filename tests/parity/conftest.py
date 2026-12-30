"""Pytest configuration for cross-language Python <-> TypeScript parity tests.

- Pure-Python environments (such as ``.github/workflows/ci.yml``) skip ``tests/parity/``
  cleanly when Node.js >= 22 or ``packages/tracefolio-mcp/node_modules`` is absent.
- When ``TRACEFOLIO_REQUIRE_TS_PARITY=1`` (used by ``ts-mcp-ci.yml`` and local parity runs),
  missing Node >= 22 or missing ``node_modules`` FAILS loudly instead of silently skipping.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"
MIN_NODE_MAJOR = 22


def _check_ts_parity_prereqs() -> str | None:
    node_bin = shutil.which("node")
    if not node_bin:
        return "Node.js >= 22 is not installed on PATH."

    try:
        proc = subprocess.run(
            [node_bin, "-v"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
            check=False,
        )
    except OSError as exc:
        return f"Failed to execute node -v: {exc}"

    if proc.returncode != 0:
        return f"node -v exited with code {proc.returncode}."

    match = re.match(r"^v?(\d+)", proc.stdout.strip())
    if not match:
        return f"Could not parse Node.js version: {proc.stdout.strip()!r}"
    major = int(match.group(1))
    if major < MIN_NODE_MAJOR:
        return f"Node.js >= {MIN_NODE_MAJOR} is required for TS parity tests (found v{major})."

    node_modules = TS_PKG_DIR / "node_modules"
    if not node_modules.is_dir():
        return (
            f"TypeScript dependencies not installed at {node_modules}. "
            "Run 'npm ci' inside packages/tracefolio-mcp."
        )
    return None


def pytest_collection_modifyitems(
    config: pytest.Config,
    items: list[pytest.Item],
) -> None:
    parity_dir = Path(__file__).resolve().parent
    parity_items = [
        item
        for item in items
        if parity_dir in Path(str(item.path)).resolve().parents
    ]
    if not parity_items:
        return

    reason = _check_ts_parity_prereqs()
    if reason is None:
        return

    if os.environ.get("TRACEFOLIO_REQUIRE_TS_PARITY") == "1":
        raise pytest.UsageError(
            f"TRACEFOLIO_REQUIRE_TS_PARITY=1 but prerequisites are missing: {reason}"
        )

    skip_marker = pytest.mark.skip(reason=f"Skipping TS parity tests: {reason}")
    for item in parity_items:
        item.add_marker(skip_marker)
