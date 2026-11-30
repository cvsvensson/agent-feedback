import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { FeedbackDetail, SourceHint } from "@agent-feedback/protocol";
import { extractTextQuote } from "../core/selection.js";
import { codeViewerFactory } from "./code/index.js";
import { diffViewerFactory } from "./diff/index.js";
import { imageViewerFactory } from "./image/index.js";
import { markdownViewerFactory } from "./markdown/index.js";
import { pdfViewerFactory } from "./pdf/index.js";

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
  clientWidth = 800;
  clientHeight = 600;
  offsetWidth = 300;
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
      const attrMatch = /^([a-z]*)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(part);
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

test("CodeViewer mounts sample.rs, preserves scroll, opens clean v3 composer on gutter + or right-click Add Feedback Comment", async () => {
  const { body, win, copiedTexts, restore } = installMiniDom();
  try {
    const sampleRs = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.rs"),
      "utf8"
    );
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: unknown[] = [];

    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.rs",
      media_type: "text" as const,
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
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: (d) => drafts.push(d),
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });

    const miniContainer = container as unknown as MiniElement;
    assert.equal(miniContainer.querySelectorAll(".af-code-row").length, 52);

    const scrollHost = miniContainer.querySelector(".af-code-scroll")!;
    scrollHost.scrollTop = 240;

    // Click `+` on line 16 -> opens clean composer with ZERO severity/tag/author dropdowns
    const line16Row = miniContainer.querySelector('[data-line="16"]')!;
    const plusBtn = line16Row.querySelector(".af-gutter-plus")!;
    for (const fn of plusBtn.listeners.get("click") ?? []) {
      fn({ shiftKey: false, stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);
    const composer = miniContainer.querySelector(".af-inline-composer")!;
    assert.ok(composer);
    assert.equal(composer.querySelectorAll("select").length, 0);
    await new Promise((r) => setTimeout(r, 5));
    const ta = composer.querySelector(".af-inline-textarea")!;
    assert.deepEqual(ta.focusCalls[0], { preventScroll: true });

    // Right-click on line 20 without text selection opens context menu with "Add Feedback Comment Here"
    const line20Row = miniContainer.querySelector('[data-line="20"]')!;
    for (const fn of line20Row.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 50, clientY: 60, preventDefault: () => {} });
    }
    const menuItems = body.querySelectorAll(".af-context-menu-item");
    assert.equal(menuItems.length, 1);
    assert.equal(menuItems[0]!.textContent, "Add Feedback Comment Here");
    for (const fn of menuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 2);

    // Right-click with selected text opens "Add Feedback Comment" + "Copy"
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
      ["Add Feedback Comment", "Copy"]
    );
    for (const fn of selMenuItems[1]!.listeners.get("click") ?? []) {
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

test("MarkdownViewer renders data-source-line, prevents XSS, syncs text_range & markdown_block, uses right-click menu, and toggles Raw", async () => {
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

    // Raw text_range thread (e.g. added via VS Code CommentController on raw .md) on line 7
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
    const deletedIds: string[] = [];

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
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: (d) => drafts.push(d),
        onReplyThread: async () => {},
        onResolveThread: async (id) => {
          resolvedIds.push(id);
        },
        onReopenThread: async () => {},
        onDeleteThread: async (id) => {
          deletedIds.push(id);
        },
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });

    const miniContainer = container as unknown as MiniElement;
    const tableBlock = miniContainer.querySelector('[data-block-ordinal="4"]')!;
    assert.ok(tableBlock);
    assert.equal(tableBlock.getAttribute("data-source-line"), "9");
    assert.equal(tableBlock.getAttribute("data-source-end-line"), "13");
    assert.ok(tableBlock.querySelector(".af-inline-thread-card"));
    assert.ok(tableBlock.textContent.includes("You"));
    assert.ok(tableBlock.textContent.includes("Agent"));
    assert.ok(tableBlock.textContent.includes("Resolve"));

    const resolveBtn = tableBlock
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("Resolve"))!;
    for (const fn of resolveBtn.listeners.get("click") ?? []) {
      fn({});
    }
    const delBtn = tableBlock.querySelector(".af-delete-icon-btn")!;
    for (const fn of delBtn.listeners.get("click") ?? []) {
      fn({});
    }
    assert.deepEqual(resolvedIds, [mdThread.item.id]);
    assert.deepEqual(deletedIds, [mdThread.item.id]);

    // Raw text_range on line 7 ALSO synced onto block 3!
    const paraBlock = miniContainer.querySelector('[data-block-ordinal="3"]')!;
    assert.ok(paraBlock.querySelector(".af-inline-thread-card"));

    assert.equal(miniContainer.querySelectorAll("script").length, 0);
    for (const a of miniContainer.querySelectorAll("a")) {
      const href = a.getAttribute("href") ?? "";
      assert.equal(href.startsWith("javascript:"), false);
    }

    // Right-click on block without text selection shows "Add Feedback Comment Here"
    for (const fn of paraBlock.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 40, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} });
    }
    const blockMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      blockMenu.map((m) => m.textContent),
      ["Add Feedback Comment Here"]
    );
    for (const fn of blockMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);

    // Re-query paraBlock after re-render and right-click WITH text selection -> "Add Feedback Comment" + "Copy"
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
      ["Add Feedback Comment", "Copy"]
    );
    for (const fn of selMenu[1]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["overview quote"]);
    win.getSelection = () => null;

    // Switch to Raw mode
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
    instance.destroy();
  } finally {
    restore();
  }
});

test("DiffViewer renders unified & split diff hunks, uses right-click menu, and emits valid DiffRange drafts", async () => {
  const { body, win, copiedTexts, restore } = installMiniDom();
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
    const rows = miniContainer.querySelectorAll(".af-diff-row");
    assert.equal(rows.length, 3);

    // Click + on added row (index 2) -> creates DiffRange { side: "new", new_lines: {11..11} }
    const addedRow = rows[2]!;
    const plusBtn = addedRow.querySelector(".af-gutter-plus")!;
    for (const fn of plusBtn.listeners.get("click") ?? []) {
      fn({ shiftKey: false, stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.selector.kind, "diff_range");
    assert.equal(drafts[0]!.selector.side, "new");
    assert.deepEqual(drafts[0]!.selector.new_lines, { start_line: 11, end_line: 11 });

    // Right-click row without selection -> "Add Feedback Comment Here"
    for (const fn of addedRow.listeners.get("contextmenu") ?? []) {
      fn({ clientX: 60, clientY: 80, preventDefault: () => {} });
    }
    const diffMenu = body.querySelectorAll(".af-context-menu-item");
    assert.deepEqual(
      diffMenu.map((m) => m.textContent),
      ["Add Feedback Comment Here"]
    );
    for (const fn of diffMenu[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 2);

    // Right-click row WITH selection -> "Add Feedback Comment" + "Copy"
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
      ["Add Feedback Comment", "Copy"]
    );
    for (const fn of diffSelMenu[1]!.listeners.get("click") ?? []) {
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

test("ImageSvgViewer renders XSS-safe <img>, normalized SVG overlays, right-click menu pin, Draw Box, and fixed popover", async () => {
  const { body, windowListeners, restore } = installMiniDom();
  try {
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: Array<{ selector: Record<string, unknown> }> = [];
    const navigatedHints: SourceHint[] = [];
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

    const thread: FeedbackDetail = {
      etag: "e".repeat(64),
      item: {
        schema_version: 1,
        id: "33333333-4000-8000-8000-000000000001",
        status: "open",
        anchor: {
          target,
          selector: {
            kind: "spatial_region",
            geometry: { kind: "point", x: 0.4, y: 0.5 },
            viewport: { width: 360, height: 200, rotation_deg: 0 },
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
      threads: [thread],
      selectedThreadId: thread.item.id,
      callbacks: {
        onSelectThread: () => {},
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

    // SVG is rendered strictly inside <img>, never raw SVG DOM injection
    assert.ok(miniContainer.querySelector(".af-image-el"));
    assert.equal(miniContainer.querySelectorAll("script").length, 0);

    // Popover host sits on viewer root (not inside stage), fixed & zIndex 1000
    const stage = miniContainer.querySelector(".af-image-stage")!;
    assert.equal(stage.querySelector(".af-popover-host"), null);
    const popoverCard = miniContainer.querySelector(".af-popover-card")!;
    assert.ok(popoverCard);
    assert.equal(popoverCard.style.position, "fixed");
    assert.equal(popoverCard.style.zIndex, "1000");

    // Popover shows clickable source_hint chip -> triggers onNavigateSourceHint
    const hintChip = miniContainer.querySelector(".af-source-hint-chip")!;
    assert.ok(hintChip);
    assert.ok(hintChip.textContent.includes("diagram.d2:8"));
    for (const fn of hintChip.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(navigatedHints.length, 1);
    assert.equal(navigatedHints[0]!.path, "diagram.d2");

    // Plain left drag without Draw Box or Shift pans instead of drawing a box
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
      fn({ button: 0, clientX: 250, clientY: 220 });
    }
    assert.equal(drafts.length, 0);

    // Shift + drag draws rectangle & opens spatial rect draft
    for (const fn of frame.listeners.get("mousedown") ?? []) {
      fn({
        button: 0,
        shiftKey: true,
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
    assert.equal(drafts.length, 1);
    assert.equal((drafts[0]!.selector.geometry as { kind: string }).kind, "rect");

    // Right-click on stage opens context menu with "Add Feedback Comment Here"
    for (const fn of stage.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 200,
        clientY: 100,
        target: miniContainer.querySelector(".af-image-el"),
        preventDefault: () => {},
      });
    }
    const ctxItem = body.querySelector(".af-context-menu-item")!;
    assert.ok(ctxItem);
    assert.equal(ctxItem.textContent, "Add Feedback Comment Here");
    for (const fn of ctxItem.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(drafts.length, 2);
    assert.equal((drafts[1]!.selector.geometry as { kind: string }).kind, "point");

    instance.destroy();
  } finally {
    restore();
  }
});

test("PdfViewer does not auto-open composer on plain selection mouseup, uses right-click menu + Draw Box, and positions fixed popover", async () => {
  const { body, win, copiedTexts, windowListeners, restore } = installMiniDom();
  try {
    const pdfBytes = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.pdf")
    );
    const container = new MiniElement("div") as unknown as HTMLElement;
    const drafts: Array<{ selector: Record<string, unknown> }> = [];
    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.pdf",
      media_type: "pdf" as const,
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
      threads: [],
      selectedThreadId: null,
      callbacks: {
        onSelectThread: () => {},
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

    // Popover host must NOT be inside .af-pdf-scroll below PDF pages
    const pdfScroll = miniContainer.querySelector(".af-pdf-scroll")!;
    assert.equal(pdfScroll.querySelector(".af-popover-host"), null);
    assert.ok(miniContainer.querySelector(".af-popover-host"));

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
      toString: () => "Sample PDF Heading",
      getRangeAt: () => mockRange,
    });

    // Bug A check: Plain mouseup with selected text MUST NOT open comment composer!
    for (const fn of windowListeners.get("mouseup") ?? []) {
      fn({ button: 0, target: textLayer1, clientX: 180, clientY: 80 });
    }
    assert.equal(drafts.length, 0);
    assert.equal(miniContainer.querySelector(".af-popover-card"), null);

    // Right-click WITH selected text shows "Add Feedback Comment" and "Copy"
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
      ["Add Feedback Comment", "Copy"]
    );

    // Clicking "Copy" copies selected text without opening draft
    for (const fn of selMenuItems[1]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(copiedTexts, ["Sample PDF Heading"]);
    assert.equal(drafts.length, 0);

    // Re-open right-click menu and click "Add Feedback Comment" -> creates pdf_text draft & fixed popover
    for (const fn of page1.listeners.get("contextmenu") ?? []) {
      fn({
        clientX: 1200,
        clientY: 750,
        target: textLayer1,
        preventDefault: () => {},
      });
    }
    const addTextItem = body.querySelectorAll(".af-context-menu-item")[0]!;
    for (const fn of addTextItem.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.selector.kind, "pdf_text");

    const popoverCard = miniContainer.querySelector(".af-popover-card")!;
    assert.ok(popoverCard);
    assert.equal(popoverCard.style.position, "fixed");
    assert.equal(popoverCard.style.zIndex, "1000");
    // Clamped inside 1280x800 viewport with 12px padding even near bottom-right corner
    const pLeft = Number.parseInt(String(popoverCard.style.left), 10);
    const pTop = Number.parseInt(String(popoverCard.style.top), 10);
    assert.ok(pLeft >= 12 && pLeft <= 1280 - 300 - 12);
    assert.ok(pTop >= 12 && pTop <= 800 - 160 - 12);

    // Check textarea.focus({ preventScroll: true }) was called!
    await new Promise((r) => setTimeout(r, 5));
    const ta = popoverCard.querySelector(".af-inline-textarea")!;
    assert.deepEqual(ta.focusCalls[0], { preventScroll: true });

    // Clear selection and right-click on page 1 -> shows "Add Feedback Comment Here" -> SpatialRegion point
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
      ["Add Feedback Comment Here"]
    );
    for (const fn of pointMenuItems[0]!.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(drafts.length, 2);
    assert.equal(drafts[1]!.selector.kind, "spatial_region");
    assert.equal(drafts[1]!.selector.page, 1);
    assert.equal(
      (drafts[1]!.selector.geometry as { kind: string }).kind,
      "point"
    );

    // Explicit "Draw Box" mode drag opens spatial_region rect draft
    const drawBoxBtn = miniContainer
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("Draw Box"))!;
    assert.ok(drawBoxBtn);
    for (const fn of drawBoxBtn.listeners.get("click") ?? []) {
      fn({});
    }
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
    assert.equal(drafts.length, 3);
    assert.equal(
      (drafts[2]!.selector.geometry as { kind: string }).kind,
      "rect"
    );

    instance.destroy();
  } finally {
    restore();
  }
});
