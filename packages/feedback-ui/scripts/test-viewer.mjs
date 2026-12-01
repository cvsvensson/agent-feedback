// Loads the real viewer in a headless Edge/Chrome/Chromium at the owner's pane size against a
// freshly seeded demo workspace served by the real `agent-feedback serve --http`, and checks
// what is drawn and clickable (scripts/viewer-test/checks.mjs). Screenshots go to
// dist/viewer-test/. Set AGENT_FEEDBACK_BROWSER to pick the browser, AGENT_FEEDBACK_BINARY to
// use a prebuilt binary, AGENT_FEEDBACK_KEEP_TEST_DIR=1 to keep the temporary workspace.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Browser } from "./viewer-test/browser.mjs";
import { checks, PAGE_INIT_SCRIPT, VIEWPORT } from "./viewer-test/checks.mjs";

const pkgDir = process.cwd();
const repoRoot = path.resolve(pkgDir, "../..");
const exe = process.platform === "win32" ? ".exe" : "";
const outDir = path.join(pkgDir, "dist", "viewer-test");
const only = process.argv.slice(2).find((a) => !a.startsWith("--"));

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit", ...opts });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
}

function agentFeedbackBinary() {
  if (process.env.AGENT_FEEDBACK_BINARY) return path.resolve(process.env.AGENT_FEEDBACK_BINARY);
  run("cargo", ["build", "--quiet", "--target-dir", "target/verify", "-p", "agent-feedback"]);
  return path.join(repoRoot, "target", "verify", "debug", `agent-feedback${exe}`);
}

function seed(workspace, dataDir) {
  run(
    "cargo",
    ["run", "--quiet", "--target-dir", "target/verify", "-p", "xtask", "--", "demo", "--dir", workspace],
    { env: { ...process.env, AGENT_FEEDBACK_DATA_DIR: dataDir }, stdio: ["ignore", "ignore", "inherit"] }
  );
}

/** Starts `serve --http` on a free loopback port; resolves to `{ proc, baseUrl, token }`. */
function startServer(binary, workspace, dataDir) {
  const proc = spawn(binary, ["--workspace", workspace, "--json", "serve", "--http", "127.0.0.1:0"], {
    env: {
      ...process.env,
      AGENT_FEEDBACK_DATA_DIR: dataDir,
      AGENT_FEEDBACK_DEV_UI_DIR: path.join(pkgDir, "dist", "app"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("server did not start in 20 s")), 20000);
    proc.on("exit", (code) => reject(new Error(`server exited with ${code} before it started`)));
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      try {
        const info = JSON.parse(out);
        clearTimeout(timer);
        resolve({ proc, baseUrl: info.base_url, token: info.session_token });
      } catch {
        // incomplete JSON so far
      }
    });
  });
}

async function stop(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((r) => proc.once("exit", r));
  proc.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

run(process.execPath, ["scripts/build.mjs"], { cwd: pkgDir, stdio: ["ignore", "ignore", "inherit"] });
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
