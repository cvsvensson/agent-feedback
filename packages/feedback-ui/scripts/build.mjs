import * as esbuild from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const isBundle = process.argv.includes('--bundle');
const rootDir = path.resolve('dist/app');
const outdir = path.join(rootDir, 'assets');

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

function makeHtmlShell({ inlineCss, inlineJs }) {
  const headStyles = inlineCss !== null
    ? `<style>\n${inlineCss}\n  </style>`
    : '<link rel="stylesheet" href="./assets/main.css">';

  const bodyScripts = inlineJs !== null
    ? `<script type="module">\n${inlineJs}\n  </script>`
    : '<script type="module" src="./assets/main.js"></script>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AgentFeedback</title>
  ${headStyles}
</head>
<body>
  <div id="app"></div>
  ${bodyScripts}
</body>
</html>
`;
}

if (isBundle) {
  const bundlePath = path.resolve('dist/bundle-template.html');
  fs.mkdirSync(path.dirname(bundlePath), { recursive: true });

  const [jsResult, cssResult] = await Promise.all([
    esbuild.build({
      entryPoints: [path.resolve('src/main.ts')],
      bundle: true,
      splitting: false,
      format: 'esm',
      target: 'es2022',
      write: false,
      minify: true,
      sourcemap: false,
    }),
    esbuild.build({
      entryPoints: [path.resolve('src/index.css')],
      bundle: true,
      write: false,
      minify: true,
      sourcemap: false,
    }),
  ]);

  const jsCode = jsResult.outputFiles[0].text.replace(/<\/(script)/gi, '<\\/$1');
  const cssCode = cssResult.outputFiles[0].text.replace(/<\/(style)/gi, '<\\/$1');
  const finalHtml = makeHtmlShell({ inlineCss: cssCode, inlineJs: jsCode });
  fs.writeFileSync(bundlePath, finalHtml, 'utf8');

  const gzipBytes = zlib.gzipSync(Buffer.from(jsCode, 'utf8')).length;
  console.log(
    `Built single-file bundle template: ${bundlePath} (JS raw=${formatSize(Buffer.byteLength(jsCode, 'utf8'))}, JS gzip=${formatSize(gzipBytes)})`
  );
} else {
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
      sourcemap: true,
    }),
    esbuild.build({
      entryPoints: { main: path.resolve('src/index.css') },
      bundle: true,
      outdir,
      minify: true,
      sourcemap: true,
    }),
  ]);

  // Copy pdf.js worker next to code-split chunks so Web Workers load cleanly over HTTP
  const pdfWorkerSrc = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs');
  fs.copyFileSync(pdfWorkerSrc, path.join(outdir, 'pdf.worker.mjs'));

  const mainCss = path.join(outdir, 'main.css');

  fs.writeFileSync(
    path.join(rootDir, 'index.html'),
    makeHtmlShell({ inlineCss: null, inlineJs: null }),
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
}
