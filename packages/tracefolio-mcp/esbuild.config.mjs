import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entryPoint = path.join(__dirname, "src", "mcp_server.ts");
const outDir = path.join(__dirname, "dist");
const outFile = path.join(outDir, "tracefolio-mcp.mjs");

fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  treeShaking: true,
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __tfCreateRequire } from "node:module";',
      "const require = __tfCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  logLevel: "warning",
});

if (process.platform !== "win32") {
  fs.chmodSync(outFile, 0o755);
}

const stat = fs.statSync(outFile);
process.stdout.write(`Built ${path.relative(__dirname, outFile)} (${stat.size} bytes)\n`);
