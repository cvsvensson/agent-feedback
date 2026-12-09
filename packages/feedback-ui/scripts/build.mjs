import * as esbuild from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const rootDir = path.resolve('dist/app');
const outdir = path.join(rootDir, 'assets');

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

const htmlShell = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Agent Feedback</title>
  <link rel="stylesheet" href="./assets/main.css">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="./assets/main.js"></script>
</body>
</html>
`;

if (fs.existsSync(rootDir)) {
  fs.rmSync(rootDir, { recursive: true, force: true });
}
fs.mkdirSync(outdir, { recursive: true });

await Promise.all([
  esbuild.build({
    entryPoints: [path.resolve('src/main.ts')],
    bundle: true,
    splitting: true,
    format: 'esm',
    target: 'es2022',
    outdir,
    minify: true,
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: { main: path.resolve('src/index.css') },
    bundle: true,
    outdir,
    minify: true,
    sourcemap: false,
  }),
]);

// Copy pdf.js worker next to code-split chunks so Web Workers load cleanly over HTTP
const pdfWorkerSrc = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs');
fs.copyFileSync(pdfWorkerSrc, path.join(outdir, 'pdf.worker.mjs'));

const mainCss = path.join(outdir, 'main.css');

fs.writeFileSync(
  path.join(rootDir, 'index.html'),
  htmlShell,
  'utf8'
);

const mainJsBytes = fs.readFileSync(path.join(outdir, 'main.js'));
const mainJsGzip = zlib.gzipSync(mainJsBytes).length;
const mainCssBytes = fs.readFileSync(mainCss);
const mainCssGzip = zlib.gzipSync(mainCssBytes).length;

console.log(
  `Built app in ${rootDir}: main.js=${formatSize(mainJsBytes.length)} (gzip ${formatSize(mainJsGzip)}), main.css=${formatSize(mainCssBytes.length)} (gzip ${formatSize(mainCssGzip)})`
);

for (const file of fs.readdirSync(outdir).sort()) {
  if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
  const raw = fs.readFileSync(path.join(outdir, file));
  const gz = zlib.gzipSync(raw).length;
  console.log(`  asset ${file}: raw=${formatSize(raw.length)} (gzip ${formatSize(gz)})`);
}
