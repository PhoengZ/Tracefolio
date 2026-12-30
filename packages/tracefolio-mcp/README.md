# `@phaolap/tracefolio-mcp`

Zero-backend, single-file bundled **Model Context Protocol (MCP)** server for [Tracefolio](https://github.com/PhoengZ/Tracefolio) — turning your GitHub repositories and local project folders into evidence-backed engineering portfolios and 1-page ATS resumes while keeping all data strictly on your machine.

## Features

- **Zero Runtime Dependencies & Zero Native Addons:** Ships a single self-contained ESM bundle (`dist/tracefolio-mcp.mjs`) requiring only **Node.js >= 22**.
- **Local-First & Privacy-Preserving:** All workspace config, evidence records, immutable generations, and resumes stay under `~/.tracefolio/` (or `TRACEFOLIO_HOME`). GitHub OAuth tokens are stored exclusively in your **OS Keyring** (Windows Credential Manager, macOS Keychain, Linux Secret Service).
- **14 Focused MCP Tools over `stdio` JSON-RPC 2.0:**
  - Auth & discovery: `github_auth_start`, `github_auth_complete`, `github_auth_status`, `github_list_repos`
  - Source management: `source_connect_github`, `source_connect_directory`, `source_manage`
  - Collection & inspection: `portfolio_status`, `evidence_collect`, `investigation_packet`, `proposal_apply`, `evidence_edit`, `portfolio_summarize`
  - Resume workflow: `resume_render` (`get_profile`, `save_profile`, `check_layout` built-in; optional external `rendercv` CLI for PDF rendering)

## Quick Usage (MCP Configuration)

Add `@phaolap/tracefolio-mcp` to any MCP-compatible host (Antigravity, Claude Code, Cursor, etc.):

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

## Full Plugin Installation

For slash commands (`/tracefolio:setup`, `/tracefolio:sync`, `/tracefolio:summary`, `/tracefolio:audit`, `/tracefolio:resume`), agent skills, and rules, install the full Tracefolio plugin from [https://github.com/PhoengZ/Tracefolio](https://github.com/PhoengZ/Tracefolio).

## License

MIT
