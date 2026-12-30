/**
 * Zero-native-addon OS Keyring adapter for Windows, macOS, and Linux.
 *
 * Parity & security guarantees:
 * - Zero native `.node` addons (works inside single-file esbuild ESM bundles).
 * - Explicit `shell: false` on all subprocess invocations.
 * - Secrets are passed strictly over `stdin` (never in `argv` or logs).
 * - Windows: Win32 Advapi32.dll (CredReadW/CredWriteW/CredDeleteW) with UTF-16LE
 *   CredentialBlob and WinVaultKeyring compound target (`username@service`) parity,
 *   plus single-call batch read (`getMultiple`).
 * - macOS: `/usr/bin/security -i` via single-quoted stdin commands, delete-before-add
 *   with `-T '/usr/bin/security'`, and 4000 ms fail-fast timeout to prevent ACL stalls.
 * - Linux: `secret-tool` (`lookup`, `store` via stdin, `clear`) with `service` and
 *   `username` attributes matching Python `SecretStorage`.
 * - In-memory session cache (`CachedKeyringBackend`) with invalidation on write/delete/clear.
 */

import { spawnSync } from "node:child_process";
import { TracefolioError } from "./errors.js";
import { createLogger } from "./logger.js";

const logger = createLogger("keyring");

export const MACOS_KEYRING_TIMEOUT_MS = 4000;
const WINDOWS_KEYRING_TIMEOUT_MS = 15_000;
const LINUX_KEYRING_TIMEOUT_MS = 10_000;

export interface CommandRunOptions {
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly shell: false;
}

export interface CommandRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly errorCode?: string | null;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
) => CommandRunResult;

export interface KeyringBackend {
  getPassword(service: string, username: string): string | null;
  setPassword(service: string, username: string, password: string): void;
  deletePassword(service: string, username: string): boolean;
  getMultiple?(service: string, usernames: readonly string[]): Record<string, string | null>;
  clearCache?(): void;
}

export interface PlatformKeyringOptions {
  readonly runner?: CommandRunner;
  readonly timeoutMs?: number;
}

export interface CreatePlatformKeyringOptions extends PlatformKeyringOptions {
  readonly platform?: NodeJS.Platform;
}

export function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
): CommandRunResult {
  const res = spawnSync(command, [...args], {
    input: options.input,
    timeout: options.timeoutMs,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  const err = res.error as NodeJS.ErrnoException | undefined;
  const timedOut =
    err?.code === "ETIMEDOUT" ||
    (res.status === null && (res.signal === "SIGTERM" || res.signal === "SIGKILL"));
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    timedOut,
    errorCode: err?.code ?? null,
  };
}

// ---------------------------------------------------------------------------
// Windows (Win32 Advapi32.dll via PowerShell stdin-only Base64 JSON)
// ---------------------------------------------------------------------------

const POWERSHELL_ARGS: readonly string[] = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))",
];

const WINDOWS_CRED_CSHARP = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class TracefolioCredManager {
  private const uint CRED_TYPE_GENERIC = 1;
  private const uint CRED_PERSIST_LOCAL_MACHINE = 2;
  private const int ERROR_NOT_FOUND = 1168;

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
  private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWriteW(ref CREDENTIAL userCredential, uint flags);

  [DllImport("Advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDeleteW(string target, uint type, uint flags);

  [DllImport("Advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
  private static extern void CredFree(IntPtr cred);

  public class ReadResult {
    public bool Found;
    public string UserName;
    public string Value;
  }

  public static ReadResult ReadRaw(string target) {
    IntPtr ptr = IntPtr.Zero;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_NOT_FOUND) {
        return new ReadResult { Found = false, UserName = null, Value = null };
      }
      throw new Win32Exception(err);
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      string value = "";
      if (cred.CredentialBlob != IntPtr.Zero && cred.CredentialBlobSize > 0) {
        byte[] blob = new byte[cred.CredentialBlobSize];
        Marshal.Copy(cred.CredentialBlob, blob, 0, (int)cred.CredentialBlobSize);
        value = Encoding.Unicode.GetString(blob);
      }
      return new ReadResult { Found = true, UserName = cred.UserName, Value = value };
    } finally {
      if (ptr != IntPtr.Zero) {
        CredFree(ptr);
      }
    }
  }

  public static ReadResult Resolve(string service, string username) {
    ReadResult direct = ReadRaw(service);
    if (direct.Found && direct.UserName == username) {
      return direct;
    }
    return ReadRaw(username + "@" + service);
  }

  public static void Write(string service, string username, string password) {
    ReadResult existing = ReadRaw(service);
    if (existing.Found && existing.UserName == username) {
      CredDeleteW(service, CRED_TYPE_GENERIC, 0);
    }
    string target = username + "@" + service;
    byte[] blob = Encoding.Unicode.GetBytes(password ?? "");
    IntPtr blobPtr = IntPtr.Zero;
    try {
      if (blob.Length > 0) {
        blobPtr = Marshal.AllocHGlobal(blob.Length);
        Marshal.Copy(blob, 0, blobPtr, blob.Length);
      }
      CREDENTIAL cred = new CREDENTIAL {
        Flags = 0,
        Type = CRED_TYPE_GENERIC,
        TargetName = target,
        Comment = "Stored using tracefolio-mcp",
        CredentialBlobSize = (uint)blob.Length,
        CredentialBlob = blobPtr,
        Persist = CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = username,
      };
      if (!CredWriteW(ref cred, 0)) {
        int err = Marshal.GetLastWin32Error();
        throw new Win32Exception(err);
      }
    } finally {
      if (blobPtr != IntPtr.Zero) {
        Marshal.FreeHGlobal(blobPtr);
      }
    }
  }

  public static bool Delete(string service, string username) {
    bool deleted = false;
    ReadResult direct = ReadRaw(service);
    if (direct.Found && direct.UserName == username) {
      if (CredDeleteW(service, CRED_TYPE_GENERIC, 0)) {
        deleted = true;
      } else {
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_NOT_FOUND) throw new Win32Exception(err);
      }
    }
    string compound = username + "@" + service;
    if (CredDeleteW(compound, CRED_TYPE_GENERIC, 0)) {
      deleted = true;
    } else {
      int err = Marshal.GetLastWin32Error();
      if (err != ERROR_NOT_FOUND) throw new Win32Exception(err);
    }
    return deleted;
  }
}
`;

function buildWindowsScript(payload: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `Add-Type -TypeDefinition @'\n${WINDOWS_CRED_CSHARP}\n'@`,
    `$payloadB64 = '${payloadB64}'`,
    "$req = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($payloadB64)) | ConvertFrom-Json",
    "$svc = [string]$req.service",
    "switch ($req.op) {",
    "  'get' {",
    "    $res = [TracefolioCredManager]::Resolve($svc, [string]$req.username)",
    "    if ($res.Found) {",
    "      $b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($res.Value))",
    "      @{ found = $true; valueB64 = $b64 } | ConvertTo-Json -Compress",
    "    } else {",
    "      @{ found = $false; valueB64 = $null } | ConvertTo-Json -Compress",
    "    }",
    "  }",
    "  'get_multiple' {",
    "    $direct = [TracefolioCredManager]::ReadRaw($svc)",
    "    $values = @{}",
    "    foreach ($u in @($req.usernames)) {",
    "      $uname = [string]$u",
    "      if ($direct.Found -and $direct.UserName -eq $uname) {",
    "        $res = $direct",
    "      } else {",
    "        $res = [TracefolioCredManager]::ReadRaw(\"$uname@$svc\")",
    "      }",
    "      if ($res.Found) {",
    "        $values[$uname] = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($res.Value))",
    "      } else {",
    "        $values[$uname] = $null",
    "      }",
    "    }",
    "    @{ values = $values } | ConvertTo-Json -Compress -Depth 4",
    "  }",
    "  'set' {",
    "    [TracefolioCredManager]::Write($svc, [string]$req.username, [string]$req.password)",
    "    @{ ok = $true } | ConvertTo-Json -Compress",
    "  }",
    "  'delete' {",
    "    $deleted = [TracefolioCredManager]::Delete($svc, [string]$req.username)",
    "    @{ deleted = $deleted } | ConvertTo-Json -Compress",
    "  }",
    "  default { throw 'unsupported_op' }",
    "}",
  ].join("\n");
}

function decodeBase64Utf8(b64: unknown): string | null {
  if (typeof b64 !== "string") return null;
  return Buffer.from(b64, "base64").toString("utf8");
}

export class WindowsKeyringBackend implements KeyringBackend {
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(options: PlatformKeyringOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner;
    this.timeoutMs = options.timeoutMs ?? WINDOWS_KEYRING_TIMEOUT_MS;
  }

  private exec(payload: Record<string, unknown>, opName: string): Record<string, unknown> {
    const script = buildWindowsScript(payload);
    const res = this.runner("powershell.exe", POWERSHELL_ARGS, {
      input: script,
      timeoutMs: this.timeoutMs,
      shell: false,
    });
    if (res.timedOut || res.errorCode || res.status !== 0) {
      logger.debug(`windows_keyring_${opName}_failed`, res.timedOut ? "timeout" : "subprocess_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Windows Credential Manager is unavailable. Set GITHUB_TOKEN as a fallback.",
      );
    }
    const raw = res.stdout.trim();
    if (!raw) {
      logger.debug(`windows_keyring_${opName}_empty`, "empty_output");
      throw new TracefolioError(
        "keyring_unavailable",
        "Windows Credential Manager returned an empty response.",
      );
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // handled below
    }
    logger.debug(`windows_keyring_${opName}_parse_failed`, "invalid_json");
    throw new TracefolioError(
      "keyring_unavailable",
      "Windows Credential Manager returned an invalid response.",
    );
  }

  getPassword(service: string, username: string): string | null {
    const data = this.exec({ op: "get", service, username }, "get");
    if (data.found !== true) return null;
    return decodeBase64Utf8(data.valueB64);
  }

  getMultiple(service: string, usernames: readonly string[]): Record<string, string | null> {
    if (usernames.length === 0) return {};
    const unique = Array.from(new Set(usernames));
    const data = this.exec({ op: "get_multiple", service, usernames: unique }, "get_multiple");
    const rawValues =
      data.values !== null && typeof data.values === "object" && !Array.isArray(data.values)
        ? (data.values as Record<string, unknown>)
        : {};
    const out: Record<string, string | null> = {};
    for (const u of usernames) {
      out[u] = decodeBase64Utf8(rawValues[u]);
    }
    return out;
  }

  setPassword(service: string, username: string, password: string): void {
    this.exec({ op: "set", service, username, password }, "set");
  }

  deletePassword(service: string, username: string): boolean {
    const data = this.exec({ op: "delete", service, username }, "delete");
    return data.deleted === true;
  }
}

// ---------------------------------------------------------------------------
// macOS (/usr/bin/security -i via single-quoted stdin, 4000ms fail-fast)
// ---------------------------------------------------------------------------

const MACOS_NOT_FOUND_RE = /could not be found|errSecItemNotFound/i;
const MACOS_ACCESS_ERROR_RE =
  /interaction is not allowed|denied|locked|authorization|errSecAuthFailed|errSecInteractionNotAllowed/i;
const MACOS_BENIGN_DELETE_RE = /could not be found|errSecItemNotFound|password has been deleted/i;
const UNSAFE_SECURITY_LINE_RE = /[\0\r\n]/;

function quoteSecurityArg(value: string): string {
  if (UNSAFE_SECURITY_LINE_RE.test(value)) {
    throw new TracefolioError(
      "keyring_unavailable",
      "Keyring value contains unsupported control characters.",
    );
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export class MacOSKeyringBackend implements KeyringBackend {
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(options: PlatformKeyringOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner;
    this.timeoutMs = options.timeoutMs ?? MACOS_KEYRING_TIMEOUT_MS;
  }

  private runInteractive(input: string, opName: string): CommandRunResult {
    const res = this.runner("/usr/bin/security", ["-i"], {
      input,
      timeoutMs: this.timeoutMs,
      shell: false,
    });
    if (res.timedOut || res.errorCode === "ENOENT") {
      logger.debug(`macos_keyring_${opName}_failed`, res.timedOut ? "timeout" : "enoent");
      throw new TracefolioError(
        "keyring_unavailable",
        "macOS Keychain is unavailable or timed out. Re-run authentication or set GITHUB_TOKEN.",
      );
    }
    return res;
  }

  getPassword(service: string, username: string): string | null {
    const cmd = `find-generic-password -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(username)} -w\n`;
    const res = this.runInteractive(cmd, "get");
    if (res.status === 44 || MACOS_NOT_FOUND_RE.test(res.stderr)) {
      return null;
    }
    if (res.status !== 0 || (res.stdout === "" && res.stderr.trim().length > 0)) {
      logger.debug("macos_keyring_get_error", "security_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Could not read credential from macOS Keychain.",
      );
    }
    return res.stdout.replace(/\r?\n$/, "");
  }

  setPassword(service: string, username: string, password: string): void {
    const s = quoteSecurityArg(service);
    const u = quoteSecurityArg(username);
    const p = quoteSecurityArg(password);
    // Run delete-before-add as two separate `security -i` calls: when the item
    // does not exist yet, `delete-generic-password` returns exit 44, which in a
    // single interactive script causes `security -i` to exit non-zero.
    this.deletePassword(service, username);
    const addCmd = `add-generic-password -s ${s} -a ${u} -w ${p} -T '/usr/bin/security'\n`;
    const res = this.runInteractive(addCmd, "set");
    const unexpectedStderr = res.stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (res.status !== 0 || unexpectedStderr.length > 0) {
      logger.debug("macos_keyring_set_error", "security_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Could not store credential in macOS Keychain.",
      );
    }
  }

  deletePassword(service: string, username: string): boolean {
    const cmd = `delete-generic-password -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(username)}\n`;
    const res = this.runInteractive(cmd, "delete");
    if (
      (res.status === 44 || MACOS_NOT_FOUND_RE.test(res.stderr)) &&
      !MACOS_ACCESS_ERROR_RE.test(res.stderr)
    ) {
      return false;
    }
    const unexpectedStderr = res.stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !MACOS_BENIGN_DELETE_RE.test(line));
    if (res.status !== 0 || unexpectedStderr.length > 0) {
      logger.debug("macos_keyring_delete_error", "security_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Could not delete credential from macOS Keychain.",
      );
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Linux (secret-tool lookup/store/clear with stdin-only secret)
// ---------------------------------------------------------------------------

export class LinuxKeyringBackend implements KeyringBackend {
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(options: PlatformKeyringOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner;
    this.timeoutMs = options.timeoutMs ?? LINUX_KEYRING_TIMEOUT_MS;
  }

  getPassword(service: string, username: string): string | null {
    const res = this.runner("secret-tool", ["lookup", "service", service, "username", username], {
      timeoutMs: this.timeoutMs,
      shell: false,
    });
    if (res.timedOut || res.errorCode === "ENOENT") {
      logger.debug("linux_keyring_get_failed", res.timedOut ? "timeout" : "enoent");
      throw new TracefolioError(
        "keyring_unavailable",
        "Linux Secret Service (secret-tool) is unavailable. Set GITHUB_TOKEN as a fallback.",
      );
    }
    if (res.status !== 0) {
      if (res.stderr.trim().length > 0) {
        logger.debug("linux_keyring_get_error", "secret_tool_error");
        throw new TracefolioError(
          "keyring_unavailable",
          "Linux Secret Service returned an error.",
        );
      }
      return null;
    }
    if (res.stdout === "") return null;
    return res.stdout.replace(/\r?\n$/, "");
  }

  setPassword(service: string, username: string, password: string): void {
    const res = this.runner(
      "secret-tool",
      ["store", `--label=${service}:${username}`, "service", service, "username", username],
      {
        input: password,
        timeoutMs: this.timeoutMs,
        shell: false,
      },
    );
    if (res.timedOut || res.errorCode === "ENOENT" || res.status !== 0) {
      logger.debug("linux_keyring_set_failed", res.timedOut ? "timeout" : "secret_tool_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Could not store credential in Linux Secret Service.",
      );
    }
  }

  deletePassword(service: string, username: string): boolean {
    const res = this.runner("secret-tool", ["clear", "service", service, "username", username], {
      timeoutMs: this.timeoutMs,
      shell: false,
    });
    if (res.timedOut || res.errorCode === "ENOENT" || res.status !== 0) {
      logger.debug("linux_keyring_delete_failed", res.timedOut ? "timeout" : "secret_tool_error");
      throw new TracefolioError(
        "keyring_unavailable",
        "Could not delete credential from Linux Secret Service.",
      );
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// In-Memory Session Cache Wrapper
// ---------------------------------------------------------------------------

export class CachedKeyringBackend implements KeyringBackend {
  private readonly inner: KeyringBackend;
  private readonly cache = new Map<string, Map<string, string | null>>();

  constructor(inner: KeyringBackend) {
    this.inner = inner;
  }

  private hasCached(service: string, username: string): boolean {
    return this.cache.get(service)?.has(username) ?? false;
  }

  private getCached(service: string, username: string): string | null {
    return this.cache.get(service)?.get(username) ?? null;
  }

  private setCached(service: string, username: string, value: string | null): void {
    let bucket = this.cache.get(service);
    if (!bucket) {
      bucket = new Map<string, string | null>();
      this.cache.set(service, bucket);
    }
    bucket.set(username, value);
  }

  private deleteCached(service: string, username: string): void {
    const bucket = this.cache.get(service);
    if (!bucket) return;
    bucket.delete(username);
    if (bucket.size === 0) {
      this.cache.delete(service);
    }
  }

  getPassword(service: string, username: string): string | null {
    if (this.hasCached(service, username)) {
      return this.getCached(service, username);
    }
    const value = this.inner.getPassword(service, username);
    this.setCached(service, username, value);
    return value;
  }

  getMultiple(service: string, usernames: readonly string[]): Record<string, string | null> {
    if (usernames.length === 0) return {};
    const misses: string[] = [];
    for (const u of usernames) {
      if (!this.hasCached(service, u) && !misses.includes(u)) {
        misses.push(u);
      }
    }
    if (misses.length > 0) {
      if (this.inner.getMultiple) {
        const fetched = this.inner.getMultiple(service, misses);
        for (const u of misses) {
          this.setCached(service, u, fetched[u] ?? null);
        }
      } else {
        for (const u of misses) {
          this.setCached(service, u, this.inner.getPassword(service, u));
        }
      }
    }
    const out: Record<string, string | null> = {};
    for (const u of usernames) {
      out[u] = this.getCached(service, u);
    }
    return out;
  }

  setPassword(service: string, username: string, password: string): void {
    this.deleteCached(service, username);
    this.inner.setPassword(service, username, password);
  }

  deletePassword(service: string, username: string): boolean {
    this.deleteCached(service, username);
    return this.inner.deletePassword(service, username);
  }

  clearCache(): void {
    this.cache.clear();
    this.inner.clearCache?.();
  }
}

// ---------------------------------------------------------------------------
// Platform Factories
// ---------------------------------------------------------------------------

export function createPlatformKeyring(options: CreatePlatformKeyringOptions = {}): KeyringBackend {
  const platform = options.platform ?? process.platform;
  const backendOpts: PlatformKeyringOptions = {
    runner: options.runner,
    timeoutMs: options.timeoutMs,
  };
  if (platform === "win32") {
    return new WindowsKeyringBackend(backendOpts);
  }
  if (platform === "darwin") {
    return new MacOSKeyringBackend(backendOpts);
  }
  if (platform === "linux") {
    return new LinuxKeyringBackend(backendOpts);
  }
  throw new TracefolioError(
    "keyring_unavailable",
    "OS Keyring is unsupported on this platform. Set GITHUB_TOKEN as a fallback.",
  );
}

export function createCachedPlatformKeyring(
  options: CreatePlatformKeyringOptions = {},
): CachedKeyringBackend {
  return new CachedKeyringBackend(createPlatformKeyring(options));
}
