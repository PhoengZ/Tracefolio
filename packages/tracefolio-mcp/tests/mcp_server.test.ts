import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  buildProviders,
  collectProjects,
  CollectionReport,
  providerFor,
  scanSnapshot,
} from "../src/collection.js";
import {
  createHybridRouter,
  resolveEngineMode,
  VALID_TOOL_NAMES,
} from "../src/hybrid_router.js";
import { createTracefolioServer } from "../src/mcp_server.js";
import {
  digest,
  StateStore,
  TracefolioError,
  Workspace,
  type KeyringBackend,
  type SourceProvider,
  type GitHubTransport,
  type InvestigationPacket,
} from "../src/index.js";

const EXPECTED_14_TOOLS = [
  "github_auth_start",
  "github_auth_complete",
  "github_auth_status",
  "github_list_repos",
  "source_connect_github",
  "source_connect_directory",
  "source_manage",
  "portfolio_status",
  "evidence_collect",
  "investigation_packet",
  "proposal_apply",
  "evidence_edit",
  "portfolio_summarize",
  "resume_render",
].sort();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function makeMemoryKeyring(): KeyringBackend {
  const store = new Map<string, string>();
  return {
    getPassword(service: string, account: string): string | null {
      return store.get(`${service}\0${account}`) ?? null;
    },
    setPassword(service: string, account: string, password: string): void {
      store.set(`${service}\0${account}`, password);
    },
    deletePassword(service: string, account: string): boolean {
      return store.delete(`${service}\0${account}`);
    },
  };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writeSyntheticPng(
  targetPath: string,
  width: number,
  height: number,
  inkBox: [number, number, number, number],
): void {
  const [x0, y0, x1, y1] = inkBox;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3, 255);
    row[0] = 0; // filter None
    if (y >= y0 && y <= y1) {
      for (let x = x0; x <= x1; x++) {
        const off = 1 + x * 3;
        row[off] = 20;
        row[off + 1] = 20;
        row[off + 2] = 20;
      }
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(Buffer.concat(rows));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(
    targetPath,
    Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]),
  );
}

function buildProposalForPacket(packet: InvestigationPacket, workId = "checkpoint"): Record<string, unknown> {
  const ev = packet.evidence[0];
  return {
    project_id: packet.project_id,
    packet_id: packet.packet_id,
    packet_digest: packet.packet_digest,
    base_generation_id: packet.base_generation_id,
    collection_revision: packet.collection_revision,
    project_summary: `Summary for ${packet.project_id}.`,
    analyzed_evidence_ids: [...packet.allowed_evidence_ids],
    excluded_evidence: [],
    work_updates: [
      {
        work_id: workId,
        title: "Implemented deterministic router",
        problem: "Route incoming queries deterministically.",
        actions: ["Added router.py handler"],
        skills: [
          {
            name: "Python",
            evidence_refs: [ev.evidence_id],
          },
        ],
        claims: [
          {
            claim_id: "router-impl",
            statement: "Implemented deterministic SQL routing.",
            status: "observed",
            evidence_refs: [ev.evidence_id],
            metric: null,
          },
        ],
        contribution: "unverified",
        implementation_status: "implemented",
        analysis_status: "ready",
        review_status: "unreviewed",
        unknowns: [],
        provenance: {
          source_ids: [ev.source_id],
          evidence_refs: [ev.evidence_id],
          collection_ids: [],
          packet_ids: [packet.packet_id],
        },
      },
    ],
  };
}

// =============================================================================
// 1. collection.ts unit tests
// =============================================================================

test("providerFor and buildProviders return all 4 source kinds", () => {
  const all = buildProviders();
  assert.deepEqual(Object.keys(all).sort(), [
    "github",
    "github_public",
    "local_directory",
    "local_git",
  ]);
  for (const kind of ["local_git", "local_directory", "github", "github_public"] as const) {
    const p = providerFor(kind);
    assert.equal(typeof p.collectSource, "function");
    assert.equal(typeof p.checkUpdates, "function");
    assert.equal(typeof p.scanPaths, "function");
    assert.equal(typeof p.readContext, "function");
  }
});

test("scanSnapshot and collectProjects handle scopes, fast_path, BigInt file_stats, and error isolation", async () => {
  const tmp = makeTempDir("tf-coll-");
  try {
    const home = path.join(tmp, "tf-home");
    const srcDir = path.join(tmp, "demo-src");
    fs.mkdirSync(path.join(srcDir, "generated"), { recursive: true });
    const appPath = path.join(srcDir, "app.py");
    fs.writeFileSync(appPath, "def run():\n    return 1\n", "utf8");
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(appPath, past, past);
    fs.writeFileSync(path.join(srcDir, "generated", "skip.py"), "x = 1\n", "utf8");

    const server = createTracefolioServer({ home, keyring: makeMemoryKeyring() });
    await server.callTool("source_connect_directory", {
      path: srcDir,
      project_id: "demo",
      title: "Demo",
    });

    const ws = Workspace.open(home);
    const config = ws.resolveConfig({ requireLocalDirs: true });

    // scanSnapshot lists eligible files read-only
    const scanned = await scanSnapshot(config, ["demo"]);
    assert.equal(scanned.project_id, "demo");
    assert.equal(scanned.next_offset, null);
    assert.deepEqual(scanned.paths.main, ["app.py", "generated/skip.py"]);

    // invalid scan scope
    await assert.rejects(
      () => scanSnapshot(config, ["demo", "other"]),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_scan_scope",
    );

    // invalid snapshot directory glob, non-ASCII space (NBSP), and non-array rejected
    await assert.rejects(
      () => collectProjects(config, ["demo"], { excludeDirs: { main: ["gen*"] } }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_snapshot_directory",
    );
    await assert.rejects(
      () => collectProjects(config, ["demo"], { excludeDirs: { main: ["dir\u00a0name"] } }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_snapshot_directory",
    );
    await assert.rejects(
      () =>
        collectProjects(config, ["demo"], {
          excludeDirs: { main: "not-an-array" as unknown as string[] },
        }),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_snapshot_directory",
    );

    // First collect with excludeDirs
    const rep1 = await collectProjects(config, ["demo"], {
      excludeDirs: { main: ["generated"] },
    });
    assert.ok(rep1 instanceof CollectionReport);
    assert.equal(rep1.partial, false);
    assert.equal(rep1.projects[0].status, "complete");
    assert.equal(rep1.projects[0].new_evidence, 1);
    assert.equal(rep1.projects[0].changed, true);

    // Second collect hits fast_path cleanly and handles BigInt file_stats in _meaningful without throwing
    const rep2 = await collectProjects(config, ["demo"]);
    assert.equal(rep2.partial, false);
    assert.equal(rep2.projects[0].new_evidence, 0);
    assert.equal(rep2.projects[0].changed, false);
    assert.equal(rep2.projects[0].fast_path_hit, true);

    // Provider error isolation: does not throw uncaught, marks partial + unavailable
    const failingProvider: SourceProvider = {
      checkUpdates: () => ({ status: "unknown" }),
      scanPaths: () => [],
      collectSource: () => {
        throw new TracefolioError("source_boom", "boom");
      },
      readContext: () => {
        throw new TracefolioError("source_boom", "boom");
      },
    };
    const repErr = await collectProjects(config, ["demo"], {
      providers: { local_directory: failingProvider },
    });
    assert.equal(repErr.partial, true);
    assert.equal(repErr.projects[0].status, "partial");
    assert.deepEqual(repErr.projects[0].limitations, ["source_boom"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. hybrid_router.ts unit tests
// =============================================================================

test("resolveEngineMode always returns ts and logs WARN on legacy or invalid TRACEFOLIO_ENGINE", () => {
  const logs: string[] = [];
  assert.equal(resolveEngineMode({}, (l) => logs.push(l)), "ts");
  assert.equal(resolveEngineMode({ TRACEFOLIO_ENGINE: "ts" }, (l) => logs.push(l)), "ts");
  assert.equal(logs.length, 0);

  assert.equal(resolveEngineMode({ TRACEFOLIO_ENGINE: "python" }, (l) => logs.push(l)), "ts");
  assert.equal(resolveEngineMode({ TRACEFOLIO_ENGINE: "HYBRID" }, (l) => logs.push(l)), "ts");
  assert.equal(logs.length, 2);
  assert.equal(JSON.parse(logs[0]).log_level, "WARN");
  assert.equal(JSON.parse(logs[0]).action, "legacy_engine_removed");
  assert.equal(JSON.parse(logs[1]).action, "legacy_engine_removed");

  assert.equal(resolveEngineMode({ TRACEFOLIO_ENGINE: "bogus" }, (l) => logs.push(l)), "ts");
  assert.equal(logs.length, 3);
  const parsed = JSON.parse(logs[2]);
  assert.equal(parsed.log_level, "WARN");
  assert.equal(parsed.action, "invalid_engine_mode");
});

test("createHybridRouter enforces 14-tool allowlist and supports handlerOverrides", async () => {
  assert.equal(VALID_TOOL_NAMES.size, 14);

  const calls: string[] = [];
  const handlers: Record<string, (args: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
  for (const name of VALID_TOOL_NAMES) {
    handlers[name] = async () => {
      calls.push(`ts:${name}`);
      return { engine: "ts", tool: name };
    };
  }

  const router = createHybridRouter(handlers);
  assert.equal(router.engine, "ts");
  assert.deepEqual(await router.dispatch("portfolio_status", {}), {
    engine: "ts",
    tool: "portfolio_status",
  });
  assert.deepEqual(calls, ["ts:portfolio_status"]);

  // Rejects non-allowlisted tool names
  await assert.rejects(
    () => router.dispatch("malicious_tool", {}),
    (err: unknown) => err instanceof TracefolioError && err.code === "unknown_tool",
  );

  // Supports targeted handlerOverrides for testing
  const overrideRouter = createHybridRouter(handlers, {
    handlerOverrides: {
      portfolio_summarize: async () => ({ overridden: true }),
    },
  });
  assert.deepEqual(await overrideRouter.dispatch("portfolio_summarize", {}), {
    overridden: true,
  });
});

// =============================================================================
// 3. mcp_server.ts MCP SDK protocol + 14-tool E2E unit tests
// =============================================================================

test("MCP server registers exact 14 tools via live MCP protocol transport", async () => {
  const tmp = makeTempDir("tf-mcp-list-");
  try {
    const { server } = createTracefolioServer({
      home: path.join(tmp, "tf-home"),
      keyring: makeMemoryKeyring(),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, EXPECTED_14_TOOLS);
      for (const tool of listed.tools) {
        assert.ok(tool.description && tool.description.trim().length > 10, `Missing description for ${tool.name}`);
      }

      // Calling a tool over MCP transport returns parseable JSON text
      const callRes = await client.callTool({
        name: "source_manage",
        arguments: { action: "list" },
      });
      const content = callRes.content as Array<{ type: string; text?: string }>;
      assert.equal(content[0].type, "text");
      const parsed = JSON.parse(content[0].text!);
      assert.equal(parsed.project_count, 0);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP server end-to-end Round 1 confirm + Round 2 edit, GitHub OAuth, and Resume render", async () => {
  const tmp = makeTempDir("tf-mcp-e2e-");
  try {
    const tfHome = path.join(tmp, "tf-home");
    const srcDir = path.join(tmp, "rag-router");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, "router.py"),
      "def route(q: str) -> str:\n    return 'sql'\n",
      "utf8",
    );

    const fakeKeyring = makeMemoryKeyring();
    const secretToken = "gho_TEST_TOKEN_NEVER_LEAK_123456";
    const fakeGithub: GitHubTransport = {
      getJson: async () => ({ data: {}, headers: {} }),
      listRepositories: async (opts) => {
        const repos = [
          {
            repository: "example/demo",
            private: false,
            default_branch: "main",
            description: "Demo",
            language: "TypeScript",
            updated_at: "2026-12-01T00:00:00Z",
            archived: false,
            fork: false,
          },
          {
            repository: "example/secret-repo",
            private: true,
            default_branch: "main",
            description: "Private",
            language: "Python",
            updated_at: "2026-12-01T00:00:00Z",
            archived: false,
            fork: false,
          },
        ];
        return opts?.includePrivate ? repos : repos.filter((r) => !r.private);
      },
    };

    const app = createTracefolioServer({
      home: tfHome,
      keyring: fakeKeyring,
      githubTransport: fakeGithub,
      httpPost: async (url) => {
        if (url.includes("device/code")) {
          return {
            device_code: "dev-code-123",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 1,
          };
        }
        return {
          access_token: secretToken,
          scope: "public_repo,read:user,user:email",
        };
      },
      httpGet: async (url) => {
        if (url.endsWith("/user")) {
          return [
            { id: 4242, login: "demo-dev", email: "demo@example.invalid" },
            { "x-oauth-scopes": "public_repo, read:user, user:email" },
          ];
        }
        return [[{ email: "demo@example.invalid", verified: true }], {}];
      },
      resumeRunner: (_yamlPath, outDir) => {
        fs.writeFileSync(path.join(outDir, "CV.pdf"), Buffer.from("%PDF-1.4\n"));
        writeSyntheticPng(path.join(outDir, "CV_1.png"), 850, 1100, [45, 45, 805, 1052]);
        return [0, ""];
      },
    });

    // OAuth Device Flow + identity sync to workspace.json (zero token leak)
    const started = await app.callTool("github_auth_start", {
      include_private: false,
      open_browser: false,
    });
    assert.equal(started.status, "authorization_required");
    const completed = await app.callTool("github_auth_complete", {
      flow_id: started.flow_id,
      wait_seconds: 5,
    });
    assert.equal(completed.status, "authenticated");
    assert.equal(completed.github_user_id, 4242);
    assert.equal(completed.github_login, "demo-dev");
    assert.ok(!JSON.stringify(completed).includes(secretToken));

    const authSt = await app.callTool("github_auth_status", {});
    assert.equal(authSt.authenticated, true);
    assert.equal(authSt.github_user_id, 4242);
    assert.equal(authSt.github_login, "demo-dev");

    // Public-first repo listing & GitHub source connect
    const pubRepos = await app.callTool("github_list_repos", { include_private: false });
    assert.equal(pubRepos.count, 1);
    const allRepos = await app.callTool("github_list_repos", { include_private: true });
    assert.equal(allRepos.count, 2);
    const ghConn = await app.callTool("source_connect_github", {
      repository: "example/demo",
      project_id: "gh-demo",
      title: "GitHub Demo",
    });
    assert.equal(ghConn.visibility, "public");
    assert.equal(ghConn.kind, "github");

    // Local directory connect -> status -> scan -> collect -> packet -> proposal -> edit -> summarize
    const dirConn = await app.callTool("source_connect_directory", {
      path: srcDir,
      project_id: "rag-router",
      title: "RAG Query Router",
      context: "Deterministic query router.",
    });
    assert.equal(dirConn.status, "created");
    assert.equal(dirConn.kind, "local_directory");

    const liveBefore = await app.callTool("portfolio_status", {
      project_ids: ["rag-router"],
      check_updates: true,
    });
    assert.equal(
      (liveBefore.projects as Array<Record<string, unknown>>)[0].has_updates,
      true,
    );

    const scan = await app.callTool("evidence_collect", {
      project_ids: ["rag-router"],
      scan_only: true,
    });
    assert.deepEqual((scan.paths as Record<string, string[]>).main, ["router.py"]);
    assert.equal(scan.next_offset, null);

    fs.mkdirSync(path.join(srcDir, "generated"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "generated", "copy.py"), "generated = True\n", "utf8");

    const collected = await app.callTool("evidence_collect", {
      project_ids: ["rag-router"],
      exclude_dirs: { main: ["generated"] },
    });
    const projRep = (collected.projects as Array<Record<string, unknown>>)[0];
    assert.equal(projRep.status, "complete");
    assert.equal(projRep.new_evidence, 1);

    const liveAfter = await app.callTool("portfolio_status", {
      project_ids: ["rag-router"],
      check_updates: true,
    });
    assert.equal(
      (liveAfter.projects as Array<Record<string, unknown>>)[0].has_updates,
      false,
    );

    const pktResp = await app.callTool("investigation_packet", {
      action: "create",
      project_id: "rag-router",
      include_payload: true,
    });
    assert.equal(pktResp.status, "created");
    const packet = pktResp.packet as InvestigationPacket;

    const prop = buildProposalForPacket(packet, "checkpoint");

    // Explicit empty project_id must NOT be silently overwritten (matches Python setdefault)
    const emptyProjIdRes = await app.callTool("proposal_apply", {
      project_id: "rag-router",
      proposal: { ...prop, project_id: "" },
    });
    assert.equal(emptyProjIdRes.error, "invalid_proposal");

    const pub1 = await app.callTool("proposal_apply", {
      project_id: "rag-router",
      proposal: prop,
    });
    assert.equal(pub1.status, "published");
    const gen1Id = pub1.generation_id as string;

    const rev1 = await app.callTool("evidence_edit", {
      action: "review_work",
      project_id: "rag-router",
      work_id: "checkpoint",
      review_status: "user_reviewed",
      reason: "Verified Round 1",
    });
    assert.equal(rev1.status, "reviewed");
    assert.equal(rev1.record_revision, 2);

    const evAdded = await app.callTool("evidence_edit", {
      action: "add_evidence",
      project_id: "rag-router",
      evidence_type: "measurement",
      payload: "Recorded 2026-12-01. Measured p95 latency 420ms across 5,000 queries.",
    });
    assert.equal(evAdded.status, "added");
    const measId = evAdded.evidence_id as string;
    const codeEvId = packet.allowed_evidence_ids[0];

    const amended = await app.callTool("evidence_edit", {
      action: "amend_work",
      project_id: "rag-router",
      work_id: "checkpoint",
      title: "Deterministic RAG Query Router with SLA",
      claims: [
        {
          claim_id: "router-impl",
          statement: "Implemented deterministic SQL routing.",
          status: "observed",
          evidence_refs: [codeEvId],
        },
        {
          claim_id: "router-p95",
          statement: "Achieved 420ms p95 latency.",
          status: "user_asserted",
          evidence_refs: [measId],
          metric: {
            value: "420",
            unit: "ms",
            scope: "p95 across 5,000 queries",
            evidence_refs: [measId],
          },
        },
      ],
      review_status: "user_reviewed",
    });
    assert.equal(amended.status, "amended");
    assert.equal(amended.record_revision, 3);
    assert.notEqual(amended.generation_id, gen1Id);

    const briefWithAudit = await app.callTool("portfolio_summarize", {
      project_ids: ["rag-router"],
      view: "brief",
      include_authorship_audit: true,
    });
    assert.equal(briefWithAudit.configured_project_count, 1);
    assert.ok(briefWithAudit.authorship_audit);

    // Resume tools
    const profBefore = await app.callTool("resume_render", { action: "get_profile" });
    assert.equal(profBefore.exists, false);
    const profSaved = await app.callTool("resume_render", {
      action: "save_profile",
      profile: { basics: { name: "Synthetic User" } },
    });
    assert.equal(profSaved.status, "saved");
    const rendered = await app.callTool("resume_render", {
      action: "render",
      role_slug: "Backend-Engineer",
      rendercv_yaml: "cv:\n  name: Synthetic User\n",
    });
    assert.equal(rendered.status, "rendered");
    assert.equal((rendered.layout as Record<string, unknown>).status, "PASS");
    const checked = await app.callTool("resume_render", {
      action: "check_layout",
      role_slug: "Backend-Engineer",
    });
    assert.equal(checked.status, "PASS");

    // Safe error boundary for unknown project
    const unknownErr = await app.callTool("portfolio_status", {
      project_ids: ["does-not-exist"],
    });
    assert.equal(unknownErr.error, "unknown_project");
    assert.equal(unknownErr.exit_code, 2);

    // Ensure digest/StateStore integrity of generated files
    const ws = Workspace.open(tfHome, { readOnly: true });
    const store = StateStore.open(ws.resolveConfig({ requireLocalDirs: false }), { readOnly: true });
    assert.ok(digest({ ok: true }).length === 64);
    assert.equal(store.readState("rag-router").current_generation_id, amended.generation_id);

    // Round 2b: update_evidence -> retract_evidence -> reopen_work -> remove_work
    const updatedEv = await app.callTool("evidence_edit", {
      action: "update_evidence",
      project_id: "rag-router",
      evidence_id: measId,
      payload: "Corrected p95 latency 390ms across 5,000 queries.",
    });
    assert.equal(updatedEv.status, "updated");
    assert.equal(updatedEv.supersedes_evidence_id, measId);
    const measV2 = updatedEv.evidence_id as string;

    const retracted = await app.callTool("evidence_edit", {
      action: "retract_evidence",
      project_id: "rag-router",
      evidence_id: measV2,
      reason: "Superseded",
    });
    assert.equal(retracted.status, "retracted");

    const reopened = await app.callTool("evidence_edit", {
      action: "reopen_work",
      project_id: "rag-router",
      work_id: "checkpoint",
    });
    assert.equal(reopened.status, "reopened");

    const removed = await app.callTool("evidence_edit", {
      action: "remove_work",
      project_id: "rag-router",
      work_id: "checkpoint",
    });
    assert.equal(removed.status, "removed");

    // source_manage disable -> enable -> update -> remove
    const dis = await app.callTool("source_manage", {
      action: "disable",
      project_id: "gh-demo",
    });
    assert.equal(dis.enabled, false);
    const en = await app.callTool("source_manage", {
      action: "enable",
      project_id: "gh-demo",
    });
    assert.equal(en.enabled, true);
    const rm = await app.callTool("source_manage", {
      action: "remove",
      project_id: "gh-demo",
    });
    assert.equal(rm.status, "removed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP server catches unexpected non-TracefolioError safely without leaking internal details", async () => {
  const logs: string[] = [];
  const explodingHandler = async () => {
    throw new Error("SECRET_INTERNAL_PATH_C:\\Users\\secret\\token_ghp_12345");
  };
  const app = createTracefolioServer({
    handlerOverrides: { source_manage: explodingHandler },
    logSink: (line) => logs.push(line),
  });
  const res = await app.callTool("source_manage", { action: "list" });
  assert.equal(res.error, "internal_error");
  assert.equal(res.exit_code, 4);
  assert.equal(res.message, "An unexpected operational error occurred.");
  assert.ok(!JSON.stringify(res).includes("SECRET_INTERNAL_PATH"));
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes("SECRET_INTERNAL_PATH"));
  assert.equal(JSON.parse(logs[0]).error_code, "internal_error");
});

test("MCP end-to-end migration flow: scope_drift -> include_out_of_scope scan -> source_manage/rescope -> stale work invalidation", async () => {
  const tmp = makeTempDir("tf-mcp-migration-");
  try {
    const tfHome = path.join(tmp, "tf-home");
    const repo = path.join(tmp, "py-to-ts");
    fs.mkdirSync(path.join(repo, "src", "py"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "py", "server.py"), "def run(): return 'py'\n", "utf8");
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Dev",
          GIT_AUTHOR_EMAIL: "dev@example.invalid",
          GIT_COMMITTER_NAME: "Dev",
          GIT_COMMITTER_EMAIL: "dev@example.invalid",
        },
      });
    git(["init", "-q"]);
    git(["add", "."]);
    git(["commit", "-qm", "initial python"]);

    const app = createTracefolioServer({ home: tfHome });

    // 1. Connect with narrow include_paths and publish initial Python work
    await app.callTool("source_connect_directory", {
      path: repo,
      project_id: "mig-demo",
      title: "Migration Demo",
      collection_mode: "snapshot",
      include_paths: ["src/py/**"],
    });
    const col1 = await app.callTool("evidence_collect", { project_ids: ["mig-demo"] });
    assert.equal((col1.projects as Array<Record<string, unknown>>)[0].new_evidence, 1);

    const pkt1 = await app.callTool("investigation_packet", {
      action: "create",
      project_id: "mig-demo",
      include_payload: true,
    });
    const packet1 = pkt1.packet as InvestigationPacket;
    const pub1 = await app.callTool("proposal_apply", {
      project_id: "mig-demo",
      proposal: buildProposalForPacket(packet1, "mcp-server"),
    });
    assert.equal(pub1.status, "published");

    // 2. Migrate to TypeScript outside include_paths and delete Python file
    git(["rm", "-q", "src/py/server.py"]);
    fs.mkdirSync(path.join(repo, "packages", "ts-mcp", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "packages", "ts-mcp", "src", "server.ts"),
      "export function run(): string { return 'ts'; }\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_TOKEN=xyz\n", "utf8");
    git(["add", "."]);
    git(["commit", "-qm", "migrate python to typescript"]);

    // 3. portfolio_status(check_updates=true) flags scope_drift and has_updates=true
    const status = await app.callTool("portfolio_status", {
      project_ids: ["mig-demo"],
      check_updates: true,
    });
    const projStatus = (status.projects as Array<Record<string, unknown>>)[0];
    assert.equal(projStatus.has_updates, true);
    const srcStatus = (projStatus.sources as Array<Record<string, unknown>>)[0];
    const upd = srcStatus.update as Record<string, unknown>;
    assert.equal(upd.scope_drift, true);
    assert.deepEqual(upd.out_of_scope_dirs, ["packages"]);

    // Guard: include_out_of_scope without scan_only fails cleanly
    const badScan = await app.callTool("evidence_collect", {
      project_ids: ["mig-demo"],
      include_out_of_scope: true,
    });
    assert.equal(badScan.error, "invalid_scan_scope");

    // 4. scan_only + include_out_of_scope reveals new TS file while blocking .env
    const scan = await app.callTool("evidence_collect", {
      project_ids: ["mig-demo"],
      scan_only: true,
      include_out_of_scope: true,
    });
    assert.deepEqual((scan.paths as Record<string, string[]>).main, [
      "packages/ts-mcp/src/server.ts",
    ]);
    assert.deepEqual((scan.out_of_scope_paths as Record<string, string[]>).main, [
      "packages/ts-mcp/src/server.ts",
    ]);

    // 5. Update include_paths via source_manage to exclude-first ["**"] and collect
    const managed = await app.callTool("source_manage", {
      action: "update",
      project_id: "mig-demo",
      include_paths: ["**"],
    });
    assert.equal(managed.status, "update");

    const col2 = await app.callTool("evidence_collect", { project_ids: ["mig-demo"] });
    const projCol2 = (col2.projects as Array<Record<string, unknown>>)[0];
    assert.equal(projCol2.needs_analysis, true);

    // 6. Verify old Python work is invalidated and passed into prior_works of next packet
    const statusAfter = await app.callTool("portfolio_status", { project_ids: ["mig-demo"] });
    const projAfter = (statusAfter.projects as Array<Record<string, unknown>>)[0];
    assert.deepEqual(projAfter.invalidated_work_ids, ["mcp-server"]);

    // 7. Also verify rescope deletion invalidation when switching include_dirs on a second project
    const repo2 = path.join(tmp, "rescope-demo");
    fs.mkdirSync(path.join(repo2, "src", "old_py"), { recursive: true });
    fs.writeFileSync(path.join(repo2, "src", "old_py", "legacy.py"), "x = 1\n", "utf8");
    const git2 = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo2,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Dev",
          GIT_AUTHOR_EMAIL: "dev@example.invalid",
          GIT_COMMITTER_NAME: "Dev",
          GIT_COMMITTER_EMAIL: "dev@example.invalid",
        },
      });
    git2(["init", "-q"]);
    git2(["add", "."]);
    git2(["commit", "-qm", "init"]);

    await app.callTool("source_connect_directory", {
      path: repo2,
      project_id: "rescope-demo",
      title: "Rescope Demo",
      collection_mode: "snapshot",
    });
    await app.callTool("evidence_collect", {
      project_ids: ["rescope-demo"],
      include_dirs: { main: ["src/old_py"] },
    });
    const rPkt = await app.callTool("investigation_packet", {
      action: "create",
      project_id: "rescope-demo",
      include_payload: true,
    });
    const rPacket = rPkt.packet as InvestigationPacket;
    const rPub = await app.callTool("proposal_apply", {
      project_id: "rescope-demo",
      proposal: buildProposalForPacket(rPacket, "legacy-work"),
    });
    assert.equal(rPub.status, "published");

    // Delete src/old_py/legacy.py and add packages/new_ts/app.ts, then switch include_dirs in one step
    git2(["rm", "-q", "src/old_py/legacy.py"]);
    fs.mkdirSync(path.join(repo2, "packages", "new_ts"), { recursive: true });
    fs.writeFileSync(path.join(repo2, "packages", "new_ts", "app.ts"), "export const x = 2;\n", "utf8");
    git2(["add", "."]);
    git2(["commit", "-qm", "replace with ts"]);

    await app.callTool("evidence_collect", {
      project_ids: ["rescope-demo"],
      include_dirs: { main: ["packages/new_ts"] },
    });
    const rStatus = await app.callTool("portfolio_status", { project_ids: ["rescope-demo"] });
    const rProj = (rStatus.projects as Array<Record<string, unknown>>)[0];
    assert.deepEqual(rProj.invalidated_work_ids, ["legacy-work"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
