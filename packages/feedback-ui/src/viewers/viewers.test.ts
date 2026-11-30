import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { FeedbackDetail } from "@agent-feedback/protocol";
import { extractTextQuote } from "../core/selection.js";
import { codeViewerFactory } from "./code/index.js";
import { markdownViewerFactory } from "./markdown/index.js";

/** Minimal in-memory DOM implementation for testing viewer mounting in `node:test` with zero external deps. */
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
  style: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  scrollTop = 0;
  scrollLeft = 0;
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
  focus(): void {}
  scrollIntoView(): void {}
}

function matchesSelector(el: MiniElement, selector: string): boolean {
  if (selector.startsWith(".")) {
    return el.classList.contains(selector.slice(1));
  }
  const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attrMatch) {
    const val = el.getAttribute(attrMatch[1]!);
    if (attrMatch[2] === undefined) return val !== null;
    return val === attrMatch[2];
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

function installMiniDom(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g["document"];
  const prevCustomEvent = g["CustomEvent"];
  const prevHtmlEl = g["HTMLElement"];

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
  g["document"] = {
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniText(t),
    createDocumentFragment: () => new MiniNode(11),
  };

  return () => {
    g["document"] = prevDoc;
    g["CustomEvent"] = prevCustomEvent;
    g["HTMLElement"] = prevHtmlEl;
  };
}

test("CodeViewer mounts sample.rs, preserves scroll on update, and opens inline draft on line + click", () => {
  const restore = installMiniDom();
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
    const rows = miniContainer.querySelectorAll(".af-code-row");
    assert.equal(rows.length, 52);

    const scrollHost = miniContainer.querySelector(".af-code-scroll")!;
    scrollHost.scrollTop = 240;

    // Click `+` on line 16 -> opens inline draft composer & emits DraftAnchorInput
    const line16Row = miniContainer.querySelector('[data-line="16"]')!;
    const plusBtn = line16Row.querySelector(".af-gutter-plus")!;
    for (const fn of plusBtn.listeners.get("click") ?? []) {
      fn({ shiftKey: false, stopPropagation: () => {} });
    }
    assert.equal(drafts.length, 1);
    assert.ok(miniContainer.querySelector(".af-inline-composer"));

    // Update props (simulating store.updated) -> scrollTop is preserved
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

test("MarkdownViewer renders data-source-line attributes, prevents XSS, and toggles to Raw Source", () => {
  const restore = installMiniDom();
  try {
    const sampleMd = fs.readFileSync(
      path.resolve("../../fixtures/artifacts/sample.md"),
      "utf8"
    );
    const maliciousMd = `${sampleMd}\n\n<script>alert(1)</script> [xss](javascript:alert(1))\n`;
    const container = new MiniElement("div") as unknown as HTMLElement;

    const target = {
      kind: "workspace_file" as const,
      path: "fixtures/artifacts/sample.md",
      media_type: "markdown" as const,
    };

    const thread: FeedbackDetail = {
      etag: "b".repeat(64),
      item: {
        schema_version: 1,
        id: "11111111-4000-8000-8000-000000000001",
        status: "addressed",
        severity: "minor",
        tags: [],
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
        created_by: { kind: "human", name: "Reviewer" },
        created_at: "2026-11-30T08:00:00.000Z",
        updated_at: "2026-11-30T08:01:00.000Z",
        addressed: {
          summary: "Table aligned.",
          files_touched: ["fixtures/artifacts/sample.md"],
          addressed_by: { kind: "agent", name: "Codex" },
          addressed_at: "2026-11-30T08:01:00.000Z",
        },
        messages: [
          {
            id: "22222222-4000-8000-8000-000000000001",
            author: { kind: "human", name: "Reviewer" },
            created_at: "2026-11-30T08:00:00.000Z",
            kind: { kind: "comment", body: "Check table alignment." },
          },
        ],
      },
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
      threads: [thread],
      selectedThreadId: thread.item.id,
      callbacks: {
        onSelectThread: () => {},
        onStartDraftAnchor: () => {},
        resolveBlobUrl: (s) => `/api/blobs/${s}`,
      },
    });

    const miniContainer = container as unknown as MiniElement;
    // Block 4 (table) carries data-source-line="9" & data-source-end-line="13" and mounts inline thread card
    const tableBlock = miniContainer.querySelector('[data-block-ordinal="4"]')!;
    assert.ok(tableBlock);
    assert.equal(tableBlock.getAttribute("data-source-line"), "9");
    assert.equal(tableBlock.getAttribute("data-source-end-line"), "13");
    assert.ok(tableBlock.querySelector(".af-inline-thread-card"));
    assert.ok(tableBlock.querySelector(".af-addressed-box"));

    // No <script> element created and no javascript: href in DOM
    assert.equal(miniContainer.querySelectorAll("script").length, 0);
    for (const a of miniContainer.querySelectorAll("a")) {
      const href = a.getAttribute("href") ?? "";
      assert.equal(href.startsWith("javascript:"), false);
    }

    // Switch to Raw Source mode via update(viewMode: "raw") -> mounts CodeViewer rows!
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
      threads: [thread],
      selectedThreadId: thread.item.id,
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
