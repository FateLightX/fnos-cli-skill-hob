#!/usr/bin/env node
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
const outputDir = join(ROOT, "dist");
const output = join(outputDir, `fnos-${manifest.version}.zip`);
const entries = ["plugin.json", "mcp.json", "server.mjs", "icon.png", "README.md", "skills"];

mkdirSync(outputDir, { recursive: true });
const python = process.env.PYTHON || "python3";
const result = spawnSync(python, ["-m", "zipfile", "-c", output, ...entries], {
  cwd: ROOT,
  stdio: "inherit",
});
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
const size = statSync(output).size;
console.log(`Built ${output} (${size} bytes)`);
