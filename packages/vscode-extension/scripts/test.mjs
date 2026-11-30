import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const pkgDir = process.cwd();
const srcDir = path.join(pkgDir, "src");
const testDir = path.join(pkgDir, "dist/.test");

if (fs.existsSync(testDir)) {
  fs.rmSync(testDir, { recursive: true, force: true });
}
fs.mkdirSync(testDir, { recursive: true });

function findTestFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findTestFiles(fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      acc.push(fullPath);
    }
  }
  return acc;
}

const testFiles = findTestFiles(srcDir);
if (testFiles.length === 0) {
  console.log("No test files found in", srcDir);
  process.exit(0);
}

await esbuild.build({
  entryPoints: testFiles,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  external: ["vscode"],
  outdir: testDir,
  outExtension: { ".js": ".mjs" },
  sourcemap: true,
});

function findCompiledTests(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findCompiledTests(fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
      acc.push(fullPath);
    }
  }
  return acc;
}

const compiled = findCompiledTests(testDir).sort();
let failed = false;
for (const file of compiled) {
  const result = spawnSync(process.execPath, ["--test", file], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    failed = true;
  }
}

process.exit(failed ? 1 : 0);
