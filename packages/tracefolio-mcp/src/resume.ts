import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { compareCodePoints } from "./canonical.js";
import { TracefolioError } from "./errors.js";
import { createLogger } from "./logger.js";
import { PAGE_SIZES_IN, checkResumeLayout, type LayoutMetrics } from "./png_layout.js";
import {
  createPrivacyPolicy,
  isRelativeTo,
  rejectLinks,
  resolvePathPermissive,
  sanitizeText,
} from "./privacy.js";
import type { Workspace } from "./workspace.js";

const logger = createLogger("resume");

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
const LENGTH_RE = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-zA-Z]+)\s*$/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;

export const SPACING_CEILINGS: Readonly<Record<string, readonly [number, string]>> = {
  "page.top_margin": [0.48, "in"],
  "page.bottom_margin": [0.48, "in"],
  "typography.line_spacing": [0.5, "em"],
  "sections.space_between_regular_entries": [0.48, "em"],
  "entries.highlights.space_between_items": [0.12, "em"],
  "section_titles.space_above": [0.26, "cm"],
};

export interface SpacingAuditResult {
  readonly status: "PASS" | "WARN";
  readonly warnings: string[];
  readonly values: Record<string, string>;
}

export interface ProfileReadResult {
  readonly exists: boolean;
  readonly profile_path: string;
  readonly profile: unknown;
}

export interface ProfileSaveResult {
  readonly status: "saved";
  readonly profile_path: string;
}

export type RenderCvRunnerResult =
  | readonly [number, string]
  | { readonly code: number; readonly stderr: string };

export type RenderCvRunner = (yamlPath: string, outDir: string) => RenderCvRunnerResult;

export interface RenderResumeOptions {
  readonly roleSlug: string;
  readonly rendercvYaml: string;
  readonly pageSize?: string;
  readonly runner?: RenderCvRunner;
  readonly rendercvCommand?: string;
}

export interface RenderResumeResult {
  readonly status: "rendered";
  readonly output_dir: string;
  readonly yaml_path: string;
  readonly pdf_files: string[];
  readonly png_files: string[];
  readonly layout: LayoutMetrics;
  readonly spacing_audit: SpacingAuditResult;
}

export interface CheckLayoutForRoleOptions {
  readonly roleSlug?: string | null;
  readonly targetPath?: string | null;
  readonly pageSize?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStrictAbsolutePath(rawPath: string): boolean {
  if (!rawPath) return false;
  if (process.platform === "win32") {
    return WIN_DRIVE_ABS_RE.test(rawPath) || WIN_UNC_ABS_RE.test(rawPath);
  }
  return path.isAbsolute(rawPath);
}

function parseLength(raw: unknown): readonly [number, string] | null {
  if (typeof raw !== "string") return null;
  const match = LENGTH_RE.exec(raw);
  if (!match) return null;
  return [Number(match[1]), match[2].toLowerCase()];
}

function convertLength(
  value: number,
  unit: string,
  targetUnit: string,
  bodyPt = 9.0,
): number | null {
  if (unit === targetUnit) return value;
  const toPt: Record<string, number> = {
    pt: 1.0,
    in: 72.0,
    cm: 72.0 / 2.54,
    mm: 72.0 / 25.4,
    em: bodyPt,
  };
  if (!(unit in toPt) || !(targetUnit in toPt)) return null;
  return (value * toPt[unit]) / toPt[targetUnit];
}

/**
 * Deterministically audit RenderCV design spacing values against Hard Ceilings.
 */
export function auditDesignSpacing(parsedYaml: Record<string, unknown>): SpacingAuditResult {
  const design = parsedYaml.design;
  if (!isPlainObject(design)) {
    return { status: "PASS", warnings: [], values: {} };
  }

  const typography = isPlainObject(design.typography) ? design.typography : {};
  const fontSize = isPlainObject(typography.font_size) ? typography.font_size : {};
  const bodyParsed = parseLength(fontSize.body);
  const bodyConverted =
    bodyParsed !== null ? convertLength(bodyParsed[0], bodyParsed[1], "pt") : null;
  const bodyPt = bodyConverted || 9.0;

  const page = isPlainObject(design.page) ? design.page : {};
  const sections = isPlainObject(design.sections) ? design.sections : {};
  const entries = isPlainObject(design.entries) ? design.entries : {};
  const highlights = isPlainObject(entries.highlights) ? entries.highlights : {};
  const sectionTitles = isPlainObject(design.section_titles) ? design.section_titles : {};

  const extracted: Record<string, unknown> = {
    "page.top_margin": page.top_margin,
    "page.bottom_margin": page.bottom_margin,
    "typography.line_spacing": typography.line_spacing,
    "sections.space_between_regular_entries": sections.space_between_regular_entries,
    "entries.highlights.space_between_items": highlights.space_between_items,
    "section_titles.space_above": sectionTitles.space_above,
  };

  const values: Record<string, string> = {};
  const warnings: string[] = [];

  for (const [key, raw] of Object.entries(extracted)) {
    if (raw === null || raw === undefined) continue;
    values[key] = String(raw).trim();
    const parsed = parseLength(raw);
    if (parsed === null) continue;
    const [maxVal, maxUnit] = SPACING_CEILINGS[key];
    const converted = convertLength(parsed[0], parsed[1], maxUnit, bodyPt);
    if (converted !== null && converted > maxVal + 1e-6) {
      warnings.push(
        `design.${key}=${values[key]} exceeds hard ceiling ${maxVal.toFixed(2)}${maxUnit}; ` +
          "reset toward baseline and add evidenced content instead of inflating whitespace.",
      );
    }
  }

  return {
    status: warnings.length > 0 ? "WARN" : "PASS",
    warnings,
    values,
  };
}

function atomicWriteText(filePath: string, text: string): void {
  const parent = path.dirname(filePath);
  const temp = path.join(
    parent,
    `${path.basename(filePath)}.tmp-${randomUUID().replace(/-/g, "")}`,
  );
  let fd: number | null = null;
  try {
    fs.mkdirSync(parent, { recursive: true });
    fd = fs.openSync(
      temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    fs.writeSync(fd, text, null, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, filePath);
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    logger.error("atomic_write_failed", "state_write_failed");
    throw new TracefolioError("state_write_failed", "Operation could not be completed.", 4);
  } finally {
    if (fs.existsSync(temp)) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

export function getProfile(workspace: Workspace): ProfileReadResult {
  const profilePath = workspace.profilePath;
  rejectLinks(profilePath);
  if (!fs.existsSync(profilePath)) {
    return { exists: false, profile_path: profilePath, profile: null };
  }
  try {
    const raw = fs.readFileSync(profilePath, "utf8");
    const data = YAML.parse(raw);
    return { exists: true, profile_path: profilePath, profile: data };
  } catch {
    throw new TracefolioError("invalid_profile", "Could not parse profile.yaml.");
  }
}

export function saveProfile(
  workspace: Workspace,
  profile: Record<string, unknown> | string,
): ProfileSaveResult {
  const profilePath = workspace.profilePath;
  rejectLinks(profilePath);

  let text: string;
  if (typeof profile === "string") {
    let parsed: unknown;
    try {
      parsed = YAML.parse(profile);
    } catch {
      throw new TracefolioError("invalid_profile", "Invalid YAML in profile.");
    }
    if (!isPlainObject(parsed)) {
      throw new TracefolioError("invalid_profile", "profile YAML must be a mapping.");
    }
    text = profile.endsWith("\n") ? profile : `${profile}\n`;
  } else if (isPlainObject(profile)) {
    const dumped = YAML.stringify(profile);
    text = dumped.endsWith("\n") ? dumped : `${dumped}\n`;
  } else {
    throw new TracefolioError("invalid_profile", "Profile must be a YAML string or object.");
  }

  atomicWriteText(profilePath, text);
  logger.info("save_profile_succeeded");
  return { status: "saved", profile_path: profilePath };
}

function safeSlug(roleSlug: string): string {
  const clean = roleSlug.trim();
  if (!SLUG_RE.test(clean)) {
    throw new TracefolioError(
      "invalid_arguments",
      "role_slug must contain only letters, digits, hyphens, or underscores (1-81 chars).",
    );
  }
  return clean;
}

function matchesExt(filename: string, ext: string): boolean {
  return process.platform === "win32"
    ? filename.toLowerCase().endsWith(ext.toLowerCase())
    : filename.endsWith(ext);
}

function listFilesByExtSorted(dirPath: string, ext: string): string[] {
  rejectLinks(dirPath);
  const resolvedDir = resolvePathPermissive(dirPath);
  const entries = fs.readdirSync(dirPath).filter((name) => matchesExt(name, ext));
  entries.sort(compareCodePoints);
  const verified: string[] = [];
  for (const name of entries) {
    const childPath = path.join(dirPath, name);
    rejectLinks(childPath);
    const childStat = fs.lstatSync(childPath);
    if (!childStat.isFile()) {
      throw new TracefolioError("unsafe_root", "Discovered resume artifact is not a regular file.");
    }
    if (!isRelativeTo(resolvePathPermissive(childPath), resolvedDir)) {
      throw new TracefolioError("unsafe_root", "Discovered resume artifact escaped output directory.");
    }
    verified.push(childPath);
  }
  return verified;
}

export function renderResume(
  workspace: Workspace,
  options: RenderResumeOptions,
): RenderResumeResult {
  const pageSize = options.pageSize ?? "us-letter";
  const slug = safeSlug(options.roleSlug);
  if (!(pageSize in PAGE_SIZES_IN)) {
    throw new TracefolioError("invalid_arguments", `Unsupported page_size '${pageSize}'.`);
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(options.rendercvYaml);
  } catch {
    throw new TracefolioError("invalid_yaml", "RenderCV input is not valid YAML.");
  }
  if (!isPlainObject(parsed) || !("cv" in parsed)) {
    throw new TracefolioError(
      "invalid_yaml",
      "RenderCV YAML must contain a top-level 'cv' section.",
    );
  }

  const design = parsed.design;
  if (isPlainObject(design)) {
    const pageCfg = design.page;
    if (isPlainObject(pageCfg) && pageCfg.size !== null && pageCfg.size !== undefined) {
      const yamlSize = String(pageCfg.size).trim().toLowerCase();
      if (yamlSize !== pageSize) {
        throw new TracefolioError(
          "invalid_yaml",
          `design.page.size='${yamlSize}' does not match page_size='${pageSize}'.`,
        );
      }
    }
  }

  const resumesRoot = workspace.resumesDir;
  rejectLinks(resumesRoot);
  const rawOutDir = path.join(resumesRoot, `Resume-${slug}`);
  rejectLinks(rawOutDir);
  const resolvedResumesRoot = resolvePathPermissive(resumesRoot);
  const outDir = resolvePathPermissive(rawOutDir);
  if (!isRelativeTo(outDir, resolvedResumesRoot)) {
    throw new TracefolioError("unsafe_root", "Output directory escaped resumes root.");
  }
  fs.mkdirSync(outDir, { recursive: true });

  const yamlPath = path.join(outDir, "resume.yaml");
  rejectLinks(yamlPath);
  const yamlText = options.rendercvYaml.endsWith("\n")
    ? options.rendercvYaml
    : `${options.rendercvYaml}\n`;
  atomicWriteText(yamlPath, yamlText);

  // Clear stale outputs from previous renders so multi-page retries never see old PNGs.
  for (const entry of fs.readdirSync(outDir)) {
    if (matchesExt(entry, ".png") || matchesExt(entry, ".pdf") || matchesExt(entry, ".typ")) {
      const stale = path.join(outDir, entry);
      rejectLinks(stale);
      if (fs.lstatSync(stale).isFile()) {
        fs.unlinkSync(stale);
      }
    }
  }

  let code: number;
  let stderr: string;

  if (options.runner !== undefined) {
    const result = options.runner(yamlPath, outDir);
    if (Array.isArray(result)) {
      [code, stderr] = result;
    } else {
      const obj = result as { readonly code: number; readonly stderr: string };
      code = obj.code;
      stderr = obj.stderr;
    }
  } else {
    const command = options.rendercvCommand ?? "rendercv";
    const proc = spawnSync(
      command,
      [
        "render",
        yamlPath,
        "--output-folder",
        outDir,
        "--dont-generate-markdown",
        "--dont-generate-html",
      ],
      {
        encoding: "utf8",
        timeout: 120_000,
        windowsHide: true,
        shell: false,
      },
    );

    if (proc.error) {
      const errCode = (proc.error as NodeJS.ErrnoException).code;
      if (errCode === "ENOENT") {
        logger.warn("rendercv_missing", "rendercv_not_installed");
        throw new TracefolioError(
          "rendercv_not_installed",
          "Optional dependency 'rendercv[full]' is not installed. " +
            "Install it with: pip install 'tracefolio[resume]' or uv tool install 'tracefolio[resume]'.",
          3,
        );
      }
      logger.error("rendercv_spawn_failed", "rendercv_failed");
      throw new TracefolioError(
        "rendercv_failed",
        "RenderCV execution failed or timed out.",
        4,
      );
    }
    if (proc.status === null) {
      logger.error("rendercv_terminated", "rendercv_failed");
      throw new TracefolioError(
        "rendercv_failed",
        "RenderCV execution failed or timed out.",
        4,
      );
    }
    code = proc.status;
    stderr = (proc.stderr || proc.stdout || "").slice(-1000);
  }

  if (code !== 0) {
    logger.error("rendercv_nonzero", "rendercv_failed");
    const safeStderr = sanitizeText(
      stderr.trim().slice(0, 400),
      createPrivacyPolicy([], "redaction-v2"),
    ).text;
    throw new TracefolioError(
      "rendercv_failed",
      `RenderCV exited with code ${code}: ${safeStderr}`,
      4,
    );
  }

  const pdfs = listFilesByExtSorted(outDir, ".pdf");
  const pngs = listFilesByExtSorted(outDir, ".png");
  const layout = checkResumeLayout(outDir, { pageSize });
  const spacingAudit = auditDesignSpacing(parsed);

  logger.info("render_resume_succeeded");
  return {
    status: "rendered",
    output_dir: outDir,
    yaml_path: yamlPath,
    pdf_files: pdfs,
    png_files: pngs,
    layout,
    spacing_audit: spacingAudit,
  };
}

export function checkLayoutForRole(
  workspace: Workspace,
  options: CheckLayoutForRoleOptions = {},
): LayoutMetrics {
  const pageSize = options.pageSize ?? "us-letter";
  const resumesRoot = workspace.resumesDir;
  rejectLinks(resumesRoot);
  const resolvedResumesRoot = resolvePathPermissive(resumesRoot);

  let target: string;
  if (options.roleSlug) {
    const slug = safeSlug(options.roleSlug);
    const raw = path.join(resumesRoot, `Resume-${slug}`);
    rejectLinks(raw);
    target = resolvePathPermissive(raw);
    if (!isRelativeTo(target, resolvedResumesRoot)) {
      throw new TracefolioError("unsafe_root", "Resume target escaped resumes directory.");
    }
  } else if (options.targetPath) {
    if (!isStrictAbsolutePath(options.targetPath)) {
      throw new TracefolioError("unsafe_root", "target_path must be absolute.");
    }
    rejectLinks(options.targetPath);
    target = resolvePathPermissive(options.targetPath);
    if (!isRelativeTo(target, resolvedResumesRoot)) {
      throw new TracefolioError(
        "unsafe_root",
        "target_path must be inside Tracefolio resumes directory.",
      );
    }
  } else {
    throw new TracefolioError("invalid_arguments", "Provide either role_slug or target_path.");
  }

  if (!fs.existsSync(target)) {
    throw new TracefolioError("not_found", `Resume target does not exist: ${target}`);
  }
  return checkResumeLayout(target, { pageSize });
}
