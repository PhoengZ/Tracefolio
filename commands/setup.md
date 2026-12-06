---
description: Run interactive Tracefolio onboarding (GitHub OAuth Device Flow, local directories, and profile.yaml).
---

Follow `skills/portfolio-onboarding/SKILL.md` to set up Tracefolio for the user:

1. Check current auth and workspace state via `github_auth_status()` and `source_manage(action="list")`.
2. Guide the user through GitHub OAuth Device Flow (`github_auth_start` -> `github_auth_complete`) with **public-first** scopes by default (ask before requesting `include_private=True`).
3. Offer to discover repositories (`github_list_repos`) and connect approved GitHub repos (`source_connect_github`) or local folders (`source_connect_directory`).
4. Check `~/.tracefolio/profile.yaml` via `resume_render(action="get_profile")` and offer to initialize it if missing.
