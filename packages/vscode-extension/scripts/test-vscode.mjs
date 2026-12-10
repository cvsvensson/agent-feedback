// Starts a real VS Code with this extension on a freshly seeded demo workspace and runs
// src/vscode-test/index.ts inside it. Everything it writes (workspace, comment store,
// VS Code profile) lives in a temporary folder that is removed afterwards; set
// AGENT_FEEDBACK_KEEP_TEST_DIR=1 to keep it. The VS Code build is cached in <repo>/.vscode-test.
import * as esbuild from "esbuild";
import { runTests } from "@vscode/test-electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const pkgDir = process.cwd();
const repoRoot = path.resolve(pkgDir, "../..");
const exe = process.platform === "win32" ? ".exe" : "";

function run(cmd, args, env = process.env) {
  const result = spawnSync(cmd, args, { cwd: repoRoot, env, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
}

// CI points this at its one cached target dir; locally a separate dir avoids the lock on the
// binary that a running VS Code holds.
const targetDir = path.resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? "target/verify");

function agentFeedbackBinary() {
  if (process.env.AGENT_FEEDBACK_BINARY) return path.resolve(process.env.AGENT_FEEDBACK_BINARY);
  const built = path.join(targetDir, "debug", `agent-feedback${exe}`);
  if (!fs.existsSync(built)) {
    run("cargo", ["build", "--target-dir", targetDir, "-p", "agent-feedback"]);
  }
  return built;
}

/** Webview failures, such as a page that never loads, show up only in VS Code's window log. */
function printWindowLogErrors(logsDir) {
  if (!fs.existsSync(logsDir)) return;
  const logs = fs
    .readdirSync(logsDir, { recursive: true })
    .filter((f) => path.basename(f) === "renderer.log");
  for (const log of logs) {
    const lines = fs
      .readFileSync(path.join(logsDir, log), "utf8")
      .split("\n")
      .filter((l) => /error|webview/i.test(l));
    console.error(`\n${log}, error and webview lines:\n${lines.slice(0, 100).join("\n")}`);
  }
}

if (!fs.existsSync(path.join(pkgDir, "media", "index.html"))) {
  throw new Error("media/ is missing; build the viewer first (cargo run -p xtask -- dist builds it).");
}

const binary = agentFeedbackBinary();
console.log(`agent-feedback binary: ${binary} (built ${fs.statSync(binary).mtime.toISOString()})`);

// macOS's per-user temp folder is long enough to push VS Code's IPC socket in the user data
// folder past the 103-character limit for Unix socket paths.
const tmpRoot = process.platform === "darwin" ? "/tmp" : os.tmpdir();
const tmp = fs.mkdtempSync(path.join(tmpRoot, "agent-feedback-vscode-test-"));
const workspace = path.join(tmp, "demo-workspace");
const dataDir = path.join(tmp, "data");
const userDataDir = path.join(tmp, "user-data");
const extensionsDir = path.join(tmp, "extensions");
const report = path.join(tmp, "report.json");
let exitCode = 1;
try {
  run("cargo", ["run", "--quiet", "--target-dir", targetDir, "-p", "xtask", "--", "demo", "--dir", workspace], {
    ...process.env,
    AGENT_FEEDBACK_DATA_DIR: dataDir,
  });

  await esbuild.build({
    entryPoints: [path.join(pkgDir, "src/extension.ts")],
    bundle: true,
    outfile: path.join(pkgDir, "dist/extension.js"),
    external: ["vscode"],
    format: "cjs",
    platform: "node",
    sourcemap: true,
  });
  await esbuild.build({
    entryPoints: [path.join(pkgDir, "src/vscode-test/index.ts")],
    bundle: true,
    outfile: path.join(pkgDir, "out/vscode-test/index.js"),
    external: ["vscode"],
    format: "cjs",
    platform: "node",
    sourcemap: true,
  });

  fs.mkdirSync(path.join(userDataDir, "User"), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, "User", "settings.json"),
    JSON.stringify(
      {
        "agentFeedback.binaryPath": binary,
        "security.workspace.trust.enabled": false,
        "workbench.startupEditor": "none",
        "window.restoreWindows": "none",
        "update.mode": "none",
        "extensions.autoCheckUpdates": false,
        "extensions.autoUpdate": false,
        "telemetry.telemetryLevel": "off",
        "chat.disableAIFeatures": true,
      },
      null,
      2
    )
  );

  const started = Date.now();
  try {
    await runTests({
      cachePath: path.join(repoRoot, ".vscode-test"),
      version: process.env.VSCODE_TEST_VERSION,
      extensionDevelopmentPath: pkgDir,
      extensionTestsPath: path.join(pkgDir, "out/vscode-test/index.js"),
      extensionTestsEnv: {
        AGENT_FEEDBACK_DATA_DIR: dataDir,
        AGENT_FEEDBACK_VSCODE_TEST_REPORT: report,
      },
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        "--new-window",
        // On a CI desktop, Chromium can judge the window hidden and stop starting webviews.
        ...(process.platform === "win32" ? ["--disable-features=CalculateNativeWinOcclusion"] : []),
      ],
    });
    exitCode = 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    printWindowLogErrors(path.join(userDataDir, "logs"));
  }

  if (fs.existsSync(report)) {
    const results = JSON.parse(fs.readFileSync(report, "utf8"));
    console.log(`\nVS Code checks (${Math.round((Date.now() - started) / 1000)} s in VS Code):`);
    for (const r of results) {
      console.log(`  ${r.outcome.padEnd(13)} ${r.name}`);
    }
  } else {
    console.error("No report was written; the test run did not complete.");
    exitCode = 1;
  }
} finally {
  if (process.env.AGENT_FEEDBACK_KEEP_TEST_DIR) {
    console.log(`Kept test folder: ${tmp}`);
  } else {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}
process.exit(exitCode);
