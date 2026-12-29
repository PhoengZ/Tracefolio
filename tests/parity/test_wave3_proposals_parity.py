"""Cross-language Python <-> TypeScript Wave 3 Packets & Proposals Parity tests.

Verifies bidirectional round-trip compatibility between Python
(``semantic.py``, ``investigation.py``, ``proposals.py``) and TypeScript
(``semantic.ts``, ``investigation.ts``, ``proposals.ts``) in isolated ``tmp_path`` homes:
- Python writes evidence & state -> TS ``createPacket`` -> Python ``read_packet`` + ``validate_packet``.
- TS ``applyProposalData`` publishes Gen 1 (``review_status="unreviewed"``) -> Python
  ``read_state``, ``current``, and ``summarize_portfolio`` pass 100%.
- Python ``create_packet`` -> TS ``applyProposalData`` validates Python's ``packet_digest``
  and publishes Gen 1 & incremental Gen 2 -> Python reads back 100%.
- Non-Python semantic map parity (Go/TS/Java/Proto/SQL/YAML/Markdown) & cross-language lock contention.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from tracefolio.collection import collect_projects
from tracefolio.contracts.routes import ProjectRoute, RouteRegistry, SourceRoute, WorkUnit
from tracefolio.investigation import create_packet, validate_packet
from tracefolio.portfolio import brief_portfolio, summarize_portfolio
from tracefolio.semantic import build_semantic_map
from tracefolio.sources.base import canonical, evidence
from tracefolio.state import StateStore
from tracefolio.workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[2]
TS_PKG_DIR = REPO_ROOT / "packages" / "tracefolio-mcp"


def _run_ts(script: str, payload: dict) -> dict:
    """Execute a small ESM snippet against packages/tracefolio-mcp via Node + tsx."""
    proc = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", script],
        cwd=str(TS_PKG_DIR),
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"TS runner exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def _setup_workspace(tmp_path: Path) -> tuple[Workspace, Path]:
    home = tmp_path / "tf-home"
    src_dir = tmp_path / "demo-src"
    src_dir.mkdir(parents=True, exist_ok=True)
    (src_dir / "engine.py").write_text(
        "class Engine:\n    def execute(self, payload):\n        return payload\n",
        encoding="utf-8",
    )
    (src_dir / "docs").mkdir()
    (src_dir / "docs" / "benchmark.md").write_text(
        "# Benchmark Results\n\nObserved p99 latency 14.2 ms on 1000 requests.\n",
        encoding="utf-8",
    )

    ws = Workspace.open(home)
    registry = RouteRegistry(
        state_dir_env=None,
        owner={
            "author_emails": ["dev@example.invalid"],
            "github_user_id": 42001,
            "github_login": "synthetic-dev",
        },
        privacy={"redact_values": ["ความลับไทย", "AcmeSecretCorp"]},
        projects=[
            ProjectRoute(
                project_id="demo",
                title="Demo Engine",
                context="Synthetic checkpoint and benchmark engine.",
                sources=[
                    SourceRoute(
                        source_id="code",
                        kind="local_directory",
                        collection_mode="snapshot",
                        root_path=str(src_dir.resolve()),
                        include_paths=["**"],
                        work_units=[
                            WorkUnit(
                                work_id="work-engine",
                                context="Core engine implementation.",
                                include_paths=["engine.py", "docs/**"],
                            )
                        ],
                    )
                ],
            )
        ],
    )
    ws.save(registry)
    return ws, src_dir


def test_python_writes_state_then_ts_create_packet_and_apply_proposal_read_by_python(
    tmp_path: Path,
) -> None:
    """Python collects -> TS createPacket -> Python validates -> TS applyProposalData -> Python reads."""
    ws, _ = _setup_workspace(tmp_path)
    cfg = ws.resolve_config()

    # 1. Python writes evidence & state via collect_projects
    report = collect_projects(cfg, ["demo"])
    assert not report.partial

    # 2. TS creates packet from Python-written evidence & state
    ts_pkt_out = _run_ts(
        r"""
        import fs from "node:fs";
        import { StateStore, Workspace } from "./src/index.ts";
        import { createPacket, packetHash, validatePacket } from "./src/investigation.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const result = createPacket(store, "demo");
        const packet = store.readPacket(result.packet_id);
        validatePacket(packet);

        process.stdout.write(JSON.stringify({
          result: result.asDict(),
          packetId: packet.packet_id,
          packetDigest: packet.packet_digest,
          computedHash: packetHash(packet),
          aliases: packet.evidence_aliases,
          evidencePaths: packet.evidence.map((e) => [e.source_relative_path, e.evidence_id, e.evidence_type]),
        }));
        """,
        {"home": str(ws.home)},
    )

    assert ts_pkt_out["result"]["status"] == "created"
    assert ts_pkt_out["packetId"] == "packet-" + ts_pkt_out["packetDigest"][:24]
    assert ts_pkt_out["computedHash"] == ts_pkt_out["packetDigest"]

    # 3. Python reads TS-created packet and validates digest + schema 100%
    py_store = StateStore.open(cfg)
    py_packet = py_store.read_packet(ts_pkt_out["packetId"])
    validate_packet(py_packet)
    assert py_packet.packet_digest == ts_pkt_out["packetDigest"]
    assert len(py_packet.evidence) == 2

    # 4. TS applies proposal using aliases & wildcard ["*"] + measurement-backed Claim.metric
    ts_apply_out = _run_ts(
        r"""
        import fs from "node:fs";
        import { StateStore, Workspace } from "./src/index.ts";
        import { applyProposalData } from "./src/proposals.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const packet = store.readPacket(input.packetId);

        const byPath = new Map(packet.evidence.map((e) => [e.source_relative_path, e.evidence_id]));
        const reverseAlias = new Map(
          Object.entries(packet.evidence_aliases).map(([alias, eid]) => [eid, alias]),
        );
        const codeAlias = reverseAlias.get(byPath.get("engine.py"));
        const benchAlias = reverseAlias.get(byPath.get("docs/benchmark.md"));

        const proposal = {
          packet_id: packet.packet_id,
          packet_digest: packet.packet_digest,
          project_id: packet.project_id,
          base_generation_id: packet.base_generation_id,
          collection_revision: packet.collection_revision,
          project_summary: "Engine implementation with measured p99 latency.",
          work_updates: [
            {
              work_id: "work-engine",
              title: "Core Engine",
              actions: ["Implemented Engine.execute", "Recorded benchmark latency"],
              skills: [{ name: "Python", evidence_refs: [codeAlias] }],
              claims: [
                {
                  claim_id: "engine-exec",
                  statement: "Implements Engine.execute.",
                  status: "observed",
                  evidence_refs: [codeAlias],
                },
                {
                  claim_id: "engine-latency",
                  statement: "Measured 14.2 ms p99 latency on 1000 requests.",
                  status: "observed",
                  evidence_refs: [benchAlias],
                  metric: {
                    value: "14.2",
                    unit: "ms",
                    scope: "1000 requests",
                    evidence_refs: [benchAlias],
                  },
                },
              ],
              implementation_status: "implemented",
              analysis_status: "ready",
              provenance: {
                evidence_refs: [codeAlias, benchAlias],
                source_ids: ["code"],
              },
            },
          ],
          analyzed_evidence_ids: ["*"],
        };

        const first = applyProposalData(store, proposal);
        const second = applyProposalData(store, proposal);
        process.stdout.write(JSON.stringify({ first, second }));
        """,
        {"home": str(ws.home), "packetId": ts_pkt_out["packetId"]},
    )

    assert ts_apply_out["first"]["status"] == "published"
    assert ts_apply_out["second"] == {
        "status": "noop",
        "generation_id": ts_apply_out["first"]["generation_id"],
    }

    # 5. Python reads state, current generation, and summarizes portfolio 100% cleanly
    py_ledger = py_store.read_state("demo")
    assert py_ledger.current_generation_id == ts_apply_out["first"]["generation_id"]
    assert py_ledger.pending_analysis == []

    py_current = py_store.current("demo")
    assert py_current is not None
    assert py_current.generation_id == ts_apply_out["first"]["generation_id"]
    assert py_current.project.work_ids == ["work-engine"]
    work = py_current.work("work-engine")
    assert work.review_status == "unreviewed"
    assert work.record_revision == 1
    assert work.provenance.packet_ids == [ts_pkt_out["packetId"]]

    py_summary = summarize_portfolio(py_store, cfg.registry)
    assert len(py_summary.entries) == 1
    assert py_summary.entries[0].status == "ready"
    assert py_summary.entries[0].works[0].review_status == "unreviewed"

    py_brief = brief_portfolio(py_summary)
    assert py_brief["entries"][0]["works"][0]["metrics"][0]["value"] == "14.2"


def test_python_create_packet_then_ts_apply_proposal_gen1_and_incremental_gen2(
    tmp_path: Path,
) -> None:
    """Python creates packet -> TS validates Python's packet_digest & publishes Gen 1 & Gen 2 -> Python reads."""
    ws, src_dir = _setup_workspace(tmp_path)
    cfg = ws.resolve_config()
    collect_projects(cfg, ["demo"])
    py_store = StateStore.open(cfg)

    # 1. Python creates Gen 1 packet
    py_pkt_res = create_packet(py_store, "demo")
    assert py_pkt_res.status == "created"
    py_pkt = py_store.read_packet(py_pkt_res.packet_id)

    # 2. TS validates Python's packet_digest, rejects bad guards, then publishes Gen 1
    ts_gen1 = _run_ts(
        r"""
        import fs from "node:fs";
        import { StateStore, TracefolioError, Workspace } from "./src/index.ts";
        import { packetHash, validatePacket } from "./src/investigation.ts";
        import { applyProposalData } from "./src/proposals.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const packet = store.readPacket(input.packetId);
        validatePacket(packet);

        const baseProposal = {
          packet_id: packet.packet_id,
          packet_digest: packet.packet_digest,
          project_id: packet.project_id,
          base_generation_id: packet.base_generation_id,
          collection_revision: packet.collection_revision,
          project_summary: "Initial engine analysis from Python packet.",
          work_updates: [
            {
              work_id: "work-engine",
              title: "Core Engine",
              actions: ["Implemented Engine.execute"],
              claims: [
                {
                  claim_id: "c1",
                  statement: "Implements Engine.execute.",
                  status: "observed",
                  evidence_refs: ["e1"],
                },
              ],
              implementation_status: "implemented",
              analysis_status: "ready",
              provenance: { evidence_refs: ["e1"], source_ids: ["code"] },
            },
          ],
          analyzed_evidence_ids: ["*"],
        };

        let reviewErr = null;
        try {
          const tampered = structuredClone(baseProposal);
          tampered.work_updates[0].review_status = "user_reviewed";
          applyProposalData(store, tampered);
        } catch (err) {
          reviewErr = err instanceof TracefolioError ? err.code : "other";
        }

        let unsafeErr = null;
        try {
          const unsafe = structuredClone(baseProposal);
          unsafe.project_summary = "Contains AcmeSecretCorp secret";
          applyProposalData(store, unsafe);
        } catch (err) {
          unsafeErr = err instanceof TracefolioError ? err.code : "other";
        }

        const published = applyProposalData(store, baseProposal);
        process.stdout.write(JSON.stringify({
          digestMatches: packetHash(packet) === input.expectedDigest,
          reviewErr,
          unsafeErr,
          published,
        }));
        """,
        {
            "home": str(ws.home),
            "packetId": py_pkt.packet_id,
            "expectedDigest": py_pkt.packet_digest,
        },
    )

    assert ts_gen1["digestMatches"] is True
    assert ts_gen1["reviewErr"] == "machine_review_forbidden"
    assert ts_gen1["unsafeErr"] == "unsafe_proposal_content"
    assert ts_gen1["published"]["status"] == "published"

    gen1_id = ts_gen1["published"]["generation_id"]
    gen1_cur = py_store.current("demo")
    assert gen1_cur is not None and gen1_cur.generation_id == gen1_id
    gen1_refs = set(gen1_cur.work("work-engine").provenance.evidence_refs)

    # 3. Python modifies file, collects, and creates Gen 2 packet with prior_works + aliases
    (src_dir / "engine.py").write_text(
        "class Engine:\n    def execute(self, payload):\n        return payload * 2\n",
        encoding="utf-8",
    )
    collect_projects(cfg, ["demo"])
    py_pkt2_res = create_packet(py_store, "demo")
    assert py_pkt2_res.status == "created"
    py_pkt2 = py_store.read_packet(py_pkt2_res.packet_id)
    assert len(py_pkt2.prior_works) == 1

    # 4. TS applies Gen 2 proposal against Python's Gen 2 packet
    ts_gen2 = _run_ts(
        r"""
        import fs from "node:fs";
        import { StateStore, Workspace } from "./src/index.ts";
        import { applyProposalData } from "./src/proposals.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home);
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg);
        const packet = store.readPacket(input.packetId);

        const published = applyProposalData(store, {
          packet_id: packet.packet_id,
          packet_digest: packet.packet_digest,
          project_id: packet.project_id,
          base_generation_id: packet.base_generation_id,
          collection_revision: packet.collection_revision,
          project_summary: "Updated engine implementation.",
          work_updates: [
            {
              work_id: "work-engine",
              title: "Core Engine",
              actions: ["Updated Engine.execute multiplier"],
              claims: [
                {
                  claim_id: "c1",
                  statement: "Updates Engine.execute return value.",
                  status: "observed",
                  evidence_refs: ["e1"],
                },
              ],
              implementation_status: "implemented",
              analysis_status: "ready",
              provenance: { evidence_refs: ["e1"], source_ids: ["code"] },
            },
          ],
          analyzed_evidence_ids: ["*"],
        });
        process.stdout.write(JSON.stringify({ published }));
        """,
        {"home": str(ws.home), "packetId": py_pkt2.packet_id},
    )

    assert ts_gen2["published"]["status"] == "published"
    gen2_cur = py_store.current("demo")
    assert gen2_cur is not None
    assert gen2_cur.generation_id != gen1_id
    gen2_work = gen2_cur.work("work-engine")
    assert gen2_work.record_revision == 2
    assert gen2_work.review_status == "unreviewed"
    assert gen1_refs <= set(gen2_work.provenance.evidence_refs)
    assert py_pkt2.evidence[0].evidence_id in gen2_work.provenance.evidence_refs
    assert py_store.read_state("demo").invalidated_work_ids == []
    assert py_store.read_state("demo").pending_analysis == []

    # Verify Gen 1 remained immutable on disk
    gen1_work_file = (
        cfg.state_root / "projects" / "demo" / "generations" / gen1_id / "works" / "work-engine.json"
    )
    assert json.loads(gen1_work_file.read_text(encoding="utf-8"))["record_revision"] == 1


def test_semantic_map_parity_and_cross_language_lock_contention(tmp_path: Path) -> None:
    """Non-Python semantic map output matches byte-for-byte and project locks contend across Py/TS."""
    ws, _ = _setup_workspace(tmp_path)
    cfg = ws.resolve_config()
    py_store = StateStore.open(cfg)
    project = cfg.registry.projects[0]
    req = py_store.source_request("demo", "code")

    samples = [
        (
            "svc/handler.go",
            "package handler\ntype OrderStore interface {}\nfunc (h *H) CreateOrder(x int) {}\n",
        ),
        (
            "web/app.ts",
            "export interface Config {}\nexport default async function startServer() {}\n",
        ),
        (
            "jvm/Service.java",
            "package com.demo;\npublic class Service {\n  public String run(int n) { return null; }\n}\n",
        ),
        (
            "proto/api.proto",
            "package api.v1;\nservice Orders {\n  rpc List (Req) returns (Resp);\n}\nmessage Req {}\n",
        ),
        (
            "db/init.sql",
            "CREATE TABLE IF NOT EXISTS orders (id INT);\nCREATE OR REPLACE VIEW v_orders AS SELECT * FROM orders;\n",
        ),
        (
            "api/spec.yaml",
            "paths:\n  /v1/orders/{id}:\n    get:\n      operationId: getOrder\n",
        ),
        ("docs/guide.md", "# Guide\n## Setup\n### Notes\n"),
    ]
    records = [evidence(req, "rev-1", rel, content) for rel, content in samples]
    for rec in records:
        py_store.put_evidence(rec)

    py_sem = [entry.model_dump(mode="json") for entry in build_semantic_map(project, records, cfg.policy)]

    ts_sem_out = _run_ts(
        r"""
        import fs from "node:fs";
        import { StateStore, Workspace, canonicalJson } from "./src/index.ts";
        import { buildSemanticMap } from "./src/semantic.ts";

        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        const ws = Workspace.open(input.home, { readOnly: true });
        const cfg = ws.resolveConfig();
        const store = StateStore.open(cfg, { readOnly: true });
        const records = input.evidenceIds.map((id) => store.readEvidence(id));
        const sem = buildSemanticMap(cfg.registry.projects[0], records, cfg.policy);
        process.stdout.write(JSON.stringify({ semCanonical: canonicalJson(sem) }));
        """,
        {"home": str(ws.home), "evidenceIds": [r.evidence_id for r in records]},
    )

    assert ts_sem_out["semCanonical"] == canonical(py_sem).decode("utf-8")

    # Cross-language project lock contention: Python holds lock -> TS createPacket & applyProposalData get project_locked
    collect_projects(cfg, ["demo"])
    pkt_id = create_packet(py_store, "demo").packet_id
    with py_store.lock("demo"):
        lock_out = _run_ts(
            r"""
            import fs from "node:fs";
            import { StateStore, TracefolioError, Workspace } from "./src/index.ts";
            import { createPacket } from "./src/investigation.ts";
            import { applyProposalData } from "./src/proposals.ts";

            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const ws = Workspace.open(input.home);
            const cfg = ws.resolveConfig();
            const store = StateStore.open(cfg);
            const packet = store.readPacket(input.packetId);

            let pktErr = null;
            try {
              createPacket(store, "demo");
            } catch (err) {
              pktErr = err instanceof TracefolioError ? [err.code, err.exitCode] : null;
            }

            let propErr = null;
            try {
              applyProposalData(store, {
                packet_id: packet.packet_id,
                packet_digest: packet.packet_digest,
                project_id: "demo",
                base_generation_id: packet.base_generation_id,
                collection_revision: packet.collection_revision,
                project_summary: "Locked summary.",
                work_updates: [],
                analyzed_evidence_ids: ["*"],
              });
            } catch (err) {
              propErr = err instanceof TracefolioError ? [err.code, err.exitCode] : null;
            }

            process.stdout.write(JSON.stringify({ pktErr, propErr }));
            """,
            {"home": str(ws.home), "packetId": pkt_id},
        )

    assert lock_out["pktErr"] == ["project_locked", 3]
    assert lock_out["propErr"] == ["project_locked", 3]
