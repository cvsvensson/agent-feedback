import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { FeedbackDetail, SourceHint } from "@agent-feedback/protocol";
import { extractTextQuote } from "../core/selection.js";
import type { ExtendedViewerCallbacks } from "./inline-widgets.js";
import { codeViewerFactory } from "./code/index.js";
import { diffViewerFactory } from "./diff/index.js";
import { clampImagePanToViewport, imageViewerFactory } from "./image/index.js";
import { markdownViewerFactory } from "./markdown/index.js";
import {
  computePdfFitScale,
  computePdfHighlightScrollTop,
  computeZoomPreservedScrollTop,
  pdfViewerFactory,
} from "./pdf/index.js";

/** Minimal in-memory DOM implementation for testing viewer mounting in `node:test`. */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  nodeType: number;
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.nodeType === 11) {
      for (const grand of [...child.childNodes]) {
        this.appendChild(grand);
      }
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
  removeChild(child: MiniNode): MiniNode {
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
  after(sibling: MiniNode): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    sibling.parentNode = this.parentNode;
    this.parentNode.childNodes.splice(idx + 1, 0, sibling);
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = v ? [new MiniText(v)] : [];
  }
  contains(node: MiniNode | null): boolean {
    let cur: MiniNode | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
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

class MiniElement extends MiniNode {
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
  scrollHeight = 0;
  clientWidth = 800;
  clientHeight = 600;
  offsetWidth = 340;
  offsetHeight = 160;
  offsetLeft = 0;
  offsetTop = 0;
  width = 0;
  height = 0;
  naturalWidth = 360;
  naturalHeight = 200;
  complete = true;
  value = "";
  disabled = false;
  checked = false;
  src = "";
  onload: (() => void) | null = null;
  focusCalls: Array<FocusOptions | undefined> = [];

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
      new Set(
        (this.attributes.get("class") ?? "")
          .split(/\s+/)
          .filter(Boolean)
      );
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
    if (k.startsWith("data-")) {
      const camel = k
        .slice(5)
        .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      if (camel in this.dataset) return this.dataset[camel]!;
    }
    return this.attributes.get(k) ?? null;
  }
  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: this.clientWidth,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
    };
  }
  getContext(): null {
    return null;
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
  dispatchEvent(ev: { type: string; bubbles?: boolean }): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement) {
        for (const fn of cur.listeners.get(ev.type) ?? []) {
          fn(ev);
        }
      }
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return true;
  }
  closest(selector: string): MiniElement | null {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement && matchesSelector(cur, selector)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector: string): MiniElement | null {
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        if (matchesSelector(child, selector)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    }
    return null;
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        if (matchesSelector(child, selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
    }
    return out;
  }
  focus(opts?: FocusOptions): void {
    this.focusCalls.push(opts);
  }
  scrollIntoView(): void {}
}

function matchesSelector(el: MiniElement, selector: string): boolean {
  for (const part of selector.split(",").map((s) => s.trim())) {
    if (part.startsWith(".")) {
      if (el.classList.contains(part.slice(1))) return true;
    } else {
      const attrMatch = /^([a-z]*)\[([^=\]]+)(?:=["']([^"']*)["'])?\]$/i.exec(part);
      if (attrMatch) {
        const tagOk =
          !attrMatch[1] || el.tagName.toLowerCase() === attrMatch[1].toLowerCase();
        const val = el.getAttribute(attrMatch[2]!);
        if (tagOk && (attrMatch[3] === undefined ? val !== null : val === attrMatch[3])) {
          return true;
        }
      } else if (el.tagName.toLowerCase() === part.toLowerCase()) {
        return true;
      }
    }
  }
  return false;
}

function installMiniDom(): {
  restore: () => void;
  body: MiniElement;
  win: Record<string, unknown>;
  copiedTexts: string[];
  windowListeners: Map<string, Set<(ev: unknown) => void>>;
} {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g["document"];
  const prevCustomEvent = g["CustomEvent"];
  const prevHtmlEl = g["HTMLElement"];
  const prevWindow = g["window"];
  const prevDomMatrix = g["DOMMatrix"];
  const prevNavigator = g["navigator"];
  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  const copiedTexts: string[] = [];

  class MiniDOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    constructor(init?: number[]) {
      if (Array.isArray(init) && init.length === 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init as [
          number,
          number,
          number,
          number,
          number,
          number,
        ];
      }
    }
    multiply() {
      return new MiniDOMMatrix();
    }
    scale() {
      return new MiniDOMMatrix();
    }
    translate() {
      return new MiniDOMMatrix();
    }
  }

  const body = new MiniElement("body");
  g["DOMMatrix"] = MiniDOMMatrix;
  g["HTMLElement"] = MiniElement;
  g["CustomEvent"] = class {
    type: string;
    detail: unknown;
    bubbles: boolean;
    constructor(type: string, init?: { detail?: unknown; bubbles?: boolean }) {
      this.type = type;
      this.detail = init?.detail;
      this.bubbles = Boolean(init?.bubbles);
    }
  };
  const win: Record<string, unknown> = {
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    location: { protocol: "http:" },
    getSelection: () => null,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      windowListeners.get(type)?.delete(fn);
    },
  };
  g["window"] = win;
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
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniText(t),
    createDocumentFragment: () => new MiniNode(11),
    querySelector: (s: string) => body.querySelector(s),
  };

  return {
    body,
    win,
    copiedTexts,
    windowListeners,
    restore: () => {
      g["document"] = prevDoc;
      g["CustomEvent"] = prevCustomEvent;
      g["HTMLElement"] = prevHtmlEl;
      g["window"] = prevWindow;
      g["DOMMatrix"] = prevDomMatrix;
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

test("CodeViewer has zero gutter+ hover clutter or subbar, preserves scroll, and renders Save & Save & Copy composer", async () => {
  const { body, win, copiedTexts, windowListeners, restore } = installMiniDom();
  try {
    const sampleRs = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.rs"),
      "utf8"
    );
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: unknown[] = [];
    const submitted: Array<{ body: string; copyPrompt?: boolean }> = [];

    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.rs",
      media_type: "text" as const,
    };
    const codeCallbacks: ExtendedViewerCallbacks = {
      onSelectThread: () => {},
      onStartDraftAnchor: (d) => drafts.push(d),
      onSubmitDraft: async (_d, bodyText, opts) => {
        submitted.push({ body: bodyText, copyPrompt: opts?.copyPrompt });
        return true;
      },
      resolveBlobUrl: (s) => `/api/blobs/${s}`,
    };
    const instance = codeViewerFactory.mount(container, {
      target,
      content: {
        kind: "text",
        path: "fixtures/artifacts/sample.rs",
        media_type: "text",
        sha256: "a".repeat(64),
        size_bytes: sampleRs.length,
        content: sampleRs,
      },
      threads: [],
      selectedThreadId: null,
      callbacks: codeCallbacks,
    });

    const miniContainer = container as unknown as MiniElement;
    assert.equal(miniContainer.querySelectorAll(".af-code-row").length, 52);
    assert.equal(miniContainer.querySelectorAll(".af-gutter-plus").length, 0);
    assert.equal(miniContainer.querySelector(".af-viewer-subbar"), null);

    const scrollHost = miniContainer.querySelector(".af-code-scroll")!;
    scrollHost.scrollTop = 240;

    // Click line 16 gutter -> opens calm composer (`[Cancel]`, `[Save]`, `[Save & Copy]`) without Esc micro-text
    const line16Row = miniContainer.querySelector('[data-line="16"]')!;
    const gutter16 = line16Row.querySelector(".af-code-gutter")!;
    for (const fn of gutter16.listeners.get("mousedown") ?? []) {
      fn({ button: 0, shiftKey: false, preventDefault: () => {} });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0 });
    }
    assert.equal(drafts.length, 1);
    const composer = miniContainer.querySelector(".af-inline-composer")!;
    assert.ok(composer);
    assert.equal(composer.querySelectorAll("select").length, 0);
    assert.equal(composer.querySelector(".af-shortcut-micro"), null);
    const btnLabels = composer.querySelectorAll("button").map((b) => b.textContent);
    assert.ok(btnLabels.includes("Cancel"));
    assert.ok(btnLabels.includes("Save"));
    assert.ok(btnLabels.includes("Save & Copy"));

    await new Promise((r) => setTimeout(r, 5));
    const ta = composer.querySelector(".af-inline-textarea")!;
    assert.deepEqual(ta.focusCalls[0], { preventScroll: true });

    // Typing and pressing Ctrl+Shift+Enter submits with copyPrompt: true and closes composer
    ta.value = "Use checked_sub here";
    for (const fn of ta.listeners.get("input") ?? []) {
      fn({ target: ta });
    }
    for (const fn of ta.listeners.get("keydown") ?? []) {
      fn({
        key: "Enter",
        ctrlKey: true,
        shiftKey: true,
        preventDefault: () => {},
      });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(submitted, [{ body: "Use checked_sub here", copyPrompt: true }]);
    assert.equal(miniContainer.querySelector(".af-inline-composer"), null);

    // Right-click on line 20 without text selection opens "Add Feedback Comment" + "Add Feedback Comment on Whole File"
    const line20Row = miniContainer.querySelector('[data-line="20"]')!;
    for (const fn of line20Row.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 50, clientY: 60, preventDefault: () => {} });
    }
    const menuItems = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      menuItems.map((m) => m.textContent),
      ["Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of menuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 2);

    // Right-click with selected text opens Copy first, then Add Feedback Comment, then the whole-file entry
    const line20Cell = line20Row.querySelector(".af-code-cell")!;
    const textNode = line20Cell.firstChild!;
    win.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "clamp",
      getRangeAt: () => ({
        commonAncestorContainer: line20Cell,
        startContainer: textNode,
        endContainer: textNode,
        startOffset: 0,
        endOffset: 5,
      }),
    });
    for (const fn of line20Row.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 80, clientY: 90, preventDefault: () => {} });
    }
    const selMenuItems = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      selMenuItems.map((m) => m.textContent),
      ["Copy", "Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of selMenuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["clamp"]);
    win.getSelection = () => null;

    // Update preserves scroll
    instance.update({
      target,
      content: {
        kind: "text",
        path: "fixtures/artifacts/sample.rs",
        media_type: "text",
        sha256: "a".repeat(64),
        size_bytes: sampleRs.length,
        content: sampleRs,
      },
      threads: [],
      selectedThreadId: null,
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: (d) => drafts.push(d),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });
    assert.equal(scrollHost.scrollTop, 240);
    instance.destroy();
  } finally {
    restore();
  }
});

test("MarkdownViewer drops 76px gutter, prevents XSS, renders flat hairlines, hides Reply on resolved cards, and switches Raw without stacked subbar", async () => {
  const { body, win, copiedTexts, restore } = installMiniDom();
  try {
    const sampleMd = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.md"),
      "utf8"
    );
    const maliciousMd = `${sampleMd}\n\n<script>alert(1)</script> [xss](javascript:alert(1))\n`;
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: unknown[] = [];

    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.md",
      media_type: "markdown" as const,
    };

    const mdThread: FeedbackDetail = {
      etag: "b".repeat(64),
      item: {
        schema_version: 1,
        id: "11111111-4000-8000-8000-000000000001",
        status: "open",
        anchor: {
          target,
          selector: {
            kind: "markdown_block",
            heading_path: ["Architecture", "Overview"],
            block_kind: "table",
            block_ordinal: 4,
            quote: extractTextQuote(sampleMd, { start_line: 9, end_line: 13 }),
            source_lines: { start_line: 9, end_line: 13 },
          },
        },
        source_hints: [],
        created_at: "2026-11-30T08:00:00.000Z",
        updated_at: "2026-11-30T08:01:00.000Z",
        comments: [
          {
            id: "22222222-4000-8000-8000-000000000001",
            author: "user",
            created_at: "2026-11-30T08:00:00.000Z",
            body: "Check table alignment.",
          },
          {
            id: "22222222-4000-8000-8000-000000000002",
            author: "agent",
            created_at: "2026-11-30T08:01:00.000Z",
            body: "Aligned columns.",
          },
        ],
      },
    };

    // Raw text_range resolved thread on line 7
    const rawTextThread: FeedbackDetail = {
      etag: "c".repeat(64),
      item: {
        schema_version: 1,
        id: "11111111-4000-8000-8000-000000000002",
        status: "resolved",
        anchor: {
          target,
          selector: {
            kind: "text_range",
            lines: { start_line: 7, end_line: 7 },
            quote: extractTextQuote(sampleMd, { start_line: 7, end_line: 7 }),
          },
        },
        source_hints: [],
        created_at: "2026-11-30T08:00:00.000Z",
        updated_at: "2026-11-30T08:02:00.000Z",
        comments: [
          {
            id: "22222222-4000-8000-8000-000000000003",
            author: "user",
            created_at: "2026-11-30T08:00:00.000Z",
            body: "Added in raw editor",
          },
        ],
      },
    };

    const resolvedIds: string[] = [];
    const reopenedCalls: Array<{ id: string; reply?: string }> = [];
    const deletedIds: string[] = [];
    const copiedThreadIds: string[] = [];

    const mdCallbacks: ExtendedViewerCallbacks = {
      onSelectThread: () => {},
      onStartDraftAnchor: (d) => drafts.push(d),
      onReplyThread: async () => {},
      onResolveThread: async (id) => {
        resolvedIds.push(id);
      },
      onReopenThread: async (id, reply) => {
        reopenedCalls.push({ id, reply });
      },
      onDeleteThread: async (id) => {
        deletedIds.push(id);
      },
      onCopyThreadPrompt: async (id) => {
        copiedThreadIds.push(id);
      },
      resolveBlobUrl: (s) => `/api/blobs/${s}`,
    };

    const instance = markdownViewerFactory.mount(container, {
      target,
      content: {
        kind: "text",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
        sha256: "c".repeat(64),
        size_bytes: maliciousMd.length,
        content: maliciousMd,
      },
      threads: [mdThread, rawTextThread],
      selectedThreadId: mdThread.item.id,
      callbacks: mdCallbacks,
    });

    const miniContainer = container as unknown as MiniElement;
    // Zero 76px gutter, zero + buttons, zero status/count pills
    assert.equal(miniContainer.querySelectorAll(".af-md-block-gutter").length, 0);
    assert.equal(miniContainer.querySelectorAll(".af-gutter-plus").length, 0);
    assert.equal(miniContainer.querySelectorAll(".af-status-pill").length, 0);
    assert.equal(miniContainer.querySelectorAll(".af-msg-count-pill").length, 0);

    const tableBlock = miniContainer.querySelector('[data-block-ordinal="4"]')!;
    assert.ok(tableBlock);
    assert.equal(tableBlock.getAttribute("data-source-line"), "9");
    assert.equal(tableBlock.getAttribute("data-source-end-line"), "13");
    assert.ok(tableBlock.querySelector(".af-inline-thread-card"));
    assert.ok(tableBlock.textContent.includes("You:"));
    assert.ok(tableBlock.textContent.includes("Agent:"));

    const resolveBtn = tableBlock
      .querySelectorAll("button")
      .find((b) => b.textContent === "Resolve")!;
    for (const fn of resolveBtn.listeners.get("click") ?? []) {
      fn({});
    }
    const delBtn = tableBlock.querySelector(".af-delete-icon-btn")!;
    for (const fn of delBtn.listeners.get("click") ?? []) {
      fn({});
    }
    assert.deepEqual(resolvedIds, [mdThread.item.id]);
    assert.deepEqual(deletedIds, [mdThread.item.id]);

    // Select resolved rawTextThread -> hides [Reply], shows [Reopen] & [Reopen & Copy], and Ctrl+Enter calls onReopenThread!
    const mdCallbacks2: ExtendedViewerCallbacks = {
      onSelectThread: () => {},
      onStartDraftAnchor: (d) => drafts.push(d),
      onReplyThread: async () => {},
      onResolveThread: async () => {},
      onReopenThread: async (id, reply) => {
        reopenedCalls.push({ id, reply });
      },
      onDeleteThread: async () => {},
      onCopyThreadPrompt: async (id) => {
        copiedThreadIds.push(id);
      },
      resolveBlobUrl: (s) => `/api/blobs/${s}`,
    };
    instance.update({
      target,
      content: {
        kind: "text",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
        sha256: "c".repeat(64),
        size_bytes: maliciousMd.length,
        content: maliciousMd,
      },
      threads: [mdThread, rawTextThread],
      selectedThreadId: rawTextThread.item.id,
      callbacks: mdCallbacks2,
    });

    const paraBlock = miniContainer.querySelector('[data-block-ordinal="3"]')!;
    const resolvedCard = paraBlock.querySelector(".af-inline-thread-card")!;
    assert.ok(resolvedCard);
    const resolvedBtnTexts = resolvedCard
      .querySelectorAll("button")
      .map((b) => b.textContent);
    assert.equal(resolvedBtnTexts.includes("Reply"), false);
    assert.ok(resolvedBtnTexts.includes("Reopen"));
    assert.ok(resolvedBtnTexts.includes("Reopen & Copy"));

    const replyTa = resolvedCard.querySelector(".af-inline-reply-input")!;
    replyTa.value = "Still clipped";
    for (const fn of replyTa.listeners.get("input") ?? []) {
      fn({ target: replyTa });
    }
    for (const fn of replyTa.listeners.get("keydown") ?? []) {
      fn({ key: "Enter", ctrlKey: true, shiftKey: false, preventDefault: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(reopenedCalls, [
      { id: rawTextThread.item.id, reply: "Still clipped" },
    ]);

    // Reopen & Copy button reopens and triggers onCopyThreadPrompt
    const reopenAndCopyBtn = resolvedCard
      .querySelectorAll("button")
      .find((b) => b.textContent === "Reopen & Copy")!;
    for (const fn of reopenAndCopyBtn.listeners.get("click") ?? []) {
      fn({});
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedThreadIds, [rawTextThread.item.id]);

    assert.equal(miniContainer.querySelectorAll("script").length, 0);
    for (const a of miniContainer.querySelectorAll("a")) {
      const href = a.getAttribute("href") ?? "";
      assert.equal(href.startsWith("javascript:"), false);
    }

    // Right-click on block without text selection shows "Add Feedback Comment" + "Add Feedback Comment on Whole File"
    for (const fn of paraBlock.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 40, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} });
    }
    const blockMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      blockMenu.map((m) => m.textContent),
      ["Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of blockMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);

    // Re-query paraBlock after re-render and right-click WITH text selection -> "Copy", "Add Feedback Comment", "Add Feedback Comment on Whole File"
    const paraBlock2 = miniContainer.querySelector('[data-block-ordinal="3"]')!;
    const paraBody = paraBlock2.querySelector(".af-md-p")!;
    win.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "overview quote",
      anchorNode: paraBody,
      focusNode: paraBody,
      getRangeAt: () => ({ commonAncestorContainer: paraBody }),
    });
    for (const fn of paraBlock2.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 45, clientY: 65, preventDefault: () => {}, stopPropagation: () => {} });
    }
    const selMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      selMenu.map((m) => m.textContent),
      ["Copy", "Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of selMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["overview quote"]);
    win.getSelection = () => null;

    // Switch to Raw mode -> zero second stacked subbar
    instance.update({
      target,
      content: {
        kind: "text",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
        sha256: "c".repeat(64),
        size_bytes: maliciousMd.length,
        content: maliciousMd,
      },
      threads: [mdThread, rawTextThread],
      selectedThreadId: mdThread.item.id,
      viewMode: "raw",
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: () => {},
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });
    assert.ok(miniContainer.querySelectorAll(".af-code-row").length > 30);
    assert.equal(miniContainer.querySelectorAll(".af-top-strip").length, 1);
    assert.equal(miniContainer.querySelector(".af-viewer-subbar"), null);
    instance.destroy();
  } finally {
    restore();
  }
});

test("DiffViewer renders unified & split diff hunks without + buttons, uses right-click menu, and emits valid DiffRange drafts", async () => {
  const { body, win, copiedTexts, windowListeners, restore } = installMiniDom();
  try {
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: Array<{ selector: Record<string, unknown> }> = [];
    const target = {
      kind: "git_diff_entry" as const,
      new_path: "src/lib.rs",
      old_path: null,
      change_kind: "modified" as const,
      basis: { kind: "working_tree_vs_index" as const },
      media_type: "text" as const,
    };

    const instance = diffViewerFactory.mount(container, {
      target,
      content: {
        kind: "diff",
        new_path: "src/lib.rs",
        change_kind: "modified",
        basis: { kind: "working_tree_vs_index" },
        media_type: "text",
        is_binary: false,
        hunks: [
          {
            header: "@@ -10,3 +10,3 @@ fn clamp()",
            old_start: 10,
            old_count: 3,
            new_start: 10,
            new_count: 3,
            lines: [
              { kind: "context", old_line: 10, new_line: 10, content: "let x = 1;" },
              { kind: "deleted", old_line: 11, new_line: null, content: "let y = old();" },
              { kind: "added", old_line: null, new_line: 11, content: "let y = new();" },
            ],
          },
        ],
      },
      threads: [],
      selectedThreadId: null,
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: (d) =>
          drafts.push(d as unknown as { selector: Record<string, unknown> }),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });

    const miniContainer = container as unknown as MiniElement;
    assert.equal(miniContainer.querySelectorAll(".af-gutter-plus").length, 0);
    assert.equal(miniContainer.querySelector(".af-viewer-subbar"), null);
    const rows = miniContainer.querySelectorAll(".af-diff-row");
    assert.equal(rows.length, 3);

    // Click gutter on added row (index 2) -> creates DiffRange { side: "new", new_lines: {11..11} }
    const addedRow = rows[2]!;
    const gutter = addedRow.querySelector(".af-diff-gutter")!;
    for (const fn of gutter.listeners.get("mousedown") ?? []) {
      fn({ button: 0, shiftKey: false, preventDefault: () => {} });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0 });
    }
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.selector.kind, "diff_range");
    assert.equal(drafts[0]!.selector.side, "new");
    assert.deepEqual(drafts[0]!.selector.new_lines, { start_line: 11, end_line: 11 });

    // Right-click row without selection -> "Add Feedback Comment" + "Add Feedback Comment on Whole File"
    for (const fn of addedRow.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 60, clientY: 80, preventDefault: () => {} });
    }
    const diffMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      diffMenu.map((m) => m.textContent),
      ["Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of diffMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 2);

    // Right-click row WITH selection -> "Copy", "Add Feedback Comment", "Add Feedback Comment on Whole File"
    const codeCell = addedRow.querySelector(".af-code-cell")!;
    win.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "let y = new();",
      getRangeAt: () => ({
        commonAncestorContainer: codeCell,
        startContainer: codeCell,
        endContainer: codeCell,
      }),
    });
    for (const fn of addedRow.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 65, clientY: 85, preventDefault: () => {} });
    }
    const diffSelMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      diffSelMenu.map((m) => m.textContent),
      ["Copy", "Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );
    for (const fn of diffSelMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["let y = new();"]);
    win.getSelection = () => null;

    // Switch to Split view
    const splitBtn = miniContainer
      .querySelectorAll(".af-seg-btn")
      .find((b) => b.textContent === "Split")!;
    for (const fn of splitBtn.listeners.get("click") ?? []) {
      fn({});
    }
    assert.equal(miniContainer.querySelectorAll(".af-diff-split-row").length, 2);

    instance.destroy();
  } finally {
    restore();
  }
});

test("ImageSvgViewer locks/centers pan when image fits, uses one-shot Comment on Region... first in menu, pass-through boxes, and persistent drag offset", async () => {
  // Pure pan-clamp math verification
  const fitClamp = clampImagePanToViewport(120, -90, 400, 300, 800, 600);
  assert.deepEqual(fitClamp, { panX: 200, panY: 150, canPan: false });
  const zoomClamp = clampImagePanToViewport(100, -900, 1200, 900, 800, 600);
  assert.deepEqual(zoomClamp, { panX: 0, panY: -300, canPan: true });

  const { body, windowListeners, restore } = installMiniDom();
  try {
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: Array<{ selector: Record<string, unknown> }> = [];
    const navigatedHints: SourceHint[] = [];
    const selectedHistory: Array<string | null> = [];
    const svgBytes = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.svg")
    );

    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.svg",
      media_type: "svg" as const,
    };

    const hint: SourceHint = {
      path: "diagram.d2",
      lines: { start_line: 8, end_line: 8 },
      confidence: "high",
      resolver: "heuristic",
    };

    const rectThread: FeedbackDetail = {
      etag: "e".repeat(64),
      item: {
        schema_version: 1,
        id: "33333333-4000-8000-8000-000000000001",
        status: "open",
        anchor: {
          target,
          selector: {
            kind: "spatial_region",
            geometry: { kind: "rect", x: 0.2, y: 0.25, w: 0.3, h: 0.2 },
            viewport: { width: 360, height: 200, rotation_deg: 0 },
            snapshot: {
              sha256: "f".repeat(64),
              media_type: "image/png",
              width: 120,
              height: 80,
              byte_size: 42,
            },
          },
        },
        source_hints: [hint],
        created_at: "2026-11-30T08:00:00Z",
        updated_at: "2026-11-30T08:00:00Z",
        comments: [
          {
            id: "44444444-4000-8000-8000-000000000001",
            author: "user",
            body: "Align arrow",
            created_at: "2026-11-30T08:00:00Z",
          },
        ],
      },
    };

    const instance = imageViewerFactory.mount(container, {
      target,
      content: {
        kind: "binary",
        target,
        media_type: "svg",
        sha256: "f".repeat(64),
        size_bytes: svgBytes.byteLength,
        mime_type: "image/svg+xml",
        raw_url: "/api/raw?path=fixtures/artifacts/sample.svg",
      },
      threads: [rectThread],
      selectedThreadId: rectThread.item.id,
      callbacks: {
        onSelectThread: (id) => selectedHistory.push(id),
        onStartDraftAnchor: (d) =>
          drafts.push(d as unknown as { selector: Record<string, unknown> }),
        onNavigateSourceHint: (h) => navigatedHints.push(h),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
        readArtifactBytes: async () => ({
          bytes: svgBytes,
          mimeType: "image/svg+xml",
        }),
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    const miniContainer = container as unknown as MiniElement;

    // Zero floating canvas-controls or Draw Box button
    assert.equal(miniContainer.querySelector(".af-canvas-controls"), null);
    assert.equal(
      miniContainer.querySelectorAll("button").find((b) => b.textContent.includes("Draw Box")),
      undefined
    );

    // Clicking % button toggles Fit <-> 100%
    const zoomBtn = miniContainer.querySelector(".af-strip-zoom")!;
    assert.ok(zoomBtn);
    for (const fn of zoomBtn.listeners.get("click") ?? []) {
      fn({});
    }
    assert.equal(zoomBtn.textContent, "100%");

    // Pass-through region box has hit ring + numbered tag #1
    assert.ok(miniContainer.querySelector(".af-spatial-box-hit"));
    const tag1 = miniContainer.querySelector(".af-spatial-tag")!;
    assert.equal(tag1.textContent, "#1");

    // Non-drifted card drops 140px snapshot thumbnail completely
    const popoverCard = miniContainer.querySelector(".af-popover-card")!;
    assert.ok(popoverCard);
    assert.equal(popoverCard.querySelector(".af-popover-snapshot"), null);
    assert.equal(popoverCard.style.position, "fixed");
    assert.ok(Number.parseInt(String(popoverCard.style.top), 10) >= 40);

    // Dragging floating card stores persistent (dx, dy) that survives update()
    const dragBar = popoverCard.querySelector(".af-floating-drag-bar")!;
    const beforeLeft = Number.parseInt(String(popoverCard.style.left), 10);
    const beforeTop = Number.parseInt(String(popoverCard.style.top), 10);
    for (const fn of popoverCard.listeners.get("mousedown") ?? []) {
      fn({
        button: 0,
        clientX: 50,
        clientY: 50,
        target: dragBar,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    }
    for (const fn of windowListeners.get("mousemove") ?? []) {
      fn({ clientX: 110, clientY: 95 });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0 });
    }
    const draggedLeft = Number.parseInt(String(popoverCard.style.left), 10);
    const draggedTop = Number.parseInt(String(popoverCard.style.top), 10);
    assert.equal(draggedLeft, beforeLeft + 60);
    assert.equal(draggedTop, beforeTop + 45);

    // Trigger live update() -> (dx, dy) drag offset MUST remain intact!
    instance.update({
      target,
      content: {
        kind: "binary",
        target,
        media_type: "svg",
        sha256: "f".repeat(64),
        size_bytes: svgBytes.byteLength,
        mime_type: "image/svg+xml",
        raw_url: "/api/raw?path=fixtures/artifacts/sample.svg",
      },
      threads: [
        {
          ...rectThread,
          resolution: { status: { kind: "modified_in_place" }, confidence: "heuristic" },
        },
      ],
      selectedThreadId: rectThread.item.id,
      callbacks: {
        onSelectThread: (id) => selectedHistory.push(id),
        onStartDraftAnchor: (d) =>
          drafts.push(d as unknown as { selector: Record<string, unknown> }),
        onNavigateSourceHint: (h) => navigatedHints.push(h),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });
    const updatedCard = miniContainer.querySelector(".af-popover-card")!;
    assert.equal(Number.parseInt(String(updatedCard.style.left), 10), draggedLeft);
    assert.equal(Number.parseInt(String(updatedCard.style.top), 10), draggedTop);
    // Drifted modified_in_place thread shows "View original crop" toggle
    assert.ok(updatedCard.querySelector(".af-crop-toggle-btn"));

    // Click-away safety: non-empty reply text protects card from closing on empty stage click
    const replyTa = updatedCard.querySelector(".af-inline-reply-input")!;
    replyTa.value = "Draft reply";
    for (const fn of replyTa.listeners.get("input") ?? []) {
      fn({ target: replyTa });
    }
    const stage = miniContainer.querySelector(".af-image-stage")!;
    for (const fn of stage.listeners.get("mousedown") ?? []) {
      fn({ button: 0, clientX: 5, clientY: 5, target: stage });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0, clientX: 5, clientY: 5 });
    }
    assert.equal(selectedHistory.length, 0);

    // Popover source_hint chip -> triggers onNavigateSourceHint
    const hintChip = updatedCard.querySelector(".af-source-hint-chip")!;
    for (const fn of hintChip.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(navigatedHints.length, 1);

    // Right-click on stage -> "Add Feedback Comment on Region..." is FIRST, then "Add Feedback Comment", "Add Feedback Comment on Whole File"
    for (const fn of stage.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 200,
        clientY: 100,
        target: miniContainer.querySelector(".af-image-el"),
        preventDefault: () => {},
      });
    }
    const ctxItems = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      ctxItems.map((m) => m.textContent),
      ["Add Feedback Comment on Region...", "Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );

    // Click "Add Feedback Comment on Region..." -> arms one-shot crosshair, single drag creates rect and resets cursor immediately!
    for (const fn of ctxItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    const viewerRoot = miniContainer.querySelector(".af-image-viewer")!;
    assert.equal(viewerRoot.classList.contains("af-image-box-mode"), true);

    const frame = miniContainer.querySelector(".af-image-frame")!;
    for (const fn of frame.listeners.get("mousedown") ?? []) {
      fn({
        button: 0,
        shiftKey: false,
        clientX: 100,
        clientY: 100,
        target: miniContainer.querySelector(".af-image-el"),
        preventDefault: () => {},
      });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0, clientX: 260, clientY: 220 });
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(viewerRoot.classList.contains("af-image-box-mode"), false);
    assert.equal(drafts.length, 1);
    assert.equal((drafts[0]!.selector.geometry as { kind: string }).kind, "rect");

    instance.destroy();
  } finally {
    restore();
  }
});

test("PdfViewer defaults to Fit width, scrolls to exact highlight y position, respects collapsed click, and uses one-shot Comment on Region...", async () => {
  // Math helpers verification
  assert.equal(computePdfFitScale(600, 612), 0.94);
  assert.equal(
    computeZoomPreservedScrollTop({
      prevScrollTop: 500,
      prevScrollHeight: 2000,
      nextScrollHeight: 3000,
      prevScale: 1,
      nextScale: 1.5,
    }),
    750
  );
  assert.equal(
    computePdfHighlightScrollTop({
      pageTopInScroll: 1000,
      pageHeight: 800,
      normCenterY: 0.85,
      viewportHeight: 600,
    }),
    1000 + 0.85 * 800 - 600 * 0.42
  );

  const { body, win, copiedTexts, windowListeners, restore } = installMiniDom();
  try {
    const pdfBytes = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.pdf")
    );
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: Array<{ selector: Record<string, unknown> }> = [];
    const selectedIds: Array<string | null> = [];
    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.pdf",
      media_type: "pdf" as const,
    };

    const textThread: FeedbackDetail = {
      etag: "a".repeat(64),
      item: {
        schema_version: 1,
        id: "55555555-4000-8000-8000-000000000001",
        status: "open",
        anchor: {
          target,
          selector: {
            kind: "pdf_text",
            segments: [
              {
                page: 1,
                viewport: { width: 612, height: 792, rotation_deg: 0 },
                rects: [{ x: 0.1, y: 0.8, w: 0.4, h: 0.05 }],
              },
            ],
            quote: { exact: "Bottom text", prefix: "", suffix: "" },
            outline_path: [],
          },
        },
        source_hints: [],
        created_at: "2026-11-30T08:00:00Z",
        updated_at: "2026-11-30T08:00:00Z",
        comments: [
          {
            id: "66666666-4000-8000-8000-000000000001",
            author: "user",
            created_at: "2026-11-30T08:00:00Z",
            body: "Fix citation",
          },
        ],
      },
    };

    const instance = pdfViewerFactory.mount(container, {
      target,
      content: {
        kind: "binary",
        target,
        media_type: "pdf",
        sha256: "d".repeat(64),
        size_bytes: pdfBytes.byteLength,
        mime_type: "application/pdf",
        raw_url: "/api/raw?path=fixtures/artifacts/sample.pdf",
      },
      threads: [textThread],
      selectedThreadId: null,
      callbacks: {
        onSelectThread: (id) => selectedIds.push(id),
        onStartDraftAnchor: (d) =>
          drafts.push(d as unknown as { selector: Record<string, unknown> }),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
        readArtifactBytes: async () => ({
          bytes: new Uint8Array(pdfBytes),
          mimeType: "application/pdf",
        }),
      },
    });

    await new Promise((r) => setTimeout(r, 150));
    const miniContainer = container as unknown as MiniElement;
    const pages = miniContainer.querySelectorAll(".af-pdf-page");
    assert.ok(pages.length >= 1);

    // Zero floating canvas controls / Draw Box
    assert.equal(miniContainer.querySelector(".af-canvas-controls"), null);
    assert.equal(
      miniContainer.querySelectorAll("button").find((b) => b.textContent.includes("Draw Box")),
      undefined
    );

    // Default Fit width applied (`800` pane -> `(800-24)/612 = 1.27` -> `"127%"`)
    const zoomReadout = miniContainer.querySelector(".af-strip-zoom")!;
    assert.notEqual(zoomReadout.textContent, "125%");
    const pageReadout = miniContainer.querySelector(".af-strip-readout")!;
    assert.ok(pageReadout.textContent.startsWith("1 / "));

    // Clicking highlight while text IS selected (!isCollapsed) MUST NOT open thread
    const highlightRect = miniContainer.querySelector(".af-pdf-text-highlight")!;
    assert.ok(highlightRect);
    win.getSelection = () => ({ isCollapsed: false, toString: () => "Bottom" });
    for (const fn of highlightRect.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(selectedIds.length, 0);

    // Clean collapsed click opens thread
    win.getSelection = () => ({ isCollapsed: true, toString: () => "" });
    for (const fn of highlightRect.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.deepEqual(selectedIds, [textThread.item.id]);

    // Exact PDF highlight scrollToThread scrolls to the segment y position (not 0)
    const pdfScroll = miniContainer.querySelector(".af-pdf-scroll")!;
    pdfScroll.scrollTop = 0;
    instance.scrollToThread?.(textThread.item.id);
    assert.ok(pdfScroll.scrollTop > 200);

    // Right-click WITH selected text includes Copy and the three Add Feedback Comment entries
    const page1 = pages[0]!;
    const textLayer1 = page1.querySelector(".af-pdf-text-layer")!;
    const mockRange = {
      commonAncestorContainer: textLayer1,
      getClientRects: () => [
        { left: 40, top: 60, right: 180, bottom: 80, width: 140, height: 20 },
      ],
      getBoundingClientRect: () => ({
        left: 40,
        top: 60,
        right: 180,
        bottom: 80,
        width: 140,
        height: 20,
      }),
    };
    win.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "0.5",
      removeAllRanges: () => {},
      getRangeAt: () => mockRange,
    });

    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0, target: textLayer1, clientX: 180, clientY: 80 });
    }
    assert.equal(drafts.length, 0);

    for (const fn of page1.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 180,
        clientY: 80,
        target: textLayer1,
        preventDefault: () => {},
      });
    }
    const selMenuItems = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      selMenuItems.map((m) => m.textContent),
      ["Copy", "Add Feedback Comment", "Add Feedback Comment on Region...", "Add Feedback Comment on Whole File"]
    );

    // Copy works normally
    for (const fn of selMenuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["0.5"]);

    // Click Comment on Region... even when axis tick text was selected -> arms one-shot crosshair!
    for (const fn of page1.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 180,
        clientY: 80,
        target: textLayer1,
        preventDefault: () => {},
      });
    }
    const regionItem = body
      .querySelectorAll(".af-context-menu-item")
      .find((m) => m.textContent === "Add Feedback Comment on Region...")!;
    for (const fn of regionItem.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    const viewerRoot = miniContainer.querySelector(".af-pdf-viewer")!;
    assert.equal(viewerRoot.classList.contains("af-pdf-box-mode"), true);

    // Drag box -> resets .af-pdf-box-mode immediately and emits spatial_region rect
    for (const fn of page1.listeners.get("mousedown") ?? []) {
      fn({
        button: 0,
        shiftKey: false,
        clientX: 100,
        clientY: 100,
        target: page1,
        preventDefault: () => {},
      });
    }
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0, clientX: 280, clientY: 240 });
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(viewerRoot.classList.contains("af-pdf-box-mode"), false);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.selector.kind, "spatial_region");
    assert.equal((drafts[0]!.selector.geometry as { kind: string }).kind, "rect");

    // Clear selection and verify right-click menu order without text selected
    win.getSelection = () => null;
    for (const fn of page1.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 160,
        clientY: 120,
        target: page1,
        preventDefault: () => {},
      });
    }
    const pointMenuItems = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      pointMenuItems.map((m) => m.textContent),
      ["Add Feedback Comment on Region...", "Add Feedback Comment", "Add Feedback Comment on Whole File"]
    );

    // Arm one-shot via menu and cancel cleanly with Escape
    for (const fn of pointMenuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(viewerRoot.classList.contains("af-pdf-box-mode"), true);
    for (const fn of windowListeners.get("keydown") ?? []) {
      fn({ key: "Escape", preventDefault: () => {}, stopPropagation: () => {} });
    }
    assert.equal(viewerRoot.classList.contains("af-pdf-box-mode"), false);

    instance.destroy();
  } finally {
    restore();
  }
});
