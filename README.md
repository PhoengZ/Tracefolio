# Tracefolio

A **cross-platform, Markdown-first AI Agent Plugin & MCP Server** that turns your GitHub repositories and local project directories into evidence-backed engineering portfolios and 1-page ATS resumes.

Works out of the box across **Claude Code**, **Antigravity**, **Cursor**, and any **MCP-compatible host** via `uvx --from git+https://github.com/PhoengZ/Tracefolio tracefolio-mcp`.

## Key Features

- **Cross-Platform Plugin Standard:** Ships root `plugin.json` + `mcp.json` (Open Agent Plugin v1.0 / Antigravity), `.claude-plugin/plugin.json` + `marketplace.json` (Claude Code), `.cursor-plugin/plugin.json` (Cursor), `.mcp.json` / `mcp_config.json`, modular `skills/*/SKILL.md`, slash commands in `commands/*.md`, and `rules/AGENTS.md`.
- **Zero-Backend GitHub OAuth (Public-First, Private Opt-In):** Uses **GitHub OAuth Device Flow (RFC 8628)** with no `client_secret` and zero hosted backend. Tokens stay strictly in your **OS Keyring** (Windows Credential Manager / macOS Keychain / Linux Secret Service) and never enter LLM prompts. Automatically syncs your GitHub account ID and verified emails for authorship auditing.
- **Dynamic Local Directory Linking:** Tell your agent to link any local folder (`source_connect_directory`) — automatically detects `local_git` vs `local_directory` with path-traversal, symlink, and system-root guards. No manual env vars or binding files required.
- **Round 2+ Editable Evidence & Confirmed Work Amendments:** Confirmed works in Round 1 can be refined anytime in Round 2+ (`evidence_edit`): add/update/retract owner-verified `measurement` or `user_note` evidence, or amend, confirm, reopen, or remove works while preserving every prior generation as an immutable audit trail.
- **1-Page Pixel-Verified ATS Resumes:** Markdown workflow (`skills/resume-builder/SKILL.md`) paired with the optional **RenderCV** MCP tool (`resume_render`) and built-in PNG ink-bounds symmetry checker.

## Quick Install

### Prerequisites
- Python 3.12+ and Git
- [`uv`](https://docs.astral.sh/uv/) (required on your `PATH` so AI hosts can launch `tracefolio-mcp` via `uvx` automatically):
  - **Windows (PowerShell):**
    ```powershell
    winget install astral-sh.uv
    # or:
    powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
    ```
  - **macOS / Linux:**
    ```bash
    brew install uv
    # or:
    curl -LsSf https://astral.sh/uv/install.sh | sh
    ```
  *(Restart your terminal or AI host after installing `uv` so `uvx` is available on `PATH`.)*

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
  Clone this repository or add the MCP server to your host's MCP config:
  ```json
  {
    "mcpServers": {
      "tracefolio": {
        "command": "uvx",
        "args": ["--from", "git+https://github.com/PhoengZ/Tracefolio", "tracefolio-mcp"],
        "env": {
          "TRACEFOLIO_GITHUB_CLIENT_ID": "<your-public-oauth-client-id>"
        }
      }
    }
  }
  ```
  *(For local development without pushing to GitHub, replace the `--from` URL with your local checkout path.)*
- **Local Development / Optional RenderCV Resume Toolchain:**
  ```text
  python -m pip install -e ".[dev]"
  # Optional 1-page PDF resume rendering via RenderCV:
  python -m pip install -e ".[dev,resume]"
  ```

### 2. Configure GitHub OAuth (2-Minute Free Setup)

Tracefolio uses **GitHub OAuth Device Flow** (free, no server, no `client_secret`):

1. On GitHub, go to **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Fill in any name (e.g. `Tracefolio Local`) and homepage URL (`https://github.com/PhoengZ/Tracefolio`), and check **"Enable Device Flow"**.
3. Copy the public **Client ID** and set `TRACEFOLIO_GITHUB_CLIENT_ID` in your persistent user environment or your MCP host's `env` block (or set `GITHUB_TOKEN` for headless/CI environments):
   ```powershell
   # Current shell session:
   $env:TRACEFOLIO_GITHUB_CLIENT_ID = "<your-public-oauth-client-id>"
   # Persist for GUI MCP hosts on Windows:
   [Environment]::SetEnvironmentVariable("TRACEFOLIO_GITHUB_CLIENT_ID", "<your-public-oauth-client-id>", "User")
   ```
   *(POSIX shells: add `export TRACEFOLIO_GITHUB_CLIENT_ID="<your-public-oauth-client-id>"` to `~/.zshrc` or `~/.bashrc`, or place it under `"env"` in your MCP config.)*

## Using Tracefolio in Chat

| Slash Command | Natural Request | What It Does |
|---|---|---|
| `/tracefolio:setup` | *"Set up Tracefolio and connect my GitHub"* | Runs GitHub OAuth Device Flow (public-first; private opt-in), discovers repos, and links initial folders |
| `/tracefolio:connect` | *"Connect `D:/projects/rag-router` as project `rag-router`"* | Links a local directory or GitHub repo into `~/.tracefolio/workspace.json` |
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

## MCP Tools Surface (14 Focused Tools)

1. **Auth:** `github_auth_start`, `github_auth_complete`, `github_auth_status`
2. **Sources:** `github_list_repos`, `source_connect_github`, `source_connect_directory`, `source_manage`
3. **Collect & Investigate:** `portfolio_status`, `evidence_collect`, `investigation_packet`
4. **Knowledge & Round 2+ Edits:** `proposal_apply`, `evidence_edit`
5. **Summary & Resume:** `portfolio_summarize`, `resume_render`

## Development & Verification

```text
python -m ruff check .
python -m pytest -q
git diff --check
```

All tests use synthetic fixtures and mocked GitHub/Keyring transports (zero live network calls or private repositories). See [docs/security.md](docs/security.md) for security boundaries.
