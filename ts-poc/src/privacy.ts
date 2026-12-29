import { compareCodePoints, TracefolioError } from "./canonical.js";

export interface PrivacyPolicy {
  literals: string[];
  epoch: string;
}

export interface SanitizedText {
  text: string;
  redactions: string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeText(input: string, policy: PrivacyPolicy): SanitizedText {
  let text = input;
  const labels: string[] = [];

  const uniqueLiterals = Array.from(new Set(policy.literals)).sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    return compareCodePoints(a, b);
  });

  for (const literal of uniqueLiterals) {
    if (!literal) continue;
    const re = new RegExp(escapeRegExp(literal), "gi");
    if (re.test(text)) {
      re.lastIndex = 0;
      text = text.replace(re, () => "[PRIVATE_VALUE]");
      labels.push("private_value");
    }
  }

  const patterns: Array<[string, RegExp]> = [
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
    ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
    ["absolute_path", /\b[A-Z]:[\\/][^\s"'<>\]\)]+/gi],
    ["absolute_path", /(?<![\w:*?/])\/(?!\/)[^\s"'<>\[\](){},;]+/g],
    ["absolute_path", /(?<!\\)\\\\[^\s"'<>\[\](){},;]+/g],
    [
      "private_ip",
      /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/g,
    ],
  ];

  for (const [label, pattern] of patterns) {
    let matched = false;
    text = text.replace(pattern, () => {
      matched = true;
      return `[REDACTED_${label.toUpperCase()}]`;
    });
    if (matched) {
      labels.push(label);
    }
  }

  return {
    text,
    redactions: Array.from(new Set(labels)).sort(compareCodePoints),
  };
}

const WINDOWS_RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

export function safeRelative(rawPath: string): string {
  if (
    !rawPath ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    rawPath.includes(":") ||
    rawPath.startsWith("/") ||
    rawPath.split("/").includes("..")
  ) {
    throw new TracefolioError("unsafe_path");
  }
  const parts = rawPath.split("/").filter((p) => p !== "" && p !== ".");
  const normalized = parts.join("/");
  if (
    !normalized ||
    normalized === "." ||
    parts.some(
      (part) =>
        part.endsWith(" ") ||
        part.endsWith(".") ||
        WINDOWS_RESERVED.has(part.toUpperCase().split(".")[0])
    )
  ) {
    throw new TracefolioError("unsafe_path");
  }
  return normalized;
}
