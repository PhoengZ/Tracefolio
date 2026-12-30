/**
 * Validation tests for cross-platform plugin manifests, skills, commands, rules,
 * zero-dependency npm package metadata, and legacy Python removal.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function splitFrontmatter(filePath: string): [Record<string, unknown>, string] {
  const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  assert.ok(raw.startsWith("---\n"), `${filePath} must start with YAML frontmatter`);
  const rest = raw.slice(4);
  const sep = rest.indexOf("\n---\n");
  assert.ok(sep >= 0, `${filePath} must close YAML frontmatter with ---`);
  const rawFm = rest.slice(0, sep);
  const body = rest.slice(sep + 5);
  const parsed = YAML.parse(rawFm);
  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    `${filePath} frontmatter must parse to a mapping`,
  );
  return [parsed as Record<string, unknown>, body];
}

test("cross-platform manifests are present, npx-configured, and version-aligned", () => {
  const requiredManifests = [
    path.join(REPO_ROOT, "plugin.json"),
    path.join(REPO_ROOT, "mcp.json"),
    path.join(REPO_ROOT, ".claude-plugin", "plugin.json"),
    path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"),
    path.join(REPO_ROOT, ".cursor-plugin", "plugin.json"),
    path.join(REPO_ROOT, "mcp_config.json"),
    path.join(REPO_ROOT, ".mcp.json"),
  ];
  for (const manifestPath of requiredManifests) {
    assert.ok(fs.existsSync(manifestPath), `Missing manifest: ${manifestPath}`);
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  }

  // Plugin root isolation: .claude-plugin must contain only manifest JSONs
  const claudeEntries = new Set(fs.readdirSync(path.join(REPO_ROOT, ".claude-plugin")));
  assert.deepEqual(claudeEntries, new Set(["plugin.json", "marketplace.json"]));

  // MCP configs across Agent Plugins 1.0, Antigravity, and Claude/Cursor target npm-hosted npx @phaolap/tracefolio-mcp
  for (const rel of ["mcp.json", "mcp_config.json", ".mcp.json"]) {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
    const server = cfg.mcpServers.tracefolio;
    assert.equal(server.command, "npx");
    assert.deepEqual(server.args, ["-y", "@phaolap/tracefolio-mcp"]);
  }
  const agentMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "mcp.json"), "utf8"));
  assert.equal(agentMcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  assert.equal(agentMcp.mcpServers.tracefolio.type, "stdio");

  // Package metadata: zero runtime dependencies and strict publish whitelist
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "@phaolap/tracefolio-mcp");
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.optionalDependencies ?? {}, {});
  assert.deepEqual([...(pkg.files ?? [])].sort(), ["README.md", "dist/tracefolio-mcp.mjs"]);

  // Root plugin.json and cross-platform manifests share the exact version of packages/tracefolio-mcp/package.json
  const pkgVersion: string = pkg.version;
  const rootManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(rootManifest.name, "tracefolio");
  assert.ok(typeof rootManifest.$schema === "string" && rootManifest.$schema.startsWith("https://"));
  assert.equal(rootManifest.version, pkgVersion);

  for (const rel of [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
    assert.equal(manifest.version, pkgVersion);
  }
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8"),
  );
  assert.equal(marketplace.plugins[0].version, pkgVersion);
});

test("skills frontmatter, progressive disclosure (<500 lines), and references are valid", () => {
  const skillsDir = path.join(REPO_ROOT, "skills");
  assert.ok(fs.statSync(skillsDir).isDirectory());
  const expectedSkills = new Set([
    "portfolio-onboarding",
    "evidence-analysis",
    "snapshot-reading",
    "check-updates",
    "authorship-audit",
    "resume-builder",
  ]);
  const found = new Set(
    fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => ent.name),
  );
  assert.deepEqual(found, expectedSkills);

  for (const skillName of expectedSkills) {
    const skillMd = path.join(skillsDir, skillName, "SKILL.md");
    assert.ok(fs.existsSync(skillMd), `Missing ${skillMd}`);
    const [fm, body] = splitFrontmatter(skillMd);
    assert.equal(fm.name, skillName);
    assert.match(String(fm.name), KEBAB_RE);
    assert.equal(typeof fm.description, "string");
    const desc = fm.description as string;
    assert.ok(desc.length >= 20 && desc.length <= 1024, `${skillMd} description length out of range`);
    const lines = fs.readFileSync(skillMd, "utf8").split(/\r?\n/);
    assert.ok(lines.length < 500, `${skillMd} exceeds 500-line progressive disclosure limit`);
    assert.ok(body.trim().length > 0);
  }

  const requiredRefs = [
    ["evidence-analysis", "references", "commit-reading.md"],
    ["evidence-analysis", "references", "measurement-rubric.md"],
    ["evidence-analysis", "references", "proposal-schema.md"],
    ["resume-builder", "references", "rendercv-spec.md"],
    ["resume-builder", "references", "writing-standards.md"],
    ["resume-builder", "references", "judge-rubric.md"],
  ];
  for (const segs of requiredRefs) {
    assert.ok(fs.existsSync(path.join(skillsDir, ...segs)), `Missing reference: ${segs.join("/")}`);
  }
});

test("commands, rules/AGENTS.md, and legacy Python removal checks pass", () => {
  const rulesMd = path.join(REPO_ROOT, "rules", "AGENTS.md");
  assert.ok(fs.existsSync(rulesMd));
  assert.ok(fs.readFileSync(rulesMd, "utf8").split(/\r?\n/).length < 100);

  const expectedCommands = new Set([
    "setup.md",
    "connect.md",
    "sync.md",
    "check-updates.md",
    "edit-evidence.md",
    "summary.md",
    "audit.md",
    "resume.md",
  ]);
  const commandsDir = path.join(REPO_ROOT, "commands");
  const foundCmds = new Set(fs.readdirSync(commandsDir).filter((name) => name.endsWith(".md")));
  assert.deepEqual(foundCmds, expectedCommands);

  for (const cmdName of foundCmds) {
    const [fm, body] = splitFrontmatter(path.join(commandsDir, cmdName));
    assert.equal(typeof fm.description, "string");
    assert.ok((fm.description as string).trim().length > 0);
    assert.ok(body.trim().length > 0);
  }

  // Legacy Python codebase and obsolete helpers are completely removed
  const removedPaths = [
    "src/tracefolio/mcp_server.py",
    "pyproject.toml",
    "tests/test_plugin_packaging.py",
    "tests/parity/test_wave2_keyring_parity.py",
    ".github/workflows/ci.yml",
    "load-config.ps1",
    "tools/check_resume_layout.py",
  ];
  for (const rel of removedPaths) {
    assert.ok(!fs.existsSync(path.join(REPO_ROOT, rel)), `Legacy path must be removed: ${rel}`);
  }
});
