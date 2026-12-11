// A headless Chromium-based browser driven over the DevTools protocol with Node's built-in
// WebSocket, so the viewer test needs no browser-automation dependency.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Path of an installed Edge, Chrome or Chromium; `AGENT_FEEDBACK_BROWSER` overrides. */
export function findBrowser() {
  const override = process.env.AGENT_FEEDBACK_BROWSER;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`AGENT_FEEDBACK_BROWSER=${override} does not exist`);
    }
    return override;
  }
  const candidates = [];
  if (process.platform === "win32") {
    for (const base of [
      process.env["PROGRAMFILES(X86)"],
      process.env.PROGRAMFILES,
      process.env.LOCALAPPDATA,
    ]) {
      if (!base) continue;
      candidates.push(
        path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(base, "Chromium", "Application", "chrome.exe")
      );
    }
  } else if (process.platform === "darwin") {
    for (const app of ["Microsoft Edge", "Google Chrome", "Chromium"]) {
      candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`);
    }
  } else {
    // Edge last: on Ubuntu, which restricts unprivileged user namespaces, its sandbox aborts
    // at start-up, while Chrome ships the AppArmor profile that lets it run.
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      for (const name of [
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "microsoft-edge",
        "microsoft-edge-stable",
      ]) {
        candidates.push(path.join(dir, name));
      }
    }
  }
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) {
    throw new Error(
      "No Edge, Chrome or Chromium found. Install one or set AGENT_FEEDBACK_BROWSER to its executable."
    );
  }
  return found;
}

async function waitForFile(file, timeoutMs, proc, stderr) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // A launcher script can outlive the browser it started, so a fatal log line counts as an exit.
    if (proc.exitCode !== null || proc.signalCode !== null || stderr().includes(":FATAL:")) {
      throw new Error(
        `browser stopped (${proc.exitCode ?? proc.signalCode ?? "fatal error"}) before reporting its DevTools port:
${stderr()}`
      );
    }
    try {
      const text = fs.readFileSync(file, "utf8");
      if (text.includes("\n")) return text;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`browser did not report its DevTools port in ${timeoutMs} ms:
${stderr()}`);
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class Browser {
  static async launch({ width, height }) {
    const exe = findBrowser();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "agent-feedback-browser-"));
    const proc = spawn(
      exe,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-smooth-scrolling",
        `--window-size=${width},${height}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderrTail = "";
    proc.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    const browser = new Browser(exe, proc, profile);
    try {
      const [port, wsPath] = (
        await waitForFile(path.join(profile, "DevToolsActivePort"), 20000, proc, () => stderrTail)
      )
        .trim()
        .split("\n");
      await browser.connect(`ws://127.0.0.1:${port}${wsPath}`);
    } catch (err) {
      await browser.close();
      throw err;
    }
    return browser;
  }

  constructor(exe, proc, profile) {
    this.exe = exe;
    this.proc = proc;
    this.profile = profile;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
          else p.resolve(msg.result);
        } else {
          for (const l of this.listeners) l(msg);
        }
      };
      ws.onclose = () => {
        for (const p of this.pending.values()) p.reject(new Error("browser connection closed"));
        this.pending.clear();
      };
      this.ws = ws;
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return withTimeout(
      new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, method });
        this.ws.send(JSON.stringify({ id, method, params, sessionId }));
      }),
      30000,
      method
    );
  }

  async newPage({ width, height, initScript }) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, sessionId);
    this.listeners.add((msg) => {
      if (msg.sessionId === sessionId) page.onEvent(msg);
    });
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    await page.send("Log.enable");
    await page.send("Network.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (initScript) {
      await page.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
    }
    return page;
  }

  async close() {
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        await Promise.race([
          this.send("Browser.close"),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      }
    } catch {
      // the browser may already be gone
    }
    this.ws?.close();
    if (this.proc.exitCode === null) {
      await new Promise((r) => {
        const t = setTimeout(() => {
          this.proc.kill();
          r();
        }, 3000);
        this.proc.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** One tab. Collects console errors, uncaught exceptions and failed or blocked loads. */
export class Page {
  constructor(browser, sessionId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.problems = [];
    this.loadWaiters = [];
  }

  send(method, params) {
    return this.browser.send(method, params, this.sessionId);
  }

  onEvent({ method, params }) {
    if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "assert")) {
      const text = params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      this.problems.push(`console.${params.type}: ${text}`);
    } else if (method === "Runtime.exceptionThrown") {
      const d = params.exceptionDetails;
      this.problems.push(`uncaught: ${d.exception?.description ?? d.text}`);
    } else if (method === "Log.entryAdded" && params.entry.level === "error") {
      this.problems.push(`${params.entry.source}: ${params.entry.text} ${params.entry.url ?? ""}`.trim());
    } else if (method === "Network.loadingFailed" && !params.canceled) {
      this.problems.push(
        `load failed: ${params.errorText}${params.blockedReason ? ` (blocked: ${params.blockedReason})` : ""}`
      );
    } else if (method === "Page.loadEventFired") {
      for (const w of this.loadWaiters.splice(0)) w();
    }
  }

  takeProblems() {
    return this.problems.splice(0);
  }

  async goto(url) {
    const loaded = new Promise((r) => this.loadWaiters.push(r));
    await this.send("Page.navigate", { url });
    await withTimeout(loaded, 15000, `loading ${url}`);
  }

  async reload() {
    const loaded = new Promise((r) => this.loadWaiters.push(r));
    await this.send("Page.reload", { ignoreCache: true });
    await withTimeout(loaded, 15000, "reloading");
  }

  /** Evaluates `fn(...args)` in the page; `fn` must not close over Node values. */
  async eval(fn, ...args) {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `page evaluation failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`
      );
    }
    return res.result.value;
  }

  /** Waits until `fn(...args)` returns a truthy value in the page, and returns it. */
  async waitFor(what, fn, ...args) {
    const deadline = Date.now() + 8000;
    let last;
    while (Date.now() < deadline) {
      last = await this.eval(fn, ...args);
      if (last) return last;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async mouse(type, x, y, { button = "left", buttons = 0, clickCount = 1, modifiers = 0 } = {}) {
    await this.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: type === "mouseMoved" ? (buttons & 1 ? "left" : buttons & 2 ? "right" : "none") : button,
      buttons,
      clickCount,
      modifiers,
    });
  }

  async move(x, y) {
    await this.mouse("mouseMoved", x, y);
  }

  async click(x, y, { button = "left", modifiers = 0 } = {}) {
    const bit = button === "right" ? 2 : 1;
    await this.mouse("mouseMoved", x, y, { modifiers });
    await this.mouse("mousePressed", x, y, { button, buttons: bit, modifiers });
    await this.mouse("mouseReleased", x, y, { button, buttons: 0, modifiers });
  }

  async drag(x0, y0, x1, y1, { modifiers = 0 } = {}) {
    await this.mouse("mouseMoved", x0, y0, { modifiers });
    await this.mouse("mousePressed", x0, y0, { buttons: 1, modifiers });
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      await this.mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, {
        buttons: 1,
        modifiers,
      });
    }
    await this.mouse("mouseReleased", x1, y1, { modifiers });
  }

  async wheel(x, y, deltaY, { modifiers = 0 } = {}) {
    await this.mouse("mouseMoved", x, y, { modifiers });
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY, modifiers });
  }

  async type(text) {
    await this.send("Input.insertText", { text });
  }

  async key(key, code, keyCode, modifiers = 0) {
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers,
      });
    }
  }

  /** Writes a PNG of the view, or of `clip` ({ x, y, width, height }), to `file` if given; returns its bytes. */
  async screenshot(file, clip) {
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      ...(clip && { clip: { ...clip, scale: 1 } }),
    });
    const bytes = Buffer.from(data, "base64");
    if (file) fs.writeFileSync(file, bytes);
    return bytes;
  }
}
