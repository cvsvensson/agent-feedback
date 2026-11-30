import test from "node:test";
import assert from "node:assert/strict";
import { PROTOCOL_VERSION, ViewerRegistry } from "@agent-feedback/protocol";
import { createDemoTransport } from "../transports/mock-memory.js";
import {
  VsCodeWebviewTransport,
  type WebviewWindowLike,
} from "../transports/vscode-webview.js";
import { mountApp } from "../ui/app.js";

class ShellMiniNode {
  childNodes: ShellMiniNode[] = [];
  parentNode: ShellMiniNode | null = null;
  nodeType: number;
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  appendChild(child: ShellMiniNode): ShellMiniNode {
    if (child.nodeType === 11) {
      for (const g of [...child.childNodes]) this.appendChild(g);
      child.childNodes = [];
      return child;
    }
    if (child.parentNode) {
      const idx = child.parentNode.childNodes.indexOf(child);
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: ShellMiniNode): ShellMiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  after(sibling: ShellMiniNode): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    sibling.parentNode = this.parentNode;
    this.parentNode.childNodes.splice(idx + 1, 0, sibling);
  }
  get firstChild(): ShellMiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = v ? [new ShellMiniText(v)] : [];
  }
}

class ShellMiniText extends ShellMiniNode {
  data: string;
  constructor(text: string) {
    super(3);
    this.data = text;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = v;
  }
}

class ShellMiniElement extends ShellMiniNode {
  tagName: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, unknown> & { setProperty?: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
  };
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 800;
  clientHeight = 600;
  offsetWidth = 300;
  offsetHeight = 160;
  offsetLeft = 0;
  offsetTop = 0;
  value = "";
  disabled = false;
  checked = false;

  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }
  get classList() {
    const parse = () =>
      new Set((this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
    const save = (set: Set<string>) => {
      this.attributes.set("class", [...set].join(" "));
    };
    return {
      add: (...cls: string[]) => {
        const s = parse();
        cls.forEach((c) => s.add(c));
        save(s);
      },
      remove: (...cls: string[]) => {
        const s = parse();
        cls.forEach((c) => s.delete(c));
        save(s);
      },
      toggle: (cls: string, force?: boolean) => {
        const s = parse();
        const shouldAdd = force !== undefined ? force : !s.has(cls);
        if (shouldAdd) s.add(cls);
        else s.delete(cls);
        save(s);
        return shouldAdd;
      },
      contains: (cls: string) => parse().has(cls),
    };
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(): boolean {
    return true;
  }
  closest(selector: string): ShellMiniElement | null {
    let cur: ShellMiniNode | null = this;
    while (cur) {
      if (cur instanceof ShellMiniElement && cur.classList.contains(selector.slice(1))) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector: string): ShellMiniElement | null {
    for (const child of this.childNodes) {
      if (child instanceof ShellMiniElement) {
        if (selector.startsWith(".") && child.classList.contains(selector.slice(1))) {
          return child;
        }
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    }
    return null;
  }
  querySelectorAll(selector: string): ShellMiniElement[] {
    const out: ShellMiniElement[] = [];
    for (const child of this.childNodes) {
      if (child instanceof ShellMiniElement) {
        if (selector.startsWith(".") && child.classList.contains(selector.slice(1))) {
          out.push(child);
        }
        out.push(...child.querySelectorAll(selector));
      }
    }
    return out;
  }
}

function installShellDom(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g["document"];
  const prevWindow = g["window"];
  const prevHtml = g["HTMLElement"];

  const body = new ShellMiniElement("body");
  g["HTMLElement"] = ShellMiniElement;
  g["window"] = {
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => null,
  };
  g["document"] = {
    body,
    documentElement: new ShellMiniElement("html"),
    activeElement: null,
    createElement: (tag: string) => new ShellMiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new ShellMiniElement(tag),
    createTextNode: (t: string) => new ShellMiniText(t),
    createDocumentFragment: () => new ShellMiniNode(11),
    querySelector: () => null,
  };

  return () => {
    g["document"] = prevDoc;
    g["window"] = prevWindow;
    g["HTMLElement"] = prevHtml;
  };
}

test("protocol version and viewer registry are available", () => {
  assert.strictEqual(typeof PROTOCOL_VERSION, "number");
  const registry = new ViewerRegistry();
  assert.ok(registry);
});

test("chrome-free shell renders top-right floating pill only and hides file picker inside VS Code webviews", async () => {
  const restore = installShellDom();
  try {
    // 1. Standalone without initialTarget shows file dropdown in floating pill (no sidebar/inspector!)
    const demoTransport = await createDemoTransport();
    const container1 = new ShellMiniElement("div") as unknown as HTMLElement;
    const mounted1 = mountApp(container1, {
      transport: demoTransport,
      serverInfo: await demoTransport.fetchServerInfo(),
      initialTarget: null,
    });
    assert.ok(mounted1);
    await new Promise((r) => setTimeout(r, 30));

    const mini1 = container1 as unknown as ShellMiniElement;
    assert.equal(mini1.querySelector(".af-sidebar"), null);
    assert.equal(mini1.querySelector(".af-inspector"), null);
    assert.equal(mini1.querySelector(".af-topbar"), null);
    const pill1 = mini1.querySelector(".af-floating-pill")!;
    assert.ok(pill1);
    const fileSelect1 = mini1.querySelector(".af-pill-file-select")!;
    assert.equal(fileSelect1.classList.contains("hidden"), false);
    assert.equal(
      mini1.querySelector(".af-pill-open-btn")?.textContent,
      "1 open"
    );
    mounted1.destroy();

    // 2. Inside VS Code Webview (`kind === "vscode"`): file picker is NEVER shown
    const listeners = new Set<(ev: { data: unknown }) => void>();
    const target = {
      kind: "workspace_file" as const,
      path: "notes.md",
      media_type: "markdown" as const,
    };
    const windowMock: WebviewWindowLike = {
      addEventListener: (_t, fn) => listeners.add(fn),
      removeEventListener: (_t, fn) => listeners.delete(fn),
      __AGENT_FEEDBACK_VSCODE_INIT__: { target, workspaceName: "Notes" },
    };
    const vsTransport = new VsCodeWebviewTransport({
      windowLike: windowMock,
      vscodeApi: {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          if (rec.type === "rpc.request") {
            const id = String(rec.id);
            const method = String(rec.method);
            queueMicrotask(() => {
              let result: unknown = {};
              if (method === "artifact.read") {
                result = {
                  kind: "text",
                  path: "notes.md",
                  media_type: "markdown",
                  sha256: "a".repeat(64),
                  size_bytes: 12,
                  content: "# Heading\n\nHi",
                };
              } else if (method === "feedback.list") {
                result = {
                  counts: { open: 0, resolved: 0, total: 0 },
                  items: [],
                  total_matched: 0,
                };
              }
              for (const fn of listeners) {
                fn({ data: { type: "rpc.response", id, result } });
              }
            });
          }
        },
      },
    });

    const container2 = new ShellMiniElement("div") as unknown as HTMLElement;
    const mounted2 = mountApp(container2, {
      transport: vsTransport,
      initialTarget: target,
    });
    assert.ok(mounted2);
    await new Promise((r) => setTimeout(r, 30));

    const mini2 = container2 as unknown as ShellMiniElement;
    const fileSelect2 = mini2.querySelector(".af-pill-file-select")!;
    assert.equal(fileSelect2.classList.contains("hidden"), true);
    assert.equal(
      mini2.querySelector(".af-pill-open-btn")?.textContent,
      "0 open"
    );
    assert.equal(
      mini2.querySelector(".af-pill-resolved-text")?.textContent,
      "Show resolved (0)"
    );

    mounted2.destroy();
    vsTransport.dispose();
  } finally {
    restore();
  }
});
