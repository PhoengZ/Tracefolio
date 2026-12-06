---
name: portfolio-onboarding
description: Guides first-time Tracefolio setup including GitHub OAuth Device Flow, linking GitHub or local directories, and initializing profile.yaml. Use when the user asks to set up Tracefolio, connect GitHub, or add local project folders.
---

# Portfolio Onboarding

Configure Tracefolio inside `~/.tracefolio/` using MCP tools so the user never edits environment variables or manual binding files.

## Step 1 — Inspect Current State
1. Call `github_auth_status()` to see whether GitHub OAuth is already configured and whether private scopes are enabled.
2. Call `source_manage(action="list")` to see existing connected projects.

## Step 2 — Connect GitHub via OAuth Device Flow (Optional, Public-First)
If the user wants to track GitHub repositories:
1. Ask whether they want **Public repositories only (recommended default)** or want to **opt in to Private repositories**.
2. Call `github_auth_start(include_private=False)` (or `True` only after explicit user consent).
   - If the tool returns `github_oauth_not_configured`, instruct the user to set `TRACEFOLIO_GITHUB_CLIENT_ID` (from their free GitHub OAuth App with *Enable Device Flow* checked) or set `GITHUB_TOKEN` as a fallback.
3. Show the returned `user_code` and `verification_uri` (`https://github.com/login/device`) clearly.
4. Once the user approves in their browser, call `github_auth_complete(flow_id=...)`.
   - The server stores the token strictly in the OS Keyring and automatically syncs `github_user_id`, `github_login`, and verified emails into `~/.tracefolio/workspace.json` for authorship matching.
5. Call `github_list_repos(include_private=...)`, show candidate repositories, and connect user-approved repositories via `source_connect_github(repository=..., project_id=..., title=..., allow_private=...)`.

## Step 3 — Connect Local Project Directories
For any local folder the user wants to track:
1. Ask for the absolute folder path, a stable kebab-case `project_id`, and a short `title`/`context`.
2. Call `source_connect_directory(path=..., project_id=..., title=..., context=..., collection_mode="snapshot")`.
   - The server automatically detects `local_git` vs `local_directory` and enforces path-traversal/symlink/system-root guards.
3. Never scan or connect arbitrary neighboring folders outside what the user explicitly requests.

## Step 4 — Optional Redaction & Resume Profile Bootstrap
1. Ask if the user has private hostnames or company URLs to redact globally; if so, save them via `source_manage(action="update", redact_values=[...])`.
2. Call `resume_render(action="get_profile")`. If `exists` is `false` and the user plans to build resumes later, offer to save a baseline profile via `resume_render(action="save_profile", profile=...)`.

## Done Criteria
Report connected sources, GitHub auth status (never printing tokens), and offer `/tracefolio:sync` to collect initial evidence.
