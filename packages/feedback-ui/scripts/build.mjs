import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const isBundle = process.argv.includes('--bundle');
const outdir = path.resolve('dist/app/assets');
const rootDir = path.resolve('dist/app');

if (!fs.existsSync(rootDir)) {
  fs.mkdirSync(rootDir, { recursive: true });
}

const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>AgentFeedback Studio</title>
  <style>
    :root {
      --af-bg: #0f172a;
      --af-fg: #f8fafc;
      --af-accent: #38bdf8;
    }
    body {
      margin: 0;
      background: var(--af-bg);
      color: var(--af-fg);
      font-family: system-ui, -apple-system, sans-serif;
    }
    .af-studio-shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }
    .af-header {
      padding: 1rem;
      border-bottom: 1px solid #334155;
    }
    .af-main {
      padding: 1rem;
    }
  </style>
  ${isBundle ? '' : '<link rel="stylesheet" href="./assets/main.css">'}
</head>
<body>
  <div id="app"></div>
  <script type="module" src="${isBundle ? '' : './assets/main.js'}"></script>
  ${isBundle ? '<script type="module">//BUNDLE_INLINE_JS</script>' : ''}
</body>
</html>`;

if (isBundle) {
  const bundlePath = path.resolve('dist/bundle-template.html');
  // Build JS into a string first
  esbuild.build({
    entryPoints: [path.resolve('src/main.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    minify: true,
    sourcemap: false,
  }).then(res => {
    const jsCode = res.outputFiles[0].text;
    const finalHtml = htmlContent.replace('//BUNDLE_INLINE_JS', jsCode);
    fs.writeFileSync(bundlePath, finalHtml, 'utf8');
    console.log('Built single-file bundle template:', bundlePath);
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
} else {
  // App build with code splitting
  esbuild.build({
    entryPoints: [path.resolve('src/main.ts')],
    bundle: true,
    splitting: true,
    format: 'esm',
    target: 'es2022',
    outdir,
    sourcemap: true,
    loader: { '.ts': 'ts' },
  }).then(() => {
    fs.writeFileSync(path.join(rootDir, 'index.html'), htmlContent, 'utf8');
    console.log('Built app in dist/app');
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
