import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import {
  buildWebviewErrorHtml,
  buildWebviewHtml,
  resolveUiDistDir,
} from "./webview-html";

test("resolveUiDistDir prefers extension media/ before monorepo feedback-ui/dist/app", () => {
  const mediaIndex = path.join("/ext", "media", "index.html");
  const devIndex = path.join("/ext", "..", "feedback-ui", "dist", "app", "index.html");

  assert.equal(
    resolveUiDistDir("/ext", (p) => p === mediaIndex || p === devIndex),
    path.join("/ext", "media")
  );
  assert.equal(
    resolveUiDistDir("/ext", (p) => p === devIndex),
    path.join("/ext", "..", "feedback-ui", "dist", "app")
  );
  assert.equal(
    resolveUiDistDir("/ext", () => false),
    null
  );
});

test("buildWebviewHtml rewrites assets, injects strict CSP, and escapes init payload", () => {
  const inputHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Agent Feedback</title>
  <link rel="stylesheet" href="./assets/main.css">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="./assets/main.js"></script>
</body>
</html>`;

  const output = buildWebviewHtml({
    indexHtml: inputHtml,
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    nonce: "abc123nonce",
    toWebviewUri: (rel) => `https://webview.local/${rel}`,
    initData: {
      target: {
        kind: "workspace_file",
        path: "docs/paper.pdf",
        media_type: "pdf",
      },
      workspaceName: "repo</script><script>alert(1)</script>",
    },
  });

  assert.match(
    output,
    /script-src 'nonce-abc123nonce' https:\/\/file\+\.vscode-resource\.vscode-cdn\.net/
  );
  assert.match(
    output,
    /style-src https:\/\/file\+\.vscode-resource\.vscode-cdn\.net 'unsafe-inline'/
  );
  assert.match(
    output,
    /img-src https:\/\/file\+\.vscode-resource\.vscode-cdn\.net data: blob:/
  );
  assert.match(
    output,
    /worker-src https:\/\/file\+\.vscode-resource\.vscode-cdn\.net blob:/
  );
  assert.match(output, /href="https:\/\/webview\.local\/assets\/main\.css"/);
  assert.match(
    output,
    /<script nonce="abc123nonce" type="module" src="https:\/\/webview\.local\/assets\/main\.js"><\/script>/
  );
  assert.match(output, /window\.__AGENT_FEEDBACK_VSCODE_INIT__ = /);
  assert.doesNotMatch(output, /alert\(1\)<\/script>/);
  assert.match(output, /\\u003c\/script\\u003e/);
});

test("buildWebviewErrorHtml escapes HTML entities safely", () => {
  const html = buildWebviewErrorHtml({
    title: "Error <Title>",
    message: "Cannot open & annotate",
    detail: "<script>bad()</script>",
  });
  assert.match(html, /Error &lt;Title&gt;/);
  assert.match(html, /Cannot open &amp; annotate/);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
});
