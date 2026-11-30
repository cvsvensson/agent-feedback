import * as fs from "node:fs";
import * as path from "node:path";
import type { ArtifactTarget } from "@agent-feedback/protocol";

export interface WebviewInitData {
  target: ArtifactTarget;
  workspaceName: string;
}

export interface BuildWebviewHtmlOptions {
  indexHtml: string;
  cspSource: string;
  nonce: string;
  toWebviewUri: (relAssetPath: string) => string;
  initData: WebviewInitData;
}

/**
 * Resolves the built `@agent-feedback/ui` asset directory (`index.html` + `assets/`):
 * 1. `<extensionPath>/media` (packaged `.vsix`)
 * 2. `<extensionPath>/../feedback-ui/dist/app` (monorepo dev)
 * 3. `<extensionPath>/../../packages/feedback-ui/dist/app` (compiled test / alternate layout)
 */
export function resolveUiDistDir(
  extensionPath: string,
  existsSync: (candidate: string) => boolean = fs.existsSync
): string | null {
  const candidates = [
    path.join(extensionPath, "media"),
    path.join(extensionPath, "..", "feedback-ui", "dist", "app"),
    path.resolve(extensionPath, "..", "..", "packages", "feedback-ui", "dist", "app"),
  ];

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }

  return null;
}

function isRelativeAssetUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  return (
    !trimmed.startsWith("http:") &&
    !trimmed.startsWith("https:") &&
    !trimmed.startsWith("data:") &&
    !trimmed.startsWith("blob:") &&
    !trimmed.startsWith("vscode-webview-resource:") &&
    !trimmed.startsWith("#")
  );
}

function normalizeRelativeAssetPath(rawUrl: string): string {
  return rawUrl.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Rewrites built `feedback-ui` `index.html` asset URLs to `webview.asWebviewUri(...)`,
 * injects strict CSP headers, and seeds `window.__AGENT_FEEDBACK_VSCODE_INIT__`.
 */
export function buildWebviewHtml(options: BuildWebviewHtmlOptions): string {
  const { indexHtml, cspSource, nonce, toWebviewUri, initData } = options;

  const cspContent = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data: blob:`,
    `font-src ${cspSource} data:`,
    `worker-src ${cspSource} blob:`,
    `connect-src ${cspSource} data: blob:`,
  ].join("; ");

  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${cspContent}">`;
  const initScript = `<script nonce="${nonce}">window.__AGENT_FEEDBACK_VSCODE_INIT__ = ${escapeJsonForInlineScript(initData)};</script>`;

  // Strip any pre-existing CSP meta tag before injecting our strict one.
  let html = indexHtml.replace(
    /<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>\s*/gi,
    ""
  );

  // Rewrite relative src="..." and href="..." attributes to webview URIs.
  html = html.replace(
    /\b(src|href)=(["'])([^"']+)\2/gi,
    (full, attr: string, quote: string, url: string) => {
      if (!isRelativeAssetUrl(url)) {
        return full;
      }
      const rewritten = toWebviewUri(normalizeRelativeAssetPath(url));
      return `${attr}=${quote}${rewritten}${quote}`;
    }
  );

  // Ensure every <script ...> tag carries our CSP nonce.
  html = html.replace(/<script\b([^>]*)>/gi, (full, attrs: string) => {
    if (/\bnonce\s*=/.test(attrs)) {
      return full;
    }
    return `<script nonce="${nonce}"${attrs}>`;
  });

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b([^>]*)>/i, `<head$1>\n  ${cspMetaTag}`);
  } else {
    html = `${cspMetaTag}\n${html}`;
  }

  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, `  ${initScript}\n</head>`);
  } else if (/<body\b[^>]*>/i.test(html)) {
    html = html.replace(/<body\b([^>]*)>/i, `<body$1>\n  ${initScript}`);
  } else {
    html = `${initScript}\n${html}`;
  }

  return html;
}

/**
 * Renders a minimal theme-aware error notice inside a webview when UI assets
 * are not built or an opened artifact lies outside the workspace root.
 */
export function buildWebviewErrorHtml(options: {
  title: string;
  message: string;
  detail?: string;
}): string {
  const detailBlock = options.detail
    ? `<pre>${escapeHtml(options.detail)}</pre>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(options.title)}</title>
  <style>
    body {
      margin: 0;
      padding: 32px;
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);
      color: var(--vscode-editor-foreground, #cccccc);
      background: var(--vscode-editor-background, #1e1e1e);
    }
    .card {
      max-width: 640px;
      padding: 20px 24px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
    }
    h2 {
      margin: 0 0 8px 0;
      font-size: 16px;
    }
    p {
      margin: 0 0 12px 0;
      line-height: 1.5;
    }
    pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 4px;
      overflow-x: auto;
      background: var(--vscode-textCodeBlock-background, rgba(0, 0, 0, 0.25));
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="card">
    <h2>${escapeHtml(options.title)}</h2>
    <p>${escapeHtml(options.message)}</p>
    ${detailBlock}
  </div>
</body>
</html>`;
}
