import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pkgDir = process.cwd();
const srcDir = path.join(pkgDir, 'src');
const testDir = path.join(pkgDir, 'dist/.test');

if (fs.existsSync(testDir)) {
  fs.rmSync(testDir, { recursive: true, force: true });
}
fs.mkdirSync(testDir, { recursive: true });

function findTestFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      findTestFiles(filePath, fileList);
    } else if (filePath.endsWith('.test.ts')) {
      fileList.push(filePath);
    }
  }
  return fileList;
}

const testFiles = findTestFiles(srcDir);
console.log('Found test files:', testFiles);

if (testFiles.length === 0) {
  console.log('No test files found in srcDir:', srcDir);
  process.exit(0);
}

esbuild.build({
  entryPoints: testFiles,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  outdir: testDir,
  sourcemap: true,
}).then(() => {
  function findCompiledTests(dir, fileList = []) {
    if (!fs.existsSync(dir)) return fileList;
    const files = fs.readdirSync(dir);
    for (const file of files) {
      const filePath = path.join(dir, file);
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        findCompiledTests(filePath, fileList);
      } else if (filePath.endsWith('.test.js')) {
        fileList.push(filePath);
      }
    }
    return fileList;
  }

  const compiledTests = findCompiledTests(testDir);
  console.log(`Running ${compiledTests.length} compiled test files:`, compiledTests);

  let hasFailure = false;
  for (const testFile of compiledTests) {
    const result = spawnSync('node', ['--test', testFile], { stdio: 'inherit' });
    if (result.status !== 0) {
      hasFailure = true;
    }
  }

  process.exit(hasFailure ? 1 : 0);
}).catch(err => {
  console.error('Test compilation failed:', err);
  process.exit(1);
});
