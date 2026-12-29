import fs from "node:fs";
import { canonicalJson, TracefolioError } from "./canonical.js";
import { addEvidence, amendWork } from "./editing.js";
import { projectFingerprint, sourceFingerprint } from "./fingerprints.js";
import {
  authStatus,
  completeMockDeviceFlow,
  deleteToken,
  getGithubToken,
  getStoredScopes,
  keyringService,
  saveToken,
} from "./github_oauth.js";
import { runCrossOsAdapterContractTests } from "./keyring.js";
import { checkResumeLayout } from "./png_layout.js";
import { summarizePortfolio } from "./portfolio.js";
import { sanitizeText, type PrivacyPolicy } from "./privacy.js";
import { resolveWorkspaceConfig, StateStore } from "./state.js";

function readStdin(): string {
  return fs.readFileSync(0, "utf8");
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function emit(data: unknown): void {
  process.stdout.write(canonicalJson(data) + "\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  try {
    if (cmd === "ping") {
      emit({ ok: true, node: process.version });
      return;
    }

    if (cmd === "verify-state") {
      const home = getArg(args, "--home")!;
      const projectId = getArg(args, "--project")!;
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, true);
      const ledger = store.readState(projectId);
      const project = config.registry.projects.find((p) => p.project_id === projectId)!;

      const evidences = ledger.evidence_ids.map((eid) => {
        const rec = store.readEvidence(eid);
        return {
          evidence_id: rec.evidence_id,
          evidence_type: rec.evidence_type,
          origin: rec.origin,
          redactions: rec.redactions,
        };
      });

      const sourceFps: Record<string, string> = {};
      for (const s of project.sources) {
        sourceFps[s.source_id] = sourceFingerprint(config, project, s, true);
      }

      const fileStatsStrings: Record<string, Record<string, [string, string]>> = {};
      for (const [sid, st] of Object.entries(ledger.sources)) {
        const pairs: Record<string, [string, string]> = {};
        for (const [rel, pair] of Object.entries(st.cursor.file_stats ?? {})) {
          pairs[rel] = [pair[0].toString(), pair[1].toString()];
        }
        fileStatsStrings[sid] = pairs;
      }

      emit({
        policy_epoch: config.policy.epoch,
        project_fingerprint: projectFingerprint(config, project, true),
        ledger_route_fingerprint: ledger.route_fingerprint,
        source_fingerprints: sourceFps,
        evidence_count: evidences.length,
        evidences,
        file_stats: fileStatsStrings,
      });
      return;
    }

    if (cmd === "summarize") {
      const home = getArg(args, "--home")!;
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, true);
      emit(summarizePortfolio(store, config.registry));
      return;
    }

    if (cmd === "sanitize") {
      const input = JSON.parse(readStdin()) as { policy: PrivacyPolicy; cases: string[] };
      const results = input.cases.map((text) => sanitizeText(text, input.policy));
      emit({ results });
      return;
    }

    if (cmd === "check-layout") {
      const target = getArg(args, "--target")!;
      const pageSize = getArg(args, "--page-size") ?? "us-letter";
      emit(checkResumeLayout(target, pageSize));
      return;
    }

    if (cmd === "add-evidence") {
      const home = getArg(args, "--home")!;
      const projectId = getArg(args, "--project")!;
      const payload = JSON.parse(readStdin());
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, false);
      emit(addEvidence(store, projectId, payload));
      return;
    }

    if (cmd === "amend-work") {
      const home = getArg(args, "--home")!;
      const projectId = getArg(args, "--project")!;
      const workId = getArg(args, "--work")!;
      const payload = JSON.parse(readStdin());
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, false);
      emit(amendWork(store, projectId, workId, payload));
      return;
    }

    if (cmd === "try-lock") {
      const home = getArg(args, "--home")!;
      const projectId = getArg(args, "--project")!;
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, true);
      const release = store.acquireLock(projectId);
      release();
      emit({ locked: true });
      return;
    }

    if (cmd === "hold-lock") {
      const home = getArg(args, "--home")!;
      const projectId = getArg(args, "--project")!;
      const readyFile = getArg(args, "--ready-file")!;
      const config = resolveWorkspaceConfig(home);
      const store = StateStore.open(config, true);
      const release = store.acquireLock(projectId);
      try {
        fs.writeFileSync(readyFile, "LOCKED\n", "utf8");
        await new Promise<void>((resolve) => {
          process.stdin.resume();
          process.stdin.on("end", () => resolve());
          process.stdin.on("close", () => resolve());
        });
      } finally {
        release();
      }
      emit({ released: true });
      return;
    }

    // =========================================================================
    // Phase 2-3 OS Keyring & OAuth PoC Subcommands (K1-K7)
    // =========================================================================
    if (cmd === "keyring-set") {
      const input = JSON.parse(readStdin()) as {
        home_namespace: string;
        token: string;
        scopes: string[];
      };
      saveToken(input.token, input.scopes, { homeNamespace: input.home_namespace });
      emit({
        status: "saved",
        service: keyringService(input.home_namespace),
        scope_count: input.scopes.length,
      });
      return;
    }

    if (cmd === "keyring-get") {
      const ns = getArg(args, "--namespace")!;
      const { token, source } = getGithubToken({ homeNamespace: ns });
      const scopes = token !== null ? getStoredScopes({ homeNamespace: ns }) : [];
      // For PoC verification only, return sha256 digest of the token (NOT raw token in prod!)
      // plus an opt-in --verify-sha256 check so raw tokens stay unprinted if desired.
      const expectedSha = getArg(args, "--expected-sha256");
      const tokenSha256 = token
        ? (await import("node:crypto")).createHash("sha256").update(token, "utf8").digest("hex")
        : null;
      emit({
        service: keyringService(ns),
        found: token !== null,
        source,
        token_sha256: tokenSha256,
        sha256_match: expectedSha ? tokenSha256 === expectedSha : null,
        scopes,
      });
      return;
    }

    if (cmd === "keyring-delete") {
      const ns = getArg(args, "--namespace")!;
      const removed = deleteToken({ homeNamespace: ns });
      emit({ service: keyringService(ns), removed });
      return;
    }

    if (cmd === "auth-status") {
      const ns = getArg(args, "--namespace")!;
      const home = getArg(args, "--home");
      const logout = args.includes("--logout");
      emit(authStatus({ homeDir: home, homeNamespace: ns, logout }));
      return;
    }

    if (cmd === "auth-mock-complete") {
      const input = JSON.parse(readStdin()) as {
        home_dir: string;
        home_namespace: string;
        access_token: string;
        scopes: string[];
        github_user_id: number;
        github_login: string;
        emails: string[];
      };
      emit(
        completeMockDeviceFlow({
          homeDir: input.home_dir,
          homeNamespace: input.home_namespace,
          accessToken: input.access_token,
          scopes: input.scopes,
          githubUserId: input.github_user_id,
          githubLogin: input.github_login,
          emails: input.emails,
        })
      );
      return;
    }

    if (cmd === "keyring-fail-sim") {
      const ns = getArg(args, "--namespace")!;
      const failingBackend = {
        getPassword: () => {
          throw new TracefolioError("keyring_unavailable", "Simulated keyring failure.");
        },
        setPassword: () => {
          throw new TracefolioError("keyring_unavailable", "Simulated keyring failure.");
        },
        deletePassword: () => false,
      };
      // Test both graceful read fallback (authStatus -> authenticated=false) and write error code
      const st = authStatus({ homeNamespace: ns, keyring: failingBackend });
      let writeErrorCode: string | null = null;
      try {
        saveToken("synthetic-unused", ["read:user"], {
          homeNamespace: ns,
          keyring: failingBackend,
        });
      } catch (e) {
        if (e instanceof TracefolioError) writeErrorCode = e.code;
      }
      emit({ status_when_unavailable: st, write_error_code: writeErrorCode });
      return;
    }

    if (cmd === "test-cross-os-adapters") {
      emit(runCrossOsAdapterContractTests());
      return;
    }

    throw new TracefolioError("invalid_command", `Unknown command: ${cmd}`);
  } catch (err) {
    if (err instanceof TracefolioError) {
      emit({ error: err.code, message: err.safeMessage, exit_code: err.exitCode });
      process.exitCode = err.exitCode;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ error: "internal_error", message: msg, exit_code: 4 });
      process.exitCode = 4;
    }
  }
}

void main();
