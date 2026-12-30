import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AnalysisLedgerSchema,
  AuthorshipAuditReportSchema,
  ProjectRecordSchema,
  RouteRegistrySchema,
  StateStore,
  TracefolioError,
  WorkRecordSchema,
  Workspace,
  canonicalJson,
  computeLedgerCoverage,
  createPrivacyPolicy,
  makeEvidence,
  projectFingerprint,
  sourceFingerprint,
  type ResolvedConfig,
} from "../src/index.js";
import {
  AI_EMAIL_PATTERNS,
  AI_NAME_PATTERNS,
  COAUTHOR_RE,
  DefaultGitHubAuthorshipTransport,
  LOW_SIGNAL_BASENAMES,
  assertSafeGitRevision,
  auditProjects,
  classifyCommitAttribution,
  componentKey,
  deriveSupportAssessment,
  execLocalGit,
  exportAudit,
  indexGithubPublicPaths,
  indexLocalGitPaths,
  isLowSignalPath,
  parseCoauthorTrailers,
  roundHalfToEven,
  updateGithubPublicPathsIncremental,
  updateLocalGitPathsIncremental,
  type GitHubApiResponse,
  type GitHubAuthorshipTransport,
} from "../src/authorship.js";

const OWNER_EMAIL = "owner@example.invalid";
const PEER_EMAIL = "peer@example.invalid";
const OWNER_GH_ID = 424242;
const PEER_GH_ID = 999999;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function runGit(
  repoDir: string,
  args: readonly string[],
  options: { email?: string; name?: string } = {},
): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  if (options.email) {
    env.GIT_AUTHOR_EMAIL = options.email;
    env.GIT_COMMITTER_EMAIL = options.email;
  }
  if (options.name) {
    env.GIT_AUTHOR_NAME = options.name;
    env.GIT_COMMITTER_NAME = options.name;
  }
  return execFileSync("git", ["-C", repoDir, ...args], {
    env,
    shell: false,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  }).trim();
}

function gitCommit(
  repoDir: string,
  relPath: string,
  content: string,
  message: string,
  options: { email?: string; name?: string } = {},
): string {
  const target = path.join(repoDir, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  const email = options.email ?? OWNER_EMAIL;
  const name = options.name ?? "Synthetic User";
  runGit(repoDir, ["add", relPath], { email, name });
  runGit(repoDir, ["commit", "-qm", message], { email, name });
  return runGit(repoDir, ["rev-parse", "HEAD"], { email, name });
}

class MultiAuthorFakeGitHub implements GitHubAuthorshipTransport {
  readonly headSha = "1".repeat(40);
  readonly cAnalytics = "2".repeat(40);
  readonly cGateway = "3".repeat(40);
  readonly cContractsOwner = "4".repeat(40);
  readonly cContractsPeer = "5".repeat(40);
  readonly cMerge = "6".repeat(40);
  readonly calls: Array<[string, Record<string, string>]> = [];
  private readonly isPrivate: boolean;
  private readonly rateLimitComponents: boolean;

  constructor(options: { private?: boolean; rateLimitComponents?: boolean } = {}) {
    this.isPrivate = options.private ?? false;
    this.rateLimitComponents = options.rateLimitComponents ?? false;
  }

  getAuthenticatedUser(): Record<string, unknown> {
    return { id: OWNER_GH_ID, login: "synthetic-owner" };
  }

  private commitItem(
    sha: string,
    authorId: number | null,
    email: string,
    message: string,
    parents?: string[],
    files?: Array<Record<string, unknown>>,
  ): Record<string, unknown> {
    const item: Record<string, unknown> = {
      sha,
      author: authorId !== null ? { id: authorId } : null,
      commit: {
        message,
        author: { email, date: "2026-01-10T00:00:00Z" },
      },
      parents: (parents ?? ["0".repeat(40)]).map((p) => ({ sha: p })),
    };
    if (files !== undefined) {
      item.files = files;
    }
    return item;
  }

  getJson(reqPath: string, params: Record<string, string> = {}): GitHubApiResponse {
    this.calls.push([reqPath, { ...params }]);
    if (reqPath === "/repos/org/backend") {
      return {
        data: {
          private: this.isPrivate,
          default_branch: "main",
          full_name: "org/backend",
          created_at: "2025-10-01T00:00:00Z",
        },
        headers: {},
      };
    }
    if (reqPath === `/repos/org/backend/git/trees/${this.headSha}`) {
      return {
        data: {
          sha: this.headSha,
          truncated: false,
          tree: [
            { path: "analytics-service/main.go", mode: "100644", type: "blob", sha: "b1", size: 24 },
            { path: "api-gateway/proxy.go", mode: "100644", type: "blob", sha: "b2", size: 24 },
            { path: "contracts/owner.proto", mode: "100644", type: "blob", sha: "b3", size: 24 },
            { path: "contracts/peer.proto", mode: "100644", type: "blob", sha: "b4", size: 24 },
          ],
        },
        headers: {},
      };
    }
    if (reqPath === "/repos/org/backend/commits") {
      const compPath = params.path;
      if (compPath === undefined) {
        return {
          data: [
            this.commitItem(
              this.cAnalytics,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "add analytics\n\nCo-authored-by: Claude <noreply@anthropic.com>",
            ),
            this.commitItem(this.cGateway, PEER_GH_ID, PEER_EMAIL, "add gateway"),
            this.commitItem(
              this.cContractsOwner,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "add owner contract",
            ),
            this.commitItem(this.cContractsPeer, PEER_GH_ID, PEER_EMAIL, "add peer contract"),
            this.commitItem(
              this.cMerge,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "Merge pull request #9",
              ["a".repeat(40), "b".repeat(40)],
            ),
          ],
          headers: {},
        };
      }
      if (this.rateLimitComponents) {
        throw new TracefolioError("github_rate_limited", "Operation could not be completed.", 3);
      }
      if (compPath === "analytics-service") {
        return {
          data: [
            this.commitItem(
              this.cAnalytics,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "add analytics\n\nCo-authored-by: Claude <noreply@anthropic.com>",
            ),
          ],
          headers: {},
        };
      }
      if (compPath === "api-gateway") {
        return {
          data: [
            this.commitItem(this.cGateway, PEER_GH_ID, PEER_EMAIL, "add gateway"),
            this.commitItem(
              this.cMerge,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "Merge pull request #9",
              ["a".repeat(40), "b".repeat(40)],
            ),
          ],
          headers: {},
        };
      }
      if (compPath === "contracts") {
        return {
          data: [
            this.commitItem(
              this.cContractsOwner,
              OWNER_GH_ID,
              OWNER_EMAIL,
              "add owner contract",
            ),
            this.commitItem(this.cContractsPeer, PEER_GH_ID, PEER_EMAIL, "add peer contract"),
          ],
          headers: {},
        };
      }
      return { data: [], headers: {} };
    }
    if (reqPath === `/repos/org/backend/commits/${this.cContractsOwner}`) {
      return {
        data: this.commitItem(
          this.cContractsOwner,
          OWNER_GH_ID,
          OWNER_EMAIL,
          "add owner contract",
          undefined,
          [{ filename: "contracts/owner.proto", status: "added" }],
        ),
        headers: {},
      };
    }
    throw new Error(`Unexpected API path: ${reqPath} ${JSON.stringify(params)}`);
  }
}

test("exported regex patterns and low-signal basenames match Python authorship rules", () => {
  assert.ok(COAUTHOR_RE instanceof RegExp);
  assert.ok(AI_EMAIL_PATTERNS.length === 5);
  assert.ok(AI_NAME_PATTERNS.length === 2);
  assert.ok(LOW_SIGNAL_BASENAMES.has("readme.md"));
  assert.ok(LOW_SIGNAL_BASENAMES.has("schema.ts"));
  assert.ok(LOW_SIGNAL_BASENAMES.has(".gitignore"));

  assert.equal(isLowSignalPath(null), true);
  assert.equal(isLowSignalPath(""), true);
  assert.equal(isLowSignalPath("docs/README.md"), true);
  assert.equal(isLowSignalPath("src/db/schema.ts"), true);
  assert.equal(isLowSignalPath("src/engine/worker.ts"), false);

  assert.equal(componentKey(null), "(root)");
  assert.equal(componentKey(""), "(root)");
  assert.equal(componentKey("README.md"), "README.md");
  assert.equal(componentKey("/services/api/main.ts"), "services");
  assert.equal(componentKey("analytics-service/main.go"), "analytics-service");
});

test("parseCoauthorTrailers distinguishes Claude, Codex, Gemini, Copilot, and [bot] from humans", () => {
  const owners = new Set([OWNER_EMAIL]);
  const aiMsg = [
    "feat: parser",
    "",
    "Co-authored-by: Claude <noreply@anthropic.com>",
    "Co-authored-by: OpenAI Codex <noreply@openai.com>",
    "Co-authored-by: gemini-code-assist[bot] <gemini-code-assist[bot]@users.noreply.github.com>",
    "Co-authored-by: GitHub Copilot <copilot@github.com>",
    "Co-authored-by: Gemini <gemini-cli@google.com>",
    "Co-authored-by: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>",
  ].join("\n");

  const [hasHuman, hasAi] = parseCoauthorTrailers(aiMsg, owners);
  assert.equal(hasHuman, false);
  assert.equal(hasAi, true);

  // Human named Claude with a normal corporate email must NOT be misclassified as an AI tool
  const humanClaudeMsg = "feat: api\n\nCo-authored-by: Claude Dupont <claude@company.invalid>\n";
  const [h2, ai2] = parseCoauthorTrailers(humanClaudeMsg, owners);
  assert.equal(h2, true);
  assert.equal(ai2, false);

  // Owner's own email in Co-authored-by does not count as another human
  const selfCoauthorMsg = `feat: clean\n\nCo-authored-by: Owner <${OWNER_EMAIL}>\n`;
  const [h3, ai3] = parseCoauthorTrailers(selfCoauthorMsg, owners);
  assert.equal(h3, false);
  assert.equal(ai3, false);
});

test("classifyCommitAttribution handles solo, AI-assisted, human co-authored, other, merge, githubAuthorId, and unknown identity", () => {
  const owners = new Set([OWNER_EMAIL]);

  // Solo + AI trailer -> self
  assert.deepEqual(
    classifyCommitAttribution(OWNER_EMAIL, {
      parentCount: 1,
      message: "feat: core\n\nCo-authored-by: Claude <noreply@anthropic.com>",
      ownerEmails: owners,
    }),
    ["self", false, true],
  );

  // Owner + human co-author -> shared
  assert.deepEqual(
    classifyCommitAttribution(OWNER_EMAIL, {
      parentCount: 1,
      message: "feat: pair\n\nCo-authored-by: Teammate <peer@example.invalid>",
      ownerEmails: owners,
    }),
    ["shared", true, false],
  );

  // Peer commit -> other
  assert.deepEqual(
    classifyCommitAttribution(PEER_EMAIL, {
      parentCount: 1,
      message: "feat: peer work",
      ownerEmails: owners,
    }),
    ["other", false, false],
  );

  // Merge commit -> unverified even if authored by owner
  assert.deepEqual(
    classifyCommitAttribution(OWNER_EMAIL, {
      parentCount: 2,
      message: "Merge branch 'feat'",
      ownerEmails: owners,
    }),
    ["unverified", false, false],
  );

  // GitHub numeric author.id takes precedence over email
  assert.deepEqual(
    classifyCommitAttribution("unlisted@example.invalid", {
      parentCount: 1,
      message: "feat: github verified",
      ownerEmails: new Set(),
      githubAuthorId: OWNER_GH_ID,
      ownerGithubId: OWNER_GH_ID,
    }),
    ["self", false, false],
  );

  // No identity configured -> unverified
  assert.deepEqual(
    classifyCommitAttribution(OWNER_EMAIL, {
      parentCount: 1,
      message: "feat: anon",
      ownerEmails: new Set(),
    }),
    ["unverified", false, false],
  );
});

test("deriveSupportAssessment applies anti-taint for low-signal basenames and minor glue touches", () => {
  // 1. README.md-only owner touch must not taint an otherwise other-authored app
  const [v1, s1] = deriveSupportAssessment(new Map([["other_account", 10]]), [
    ["other_account", "app/page.tsx", 0.0],
    ["other_account", "components/Header.tsx", 0.0],
    ["shared", "README.md", 0.25],
  ]);
  assert.equal(v1, "other_authored_only");
  assert.equal(s1, 0.0);

  // 2. Minor shared glue edit (<20% share, <=1 self commit) -> minor_touch_only
  const [v2, s2] = deriveSupportAssessment(new Map([["unmatched_local_author", 4]]), [
    ["unmatched_local_author", "src/nudges/Agent.ts", 0.0],
    ["unmatched_local_author", "src/nudges/Backoff.ts", 0.0],
    ["unmatched_local_author", "src/nudges/Repo.ts", 0.0],
    ["unmatched_local_author", "src/nudges/Scheduler.ts", 0.0],
    ["shared", "src/integrations/Client.ts", 0.4],
    ["shared", "src/db/schema.ts", 0.6],
    ["shared", "src/index.ts", 0.2],
  ]);
  assert.equal(v2, "minor_touch_only");
  assert.ok(s2 !== null && s2 < 0.2);

  // 3. Genuine co-owned work stays shared_supported
  const [v3, s3] = deriveSupportAssessment(
    new Map([
      ["self", 5],
      ["other_account", 3],
    ]),
    [
      ["self", "analytics-service/main.go", 1.0],
      ["shared", "api-gateway/auth.go", 0.6],
      ["other_account", "auth-service/login.go", 0.0],
    ],
  );
  assert.equal(v3, "shared_supported");
  assert.ok(s3 !== null && s3 >= 0.5);
});

test("indexLocalGitPaths and updateLocalGitPathsIncremental handle solo AI repo and mixed team repo", () => {
  const tmp = makeTempDir("tf-auth-local-");
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-q", "-b", "main"]);
    const baseSha = gitCommit(
      repo,
      "analytics-service/worker.py",
      "a = 1\n",
      "analytics\n\nCo-authored-by: Codex <noreply@openai.com>",
      { email: OWNER_EMAIL },
    );

    const req = {
      project_id: "demo",
      source: RouteRegistrySchema.parse({
        state_dir_env: null,
        projects: [
          {
            project_id: "demo",
            title: "Demo",
            context: "Demo context",
            sources: [
              {
                source_id: "backend",
                kind: "local_git",
                collection_mode: "snapshot",
                root_path: repo,
                include_paths: ["**/*.py"],
              },
            ],
          },
        ],
      }).projects[0].sources[0],
      locator: repo,
      limits: RouteRegistrySchema.parse({ state_dir_env: null }).limits,
      policy: createPrivacyPolicy([repo, OWNER_EMAIL]),
      owner_emails: new Set([OWNER_EMAIL]),
      owner_github_id: null,
      owner_github_login: null,
      snapshot_scope: { include_dirs: [], exclude_dirs: [] },
    };

    // Solo repo initially
    const soloIndex = indexLocalGitPaths(req, baseSha, execLocalGit);
    assert.equal(soloIndex.authorship_mode, "solo_owner");
    assert.equal(soloIndex.attributionForPath("analytics-service/worker.py"), "self");
    assert.equal(soloIndex.components[0].verdict, "self_only");
    assert.equal(soloIndex.components[0].ai_assisted_commits, 1);
    assert.equal(soloIndex.components[0].human_coauthored_commits, 0);

    // Add peer commit + shared edit -> incremental update transitions solo_owner -> mixed
    gitCommit(repo, "api-gateway/router.py", "g = 1\n", "gateway", { email: PEER_EMAIL });
    gitCommit(repo, "shared-lib/util.py", "u = 1\n", "init util", { email: OWNER_EMAIL });
    const headSha = gitCommit(repo, "shared-lib/util.py", "u = 2\n", "peer edit util", {
      email: PEER_EMAIL,
    });

    const allTreePaths = [
      "analytics-service/worker.py",
      "api-gateway/router.py",
      "shared-lib/util.py",
    ];
    const [updatedMap, updatedMode] = updateLocalGitPathsIncremental(
      req,
      baseSha,
      headSha,
      execLocalGit,
      {
        treePaths: allTreePaths,
        selectedPaths: ["api-gateway/router.py", "shared-lib/util.py"],
        previousMode: soloIndex.authorship_mode,
        previousAttributions: { ...soloIndex.path_attributions },
      },
    );
    assert.equal(updatedMode, "mixed");
    assert.equal(updatedMap["analytics-service/worker.py"], "self");
    assert.equal(updatedMap["api-gateway/router.py"], "other");
    assert.equal(updatedMap["shared-lib/util.py"], "shared");

    // Re-running with same target SHA reuses cache cleanly
    const [reusedMap, reusedMode] = updateLocalGitPathsIncremental(
      req,
      headSha,
      headSha,
      execLocalGit,
      {
        treePaths: allTreePaths,
        selectedPaths: ["shared-lib/util.py"],
        previousMode: updatedMode,
        previousAttributions: updatedMap,
      },
    );
    assert.equal(reusedMode, "mixed");
    assert.equal(reusedMap["shared-lib/util.py"], "shared");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("indexGithubPublicPaths and updateGithubPublicPathsIncremental separate components without fetching peer details", async () => {
  const api = new MultiAuthorFakeGitHub();
  const registry = RouteRegistrySchema.parse({
    state_dir_env: null,
    projects: [
      {
        project_id: "gelato",
        title: "Gelato",
        context: "Team repo",
        sources: [
          {
            source_id: "backend",
            kind: "github_public",
            collection_mode: "snapshot",
            repository: "org/backend",
            include_paths: ["**/*.go", "**/*.proto"],
          },
        ],
      },
    ],
  });
  const req = {
    project_id: "gelato",
    source: registry.projects[0].sources[0],
    locator: "org/backend",
    limits: registry.limits,
    policy: createPrivacyPolicy(["org/backend"]),
    owner_emails: new Set<string>(),
    owner_github_id: OWNER_GH_ID,
    owner_github_login: "synthetic-owner",
    snapshot_scope: { include_dirs: [], exclude_dirs: [] },
  };
  const treePaths = [
    "analytics-service/main.go",
    "api-gateway/proxy.go",
    "contracts/owner.proto",
    "contracts/peer.proto",
  ];

  const idx = await indexGithubPublicPaths(api, req, api.headSha, treePaths);
  assert.equal(idx.attributionForPath("analytics-service/main.go"), "self");
  assert.equal(idx.attributionForPath("api-gateway/proxy.go"), "other");
  assert.equal(idx.attributionForPath("contracts/owner.proto"), "shared");
  assert.equal(idx.attributionForPath("contracts/peer.proto"), "other");
  // Never fetched commit details for peer commits
  assert.equal(
    api.calls.some(([p]) => p.endsWith(api.cGateway) || p.endsWith(api.cContractsPeer)),
    false,
  );

  // Same target revision reuses cache with 0 additional API calls
  const callsBefore = api.calls.length;
  const [cached, mode] = await updateGithubPublicPathsIncremental(api, req, api.headSha, api.headSha, {
    treePaths,
    selectedPaths: ["analytics-service/main.go"],
    previousMode: idx.authorship_mode,
    previousAttributions: idx.path_attributions,
  });
  assert.equal(api.calls.length, callsBefore);
  assert.equal(mode, "mixed");
  assert.equal(cached["analytics-service/main.go"], "self");

  // Rate limit degrades to unverified (never falsely "other")
  const rlApi = new MultiAuthorFakeGitHub({ rateLimitComponents: true });
  const rlIdx = await indexGithubPublicPaths(rlApi, req, rlApi.headSha, treePaths);
  for (const p of treePaths) {
    assert.equal(rlIdx.attributionForPath(p), "unverified");
  }
});

test("auditProjects performs full two-layer component and work/claim audit, derives GitHub emails for local_git, and protects privacy", async () => {
  const tmp = makeTempDir("tf-auth-audit-");
  try {
    const localRepo = path.join(tmp, "private-repo");
    fs.mkdirSync(localRepo, { recursive: true });
    runGit(localRepo, ["init", "-q", "-b", "main"]);
    gitCommit(localRepo, "core/engine.py", "def run():\n    return 1\n", "build engine", {
      email: OWNER_EMAIL,
    });
    const localHead = gitCommit(
      localRepo,
      "ui/view.py",
      "def view():\n    return 2\n",
      "build view",
      { email: PEER_EMAIL },
    );

    const notesDir = path.join(tmp, "notes-dir");
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, "design.md"), "# Design\n", "utf8");

    const home = path.join(tmp, "tf-home");
    const ws = Workspace.open(home);
    const registry = RouteRegistrySchema.parse({
      state_dir_env: null,
      privacy: { redact_values: [OWNER_EMAIL, PEER_EMAIL] },
      projects: [
        {
          project_id: "pub-proj",
          title: "Public Team Project",
          context: "Synthetic public team project.",
          sources: [
            {
              source_id: "backend",
              kind: "github_public",
              collection_mode: "snapshot",
              repository: "org/backend",
              include_paths: ["**/*.go", "**/*.proto"],
            },
          ],
        },
        {
          project_id: "local-proj",
          title: "Private Local Project",
          context: "Synthetic private local git project.",
          sources: [
            {
              source_id: "service",
              kind: "local_git",
              collection_mode: "snapshot",
              root_path: localRepo,
              include_paths: ["**/*.py"],
            },
          ],
        },
        {
          project_id: "dir-proj",
          title: "Non-Git Notes",
          context: "Synthetic directory project.",
          sources: [
            {
              source_id: "notes",
              kind: "local_directory",
              root_path: notesDir,
              include_paths: ["*.md"],
            },
          ],
        },
      ],
    });
    ws.save(registry);
    const cfg: ResolvedConfig = ws.resolveConfig();
    const store = StateStore.open(cfg);

    const fakeGh = new MultiAuthorFakeGitHub();

    // Seed pub-proj evidence + published work
    const pubReq = store.sourceRequest("pub-proj", "backend");
    const evAnalytics = makeEvidence(
      pubReq,
      fakeGh.headSha,
      "analytics-service/main.go",
      "package demo\nfunc Run(){}\n",
      { attribution: "self" },
    );
    const evGateway = makeEvidence(
      pubReq,
      fakeGh.headSha,
      "api-gateway/proxy.go",
      "package demo\nfunc Proxy(){}\n",
      { attribution: "other" },
    );
    store.putEvidence(evAnalytics);
    store.putEvidence(evGateway);

    const pubRoute = cfg.registry.projects[0];
    const pubLedger = AnalysisLedgerSchema.parse({
      collection_revision: 1,
      route_fingerprint: projectFingerprint(cfg, pubRoute),
      sources: {
        backend: {
          cursor: { head: fakeGh.headSha },
          coverage: {
            state: "complete",
            sources: [
              {
                source_id: "backend",
                revision: fakeGh.headSha,
                collection_state: "complete",
                analysis_state: "complete",
              },
            ],
          },
          fingerprint: sourceFingerprint(cfg, pubRoute, pubRoute.sources[0]),
        },
      },
      evidence_ids: [evAnalytics.evidence_id, evGateway.evidence_id],
    });
    store.saveState("pub-proj", pubLedger);
    const pubWork = WorkRecordSchema.parse({
      project_id: "pub-proj",
      work_id: "backend-services",
      record_revision: 1,
      title: "Backend Services",
      claims: [
        {
          claim_id: "analytics-claim",
          statement: "Implements analytics.",
          status: "observed",
          evidence_refs: [evAnalytics.evidence_id],
        },
        {
          claim_id: "gateway-claim",
          statement: "Implements gateway.",
          status: "observed",
          evidence_refs: [evGateway.evidence_id],
        },
      ],
      provenance: {
        source_ids: ["backend"],
        evidence_refs: [evAnalytics.evidence_id, evGateway.evidence_id],
      },
      analysis_status: "ready",
    });
    const pubProjectRec = ProjectRecordSchema.parse({
      project_id: "pub-proj",
      record_revision: 1,
      title: "Public Team Project",
      summary: "Backend services.",
      source_ids: ["backend"],
      work_ids: ["backend-services"],
      evidence_ids: pubLedger.evidence_ids,
      coverage: computeLedgerCoverage(pubLedger),
    });
    store.publish("pub-proj", null, pubProjectRec, [pubWork], store.readState("pub-proj"));

    // Seed local-proj state at localHead
    const localRoute = cfg.registry.projects[1];
    store.saveState(
      "local-proj",
      AnalysisLedgerSchema.parse({
        collection_revision: 1,
        route_fingerprint: projectFingerprint(cfg, localRoute),
        sources: {
          service: {
            cursor: { head: localHead },
            coverage: {
              state: "complete",
              sources: [
                {
                  source_id: "service",
                  revision: localHead,
                  collection_state: "complete",
                  analysis_state: "complete",
                },
              ],
            },
            fingerprint: sourceFingerprint(cfg, localRoute, localRoute.sources[0]),
          },
        },
      }),
    );

    // Seed dir-proj state with inventory
    const dirRoute = cfg.registry.projects[2];
    store.saveState(
      "dir-proj",
      AnalysisLedgerSchema.parse({
        collection_revision: 1,
        route_fingerprint: projectFingerprint(cfg, dirRoute),
        sources: {
          notes: {
            cursor: { head: "dir-snap-1", inventory: { "design.md": "abc" } },
            coverage: {
              state: "complete",
              sources: [
                {
                  source_id: "notes",
                  revision: "dir-snap-1",
                  collection_state: "complete",
                  analysis_state: "complete",
                },
              ],
            },
            fingerprint: sourceFingerprint(cfg, dirRoute, dirRoute.sources[0]),
          },
        },
      }),
    );

    const beforeState = canonicalJson(store.readState("pub-proj"));
    const report = await auditProjects(store, cfg.registry, { githubTransport: fakeGh });
    AuthorshipAuditReportSchema.parse(report);

    // Immutability check
    assert.equal(canonicalJson(store.readState("pub-proj")), beforeState);

    // Identity derived from GitHub author.id
    assert.equal(report.identity.github_authenticated, true);
    assert.ok(report.identity.derived_email_count >= 1);
    assert.ok(report.identity.effective_email_count >= 1);

    const byProj = new Map(report.projects.map((p) => [p.project_id, p]));

    // Layer 1 + Layer 2 on pub-proj
    const pubAudit = byProj.get("pub-proj")!;
    assert.equal(pubAudit.assessment, "mixed_or_shared");
    const comps = new Map(pubAudit.sources[0].components.map((c) => [c.component, c]));
    assert.equal(comps.get("analytics-service")?.verdict, "self_only");
    assert.equal(comps.get("analytics-service")?.ai_assisted_commits, 1);
    assert.equal(comps.get("api-gateway")?.verdict, "other_only");
    assert.equal(comps.get("api-gateway")?.self_commits, 0);
    assert.equal(comps.get("api-gateway")?.merge_context_commits, 1);
    assert.equal(comps.get("contracts")?.verdict, "shared_with_others");
    assert.equal(comps.get("contracts")?.self_touched_files_count, 1);
    assert.equal(comps.get("contracts")?.total_head_files_count, 2);

    const workAudit = pubAudit.works[0];
    assert.equal(workAudit.assessment, "shared_supported");
    assert.equal(workAudit.semantic_contribution_status_unchanged, "unverified");
    const claimsById = new Map(workAudit.claims.map((c) => [c.claim_id, c]));
    assert.equal(claimsById.get("analytics-claim")?.support_verdict, "self_supported");
    assert.equal(claimsById.get("gateway-claim")?.support_verdict, "other_authored_only");

    // Layer 1 on local-proj using email derived from GitHub
    const localAudit = byProj.get("local-proj")!;
    assert.equal(localAudit.assessment, "mixed_or_shared");
    const localComps = new Map(localAudit.sources[0].components.map((c) => [c.component, c]));
    assert.equal(localComps.get("core")?.verdict, "self_only");
    assert.equal(localComps.get("core")?.self_lines_added, 2);
    assert.equal(localComps.get("ui")?.verdict, "unmatched_local_only");
    assert.equal(localAudit.sources[0].unmatched_local_author_count, 1);

    // Layer 1 on dir-proj
    const dirAudit = byProj.get("dir-proj")!;
    assert.equal(dirAudit.assessment, "unverifiable_non_git");
    assert.equal(dirAudit.sources[0].components[0].verdict, "unverifiable_non_git");

    // Export safety & zero PII/path leakage
    const outFile = path.join(cfg.state_root, "exports", "authorship-audit.json");
    exportAudit(store, report, outFile);
    const serialized = fs.readFileSync(outFile, "utf8");
    assert.equal(serialized.includes(OWNER_EMAIL), false);
    assert.equal(serialized.includes(PEER_EMAIL), false);
    assert.equal(serialized.includes(localRepo), false);
    assert.equal(serialized.includes(notesDir), false);
    assert.equal(serialized.includes("org/backend"), false);

    assert.throws(
      () => exportAudit(store, report, path.join(tmp, "outside.json")),
      (err: unknown) => err instanceof TracefolioError && err.code === "unsafe_export",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditProjects handles disabled, pending, broken projects and uses active claim refs without historical provenance taint", async () => {
  const tmp = makeTempDir("tf-auth-edge-");
  try {
    const repo = path.join(tmp, "mixed-repo");
    fs.mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-q", "-b", "main"]);
    gitCommit(repo, "mine/pipeline.py", "def run():\n    return 1\n", "feat: mine", {
      email: OWNER_EMAIL,
    });
    const headSha = gitCommit(
      repo,
      "teammate/other.py",
      "def other():\n    return 2\n",
      "feat: peer",
      { email: PEER_EMAIL },
    );

    const home = path.join(tmp, "tf-home");
    const ws = Workspace.open(home);
    const registry = RouteRegistrySchema.parse({
      state_dir_env: null,
      owner: { author_emails: [OWNER_EMAIL] },
      projects: [
        {
          project_id: "demo",
          title: "Demo",
          context: "Synthetic mixed repo.",
          sources: [
            {
              source_id: "repo",
              kind: "local_git",
              collection_mode: "snapshot",
              root_path: repo,
              include_paths: ["**/*.py"],
            },
          ],
        },
        {
          project_id: "disabled-proj",
          title: "Disabled",
          context: "Disabled context",
          enabled: false,
          sources: [
            {
              source_id: "repo",
              kind: "local_git",
              collection_mode: "snapshot",
              root_path: repo,
              include_paths: ["**/*.py"],
            },
          ],
        },
        {
          project_id: "pending-proj",
          title: "Pending",
          context: "Not collected yet",
          sources: [
            {
              source_id: "repo",
              kind: "local_git",
              collection_mode: "snapshot",
              root_path: repo,
              include_paths: ["**/*.py"],
            },
          ],
        },
        {
          project_id: "broken-proj",
          title: "Broken",
          context: "Corrupted state pointer",
          sources: [
            {
              source_id: "repo",
              kind: "local_git",
              collection_mode: "snapshot",
              root_path: repo,
              include_paths: ["**/*.py"],
            },
          ],
        },
      ],
    });
    ws.save(registry);
    const cfg = ws.resolveConfig();
    const store = StateStore.open(cfg);

    const req = store.sourceRequest("demo", "repo");
    const evMine = makeEvidence(req, headSha, "mine/pipeline.py", "def run():\n    return 1\n", {
      attribution: "self",
    });
    const evOther = makeEvidence(req, headSha, "teammate/other.py", "def other():\n    return 2\n", {
      attribution: "other",
    });
    store.putEvidence(evMine);
    store.putEvidence(evOther);

    const demoRoute = cfg.registry.projects[0];
    const ledger = AnalysisLedgerSchema.parse({
      collection_revision: 1,
      route_fingerprint: projectFingerprint(cfg, demoRoute),
      sources: {
        repo: {
          cursor: { head: headSha },
          coverage: {
            state: "complete",
            sources: [
              {
                source_id: "repo",
                revision: headSha,
                collection_state: "complete",
                analysis_state: "complete",
              },
            ],
          },
          fingerprint: sourceFingerprint(cfg, demoRoute, demoRoute.sources[0]),
        },
      },
      evidence_ids: [evMine.evidence_id, evOther.evidence_id],
    });
    store.saveState("demo", ledger);

    const work = WorkRecordSchema.parse({
      project_id: "demo",
      work_id: "ocr-pipeline",
      record_revision: 2,
      title: "Owner pipeline",
      actions: ["Built pipeline"],
      skills: [{ name: "Python", evidence_refs: [evMine.evidence_id] }],
      claims: [
        {
          claim_id: "c1",
          statement: "Owner built pipeline.",
          status: "observed",
          evidence_refs: [evMine.evidence_id],
        },
      ],
      contribution: "self_authored",
      implementation_status: "implemented",
      analysis_status: "ready",
      review_status: "unreviewed",
      provenance: {
        source_ids: ["repo"],
        evidence_refs: [evMine.evidence_id, evOther.evidence_id],
      },
    });
    const projectRec = ProjectRecordSchema.parse({
      project_id: "demo",
      record_revision: 2,
      title: "Demo",
      summary: "Demo summary",
      source_ids: ["repo"],
      work_ids: ["ocr-pipeline"],
      evidence_ids: [evMine.evidence_id, evOther.evidence_id],
      coverage: computeLedgerCoverage(ledger),
    });
    store.publish("demo", null, projectRec, [work], store.readState("demo"));

    // Corrupt broken-proj pointer
    store.atomicJson(store.safePath("projects", "broken-proj", "CURRENT"), {
      revision_id: "missing-rev",
    });

    const report = await auditProjects(store, cfg.registry, {
      githubUserOverride: [null, null],
    });
    const byProj = new Map(report.projects.map((p) => [p.project_id, p]));

    const demoAudit = byProj.get("demo")!;
    assert.equal(demoAudit.status, "audited");
    assert.equal(demoAudit.works[0].assessment, "self_supported");
    assert.equal(demoAudit.works[0].self_share, 1.0);
    assert.deepEqual(demoAudit.works[0].referenced_path_counts, { self: 1 });

    assert.equal(byProj.get("disabled-proj")?.status, "disabled");
    assert.equal(byProj.get("disabled-proj")?.assessment, "disabled");
    assert.equal(byProj.get("pending-proj")?.status, "pending");
    assert.equal(byProj.get("pending-proj")?.assessment, "unavailable");
    assert.equal(byProj.get("broken-proj")?.status, "error");
    assert.equal(byProj.get("broken-proj")?.assessment, "unavailable");
    assert.deepEqual(byProj.get("broken-proj")?.errors, ["state_read_failed"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updateGithubPublicPathsIncremental uses /compare fast-path for solo_owner and mixed transitions", async () => {
  const calls: Array<[string, Record<string, string> | undefined]> = [];
  const baseSha = "a".repeat(40);
  const targetSha = "b".repeat(40);
  const c1 = "c".repeat(40);
  const c2 = "d".repeat(40);

  const soloCompareTransport: GitHubAuthorshipTransport = {
    getJson(reqPath, params) {
      calls.push([reqPath, params]);
      if (reqPath === "/repos/org/solo") {
        return { data: { private: false, full_name: "org/solo" } };
      }
      if (reqPath === `/repos/org/solo/compare/${baseSha}...${targetSha}`) {
        return {
          data: {
            status: "ahead",
            total_commits: 1,
            commits: [
              {
                sha: c1,
                author: { id: OWNER_GH_ID },
                commit: {
                  message: "feat: solo\n\nCo-authored-by: Claude <noreply@anthropic.com>",
                  author: { email: OWNER_EMAIL },
                },
                parents: [{ sha: baseSha }],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected path: ${reqPath}`);
    },
  };

  const registry = RouteRegistrySchema.parse({
    state_dir_env: null,
    projects: [
      {
        project_id: "solo",
        title: "Solo",
        context: "Solo repo",
        sources: [
          {
            source_id: "main",
            kind: "github_public",
            collection_mode: "snapshot",
            repository: "org/solo",
            include_paths: ["**/*.ts"],
          },
        ],
      },
    ],
  });
  const req = {
    project_id: "solo",
    source: registry.projects[0].sources[0],
    locator: "org/solo",
    limits: registry.limits,
    policy: createPrivacyPolicy(["org/solo"]),
    owner_emails: new Set([OWNER_EMAIL]),
    owner_github_id: OWNER_GH_ID,
    owner_github_login: "owner",
    snapshot_scope: { include_dirs: [], exclude_dirs: [] },
  };

  // Solo -> Solo stays solo_owner with only 1 compare call (no per-commit detail fetches!)
  const [soloMap, soloMode] = await updateGithubPublicPathsIncremental(
    soloCompareTransport,
    req,
    baseSha,
    targetSha,
    {
      treePaths: ["src/a.ts", "src/b.ts"],
      selectedPaths: ["src/b.ts"],
      previousMode: "solo_owner",
      previousAttributions: { "src/a.ts": "self" },
    },
  );
  assert.equal(soloMode, "solo_owner");
  assert.deepEqual(soloMap, { "src/a.ts": "self", "src/b.ts": "self" });
  assert.equal(calls.filter(([p]) => p.includes("/commits/")).length, 0);

  // Solo -> Mixed when a peer touches an existing owner file
  const mixedCompareTransport: GitHubAuthorshipTransport = {
    getJson(reqPath) {
      if (reqPath === "/repos/org/solo") {
        return { data: { private: false, full_name: "org/solo" } };
      }
      if (reqPath === `/repos/org/solo/compare/${baseSha}...${targetSha}`) {
        return {
          data: {
            status: "ahead",
            total_commits: 1,
            commits: [
              {
                sha: c2,
                author: { id: PEER_GH_ID },
                commit: { message: "peer edit", author: { email: PEER_EMAIL } },
                parents: [{ sha: baseSha }],
              },
            ],
          },
        };
      }
      if (reqPath === `/repos/org/solo/commits/${c2}`) {
        return {
          data: {
            sha: c2,
            files: [
              { filename: "src/a.ts", status: "modified" },
              { filename: "src/peer.ts", status: "added" },
            ],
          },
        };
      }
      throw new Error(`Unexpected path: ${reqPath}`);
    },
  };

  const [mixedMap, mixedMode] = await updateGithubPublicPathsIncremental(
    mixedCompareTransport,
    req,
    baseSha,
    targetSha,
    {
      treePaths: ["src/a.ts", "src/peer.ts"],
      selectedPaths: ["src/a.ts", "src/peer.ts"],
      previousMode: "solo_owner",
      previousAttributions: { "src/a.ts": "self" },
    },
  );
  assert.equal(mixedMode, "mixed");
  assert.equal(mixedMap["src/a.ts"], "shared");
  assert.equal(mixedMap["src/peer.ts"], "other");
});

test("assertSafeGitRevision and git/GitHub callers block argument injection and URL smuggling before invoking git or fetch", async () => {
  // Valid revisions pass
  assert.equal(assertSafeGitRevision("main"), "main");
  assert.equal(assertSafeGitRevision("a".repeat(40)), "a".repeat(40));
  assert.equal(assertSafeGitRevision("refs/heads/feat/ts-08"), "refs/heads/feat/ts-08");
  assert.equal(assertSafeGitRevision("v1.2.3-rc.1"), "v1.2.3-rc.1");

  // Dangerous revisions rejected
  const unsafeRevs = [
    "",
    "--output=/tmp/pwn",
    "-n1",
    "HEAD..main",
    "HEAD@{0}",
    "main?per_page=1",
    "main#frag",
    "main%2e%2e",
    "main\\evil",
    "main with space",
    "main\n--exec",
    "main\0null",
    "a".repeat(257),
  ];
  for (const bad of unsafeRevs) {
    assert.throws(
      () => assertSafeGitRevision(bad),
      (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
      `Expected assertSafeGitRevision to reject ${JSON.stringify(bad)}`,
    );
  }

  // indexLocalGitPaths & updateLocalGitPathsIncremental must reject BEFORE calling gitFn
  const registry = RouteRegistrySchema.parse({
    state_dir_env: null,
    projects: [
      {
        project_id: "demo",
        title: "Demo",
        context: "Demo",
        sources: [
          {
            source_id: "repo",
            kind: "local_git",
            collection_mode: "snapshot",
            root_path: "/synthetic/repo",
            include_paths: ["**/*.ts"],
          },
        ],
      },
    ],
  });
  const localReq = {
    project_id: "demo",
    source: registry.projects[0].sources[0],
    locator: "/synthetic/repo",
    limits: registry.limits,
    policy: createPrivacyPolicy([]),
    owner_emails: new Set([OWNER_EMAIL]),
    owner_github_id: null,
    owner_github_login: null,
    snapshot_scope: { include_dirs: [], exclude_dirs: [] },
  };

  let gitCalled = false;
  const spyGit = () => {
    gitCalled = true;
    return Buffer.from("");
  };
  assert.throws(
    () => indexLocalGitPaths(localReq, "--output=/tmp/pwn", spyGit),
    (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
  );
  assert.equal(gitCalled, false, "gitFn must NOT be invoked for leading-dash revision");

  assert.throws(
    () =>
      updateLocalGitPathsIncremental(localReq, "--upload-pack=evil", "a".repeat(40), spyGit, {
        treePaths: ["a.ts"],
        selectedPaths: ["a.ts"],
        previousMode: "solo_owner",
        previousAttributions: {},
      }),
    (err: unknown) => err instanceof TracefolioError && err.code === "git_read_failed",
  );
  assert.equal(gitCalled, false, "gitFn must NOT be invoked for unsafe baseSha");

  // Verify git log and ls-tree pass --end-of-options / -- delimiters
  const recordedGitArgs: Array<readonly string[]> = [];
  const captureGit = (_req: unknown, args: readonly string[]) => {
    recordedGitArgs.push(args);
    return Buffer.from("");
  };
  indexLocalGitPaths(localReq, "a".repeat(40), captureGit);
  const lsTreeCall = recordedGitArgs.find((a) => a[0] === "ls-tree");
  const logCall = recordedGitArgs.find((a) => a[0] === "log");
  assert.ok(lsTreeCall && lsTreeCall[lsTreeCall.length - 1] === "--");
  assert.ok(logCall && logCall.includes("--end-of-options") && logCall[logCall.length - 1] === "--");

  // DefaultGitHubAuthorshipTransport.getJson rejects ?, #, %, \, control chars before fetch
  const transport = new DefaultGitHubAuthorshipTransport({ apiBase: "http://127.0.0.1:1" });
  for (const badPath of [
    "/repos/org/repo/commits?per_page=1",
    "/repos/org/repo/commits#frag",
    "/repos/org/repo/%2e%2e/secret",
    "/repos/org/repo\\evil",
    "/repos/org/repo\nX-Injected: 1",
    "/repos/org/repo/commits\0",
  ]) {
    await assert.rejects(
      () => transport.getJson(badPath),
      (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
      `Expected getJson to reject ${JSON.stringify(badPath)}`,
    );
  }

  // indexGithubPublicPaths & updateGithubPublicPathsIncremental reject smuggled SHAs before transport
  const ghRegistry = RouteRegistrySchema.parse({
    state_dir_env: null,
    projects: [
      {
        project_id: "gh",
        title: "GH",
        context: "GH",
        sources: [
          {
            source_id: "main",
            kind: "github_public",
            collection_mode: "snapshot",
            repository: "org/repo",
            include_paths: ["**/*.ts"],
          },
        ],
      },
    ],
  });
  const ghReq = {
    project_id: "gh",
    source: ghRegistry.projects[0].sources[0],
    locator: "org/repo",
    limits: ghRegistry.limits,
    policy: createPrivacyPolicy([]),
    owner_emails: new Set([OWNER_EMAIL]),
    owner_github_id: OWNER_GH_ID,
    owner_github_login: "owner",
    snapshot_scope: { include_dirs: [], exclude_dirs: [] },
  };
  let transportCalled = false;
  const spyTransport: GitHubAuthorshipTransport = {
    getJson() {
      transportCalled = true;
      return { data: {} };
    },
  };
  await assert.rejects(
    () => indexGithubPublicPaths(spyTransport, ghReq, "abc?foo=1", ["a.ts"]),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
  );
  assert.equal(transportCalled, false);
  await assert.rejects(
    () =>
      updateGithubPublicPathsIncremental(spyTransport, ghReq, "abc#frag", "b".repeat(40), {
        treePaths: ["a.ts"],
        selectedPaths: ["a.ts"],
        previousMode: "solo_owner",
        previousAttributions: {},
      }),
    (err: unknown) => err instanceof TracefolioError && err.code === "invalid_repository",
  );
  assert.equal(transportCalled, false);
});

test("roundHalfToEven matches exact IEEE-754 binary-to-decimal rounding (1/40, 3/40, 7/40, 9/40, negative, zero, non-finite)", () => {
  assert.equal(roundHalfToEven(1 / 40, 2), 0.03);
  assert.equal(roundHalfToEven(3 / 40, 2), 0.07);
  assert.equal(roundHalfToEven(7 / 40, 2), 0.17);
  assert.equal(roundHalfToEven(9 / 40, 2), 0.23);
  assert.equal(roundHalfToEven(1 / 8, 2), 0.12);
  assert.equal(roundHalfToEven(3 / 8, 2), 0.38);
  assert.equal(roundHalfToEven(5 / 8, 2), 0.62);
  assert.equal(roundHalfToEven(-1 / 40, 2), -0.03);
  assert.equal(roundHalfToEven(-3 / 40, 2), -0.07);
  assert.equal(roundHalfToEven(0, 2), 0);
  assert.equal(Object.is(roundHalfToEven(-0, 2), -0), true);
  assert.equal(Number.isNaN(roundHalfToEven(Number.NaN, 2)), true);
  assert.equal(roundHalfToEven(Number.POSITIVE_INFINITY, 2), Number.POSITIVE_INFINITY);
  assert.equal(roundHalfToEven(Number.NEGATIVE_INFINITY, 2), Number.NEGATIVE_INFINITY);
});

test("parseCoauthorTrailers is unaffected by external COAUTHOR_RE.lastIndex mutation", () => {
  const owners = new Set([OWNER_EMAIL]);
  const msg = "feat: test\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Peer <peer@example.invalid>\n";
  // Mutate exported regex lastIndex externally
  COAUTHOR_RE.lastIndex = 0;
  const firstMatch = COAUTHOR_RE.exec(msg);
  assert.ok(firstMatch !== null);
  assert.ok(COAUTHOR_RE.lastIndex > 0);
  const mutatedIndex = COAUTHOR_RE.lastIndex;

  const [hasHuman, hasAi] = parseCoauthorTrailers(msg, owners);
  assert.equal(hasHuman, true);
  assert.equal(hasAi, true);
  // Also must not rely on or clobber caller's lastIndex
  assert.equal(COAUTHOR_RE.lastIndex, mutatedIndex);
  COAUTHOR_RE.lastIndex = 0;
});

test("auditProjects emits structured INFO audit_started and audit_completed logs to stderr with zero stdout and no PII", async () => {
  const tmp = makeTempDir("tf-auth-logs-");
  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  try {
    const home = path.join(tmp, "tf-home");
    const ws = Workspace.open(home);
    const registry = RouteRegistrySchema.parse({
      state_dir_env: null,
      owner: { author_emails: [OWNER_EMAIL] },
      projects: [
        {
          project_id: "disabled-proj",
          title: "Disabled",
          context: "Disabled",
          enabled: false,
          sources: [{ source_id: "main", kind: "github_public", repository: "org/disabled" }],
        },
      ],
    });
    ws.save(registry);
    const cfg = ws.resolveConfig();
    const store = StateStore.open(cfg);

    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    await auditProjects(store, cfg.registry, { githubUserOverride: [null, null] });
  } finally {
    process.stderr.write = origStderrWrite;
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const lines = stderrChunks
    .join("")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const started = lines.find(
    (e) =>
      e.module_name === "authorship" &&
      e.log_level === "INFO" &&
      typeof e.action === "string" &&
      e.action.startsWith("audit_started"),
  );
  const completed = lines.find(
    (e) =>
      e.module_name === "authorship" &&
      e.log_level === "INFO" &&
      typeof e.action === "string" &&
      e.action.startsWith("audit_completed"),
  );
  assert.ok(started, "Expected INFO audit_started structured log on stderr");
  assert.ok(completed, "Expected INFO audit_completed structured log on stderr");
  const rawStderr = stderrChunks.join("");
  assert.equal(rawStderr.includes(OWNER_EMAIL), false);
});
