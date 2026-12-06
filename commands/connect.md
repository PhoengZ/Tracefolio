---
description: Connect a local project directory or GitHub repository into ~/.tracefolio/workspace.json.
---

Connect a source to the user's Tracefolio workspace ($ARGUMENTS):

- **If the user provides a local directory path:** call `source_connect_directory(path=..., project_id=..., title=..., context=..., collection_mode="snapshot")` (auto-detects `local_git` vs `local_directory`).
- **If the user provides a GitHub repository (`owner/repo`):** default to `allow_private=False` (public-first). Only pass `allow_private=True` if the user explicitly opts in to a private repository and confirm their OAuth token has `repo` scope via `github_auth_status()`.
- Confirm the connected source summary and ask whether the user wants to run `/tracefolio:sync` next.
