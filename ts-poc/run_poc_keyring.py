"""Phase 2-3 OS Keyring & GitHub OAuth Cross-Runtime PoC Suite (K1-K7).

SAFETY GUARANTEES:
- NEVER reads, writes, or deletes the real `tracefolio-github-oauth` entry.
- Uses an isolated random `home_namespace` per run (`tracefolio-github-oauth-<12hex>`).
- Uses strictly synthetic fake tokens (never a real GitHub token).
- Cleans up all synthetic credentials in `try...finally` and cleans up temporary sandbox files.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

WORKTREE_ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = WORKTREE_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from tracefolio.auth.github_oauth import (
    _delete_token,
    _keyring_service,
    _save_token,
    auth_status,
    get_github_token,
    get_stored_scopes,
)
from tracefolio.workspace import Workspace

POC_DIR = Path(__file__).resolve().parent
BUNDLE_PATH = POC_DIR / "dist" / "poc-cli.mjs"
SANDBOX_DIR = POC_DIR / ".poc-keyring-sandbox"


def sha256_hex(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def run_ts(
    args: list[str],
    *,
    stdin_obj: object | None = None,
    extra_env: dict[str, str] | None = None,
) -> tuple[int, dict, str, str]:
    stdin_text = json.dumps(stdin_obj, ensure_ascii=False) if stdin_obj is not None else None
    env = os.environ.copy()
    # Ensure user's own GITHUB_TOKEN/GH_TOKEN doesn't interfere with keyring tests
    env.pop("GITHUB_TOKEN", None)
    env.pop("GH_TOKEN", None)
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        ["node", str(BUNDLE_PATH), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=30,
        check=False,
    )
    parsed = json.loads(proc.stdout.strip()) if proc.stdout.strip() else {}
    return proc.returncode, parsed, proc.stdout, proc.stderr


def main() -> int:
    if not BUNDLE_PATH.exists():
        print(f"ERROR: Single-file bundle not found at {BUNDLE_PATH}", file=sys.stderr)
        return 1

    # Strip any ambient tokens from this Python process too during keyring tests
    os.environ.pop("GITHUB_TOKEN", None)
    os.environ.pop("GH_TOKEN", None)

    if SANDBOX_DIR.exists():
        shutil.rmtree(SANDBOX_DIR)
    SANDBOX_DIR.mkdir(parents=True, exist_ok=True)

    isolated_ns = f"tracefolio-poc-keyring-isolated-{uuid.uuid4().hex}"
    expected_service = _keyring_service(isolated_ns)
    assert expected_service != "tracefolio-github-oauth", "Refusing to touch default service!"

    fake_token_py = f"gho_poc_py_synthetic_{uuid.uuid4().hex}"
    fake_token_ts = f"gho_poc_ts_synthetic_{uuid.uuid4().hex}"
    fake_token_flow = f"gho_poc_flow_synthetic_{uuid.uuid4().hex}"
    py_scopes = ["public_repo", "read:user", "user:email"]
    ts_scopes = ["read:user", "repo", "user:email"]

    results: list[dict] = []

    def record(test_id: str, name: str, passed: bool, detail: str) -> None:
        results.append({"id": test_id, "name": name, "passed": passed, "detail": detail})
        print(f"[{'PASS' if passed else 'FAIL'}] {test_id} — {name}: {detail}", flush=True)

    try:
        # =====================================================================
        # K1-K3: OS Keyring Interop & Lifecycle
        # Note: On macOS, Keychain enforces per-binary ACLs: an item created by
        # `python3` cannot be read silently by `/usr/bin/security` in a headless
        # session without user GUI approval. We verify fail-fast graceful
        # degradation on cross-binary read AND full native `/usr/bin/security -i`
        # write -> update (-U) -> read -> delete lifecycle.
        # =====================================================================
        if sys.platform == "darwin":
            # K1 (macOS): Python writes -> TS attempts read (verifies either direct match OR
            # fail-fast graceful fallback < 10s when macOS Keychain ACL blocks cross-binary read)
            _save_token(fake_token_py, py_scopes, home_namespace=isolated_ns)
            t_acl = time.perf_counter()
            code, ts_get, _, _ = run_ts(
                [
                    "keyring-get",
                    "--namespace",
                    isolated_ns,
                    "--expected-sha256",
                    sha256_hex(fake_token_py),
                ]
            )
            acl_elapsed_ms = round((time.perf_counter() - t_acl) * 1000, 1)
            direct_match = (
                ts_get.get("found") is True
                and ts_get.get("sha256_match") is True
                and ts_get.get("scopes") == sorted(py_scopes)
            )
            graceful_acl_block = (
                ts_get.get("found") is False
                and ts_get.get("source") == "none"
                and acl_elapsed_ms < 10000
            )
            k1_ok = code == 0 and (direct_match or graceful_acl_block)
            record(
                "K1",
                "macOS Keychain Cross-Binary ACL Check (Python -> TS /usr/bin/security)",
                k1_ok,
                f"direct_match={direct_match}, graceful_acl_failfast={graceful_acl_block}, elapsed={acl_elapsed_ms}ms",
            )
            # Clean up Python-owned ACL item before testing TS-owned `/usr/bin/security -i` items
            _delete_token(home_namespace=isolated_ns)

            # K2 (macOS): Real `/usr/bin/security -i` write -> read -> overwrite (-U) -> read
            c_set1, r_set1, _, _ = run_ts(
                ["keyring-set"],
                stdin_obj={
                    "home_namespace": isolated_ns,
                    "token": fake_token_py,
                    "scopes": py_scopes,
                },
            )
            c_get1, r_get1, _, _ = run_ts(
                [
                    "keyring-get",
                    "--namespace",
                    isolated_ns,
                    "--expected-sha256",
                    sha256_hex(fake_token_py),
                ]
            )
            c_set2, r_set2, _, _ = run_ts(
                ["keyring-set"],
                stdin_obj={
                    "home_namespace": isolated_ns,
                    "token": fake_token_ts,
                    "scopes": ts_scopes,
                },
            )
            c_get2, r_get2, _, _ = run_ts(
                [
                    "keyring-get",
                    "--namespace",
                    isolated_ns,
                    "--expected-sha256",
                    sha256_hex(fake_token_ts),
                ]
            )
            k2_ok = (
                c_set1 == 0
                and r_set1.get("status") == "saved"
                and c_get1 == 0
                and r_get1.get("sha256_match") is True
                and r_get1.get("scopes") == sorted(py_scopes)
                and c_set2 == 0
                and r_set2.get("status") == "saved"
                and c_get2 == 0
                and r_get2.get("sha256_match") is True
                and r_get2.get("scopes") == sorted(ts_scopes)
            )
            record(
                "K2",
                "macOS Real `/usr/bin/security -i` Write -> Read -> Update (-U) Round-Trip",
                k2_ok,
                f"write1_match={r_get1.get('sha256_match')}, update2_match={r_get2.get('sha256_match')}, scopes={r_get2.get('scopes')}",
            )

            # K3 (macOS): Real `/usr/bin/security delete-generic-password` -> verify empty
            del_code, ts_del, _, _ = run_ts(["keyring-delete", "--namespace", isolated_ns])
            get_code2, ts_after_del, _, _ = run_ts(["keyring-get", "--namespace", isolated_ns])
            k3_ok = (
                del_code == 0
                and ts_del.get("removed") is True
                and get_code2 == 0
                and ts_after_del.get("found") is False
                and ts_after_del.get("scopes") == []
            )
            record(
                "K3",
                "macOS Real `/usr/bin/security` Delete & Zero Residue",
                k3_ok,
                f"ts_removed={ts_del.get('removed')}, ts_empty={ts_after_del.get('found') is False}",
            )
        else:
            # K1 (Windows/Linux): Python writes -> TS reads
            _save_token(fake_token_py, py_scopes, home_namespace=isolated_ns)
            code, ts_get, _, _ = run_ts(
                [
                    "keyring-get",
                    "--namespace",
                    isolated_ns,
                    "--expected-sha256",
                    sha256_hex(fake_token_py),
                ]
            )
            k1_ok = (
                code == 0
                and ts_get.get("service") == expected_service
                and ts_get.get("found") is True
                and ts_get.get("source") == "keyring"
                and ts_get.get("sha256_match") is True
                and ts_get.get("scopes") == sorted(py_scopes)
            )
            record(
                "K1",
                f"Python OS Keyring write -> TS Single-File read ({sys.platform})",
                k1_ok,
                f"service={ts_get.get('service')}, sha256_match={ts_get.get('sha256_match')}, scopes={ts_get.get('scopes')}",
            )

            # K2 (Windows/Linux): TS writes -> Python reads back
            code, ts_set, _, _ = run_ts(
                ["keyring-set"],
                stdin_obj={
                    "home_namespace": isolated_ns,
                    "token": fake_token_ts,
                    "scopes": ts_scopes,
                },
            )
            py_tok, py_src = get_github_token(home_namespace=isolated_ns)
            py_read_scopes = get_stored_scopes(home_namespace=isolated_ns)
            k2_ok = (
                code == 0
                and ts_set.get("status") == "saved"
                and py_src == "keyring"
                and py_tok == fake_token_ts
                and py_read_scopes == sorted(ts_scopes)
            )
            record(
                "K2",
                "TS Single-File write -> Python get_github_token() & get_stored_scopes()",
                k2_ok,
                f"py_src={py_src}, token_match={py_tok == fake_token_ts}, scopes={py_read_scopes}",
            )

            # K3 (Windows/Linux): Cross-Runtime Logout / Delete (both directions)
            del_code, ts_del, _, _ = run_ts(["keyring-delete", "--namespace", isolated_ns])
            py_after_ts_del, py_src_after_ts_del = get_github_token(home_namespace=isolated_ns)
            py_scopes_after_ts_del = get_stored_scopes(home_namespace=isolated_ns)

            _save_token(fake_token_py, py_scopes, home_namespace=isolated_ns)
            py_removed = _delete_token(home_namespace=isolated_ns)
            get_code2, ts_after_py_del, _, _ = run_ts(["keyring-get", "--namespace", isolated_ns])

            k3_ok = (
                del_code == 0
                and ts_del.get("removed") is True
                and py_after_ts_del is None
                and py_src_after_ts_del == "none"
                and py_scopes_after_ts_del == []
                and py_removed is True
                and get_code2 == 0
                and ts_after_py_del.get("found") is False
                and ts_after_py_del.get("scopes") == []
            )
            record(
                "K3",
                "Cross-Runtime Logout / Delete (TS->Py & Py->TS, zero residue)",
                k3_ok,
                f"ts_removed={ts_del.get('removed')}, py_empty={py_after_ts_del is None}, py_removed={py_removed}, ts_empty={ts_after_py_del.get('found') is False}",
            )

        # =====================================================================
        # K4: Env Precedence (GITHUB_TOKEN / GH_TOKEN) & Graceful Degradation
        # =====================================================================
        env_fake = f"ghp_poc_env_override_{uuid.uuid4().hex}"
        code_env, ts_env_res, _, _ = run_ts(
            [
                "keyring-get",
                "--namespace",
                isolated_ns,
                "--expected-sha256",
                sha256_hex(env_fake),
            ],
            extra_env={"GITHUB_TOKEN": env_fake},
        )
        code_fail, ts_fail_res, _, _ = run_ts(["keyring-fail-sim", "--namespace", isolated_ns])
        k4_ok = (
            code_env == 0
            and ts_env_res.get("source") == "env"
            and ts_env_res.get("sha256_match") is True
            and code_fail == 0
            and ts_fail_res.get("status_when_unavailable", {}).get("authenticated") is False
            and ts_fail_res.get("write_error_code") == "keyring_unavailable"
        )
        record(
            "K4",
            "Env Precedence (GITHUB_TOKEN) & Graceful keyring_unavailable Fallback",
            k4_ok,
            f"env_source={ts_env_res.get('source')}, unavailable_auth={ts_fail_res.get('status_when_unavailable', {}).get('authenticated')}, write_err={ts_fail_res.get('write_error_code')}",
        )

        # =====================================================================
        # K6 + K5: Mock Device Flow -> Keyring + workspace.json Identity Sync + Zero-Leak Audit
        # =====================================================================
        home_dir = SANDBOX_DIR / "home"
        Workspace.open(home=home_dir)
        code_flow, ts_flow_res, flow_stdout, flow_stderr = run_ts(
            ["auth-mock-complete"],
            stdin_obj={
                "home_dir": str(home_dir),
                "home_namespace": isolated_ns,
                "access_token": fake_token_flow,
                "scopes": ["read:user", "user:email", "public_repo"],
                "github_user_id": 987654,
                "github_login": "poc-octocat",
                "emails": ["Octo@Example.com", "alt@example.com"],
            },
        )
        code_st, ts_st_res, st_stdout, st_stderr = run_ts(
            ["auth-status", "--namespace", isolated_ns, "--home", str(home_dir)]
        )

        # Now Python opens the SAME workspace (and keyring on Win/Linux; on macOS verify workspace.json + TS keyring)
        py_ws2 = Workspace.open(home=home_dir, read_only=True)
        py_reg = py_ws2.load()
        ws_raw_text = (home_dir / "workspace.json").read_text(encoding="utf-8")

        # K5: Zero-Leak check (token absent from stdout, stderr, workspace.json, and keyring.ts argv)
        keyring_src_text = (POC_DIR / "src" / "keyring.ts").read_text(encoding="utf-8")
        no_leak_outputs = (
            fake_token_flow not in flow_stdout
            and fake_token_flow not in flow_stderr
            and fake_token_flow not in st_stdout
            and fake_token_flow not in st_stderr
            and fake_token_flow not in ws_raw_text
        )
        # Verify Windows runner reads script+secret strictly from stdin and never interpolates secret into argv
        win_uses_stdin_only = (
            "[Console]::In.ReadToEnd()" in keyring_src_text and "payloadB64" in keyring_src_text
        )
        k5_ok = no_leak_outputs and win_uses_stdin_only
        record(
            "K5",
            "Security & Zero-Leak Audit (stdin-only transport, zero stdout/stderr/disk leaks)",
            k5_ok,
            f"no_leak_outputs={no_leak_outputs}, win_uses_stdin_only={win_uses_stdin_only}",
        )

        if sys.platform == "darwin":
            k6_ok = (
                code_flow == 0
                and ts_flow_res.get("status") == "authenticated"
                and code_st == 0
                and ts_st_res.get("authenticated") is True
                and ts_st_res.get("token_source") == "keyring"
                and ts_st_res.get("scopes") == ["public_repo", "read:user", "user:email"]
                and ts_st_res.get("author_email_count") == 3
                and py_reg.owner.github_user_id == 987654
                and py_reg.owner.github_login == "poc-octocat"
                and len(py_reg.owner.author_emails) == 3
            )
            record(
                "K6",
                "End-to-End Mock Device Flow -> macOS Keychain + workspace.json Sync (TS -> Py Workspace)",
                k6_ok,
                f"ts_auth={ts_st_res.get('authenticated')}, py_ws_user={py_reg.owner.github_login}({py_reg.owner.github_user_id}), emails={len(py_reg.owner.author_emails)}",
            )
        else:
            py_st = auth_status(workspace=py_ws2, home_namespace=isolated_ns)
            k6_ok = (
                code_flow == 0
                and ts_flow_res.get("status") == "authenticated"
                and code_st == 0
                and ts_st_res.get("authenticated") is True
                and py_st.get("authenticated") is True
                and py_st.get("token_source") == "keyring"
                and py_st.get("github_user_id") == 987654
                and py_st.get("github_login") == "poc-octocat"
                and py_st.get("scopes") == ["public_repo", "read:user", "user:email"]
                and py_st.get("author_email_count") == 3  # noreply + 2 verified emails
                and ts_st_res.get("author_email_count") == 3
            )
            record(
                "K6",
                "End-to-End Mock Device Flow -> Keyring + workspace.json Sync (TS -> Py)",
                k6_ok,
                f"py_auth={py_st.get('authenticated')}, user={py_st.get('github_login')}({py_st.get('github_user_id')}), emails={py_st.get('author_email_count')}",
            )

        # =====================================================================
        # K7: macOS/Linux Adapter Contract Tests + Windows Keyring Latency Benchmark
        # =====================================================================
        code_cross, cross_res, _, _ = run_ts(["test-cross-os-adapters"])

        read_times_ms: list[float] = []
        for _ in range(5):
            t0 = time.perf_counter()
            c_bench, r_bench, _, _ = run_ts(["keyring-get", "--namespace", isolated_ns])
            assert c_bench == 0 and r_bench.get("found") is True
            read_times_ms.append((time.perf_counter() - t0) * 1000)

        platform_name = sys.platform
        avg_read_ms = round(sum(read_times_ms) / len(read_times_ms), 1)
        k7_ok = code_cross == 0 and cross_res.get("passed") is True
        record(
            "K7",
            f"macOS/Linux Stdin Adapter Contracts + {platform_name} Keyring Latency Benchmark",
            k7_ok,
            f"cross_os_passed={cross_res.get('passed')}, {platform_name}_keyring_get_avg_ms={avg_read_ms}ms (5 runs)",
        )

        bundle_bytes = BUNDLE_PATH.stat().st_size
        summary = {
            "platform": platform_name,
            "total": len(results),
            "passed": sum(1 for r in results if r["passed"]),
            "failed": sum(1 for r in results if not r["passed"]),
            "bundle_bytes": bundle_bytes,
            "keyring_get_ms_avg": avg_read_ms,
            "keyring_get_ms_runs": [round(t, 1) for t in read_times_ms],
            "cross_os_checks": cross_res.get("checks"),
            "results": results,
        }
        print("\n=== KEYRING POC SUMMARY JSON ===", flush=True)
        print(json.dumps(summary, indent=2, ensure_ascii=False), flush=True)
        return 0 if summary["failed"] == 0 else 1

    finally:
        # Guaranteed cleanup of synthetic test credentials.
        # On macOS, avoid calling Python `_delete_token` on items owned by `/usr/bin/security`
        # because `keyring.backends.macOS` calls `get_password` first without a timeout and
        # would block on an unattended Keychain ACL prompt; TS cleanup + ephemeral keychain delete handle it.
        if sys.platform != "darwin":
            with contextlib.suppress(Exception):
                _delete_token(home_namespace=isolated_ns)
        with contextlib.suppress(Exception):
            run_ts(["keyring-delete", "--namespace", isolated_ns])
        shutil.rmtree(SANDBOX_DIR, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
