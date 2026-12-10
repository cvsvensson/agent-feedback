// Loads the real viewer in a headless Edge/Chrome/Chromium at the owner's pane size against a
// freshly seeded demo workspace served by the real `agent-feedback serve --http`, and checks
// what is drawn and clickable (scripts/viewer-test/checks.mjs). Screenshots go to
// dist/viewer-test/. Set AGENT_FEEDBACK_BROWSER to pick the browser, AGENT_FEEDBACK_BINARY to
// use a prebuilt binary, AGENT_FEEDBACK_KEEP_TEST_DIR=1 to keep the temporary workspace.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Browser } from "./viewer-test/browser.mjs";
import { checks, PAGE_INIT_SCRIPT, VIEWPORT } from "./viewer-test/checks.mjs";
import { agentFeedbackBinary, buildViewer, seed, startServer, stop } from "./viewer-test/demo-server.mjs";

const pkgDir = process.cwd();
const outDir = path.join(pkgDir, "dist", "viewer-test");
const only = process.argv.slice(2).find((a) => !a.startsWith("--"));

buildViewer();
const binary = agentFeedbackBinary();
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-feedback-viewer-test-"));
const workspace = path.join(tmp, "demo-workspace");
const dataDir = path.join(tmp, "data");
const started = Date.now();
let server;
let browser;
const results = [];
try {
  seed(workspace, dataDir);
  server = await startServer(binary, workspace, dataDir);
  browser = await Browser.launch(VIEWPORT);
  console.log(`Browser: ${browser.exe}\nServer: ${server.baseUrl}`);
  const page = await browser.newPage({ ...VIEWPORT, initScript: PAGE_INIT_SCRIPT });
  const ctx = { page, server, workspace, outDir };

  for (const check of checks) {
    if (only && !check.name.includes(only)) continue;
    let outcome;
    let detail = "";
    try {
      await check.run(ctx);
      outcome = check.knownFailure ? "UNEXPECTED PASS" : "pass";
      if (check.knownFailure) detail = "known failure now passes; remove its mark";
    } catch (err) {
      outcome = check.knownFailure ? "known failure" : "FAIL";
      detail = check.knownFailure
        ? `${check.knownFailure} (${firstLine(err)})`
        : firstLine(err);
    }
    results.push({ ...check, outcome, detail });
    console.log(`  ${outcome.padEnd(15)} ${check.name}  [${check.ref}]${detail ? `\n${" ".repeat(18)}${detail}` : ""}`);
  }
} finally {
  await browser?.close();
  await stop(server?.proc);
  if (process.env.AGENT_FEEDBACK_KEEP_TEST_DIR) {
    console.log(`Kept test folder: ${tmp}`);
  } else {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

function firstLine(err) {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

const failed = results.filter((r) => r.outcome === "FAIL" || r.outcome === "UNEXPECTED PASS");
const known = results.filter((r) => r.outcome === "known failure");
console.log(
  `\nViewer checks: ${results.length - failed.length - known.length} passed, ${known.length} known failures, ${failed.length} failed (${Math.round((Date.now() - started) / 1000)} s).`
);
console.log(`Screenshots: ${outDir}`);
process.exit(failed.length > 0 || results.length === 0 ? 1 : 0);
