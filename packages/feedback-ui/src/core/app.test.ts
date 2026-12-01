import test from "node:test";
import assert from "node:assert/strict";
import {
  PROTOCOL_VERSION,
  type ViewerCallbacks,
  ViewerRegistry,
} from "@agent-feedback/protocol";
import { markdownLazyDescriptor } from "../viewers/registry.js";
import { createDemoTransport, MockMemoryTransport } from "../transports/mock-memory.js";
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
  offsetWidth = 340;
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
      if (
        cur instanceof ShellMiniElement &&
        selector.startsWith(".") &&
        cur.classList.contains(selector.slice(1))
      ) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector: string): ShellMiniElement | null {
    for (const child of this.childNodes) {
      if (child instanceof ShellMiniElement) {
        if (
          (selector.startsWith(".") && child.classList.contains(selector.slice(1))) ||
          child.tagName.toLowerCase() === selector.toLowerCase()
        ) {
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
        if (
          (selector.startsWith(".") && child.classList.contains(selector.slice(1))) ||
          child.tagName.toLowerCase() === selector.toLowerCase()
        ) {
          out.push(child);
        }
        out.push(...child.querySelectorAll(selector));
      }
    }
    return out;
  }
}

function installShellDom(): {
  copiedTexts: string[];
  restore: () => void;
} {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g["document"];
  const prevWindow = g["window"];
  const prevHtml = g["HTMLElement"];
  const prevNavigator = g["navigator"];
  const copiedTexts: string[] = [];

  const body = new ShellMiniElement("body");
  g["HTMLElement"] = ShellMiniElement;
  g["window"] = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => null,
  };
  Object.defineProperty(g, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    },
  });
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

  return {
    copiedTexts,
    restore: () => {
      g["document"] = prevDoc;
      g["window"] = prevWindow;
      g["HTMLElement"] = prevHtml;
      if (prevNavigator === undefined) {
        delete g["navigator"];
      } else {
        Object.defineProperty(g, "navigator", {
          configurable: true,
          value: prevNavigator,
        });
      }
    },
  };
}

/** A registry with the real Markdown viewer that hands back the callbacks the app gives it. */
function capturingRegistry(): { registry: ViewerRegistry; callbacks: () => ViewerCallbacks } {
  let captured: ViewerCallbacks | null = null;
  const registry = new ViewerRegistry();
  registry.register({
    ...markdownLazyDescriptor,
    async load() {
      const factory = await markdownLazyDescriptor.load();
      return {
        mount(container, props) {
          captured = props.callbacks;
          return factory.mount(container, props);
        },
      };
    },
  });
  return { registry, callbacks: () => captured! };
}

test("protocol version and viewer registry are available", () => {
  assert.strictEqual(typeof PROTOCOL_VERSION, "number");
  const registry = new ViewerRegistry();
  assert.ok(registry);
});

test("calm shell renders single 32px top strip, hides zero counts, and hides file picker inside VS Code webviews", async () => {
  const { restore } = installShellDom();
  try {
    // 1. Standalone without initialTarget shows file dropdown in single top strip (zero floating pills / subbars)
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
    assert.equal(mini1.querySelector(".af-floating-pill"), null);
    assert.equal(mini1.querySelector(".af-canvas-controls"), null);
    assert.equal(mini1.querySelectorAll(".af-top-strip").length, 1);
    assert.equal(mini1.querySelector(".af-viewer-subbar"), null);

    const fileSelect1 = mini1.querySelector(".af-top-file-select")!;
    assert.equal(fileSelect1.classList.contains("hidden"), false);
    const openBtn1 = mini1.querySelector(".af-strip-open-btn")!;
    assert.equal(openBtn1.classList.contains("hidden"), false);
    assert.equal(openBtn1.textContent, "1 open");
    const resolvedBtn1 = mini1.querySelector(".af-strip-resolved-btn")!;
    assert.equal(resolvedBtn1.classList.contains("hidden"), true);
    mounted1.destroy();

    // 2. Inside VS Code Webview (`kind === "vscode"`): file picker is NEVER shown, zero counters are hidden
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
    const fileSelect2 = mini2.querySelector(".af-top-file-select")!;
    assert.equal(fileSelect2.classList.contains("hidden"), true);
    assert.equal(
      mini2.querySelector(".af-strip-open-btn")!.classList.contains("hidden"),
      true
    );
    assert.equal(
      mini2.querySelector(".af-strip-resolved-btn")!.classList.contains("hidden"),
      true
    );
    // Still renders Markdown controls (`Preview` / `Raw`) inside the single top strip
    assert.equal(mini2.querySelectorAll(".af-top-strip").length, 1);
    assert.ok(
      mini2.querySelectorAll(".af-seg-btn").some((b) => b.textContent === "Preview")
    );

    mounted2.destroy();
    vsTransport.dispose();
  } finally {
    restore();
  }
});

test("Save & Copy closes composer (selectedThreadId === null), triggers clipboard.copyThreadPrompt in VS Code or clipboard in standalone, and wires review stepper", async () => {
  const { copiedTexts, restore } = installShellDom();
  try {
    // 1. Standalone MockMemoryTransport Save & Copy -> copies formatted prompt & shows toast
    const transport = new MockMemoryTransport({
      workspaceName: "CalmRepo",
      initialTarget: "notes.md",
      files: [{ path: "notes.md", content: "# Title\n\nBody paragraph.\n", mediaType: "markdown" }],
    });
    const container1 = new ShellMiniElement("div") as unknown as HTMLElement;
    const viewer1 = capturingRegistry();
    const mounted1 = mountApp(container1, {
      transport,
      registry: viewer1.registry,
      serverInfo: await transport.fetchServerInfo(),
      initialTarget: "notes.md",
    });
    assert.ok(mounted1);
    await new Promise((r) => setTimeout(r, 30));

    const mini1 = container1 as unknown as ShellMiniElement;
    const draft1 = {
      target: { kind: "workspace_file" as const, path: "notes.md", media_type: "markdown" as const },
      selector: { kind: "whole_artifact" as const },
    };
    mounted1.store.setDraftAnchor(draft1);
    await viewer1.callbacks().onSubmitDraft!(draft1, "Tighten the intro.", { copyPrompt: true });

    assert.equal(mounted1.store.getSnapshot().selectedThreadId, null);
    assert.equal(copiedTexts.length, 1);
    assert.ok(copiedTexts[0]!.includes("CalmRepo"));
    assert.ok(copiedTexts[0]!.includes("Tighten the intro."));
    const toast1 = mini1.querySelector(".af-status-toast")!;
    assert.equal(toast1.classList.contains("hidden"), false);
    assert.ok(toast1.textContent.includes("Saved & copied"));
    mounted1.destroy();

    // 2. VS Code transport Save & Copy + reviewState stepper
    const posted: unknown[] = [];
    const listeners = new Set<(ev: { data: unknown }) => void>();
    const target = {
      kind: "workspace_file" as const,
      path: "notes.md",
      media_type: "markdown" as const,
    };
    const createdThread = {
      etag: "e".repeat(64),
      item: {
        schema_version: 1,
        id: "11111111-4000-8000-8000-000000000099",
        status: "open",
        anchor: { target, selector: { kind: "whole_artifact" } },
        source_hints: [],
        created_at: "2026-11-30T08:00:00Z",
        updated_at: "2026-11-30T08:00:00Z",
        comments: [
          {
            id: "22222222-4000-8000-8000-000000000099",
            author: "user",
            created_at: "2026-11-30T08:00:00Z",
            body: "Clarify section 2",
          },
        ],
      },
    };
    let listedItems: unknown[] = [];

    const windowMock: WebviewWindowLike = {
      addEventListener: (_t, fn) => listeners.add(fn),
      removeEventListener: (_t, fn) => listeners.delete(fn),
      __AGENT_FEEDBACK_VSCODE_INIT__: { target, workspaceName: "CalmRepo" },
    };
    const vsTransport = new VsCodeWebviewTransport({
      windowLike: windowMock,
      vscodeApi: {
        postMessage(msg) {
          posted.push(msg);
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
                  size_bytes: 20,
                  content: "# Heading\n\nBody",
                };
              } else if (method === "feedback.list") {
                result = {
                  counts: { open: listedItems.length, resolved: 0, total: listedItems.length },
                  items: listedItems,
                  total_matched: listedItems.length,
                };
              } else if (method === "feedback.create") {
                listedItems = [
                  {
                    id: createdThread.item.id,
                    short_id: createdThread.item.id.slice(0, 8),
                    etag: createdThread.etag,
                    status: "open",
                    selector_kind: "whole_artifact",
                    target_summary: "notes.md",
                    target_path: "notes.md",
                    quote_excerpt: null,
                    has_snapshot: false,
                    snapshot_path: null,
                    first_comment: "Clarify section 2",
                    last_comment: null,
                    comment_count: 1,
                    created_at: createdThread.item.created_at,
                    updated_at: createdThread.item.updated_at,
                  },
                ];
                result = createdThread;
              } else if (method === "feedback.get") {
                result = createdThread;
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
    const viewer2 = capturingRegistry();
    const mounted2 = mountApp(container2, {
      transport: vsTransport,
      registry: viewer2.registry,
      initialTarget: target,
    });
    assert.ok(mounted2);
    await new Promise((r) => setTimeout(r, 30));

    const mini2 = container2 as unknown as ShellMiniElement;
    await viewer2.callbacks().onSubmitDraft!(
      { target, selector: { kind: "whole_artifact" } },
      "Clarify section 2",
      { copyPrompt: true }
    );

    assert.equal(mounted2.store.getSnapshot().selectedThreadId, null);
    assert.ok(
      posted.some(
        (m) =>
          (m as Record<string, unknown>).type === "clipboard.copyThreadPrompt" &&
          (m as Record<string, unknown>).threadId === createdThread.item.id
      )
    );

    // Host sends selectThread + reviewState -> stepper shows 2/4 and clicking › posts review.stepThread
    for (const fn of listeners) {
      fn({
        data: {
          type: "webview.selectThread",
          threadId: createdThread.item.id,
          reviewIndex: 2,
          reviewTotal: 4,
        },
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    const countSpan = mini2.querySelector(".af-stepper-count")!;
    assert.equal(countSpan.textContent, "2/4");

    const nextBtn = mini2
      .querySelectorAll(".af-stepper-btn")
      .find((b) => b.getAttribute("aria-label") === "Next comment")!;
    for (const fn of nextBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.deepEqual(posted[posted.length - 1], {
      type: "review.stepThread",
      direction: "next",
      currentThreadId: createdThread.item.id,
    });

    mounted2.destroy();
    vsTransport.dispose();
  } finally {
    restore();
  }
});
