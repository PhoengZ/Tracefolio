# Tracefolio

A **cross-platform, Markdown-first AI Agent Plugin & MCP Server** that turns your GitHub repositories and local project directories into evidence-backed engineering portfolios and 1-page ATS resumes.

Works out of the box across **Claude Code**, **Antigravity**, **Cursor**, and any **MCP-compatible host** via `npx -y @phaolap/tracefolio-mcp` (zero Python/`uv` setup required for all 14 core tools).

## Key Features

- **Cross-Platform Plugin Standard:** Ships root `plugin.json` + `mcp.json` (Open Agent Plugin v1.0 / Antigravity), `.claude-plugin/plugin.json` + `marketplace.json` (Claude Code), `.cursor-plugin/plugin.json` (Cursor), `.mcp.json` / `mcp_config.json`, modular `skills/*/SKILL.md`, slash commands in `commands/*.md`, and `rules/AGENTS.md`.
- **Zero-Backend GitHub OAuth (Public-First, Private Opt-In):** Uses **GitHub OAuth Device Flow (RFC 8628)** with no `client_secret` and zero hosted backend. Tokens stay strictly in your **OS Keyring** (Windows Credential Manager / macOS Keychain / Linux Secret Service) and never enter LLM prompts. Automatically syncs your GitHub account ID and verified emails for authorship auditing.
- **Dynamic Local Directory Linking:** Tell your agent to link any local folder (`source_connect_directory`) — automatically detects `local_git` vs `local_directory` with path-traversal, symlink, and system-root guards. No manual env vars or binding files required.
- **Round 2+ Editable Evidence & Confirmed Work Amendments:** Confirmed works in Round 1 can be refined anytime in Round 2+ (`evidence_edit`): add/update/retract owner-verified `measurement` or `user_note` evidence, or amend, confirm, reopen, or remove works while preserving every prior generation as an immutable audit trail.
- **1-Page Pixel-Verified ATS Resumes:** Markdown workflow (`skills/resume-builder/SKILL.md`) paired with the optional **RenderCV** MCP tool (`resume_render`) and built-in PNG ink-bounds symmetry checker.

## Quick Install

### Prerequisites
- **Node.js 22+** (ships with `npx`, used automatically by AI hosts to run the zero-dependency `@phaolap/tracefolio-mcp` bundle) and **Git**
- *(Optional — only needed if you want PDF resume rendering via `resume_render(action="render")`)*: [`rendercv[full]`](https://docs.rendercv.com/) installed on your `PATH` (all other 13 core tools plus `get_profile`, `save_profile`, and pure-Node `check_layout` require zero Python).

### 1. Install the Plugin

- **Claude Code:**
  ```text
  /plugin marketplace add PhoengZ/Tracefolio
  /plugin install tracefolio@tracefolio-marketplace
  ```
- **Antigravity:**
  ```text
  agy plugin install https://github.com/PhoengZ/Tracefolio
  ```
- **Cursor / Generic MCP Hosts:**
  Add the MCP server directly to your host's MCP config (no clone or manual dependency install required):
  ```json
  {
    "mcpServers": {
      "tracefolio": {
        "command": "npx",
        "args": ["-y", "@phaolap/tracefolio-mcp"]
      }
    }
  }
  ```
- **Local Development / Optional RenderCV Resume Toolchain:**
  ```text
  cd packages/tracefolio-mcp
  npm ci && npm run build
  # Optional 1-page PDF resume rendering via RenderCV:
  pip install "rendercv[full]"
  ```

### 2. Connect GitHub via OAuth (Zero Setup Required)

Tracefolio ships with a built-in public **GitHub OAuth Device Flow** app (RFC 8628 — free, no hosted server, no `client_secret`). Simply run `/tracefolio:setup` or `/tracefolio:portfolio-onboarding` in chat, enter the one-time 8-character code at `https://github.com/login/device`, and authorize access.

*(Optional override for self-hosted forks or headless CI: you can override the public Client ID via `TRACEFOLIO_GITHUB_CLIENT_ID`, or supply a personal token via `GITHUB_TOKEN`.)*

## Using Tracefolio in Chat

| Slash Command | Natural Request | What It Does |
|---|---|---|
| `/tracefolio:setup` | *"Set up Tracefolio and connect my GitHub"* | Runs GitHub OAuth Device Flow (public-first; private opt-in), discovers repos, and links initial folders |
| `/tracefolio:connect` | *"Connect `D:/projects/rag-router` as project `rag-router`"* | Links a local directory or GitHub repo into `~/.tracefolio/workspace.json` |
| `/tracefolio:check-updates` | *"Anything new since the last sync?"* | Check connected sources without changing saved work |
| `/tracefolio:sync` | *"Sync my projects and analyze new changes"* | Incrementally collects evidence, inspects packets, and publishes `unreviewed` work proposals |
| `/tracefolio:edit-evidence` | *"Update rag-router with our 390ms p95 production benchmark"* | Adds/updates/retracts `measurement` or `user_note` evidence and amends confirmed works in a new immutable generation |
| `/tracefolio:summary` | *"Show my saved portfolio"* | Read-only brief summary (never triggers collection or reanalysis) |
| `/tracefolio:audit` | *"Audit my actual authorship on team repos"* | Read-only two-layer component + work/claim authorship audit |
| `/tracefolio:resume` | *"Build a 1-page AI Engineer resume"* | Mandatory target-role gate → live hiring criteria search → RenderCV PDF/PNG + pixel layout check |

## Storage & Privacy Boundaries

All personal state stays **outside** this plugin repository under `~/.tracefolio/` (overrideable via `TRACEFOLIO_HOME`):

```text
~/.tracefolio/
├── workspace.json      # Connected GitHub repos, local folders, owner identity, redaction rules
├── state/              # Content-addressed evidence, packets, and immutable generations
├── profile.yaml        # Personal contact info, education, employment, and verified outcomes
└── resumes/            # Rendered 1-page ATS PDF/PNG outputs (Resume-<Role>/)
```

- GitHub OAuth tokens are stored exclusively in the **OS Keyring** and never printed to stdout, stderr, state JSON, or LLM context.
- Optional offline review workbench: open [tools/work-feedback.html](tools/work-feedback.html) directly in a local browser (zero network calls) to inspect exported portfolio JSON visually.

## Check for updates

Ask "Anything new since the last sync?" or run `/tracefolio:check-updates`.
The [check-updates skill](skills/check-updates/SKILL.md) uses
`portfolio_status(project_ids=["demo"], check_updates=True)`. The default status
call reads saved state only. The live check leaves saved checkpoints, evidence,
pending work and review decisions intact. Git uses the connected ref, folders
compare relative paths, modification times and sizes. Connection failures are
reported as unknown. An unchanged repo may still have saved evidence awaiting
analysis.

## Git commit collection

The [commit reading guide](skills/evidence-analysis/references/commit-reading.md)
explains how the agent uses messages, associated GitHub PR context and a single
net diff per text path per batch. Each commit retains its SHA. The agent can
request pinned content for selected files. Local Git stays offline and uses
the recorded commit messages. Notebook comparisons preserve parent cell lineage.

In `commits` mode, local Git and GitHub collect changes regardless of file,
message, diff or cumulative source size. Existing byte-limit settings in older
configurations are accepted. GitHub collection reconstructs missing text patches
from the parent and current revisions when the API provides the files.
`max_commits_per_run` controls the number of commits per batch. Sync resumes
from the saved queue. Investigation packets use their own `max_packet_bytes`.

## Snapshot directory selection

Use the [snapshot reading skill](skills/snapshot-reading/SKILL.md) before snapshot sync.
List eligible filenames without reading file contents or advancing state, then
collect the selected tree. Replace the example IDs with those from `portfolio_status`.

```python
evidence_collect(project_ids=["demo"], scan_only=True)
evidence_collect(project_ids=["demo"], exclude_dirs={"code": ["lib/external", "cache"]})
```

Follow `next_offset` with `offset` until null. To select only specific directories,
use `include_dirs={"code": ["src", "tests"]}`. Both maps accept literal relative
directory paths per source. The saved selection is reused until replaced.
Set `exclude_dirs={"code": []}` to reset it. Configured path and privacy rules still apply.

## MCP Tools Surface (14 Focused Tools)

1. **Auth:** `github_auth_start`, `github_auth_complete`, `github_auth_status`
2. **Sources:** `github_list_repos`, `source_connect_github`, `source_connect_directory`, `source_manage`
3. **Collect & Investigate:** `portfolio_status`, `evidence_collect`, `investigation_packet`
4. **Knowledge & Round 2+ Edits:** `proposal_apply`, `evidence_edit`
5. **Summary & Resume:** `portfolio_summarize`, `resume_render`

## Development & Verification

```text
cd packages/tracefolio-mcp
npm ci
npm run typecheck
npm test
npm run build
git diff --check
```

All tests run on pure Node.js 22+ using synthetic fixtures and mocked GitHub/Keyring transports (zero live network calls, zero Python runtime required). See [docs/security.md](docs/security.md) for security boundaries.
