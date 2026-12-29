import fs from "node:fs";
import path from "node:path";
import { compareCodePoints } from "./canonical.js";
import { TracefolioError } from "./errors.js";

export interface PrivacyPolicy {
  readonly literals: readonly string[];
  readonly epoch: string;
}

export interface SanitizedText {
  readonly text: string;
  readonly redactions: string[];
}

export function createPrivacyPolicy(
  literals: readonly string[] = [],
  epoch = "redaction-v2",
): PrivacyPolicy {
  return { literals: [...literals], epoch };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REDACTION_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "credential",
    /\b(?:gh[pousr]_[A-Za-z0-9_]{15,}|github_pat_[A-Za-z0-9_]{15,}|hf_[A-Za-z0-9]{15,}|sk-[A-Za-z0-9_-]{15,}|AKIA[A-Z0-9]{16})\b/g,
  ],
  [
    "credential",
    /\b(?:password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*[^\r\n]+/gim,
  ],
  [
    "url",
    /\b(?:https?|postgresql?|redis|mongodb(?:\+srv)?|file):\/\/[^\s<>"'\])]+/gi,
  ],
  [
    "email",
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  ],
  [
    "absolute_path",
    /\b[A-Z]:[\\/][^\s"'<>\])]+/gi,
  ],
  [
    "absolute_path",
    /(?<![\p{L}\p{N}\p{Pc}:*?/])\/(?!\/)[^\s"'<>[\](){},;]+/gu,
  ],
  [
    "absolute_path",
    /(?<!\\)\\\\[^\s"'<>[\](){},;]+/g,
  ],
  [
    "private_ip",
    /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/g,
  ],
];

export function sanitizeText(input: string, policy: PrivacyPolicy): SanitizedText {
  let text = input;
  const labels = new Set<string>();

  const uniqueLiterals = [...new Set(policy.literals)].sort(
    (a, b) => b.length - a.length || compareCodePoints(a, b),
  );
  for (const literal of uniqueLiterals) {
    if (!literal) continue;
    const re = new RegExp(escapeRegex(literal), "gi");
    let matched = false;
    text = text.replace(re, () => {
      matched = true;
      return "[PRIVATE_VALUE]";
    });
    if (matched) {
      labels.add("private_value");
    }
  }

  for (const [label, pattern] of REDACTION_PATTERNS) {
    let count = 0;
    const replacement = `[REDACTED_${label.toUpperCase()}]`;
    text = text.replace(pattern, () => {
      count++;
      return replacement;
    });
    if (count > 0) {
      labels.add(label);
    }
  }

  return {
    text,
    redactions: [...labels].sort(compareCodePoints),
  };
}

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function normalizePurePosix(raw: string): string {
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  return parts.length === 0 ? "." : parts.join("/");
}

export function safeRelative(relPath: string): string {
  if (
    !relPath ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath.includes(":") ||
    relPath.startsWith("/") ||
    relPath.split("/").includes("..")
  ) {
    throw new TracefolioError("unsafe_path");
  }
  const normalized = normalizePurePosix(relPath);
  if (normalized === "." || normalized === "") {
    throw new TracefolioError("unsafe_path");
  }
  for (const part of normalized.split("/")) {
    if (
      part.endsWith(" ") ||
      part.endsWith(".") ||
      WINDOWS_RESERVED_NAMES.has(part.toUpperCase().split(".")[0])
    ) {
      throw new TracefolioError("unsafe_path");
    }
  }
  return normalized;
}

const DENIED_DIRS = new Set([
  ".git",
  ".venv",
  "venv",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "__pycache__",
  ".pytest_cache",
  ".next",
  ".claude",
  ".gemini",
  ".agent",
  ".superpowers",
  ".vscode",
  ".ipynb_checkpoints",
]);

const DENIED_FILES = new Set([
  "credentials.json",
  "credentials",
  "key.md",
  "id_rsa",
  "id_ed25519",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "cargo.lock",
  "go.sum",
  "composer.lock",
  "gemfile.lock",
]);

const DENIED_SUFFIXES: readonly string[] = [
  ".env",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".bak",
  ".bak1",
  ".min.js",
  ".min.css",
  ".map",
  ".pyc",
  ".pyo",
  ".whl",
  ".otf",
  ".ttf",
  ".woff",
  ".woff2",
  ".eot",
  ".ico",
  ".icns",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tiff",
  ".tif",
  ".psd",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".class",
  ".jar",
  ".wasm",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".parquet",
  ".pkl",
  ".pickle",
  ".pt",
  ".pth",
  ".onnx",
  ".bin",
];

const ALLOWED_HIDDEN = new Set([".gitignore", ".dockerignore"]);

export function mandatoryAllowed(relPath: string): boolean {
  let parts: string[];
  try {
    parts = safeRelative(relPath).split("/");
  } catch (err) {
    if (err instanceof TracefolioError) return false;
    throw err;
  }
  for (const part of parts) {
    const low = part.toLowerCase();
    if (DENIED_DIRS.has(low) || (part.startsWith(".") && !ALLOWED_HIDDEN.has(low))) {
      return false;
    }
    if (
      low.startsWith(".env") ||
      DENIED_SUFFIXES.some((suffix) => low.endsWith(suffix)) ||
      DENIED_FILES.has(low) ||
      low.includes("recovery-code")
    ) {
      return false;
    }
  }
  return true;
}

const fnmatchCache = new Map<string, RegExp>();

function fnmatchToRegex(pattern: string): RegExp {
  const cached = fnmatchCache.get(pattern);
  if (cached) return cached;

  let i = 0;
  const n = pattern.length;
  let regex = "^";
  while (i < n) {
    const c = pattern[i++];
    if (c === "*") {
      regex += ".*";
    } else if (c === "?") {
      regex += ".";
    } else if (c === "[") {
      let j = i;
      if (j < n && pattern[j] === "!") j++;
      if (j < n && pattern[j] === "]") j++;
      while (j < n && pattern[j] !== "]") j++;
      if (j >= n) {
        regex += "\\[";
      } else {
        let stuff = pattern.slice(i, j).replace(/\\/g, "\\\\");
        if (stuff.startsWith("!")) {
          stuff = `^${stuff.slice(1)}`;
        } else if (stuff.startsWith("^") || stuff.startsWith("[")) {
          stuff = `\\${stuff}`;
        }
        regex += `[${stuff}]`;
        i = j + 1;
      }
    } else {
      regex += escapeRegex(c);
    }
  }
  regex += "$";
  const compiled = new RegExp(regex, "s");
  if (fnmatchCache.size > 4096) {
    fnmatchCache.clear();
  }
  fnmatchCache.set(pattern, compiled);
  return compiled;
}

export function fnmatchCase(value: string, pattern: string): boolean {
  return fnmatchToRegex(pattern).test(value);
}

export function matchGlob(filePath: string, pattern: string): boolean {
  const seen = new Set<string>([pattern]);
  const queue: string[] = [pattern];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (fnmatchCase(filePath, current)) {
      return true;
    }
    if (current.startsWith("**/")) {
      const nxt = current.slice(3);
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
    if (current.includes("/**/")) {
      const nxt = current.replace("/**/", "/");
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

export function pathAllowed(
  filePath: string,
  includes: readonly string[],
  excludes: readonly string[],
): boolean {
  return (
    mandatoryAllowed(filePath) &&
    includes.some((p) => matchGlob(filePath, p)) &&
    !excludes.some((p) => matchGlob(filePath, p))
  );
}

export function isRelativeTo(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Matches Python Path.resolve(strict=False): resolves symlinks along existing
 * path prefix and preserves any trailing non-existent segments.
 */
export function resolvePathPermissive(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  const missingParts: string[] = [];
  let current = abs;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return path.join(current, ...missingParts.reverse());
    }
    missingParts.push(path.basename(current));
    current = parent;
    try {
      const resolvedBase = fs.realpathSync.native(current);
      return path.join(resolvedBase, ...missingParts.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw err;
      }
    }
  }
}

export function resolveAllowedPath(root: string, relativePath: string): string {
  if (!mandatoryAllowed(relativePath)) {
    throw new TracefolioError("unsafe_path");
  }
  let resolvedRoot: string;
  let resolvedTarget: string;
  try {
    resolvedRoot = fs.realpathSync.native(root);
    const rel = safeRelative(relativePath);
    resolvedTarget = resolvePathPermissive(path.join(resolvedRoot, ...rel.split("/")));
  } catch (err) {
    if (err instanceof TracefolioError) throw err;
    throw new TracefolioError("unsafe_path");
  }
  if (!isRelativeTo(resolvedTarget, resolvedRoot)) {
    throw new TracefolioError("path_escape");
  }
  return resolvedTarget;
}

export function securePrivateRoot(dirPath: string): void {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    if (process.platform !== "win32") {
      fs.chmodSync(dirPath, 0o700);
      const mode = fs.statSync(dirPath).mode;
      if ((mode & 0o077) !== 0) {
        throw new TracefolioError("private_permissions", "Operation could not be completed.", 4);
      }
    }
  } catch (err) {
    if (err instanceof TracefolioError) throw err;
    throw new TracefolioError("private_permissions", "Operation could not be completed.", 4);
  }
}

/**
 * Checks the path and every existing ancestor before resolve() can hide a symlink or junction.
 */
export function rejectLinks(targetPath: string): void {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new TracefolioError("unsafe_root");
      }
    } catch (err) {
      if (err instanceof TracefolioError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new TracefolioError("unsafe_root");
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}
