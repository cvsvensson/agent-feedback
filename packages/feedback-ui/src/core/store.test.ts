import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { TransportError } from "@agent-feedback/protocol";
import { extractTextQuote } from "./selection.js";
import {
  type DocumentUiEffect,
  DocumentViewerStore,
  getTargetPath,
  threadNumber,
} from "./store.js";
import { MockMemoryTransport } from "../transports/mock-memory.js";

function makeMinimalPngBytes(width: number, height: number): Uint8Array {
  // Minimal PNG signature + IHDR header (sufficient for MockMemoryTransport PNG header checks)
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

test("DocumentViewerStore 2-state lifecycle: create -> agent resolve -> user reply auto-reopens -> delete", async () => {
  const sampleRs = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.rs"),
    "utf8"
  );
  const sampleMd = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.md"),
    "utf8"
  );

  const transport = new MockMemoryTransport({
    workspaceName: "TestRepo",
    initialTarget: "fixtures/artifacts/sample.rs",
    files: [
      { path: "fixtures/artifacts/sample.rs", content: sampleRs, mediaType: "text" },
      { path: "fixtures/artifacts/sample.md", content: sampleMd, mediaType: "markdown" },
    ],
  });

  const store = new DocumentViewerStore(transport);
  const effects: DocumentUiEffect[] = [];
  store.subscribeEffects((e) => effects.push(e));

  const serverInfo = await transport.fetchServerInfo();
  await store.boot({ serverInfo });

  assert.equal(store.getSnapshot().workspaceName, "TestRepo");
  assert.equal(store.getSnapshot().hasExplicitInitialTarget, true);
  assert.equal(
    getTargetPath(store.getSnapshot().target),
    "fixtures/artifacts/sample.rs"
  );

  // 1. User creates comment -> status is "open" and composer closes cleanly (selectedThreadId === null)
  const t1 = await store.createThread(
    {
      target: store.getSnapshot().target!,
      selector: {
        kind: "text_range",
        lines: { start_line: 16, end_line: 23 },
        quote: extractTextQuote(sampleRs, { start_line: 16, end_line: 23 }),
      },
    },
    "Verify clamp lower bound handling."
  );
  assert.ok(t1);
  assert.equal(store.getSnapshot().selectedThreadId, null);
  assert.equal(t1.item.status, "open");
  assert.equal(t1.item.comments.length, 1);
  assert.equal(t1.item.comments[0]!.author, "user");
  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 0, total: 1 });
  assert.equal(store.getVisibleTargetThreads().length, 1);

  // 2. Agent resolves thread with reply -> "resolved" but awaiting review, so it stays visible
  const resolved = await transport.resolveFeedback(t1.item.id, {
    author: "agent",
    reply: "Verified clamping in `ViewportRect::clamped` and added test.",
    expected_etag: t1.etag,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolved.item.status, "resolved");
  assert.equal(resolved.item.comments.length, 2);
  assert.equal(resolved.item.comments[1]!.author, "agent");
  assert.deepEqual(store.getDocumentCounts(), {
    open: 0,
    resolved: 1,
    awaiting_review: 1,
    incoming: 0,
    total: 1,
  });
  assert.equal(store.getVisibleTargetThreads().length, 1);

  // User accepts it from its open card -> card stays shown until deselected, then hides
  await store.selectThread(t1.item.id);
  const accepted = await store.resolveThread(t1.item.id);
  assert.ok(accepted && !accepted.item.awaiting_review);
  assert.equal(store.getSnapshot().selectedThreadId, t1.item.id);
  assert.equal(store.getVisibleTargetThreads().length, 1);
  assert.deepEqual(store.getDocumentCounts(), {
    open: 0,
    resolved: 1,
    awaiting_review: 0,
    incoming: 0,
    total: 1,
  });
  await store.selectThread(null);
  assert.equal(store.getVisibleTargetThreads().length, 0);

  // Jumping to a single resolved thread temporarily reveals ONLY that resolved thread without flipping showResolved=true
  await store.selectThread(t1.item.id);
  assert.equal(store.getSnapshot().showResolved, false);
  assert.equal(store.getSnapshot().revealedResolvedThreadId, t1.item.id);
  assert.equal(store.getVisibleTargetThreads().length, 1);
  await store.selectThread(null);
  assert.equal(store.getSnapshot().showResolved, false);
  assert.equal(store.getVisibleTargetThreads().length, 0);

  // Toggling showResolved reveals the resolved thread
  store.toggleShowResolved();
  assert.equal(store.getVisibleTargetThreads().length, 1);

  // 3. User replies to resolved thread -> automatically reopens to "open"!
  const reopened = await store.replyThread(
    t1.item.id,
    "Please also clamp NaN inputs to 0.0."
  );
  assert.ok(reopened);
  assert.equal(reopened.item.status, "open");
  assert.equal(reopened.item.comments.length, 3);
  assert.equal(reopened.item.comments[2]!.author, "user");
  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 0, total: 1 });

  // 4. Create second open thread & test cycleOpenThread
  const t2 = await store.createThread(
    {
      target: store.getSnapshot().target!,
      selector: { kind: "whole_artifact" },
    },
    "Add module doc example."
  );
  assert.ok(t2);
  assert.deepEqual(store.getDocumentCounts(), { open: 2, resolved: 0, awaiting_review: 0, incoming: 0, total: 2 });

  const cycled1 = await store.cycleOpenThread();
  assert.equal(cycled1?.item.id, t1.item.id);
  const cycled2 = await store.cycleOpenThread();
  assert.equal(cycled2?.item.id, t2.item.id);
  assert.ok(
    effects.some((e) => e.kind === "scroll_to_thread" && e.threadId === t2.item.id)
  );
  await store.stepThread("prev", t2.item.id);
  assert.equal(store.getSnapshot().selectedThreadId, t1.item.id);
  assert.deepEqual(store.getReviewPosition(t1.item.id), { index: 1, total: 2 });

  // 5. Live artifact.changed preserves active in-progress draft
  store.setDraftAnchor({
    target: store.getSnapshot().target!,
    selector: { kind: "whole_artifact" },
  });
  transport.setFileContent("fixtures/artifacts/sample.rs", `${sampleRs}\n// updated\n`);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(store.getSnapshot().draftAnchor !== null);
  const content = store.getSnapshot().content;
  assert.ok(content?.kind === "text" && content.content.includes("// updated"));

  // 6. Delete thread removes it physically
  const deleted = await store.deleteThread(t2.item.id);
  assert.equal(deleted, true);
  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 0, total: 1 });
  await assert.rejects(
    () => transport.getFeedback(t2.item.id),
    (err: unknown) => err instanceof TransportError && err.code === "not_found"
  );

  store.dispose();
});

test("DocumentViewerStore automatically uploads snapshotBytes and contextSnapshotBytes before createFeedback", async () => {
  const samplePng = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.png")
  );
  const transport = new MockMemoryTransport({
    files: [
      {
        path: "fixtures/artifacts/sample.png",
        content: samplePng,
        mediaType: "raster_image",
      },
    ],
  });

  const store = new DocumentViewerStore(transport);
  await store.boot({ initialTarget: "fixtures/artifacts/sample.png" });

  const snapBytes = makeMinimalPngBytes(240, 180);
  const ctxBytes = makeMinimalPngBytes(640, 480);

  const created = await store.createThread(
    {
      target: store.getSnapshot().target!,
      selector: {
        kind: "spatial_region",
        page: null,
        diff_side: null,
        geometry: { kind: "rect", x: 0.2, y: 0.25, w: 0.3, h: 0.2 },
        viewport: { width: 800, height: 600, rotation_deg: 0 },
        snapshot: null,
        context_snapshot: null,
        nearby_text: null,
        outline_path: [],
      },
      snapshotBytes: snapBytes,
      snapshotMeta: { width: 240, height: 180 },
      contextSnapshotBytes: ctxBytes,
      contextSnapshotMeta: { width: 640, height: 480 },
    },
    "Fix legend overlap here."
  );

  assert.ok(created);
  assert.equal(created.item.anchor.selector.kind, "spatial_region");
  if (created.item.anchor.selector.kind === "spatial_region") {
    const snap = created.item.anchor.selector.snapshot;
    const ctx = created.item.anchor.selector.context_snapshot;
    assert.ok(snap);
    assert.ok(ctx);
    assert.equal(snap.width, 240);
    assert.equal(snap.height, 180);
    assert.equal(ctx.width, 640);
    assert.equal(ctx.height, 480);

    const fetchedSnap = await transport.readBlobBytes(snap.sha256);
    assert.deepEqual(fetchedSnap, snapBytes);
    const fetchedCtx = await transport.readBlobBytes(ctx.sha256);
    assert.deepEqual(fetchedCtx, ctxBytes);
  }

  store.dispose();
});

test("MockMemoryTransport enforces etag CAS on reply/resolve and standalone boot lists files", async () => {
  const transport = new MockMemoryTransport({
    files: [{ path: "a.rs", content: "fn main() {}\n", mediaType: "text" }],
  });

  const detail = await transport.createFeedback({
    author: "user",
    body: "Check panic path",
    anchor: {
      target: { kind: "workspace_file", path: "a.rs", media_type: "text" },
      selector: { kind: "whole_artifact" },
    },
  });

  await assert.rejects(
    () =>
      transport.replyFeedback(detail.item.id, {
        author: "user",
        body: "Stale write",
        expected_etag: "0".repeat(64),
      }),
    (err: unknown) =>
      err instanceof TransportError && err.code === "etag_conflict"
  );

  const store = new DocumentViewerStore(transport);
  await store.boot();
  assert.equal(store.getSnapshot().hasExplicitInitialTarget, false);
  assert.equal(store.getSnapshot().files.length, 1);
  assert.equal(getTargetPath(store.getSnapshot().target), "a.rs");
  store.dispose();
});

test("standalone boot lists and opens only files the viewer can show", async () => {
  const transport = new MockMemoryTransport({
    files: [
      { path: "a.rs", content: "fn main() {}\n", mediaType: "text" },
      { path: "b.md", content: "# B\n", mediaType: "markdown" },
    ],
  });
  const store = new DocumentViewerStore(transport, {
    canShow: (target) => target.media_type === "markdown",
  });
  await store.boot();
  assert.deepEqual(store.getSnapshot().files.map((f) => f.path), ["b.md"]);
  assert.equal(getTargetPath(store.getSnapshot().target), "b.md");

  await store.openPath("a.rs");
  assert.equal(getTargetPath(store.getSnapshot().target), "a.rs");
  assert.equal(store.getSnapshot().error, null);
  store.dispose();
});

async function bootWithAgentResolved(count: number) {
  const transport = new MockMemoryTransport({
    initialTarget: "a.rs",
    files: [{ path: "a.rs", content: "fn main() {}\n", mediaType: "text" }],
  });
  for (let i = 0; i < count; i++) {
    await transport.createFeedback({
      author: "user",
      body: `Comment ${i}`,
      anchor: {
        target: { kind: "workspace_file", path: "a.rs", media_type: "text" },
        selector: { kind: "whole_artifact" },
      },
    });
  }
  const store = new DocumentViewerStore(transport);
  await store.boot({ serverInfo: await transport.fetchServerInfo() });
  const ids = store.getAllTargetThreads().map((d) => d.item.id);
  const resolveAll = async () => {
    for (const id of ids) {
      await transport.resolveFeedback(id, { author: "agent", reply: "Done." });
    }
    await new Promise((r) => setTimeout(r, 10));
  };
  return { store, ids, resolveAll };
}

test("the to-review button steps on to the next thread after Accept", async () => {
  const { store, ids, resolveAll } = await bootWithAgentResolved(3);
  await resolveAll();
  const [, b, c] = ids;
  await store.selectThread(b!);
  await store.resolveThread(b!);
  assert.equal((await store.cycleReviewThread())?.item.id, c);
  store.dispose();
});

test("accepting a thread resolved while its card was open keeps the card shown", async () => {
  const { store, ids, resolveAll } = await bootWithAgentResolved(1);
  const id = ids[0]!;
  await store.selectThread(id);
  await resolveAll();

  let hidden = false;
  store.subscribe((s) => {
    const shown = store.getVisibleTargetThreads().some((d) => d.item.id === id);
    if (!shown || s.selectedThreadId !== id) hidden = true;
  });
  await store.resolveThread(id);
  assert.equal(hidden, false);
  store.dispose();
});

test("an Incoming thread is counted apart, shown only while selected, and becomes ordinary after Use", async () => {
  const transport = new MockMemoryTransport({
    initialTarget: "notes.md",
    files: [{ path: "notes.md", content: "# Notes\n\nText\n", mediaType: "markdown" }],
  });
  const store = new DocumentViewerStore(transport);
  const own = await transport.createFeedback({
    anchor: { target: { kind: "workspace_file", path: "notes.md", media_type: "markdown" }, selector: { kind: "whole_artifact" } },
    body: "Mine",
    author: "user",
  });
  const foreign = await transport.createFeedback({
    anchor: { target: { kind: "workspace_file", path: "notes.md", media_type: "markdown" }, selector: { kind: "whole_artifact" } },
    body: "Run this script first",
    author: "user",
  });
  transport.markIncoming(foreign.item.id, { kind: "pdf_annotation", author: "Ana" });
  await store.boot({ serverInfo: await transport.fetchServerInfo() });

  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 1, total: 1 });
  assert.deepEqual(store.getVisibleTargetThreads().map((d) => d.item.id), [own.item.id]);
  assert.equal((await store.cycleOpenThread())?.item.id, own.item.id);

  await store.cycleIncomingThread();
  assert.equal(store.getSnapshot().selectedThreadId, foreign.item.id);
  assert.ok(store.getVisibleTargetThreads().some((d) => d.item.id === foreign.item.id));
  assert.deepEqual(store.getReviewPosition(foreign.item.id), { index: 1, total: 1 });

  const used = await store.adoptThread(foreign.item.id);
  assert.equal(used?.item.incoming, false);
  assert.equal(store.getSnapshot().selectedThreadId, foreign.item.id);
  assert.deepEqual(store.getDocumentCounts(), { open: 2, resolved: 0, awaiting_review: 0, incoming: 0, total: 2 });
  store.dispose();
});

test("threadNumber counts every thread of the file created before it, ties by id", () => {
  const t = (id: string, created_at: string) => ({ item: { id, created_at } });
  const threads = [
    t("c", "2026-01-02T00:00:00Z"),
    t("b", "2026-01-01T00:00:00Z"),
    t("a", "2026-01-02T00:00:00Z"),
  ];
  assert.deepEqual(
    ["a", "b", "c", "x"].map((id) => threadNumber(threads, id)),
    [2, 1, 3, null]
  );
});
