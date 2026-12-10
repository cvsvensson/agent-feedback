// Builds the viewer, seeds a demo workspace and serves it with the real `agent-feedback serve --http`.
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(pkgDir, "../..");
const exe = process.platform === "win32" ? ".exe" : "";

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit", ...opts });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
}

// CI points this at its one cached target dir; locally a separate dir avoids the lock on the
// binary that a running VS Code holds.
const targetDir = path.resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? "target/verify");

export function agentFeedbackBinary() {
  if (process.env.AGENT_FEEDBACK_BINARY) return path.resolve(process.env.AGENT_FEEDBACK_BINARY);
  run("cargo", ["build", "--quiet", "--target-dir", targetDir, "-p", "agent-feedback"]);
  return path.join(targetDir, "debug", `agent-feedback${exe}`);
}

export function seed(workspace, dataDir) {
  run(
    "cargo",
    ["run", "--quiet", "--target-dir", targetDir, "-p", "xtask", "--", "demo", "--dir", workspace],
    { env: { ...process.env, AGENT_FEEDBACK_DATA_DIR: dataDir }, stdio: ["ignore", "ignore", "inherit"] }
  );
}

/** Starts `serve --http` on a free loopback port; resolves to `{ proc, baseUrl, token }`. */
export function startServer(binary, workspace, dataDir) {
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

export async function stop(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((r) => proc.once("exit", r));
  proc.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

export function buildViewer() {
  run(process.execPath, ["scripts/build.mjs"], { cwd: pkgDir, stdio: ["ignore", "ignore", "inherit"] });
}
