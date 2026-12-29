import { spawnSync } from "node:child_process";
import { TracefolioError } from "./canonical.js";

export interface KeyringBackend {
  getPassword(service: string, username: string): string | null;
  setPassword(service: string, username: string, password: string): void;
  deletePassword(service: string, username: string): boolean;
}

export interface CommandRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (
  command: string,
  args: string[],
  input?: string,
  timeoutMs?: number
) => CommandRunResult;

export const defaultCommandRunner: CommandRunner = (
  command,
  args,
  input,
  timeoutMs = 15000
) => {
  const res = spawnSync(command, args, {
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
  };
};

// ============================================================================
// Windows Credential Manager (WinVaultKeyring-compatible: UTF-16LE + compound target)
// ============================================================================

const WIN_CRED_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class TracefolioWinCred {
    public const int CRED_TYPE_GENERIC = 1;
    public const int CRED_PERSIST_LOCAL_MACHINE = 2;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, int type, int reservedFlag, out IntPtr credentialPtr);

    [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

    [DllImport("Advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, int type, int flags);

    [DllImport("Advapi32.dll", SetLastError = true)]
    private static extern void CredFree([In] IntPtr cred);

    public static string[] ReadRaw(string target) {
        IntPtr credPtr;
        if (!CredRead(target, CRED_TYPE_GENERIC, 0, out credPtr)) {
            return null;
        }
        try {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));
            string secret = "";
            if (cred.CredentialBlob != IntPtr.Zero && cred.CredentialBlobSize > 0) {
                byte[] blob = new byte[cred.CredentialBlobSize];
                Marshal.Copy(cred.CredentialBlob, blob, 0, (int)cred.CredentialBlobSize);
                if (blob.Length % 2 == 0) {
                    secret = Encoding.Unicode.GetString(blob).TrimEnd('\\0');
                } else {
                    secret = Encoding.UTF8.GetString(blob).TrimEnd('\\0');
                }
            }
            return new string[] { cred.UserName ?? "", secret };
        } finally {
            CredFree(credPtr);
        }
    }

    public static void WriteRaw(string target, string username, string secret) {
        byte[] blob = Encoding.Unicode.GetBytes(secret ?? "");
        IntPtr blobPtr = Marshal.AllocCoTaskMem(blob.Length);
        try {
            Marshal.Copy(blob, 0, blobPtr, blob.Length);
            CREDENTIAL cred = new CREDENTIAL();
            cred.Type = CRED_TYPE_GENERIC;
            cred.TargetName = target;
            cred.UserName = username;
            cred.Comment = "Stored using tracefolio-keyring";
            cred.CredentialBlobSize = (uint)blob.Length;
            cred.CredentialBlob = blobPtr;
            cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
            if (!CredWrite(ref cred, 0)) {
                throw new InvalidOperationException("CredWrite failed with error " + Marshal.GetLastWin32Error());
            }
        } finally {
            Marshal.FreeCoTaskMem(blobPtr);
        }
    }

    public static bool DeleteRaw(string target) {
        return CredDelete(target, CRED_TYPE_GENERIC, 0);
    }
}
`;

function buildWindowsPowerShellScript(payloadB64: string): string {
  // Entire script + Base64 JSON payload is piped via stdin (`-Command -`) so secrets
  // NEVER appear in process argv, environment variables, or temporary files.
  return [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'\n${WIN_CRED_CSHARP}\n'@`,
    `$jsonText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payloadB64}'))`,
    "$req = ConvertFrom-Json -InputObject $jsonText",
    "$svc = [string]$req.service",
    "$usr = [string]$req.username",
    "$compound = \"$usr@$svc\"",
    "if ($req.op -eq 'get') {",
    "  $r = [TracefolioWinCred]::ReadRaw($svc)",
    "  if ($null -ne $r -and ($usr -eq '' -or $r[0] -eq $usr)) {",
    "    @{ ok = $true; found = $true; value = $r[1] } | ConvertTo-Json -Compress",
    "  } else {",
    "    $r2 = [TracefolioWinCred]::ReadRaw($compound)",
    "    if ($null -ne $r2) {",
    "      @{ ok = $true; found = $true; value = $r2[1] } | ConvertTo-Json -Compress",
    "    } else {",
    "      @{ ok = $true; found = $false; value = $null } | ConvertTo-Json -Compress",
    "    }",
    "  }",
    "} elseif ($req.op -eq 'set') {",
    "  $existing = [TracefolioWinCred]::ReadRaw($svc)",
    "  if ($null -ne $existing -and $existing[0] -ne '' -and $existing[0] -ne $usr) {",
    "    $oldCompound = \"$($existing[0])@$svc\"",
    "    [TracefolioWinCred]::WriteRaw($oldCompound, $existing[0], $existing[1])",
    "  }",
    "  $stale = [TracefolioWinCred]::ReadRaw($compound)",
    "  if ($null -ne $stale) { [void][TracefolioWinCred]::DeleteRaw($compound) }",
    "  [TracefolioWinCred]::WriteRaw($svc, $usr, [string]$req.password)",
    "  @{ ok = $true } | ConvertTo-Json -Compress",
    "} elseif ($req.op -eq 'delete') {",
    "  $removed = $false",
    "  $r = [TracefolioWinCred]::ReadRaw($svc)",
    "  if ($null -ne $r -and ($usr -eq '' -or $r[0] -eq $usr)) {",
    "    if ([TracefolioWinCred]::DeleteRaw($svc)) { $removed = $true }",
    "  }",
    "  $r2 = [TracefolioWinCred]::ReadRaw($compound)",
    "  if ($null -ne $r2) {",
    "    if ([TracefolioWinCred]::DeleteRaw($compound)) { $removed = $true }",
    "  }",
    "  @{ ok = $true; deleted = $removed } | ConvertTo-Json -Compress",
    "}",
    "",
  ].join("\n");
}

export class WindowsKeyringBackend implements KeyringBackend {
  constructor(private readonly runner: CommandRunner = defaultCommandRunner) {}

  private invoke(req: {
    op: "get" | "set" | "delete";
    service: string;
    username: string;
    password?: string;
  }): Record<string, unknown> {
    const payloadB64 = Buffer.from(JSON.stringify(req), "utf8").toString("base64");
    const script = buildWindowsPowerShellScript(payloadB64);
    const res = this.runner(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))",
      ],
      script
    );
    if (res.error || res.status !== 0) {
      throw new TracefolioError(
        "keyring_unavailable",
        "Windows Credential Manager backend is unavailable."
      );
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const lastLine = lines[lines.length - 1];
    if (!lastLine) {
      throw new TracefolioError(
        "keyring_unavailable",
        "Empty response from Windows Credential Manager backend."
      );
    }
    return JSON.parse(lastLine) as Record<string, unknown>;
  }

  getPassword(service: string, username: string): string | null {
    const out = this.invoke({ op: "get", service, username });
    if (out.found && typeof out.value === "string") {
      return out.value;
    }
    return null;
  }

  setPassword(service: string, username: string, password: string): void {
    this.invoke({ op: "set", service, username, password });
  }

  deletePassword(service: string, username: string): boolean {
    const out = this.invoke({ op: "delete", service, username });
    return Boolean(out.deleted);
  }
}

// ============================================================================
// macOS Keychain Adapter (`/usr/bin/security -i` via stdin — zero secret in argv)
// ============================================================================

function macEscapeSecurityArg(val: string): string {
  // Single-quoted argument for `security -i` interactive stdin mode so JSON double quotes
  // in `token_scopes` pass through literally without backslash-escape ambiguities.
  return "'" + val.replace(/'/g, "'\\''") + "'";
}

export class MacOSKeyringBackend implements KeyringBackend {
  // Tight timeout prevents unattended Keychain ACL dialogs from stalling stdio MCP servers.
  private readonly timeoutMs = 4000;

  constructor(private readonly runner: CommandRunner = defaultCommandRunner) {}

  private debugLog(op: string, res: CommandRunResult): void {
    if (process.env.TRACEFOLIO_KEYRING_DEBUG === "1") {
      const errMsg = res.error ? res.error.message : "";
      const stderrSafe = res.stderr.trim().slice(0, 200);
      process.stderr.write(
        `[macOS-keyring:${op}] status=${res.status} err=${errMsg} stderr=${stderrSafe}\n`
      );
    }
  }

  getPassword(service: string, username: string): string | null {
    const res = this.runner(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", username, "-w"],
      undefined,
      this.timeoutMs
    );
    if (res.error) {
      this.debugLog("get", res);
      throw new TracefolioError("keyring_unavailable", "macOS Keychain CLI unavailable or timed out.");
    }
    if (res.status !== 0) {
      this.debugLog("get-miss", res);
      return null;
    }
    return res.stdout.replace(/\r?\n$/, "");
  }

  setPassword(service: string, username: string, password: string): void {
    // Delete any existing item first instead of relying on `-U`, which can trigger
    // interactive Keychain ACL modification prompts on headless macOS sessions.
    this.deletePassword(service, username);
    // Use interactive mode `-i` so the password travels strictly through stdin, NEVER argv.
    // `-T /usr/bin/security` grants trusted access to security CLI for future reads without prompting.
    const cmdLine =
      `add-generic-password -T /usr/bin/security -s ${macEscapeSecurityArg(service)} ` +
      `-a ${macEscapeSecurityArg(username)} -w ${macEscapeSecurityArg(password)}\n`;
    const res = this.runner("/usr/bin/security", ["-i"], cmdLine, this.timeoutMs);
    if (res.error || res.status !== 0) {
      this.debugLog("set", res);
      throw new TracefolioError("keyring_unavailable", "Failed to store credential in macOS Keychain.");
    }
  }

  deletePassword(service: string, username: string): boolean {
    const res = this.runner(
      "/usr/bin/security",
      ["delete-generic-password", "-s", service, "-a", username],
      undefined,
      this.timeoutMs
    );
    if (res.error) {
      this.debugLog("delete", res);
      return false;
    }
    return res.status === 0;
  }
}

// ============================================================================
// Linux Secret Service Adapter (`secret-tool` via stdin — zero secret in argv)
// ============================================================================

export class LinuxKeyringBackend implements KeyringBackend {
  constructor(private readonly runner: CommandRunner = defaultCommandRunner) {}

  getPassword(service: string, username: string): string | null {
    const res = this.runner("secret-tool", [
      "lookup",
      "service",
      service,
      "username",
      username,
    ]);
    if (res.error) {
      throw new TracefolioError("keyring_unavailable", "Linux secret-tool unavailable.");
    }
    if (res.status !== 0) {
      return null;
    }
    return res.stdout.replace(/\r?\n$/, "");
  }

  setPassword(service: string, username: string, password: string): void {
    // `secret-tool store` reads the secret strictly from stdin.
    const res = this.runner(
      "secret-tool",
      ["store", `--label=${service}`, "service", service, "username", username],
      password
    );
    if (res.error || res.status !== 0) {
      throw new TracefolioError(
        "keyring_unavailable",
        "Failed to store credential via Linux secret-tool."
      );
    }
  }

  deletePassword(service: string, username: string): boolean {
    const res = this.runner("secret-tool", [
      "clear",
      "service",
      service,
      "username",
      username,
    ]);
    if (res.error) {
      return false;
    }
    return res.status === 0;
  }
}

export function createPlatformKeyring(
  platform: NodeJS.Platform = process.platform,
  runner: CommandRunner = defaultCommandRunner
): KeyringBackend {
  if (platform === "win32") return new WindowsKeyringBackend(runner);
  if (platform === "darwin") return new MacOSKeyringBackend(runner);
  return new LinuxKeyringBackend(runner);
}

/**
 * Self-test helper for K7: verifies macOS & Linux adapters never put secrets in argv
 * and pass secrets strictly over stdin.
 */
export function runCrossOsAdapterContractTests(): {
  passed: boolean;
  checks: Record<string, boolean>;
} {
  const secret = "gho_synthetic_never_in_argv_999999";
  const macCalls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const macBackend = new MacOSKeyringBackend((cmd, args, input) => {
    macCalls.push({ cmd, args, input });
    if (args[0] === "find-generic-password") {
      return { status: 0, stdout: secret + "\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  macBackend.setPassword("tracefolio-github-oauth-test", "access_token", secret);
  const macGot = macBackend.getPassword("tracefolio-github-oauth-test", "access_token");
  const macDel = macBackend.deletePassword("tracefolio-github-oauth-test", "access_token");

  const linuxCalls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const linuxBackend = new LinuxKeyringBackend((cmd, args, input) => {
    linuxCalls.push({ cmd, args, input });
    if (args[0] === "lookup") {
      return { status: 0, stdout: secret + "\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  linuxBackend.setPassword("tracefolio-github-oauth-test", "access_token", secret);
  const linuxGot = linuxBackend.getPassword("tracefolio-github-oauth-test", "access_token");
  const linuxDel = linuxBackend.deletePassword("tracefolio-github-oauth-test", "access_token");

  const checks = {
    mac_uses_stdin_interactive: macCalls.some(
      (c) =>
        c.cmd === "/usr/bin/security" &&
        c.args.length === 1 &&
        c.args[0] === "-i" &&
        (c.input ?? "").includes(secret)
    ),
    mac_secret_absent_from_argv: macCalls.every((c) => !c.args.join(" ").includes(secret)),
    mac_get_and_delete_ok: macGot === secret && macDel === true,
    linux_uses_stdin_store:
      linuxCalls[0].cmd === "secret-tool" &&
      linuxCalls[0].args[0] === "store" &&
      linuxCalls[0].input === secret,
    linux_secret_absent_from_argv: linuxCalls.every((c) => !c.args.join(" ").includes(secret)),
    linux_get_and_delete_ok: linuxGot === secret && linuxDel === true,
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
  };
}
