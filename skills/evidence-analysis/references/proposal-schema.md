# AnalysisProposal Schema Reference

Pass this JSON structure to `proposal_apply(project_id=..., proposal={...})`. Replace all synthetic IDs and values with concrete data from the active packet.

```json
{
  "schema_version": "1.0.0",
  "language": "en",
  "packet_id": "packet-example",
  "packet_digest": "exact-packet-digest-from-packet",
  "project_id": "demo",
  "base_generation_id": null,
  "collection_revision": 1,
  "project_summary": "Concise English summary grounded in observed files.",
  "work_updates": [
    {
      "work_id": "query-router",
      "title": "Deterministic Query Router",
      "problem": "Route user queries reliably without unbounded graph traversal.",
      "actions": [
        "Implemented deterministic routing handlers and schema validation."
      ],
      "skills": [
        { "name": "Python", "evidence_refs": ["e1"] },
        { "name": "Pydantic", "evidence_refs": ["e1"] }
      ],
      "claims": [
        {
          "claim_id": "router-pass-rate",
          "statement": "On golden_v2 (100 questions, LLM-judged), the router achieved an 82.0% answerable pass rate (64/78).",
          "status": "observed",
          "evidence_refs": ["e2"],
          "metric": {
            "value": "82.0",
            "unit": "percent",
            "scope": "golden_v2 answerable pass rate (64/78, LLM-judged, single web client)",
            "evidence_refs": ["e2"]
          }
        }
      ],
      "contribution": "self_authored",
      "implementation_status": "implemented",
      "analysis_status": "ready",
      "review_status": "unreviewed",
      "unknowns": [
        "Evaluated on golden_v2 rather than live production traffic."
      ],
      "provenance": {
        "source_ids": ["main"],
        "evidence_refs": ["e1", "e2"],
        "collection_ids": [],
        "packet_ids": ["packet-example"]
      }
    }
  ],
  "analyzed_evidence_ids": ["*"],
  "excluded_evidence": [
    {
      "evidence_id": "e3",
      "reason": "other_authored"
    }
  ]
}
```

## Validation Rules Enforced by `proposal_apply`
- `review_status` **must** be `"unreviewed"` (machine review is forbidden).
- Every ID in `packet.allowed_evidence_ids` must be accounted for once across `analyzed_evidence_ids` (or `["*"]`) and `excluded_evidence`.
- Excluded or retracted evidence cannot be cited in any claim, metric, skill, or provenance.
- `contribution: "self_authored"` requires configured owner identity plus at least one `attribution == "self"` evidence record; otherwise keep `"collaborative"` (when `self`/`shared` exists) or `"unverified"`.
- `implementation_status: "deployed"` requires `deployment` or `user_note` evidence.
- `Claim.metric` requires at least one `measurement` or `user_note` evidence record.
