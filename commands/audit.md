---
description: Run a read-only two-layer authorship audit on configured projects and works.
---

Follow `skills/authorship-audit/SKILL.md` for the requested scope ($ARGUMENTS or all configured projects):

1. Call `portfolio_summarize(view="brief", include_authorship_audit=True)` (read-only; never mutates state).
2. Report Layer 1 per-component authorship verdicts and Layer 2 work/claim alignment, flagging any False Positive or False Negative risks honestly.
