import test from "node:test";
import assert from "node:assert/strict";
import type { BlobRef, CreateFeedbackRequest, FeedbackDetail } from "@agent-feedback/protocol";
import {
  type DocumentUiEffect,
  DocumentViewerStore,
  getTargetPath,
  threadNumber,
} from "./store.js";
import { StubTransport, stubThread } from "../transports/stub.js";

test("DocumentViewerStore follows a thread through create, agent resolve, accept and delete", async () => {
  const path = "src/a.rs";
  const stub = new StubTransport({ [path]: "fn a() {}\n" });
  const store = new DocumentViewerStore(stub);
  const effects: DocumentUiEffect[] = [];
  store.subscribeEffects((e) => effects.push(e));

  await store.boot({ serverInfo: { workspace_name: "TestRepo", initial_target: path } });
  assert.equal(store.getSnapshot().workspaceName, "TestRepo");
  assert.equal(store.getSnapshot().hasExplicitInitialTarget, true);
  assert.equal(getTargetPath(store.getSnapshot().target), path);

  // Creating closes the composer and sends the trimmed body as the user's.
  const t1 = stubThread("t1", path, { created_at: "2026-01-01T00:00:01Z" });
  stub.on.createFeedback = async () => {
    stub.threads.set("t1", t1);
    return t1;
  };
  const created = await store.createThread(
    { target: store.getSnapshot().target!, selector: { kind: "whole_artifact" } },
    "  Verify clamp lower bound handling. "
  );
  assert.equal(created, t1);
  const request = stub.calls.find((c) => c.method === "createFeedback")!.args[0] as CreateFeedbackRequest;
  assert.equal(request.body, "Verify clamp lower bound handling.");
  assert.equal(request.author, "user");
  assert.equal(store.getSnapshot().selectedThreadId, null);
  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 0, total: 1 });

  // An agent-resolved thread awaits review and stays visible.
  const awaiting = stubThread("t1", path, { status: "resolved", awaiting_review: true, created_at: t1.item.created_at });
  await stub.update(awaiting);
  assert.deepEqual(store.getDocumentCounts(), { open: 0, resolved: 1, awaiting_review: 1, incoming: 0, total: 1 });
  assert.equal(store.getVisibleTargetThreads().length, 1);

  // Accepting from its open card sends the etag it saw and keeps the card until deselected.
  await store.selectThread("t1");
  stub.threads.set("t1", stubThread("t1", path, { status: "resolved", created_at: t1.item.created_at }));
  const accepted = await store.resolveThread("t1");
  assert.ok(accepted && !accepted.item.awaiting_review);
  assert.equal(stub.calls.find((c) => c.method === "resolveFeedback")!.args[1].expected_etag, awaiting.etag);
  assert.equal(store.getSnapshot().selectedThreadId, "t1");
  assert.equal(store.getVisibleTargetThreads().length, 1);
  assert.deepEqual(store.getDocumentCounts(), { open: 0, resolved: 1, awaiting_review: 0, incoming: 0, total: 1 });
  await store.selectThread(null);
  assert.equal(store.getVisibleTargetThreads().length, 0);

  // Selecting a resolved thread reveals only it, without showing all resolved ones.
  await store.selectThread("t1");
  assert.equal(store.getSnapshot().showResolved, false);
  assert.equal(store.getSnapshot().revealedResolvedThreadId, "t1");
  assert.equal(store.getVisibleTargetThreads().length, 1);
  await store.selectThread(null);
  assert.equal(store.getVisibleTargetThreads().length, 0);
  store.toggleShowResolved();
  assert.equal(store.getVisibleTargetThreads().length, 1);

  // Cycling and stepping go through open threads in creation order.
  await stub.update(stubThread("t1", path, { created_at: t1.item.created_at }));
  await stub.update(stubThread("t2", path, { created_at: "2026-01-01T00:00:02Z" }));
  assert.equal((await store.cycleOpenThread())?.item.id, "t1");
  assert.equal((await store.cycleOpenThread())?.item.id, "t2");
  assert.ok(effects.some((e) => e.kind === "scroll_to_thread" && e.threadId === "t2"));
  await store.stepThread("prev", "t2");
  assert.equal(store.getSnapshot().selectedThreadId, "t1");
  assert.deepEqual(store.getReviewPosition("t1"), { index: 1, total: 2 });

  // A change to the file reloads it and keeps the draft in progress.
  store.setDraftAnchor({ target: store.getSnapshot().target!, selector: { kind: "whole_artifact" } });
  stub.files.set(path, "fn a() {}\n// updated\n");
  await stub.emit({ event: "artifact.changed", paths: [path] });
  assert.ok(store.getSnapshot().draftAnchor !== null);
  const content = store.getSnapshot().content;
  assert.ok(content?.kind === "text" && content.content.includes("// updated"));

  // Deleting forgets the thread.
  stub.threads.delete("t2");
  assert.equal(await store.deleteThread("t2"), true);
  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 0, total: 1 });

  store.dispose();
});

test("DocumentViewerStore uploads snapshotBytes and contextSnapshotBytes and anchors the thread to them", async () => {
  const stub = new StubTransport({ "plot.png": "" });
  const refs: BlobRef[] = [];
  stub.on.uploadBlob = async (_bytes, meta) => {
    const ref = { sha256: String(refs.length).repeat(64), media_type: "image/png", width: meta!.width!, height: meta!.height!, byte_size: 1 };
    refs.push(ref);
    return ref;
  };
  stub.on.createFeedback = async (input) => stubThread("t", "plot.png", { anchor: input.anchor });
  const store = new DocumentViewerStore(stub);
  await store.boot({ initialTarget: "plot.png" });

  const snapBytes = new Uint8Array([1]);
  const ctxBytes = new Uint8Array([2]);
  const created = await store.createThread(
    {
      target: store.getSnapshot().target!,
      selector: {
        kind: "spatial_region",
        geometry: { kind: "rect", x: 0.2, y: 0.25, w: 0.3, h: 0.2 },
        viewport: { width: 800, height: 600, rotation_deg: 0 },
      },
      snapshotBytes: snapBytes,
      snapshotMeta: { width: 240, height: 180 },
      contextSnapshotBytes: ctxBytes,
      contextSnapshotMeta: { width: 640, height: 480 },
    },
    "Fix legend overlap here."
  );

  assert.ok(created);
  assert.deepEqual(
    stub.calls.filter((c) => c.method === "uploadBlob").map((c) => c.args[0]),
    [snapBytes, ctxBytes]
  );
  const selector = created.item.anchor.selector;
  assert.ok(selector.kind === "spatial_region");
  assert.deepEqual(selector.snapshot, refs[0]);
  assert.equal(selector.snapshot?.width, 240);
  assert.deepEqual(selector.context_snapshot, refs[1]);
  assert.equal(selector.context_snapshot?.width, 640);
  store.dispose();
});

test("standalone boot lists and opens only files the viewer can show", async () => {
  const stub = new StubTransport({ "a.rs": "fn main() {}\n", "b.md": "# B\n" });
  const store = new DocumentViewerStore(stub, {
    canShow: (target) => target.media_type === "markdown",
  });
  await store.boot();
  assert.equal(store.getSnapshot().hasExplicitInitialTarget, false);
  assert.deepEqual(store.getSnapshot().files.map((f) => f.path), ["b.md"]);
  assert.equal(getTargetPath(store.getSnapshot().target), "b.md");

  await store.openPath("a.rs");
  assert.equal(getTargetPath(store.getSnapshot().target), "a.rs");
  assert.equal(store.getSnapshot().error, null);
  store.dispose();
});

async function bootWithAgentResolved(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `t${i}`);
  const stub = new StubTransport({ "a.rs": "fn main() {}\n" }, ids.map((id) => stubThread(id, "a.rs")));
  const store = new DocumentViewerStore(stub);
  await store.boot({ initialTarget: "a.rs" });
  const accepted = (id: string) => stubThread(id, "a.rs", { status: "resolved" });
  const resolveAll = async () => {
    for (const id of ids) {
      await stub.update(stubThread(id, "a.rs", { status: "resolved", awaiting_review: true }));
    }
  };
  return { stub, store, ids, accepted, resolveAll };
}

test("the to-review button steps on to the next thread after Accept", async () => {
  const { stub, store, ids, accepted, resolveAll } = await bootWithAgentResolved(3);
  await resolveAll();
  const [, b, c] = ids;
  await store.selectThread(b!);
  stub.threads.set(b!, accepted(b!));
  await store.resolveThread(b!);
  assert.equal((await store.cycleReviewThread())?.item.id, c);
  store.dispose();
});

test("accepting a thread resolved while its card was open keeps the card shown", async () => {
  const { stub, store, ids, accepted, resolveAll } = await bootWithAgentResolved(1);
  const id = ids[0]!;
  await store.selectThread(id);
  await resolveAll();

  // The store event for the accept arrives before the reply.
  stub.on.resolveFeedback = async () => {
    await stub.update(accepted(id));
    return stub.threads.get(id)!;
  };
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
  const own = stubThread("a", "notes.md");
  const foreign = stubThread("b", "notes.md", {
    incoming: true,
    origin: { kind: "pdf_annotation", author: "Ana" },
  });
  const stub = new StubTransport({ "notes.md": "# Notes\n\nText\n" }, [own, foreign]);
  const store = new DocumentViewerStore(stub);
  await store.boot({ initialTarget: "notes.md" });

  assert.deepEqual(store.getDocumentCounts(), { open: 1, resolved: 0, awaiting_review: 0, incoming: 1, total: 1 });
  assert.deepEqual(store.getVisibleTargetThreads().map((d) => d.item.id), ["a"]);
  assert.equal((await store.cycleOpenThread())?.item.id, "a");

  await store.cycleIncomingThread();
  assert.equal(store.getSnapshot().selectedThreadId, "b");
  assert.ok(store.getVisibleTargetThreads().some((d) => d.item.id === "b"));
  assert.deepEqual(store.getReviewPosition("b"), { index: 1, total: 1 });

  stub.threads.set("b", stubThread("b", "notes.md", { incoming: false, origin: foreign.item.origin }));
  const used = await store.adoptThread("b");
  assert.equal(used?.item.incoming, false);
  assert.equal(store.getSnapshot().selectedThreadId, "b");
  assert.deepEqual(store.getDocumentCounts(), { open: 2, resolved: 0, awaiting_review: 0, incoming: 0, total: 2 });
  store.dispose();
});

test("a store update keeps unchanged threads, an artifact change reloads their live resolution", async () => {
  const a = stubThread("a", "notes.md");
  const stub = new StubTransport({ "notes.md": "# Notes\n" }, [a, stubThread("b", "notes.md")]);
  const store = new DocumentViewerStore(stub);
  await store.boot({ initialTarget: "notes.md" });
  const fetchesOfA = () => stub.calls.filter((c) => c.method === "getFeedback" && c.args[0] === "a").length;

  const before = fetchesOfA();
  await stub.update(stubThread("b", "notes.md", { status: "resolved" }));
  assert.equal(store.getSnapshot().threadsById.get("b")?.item.status, "resolved");
  assert.equal(fetchesOfA(), before);

  const resolution: FeedbackDetail["resolution"] = { status: { kind: "shifted" }, confidence: "high" };
  stub.threads.set("a", { ...a, resolution });
  await stub.emit({ event: "artifact.changed", paths: ["notes.md"] });
  assert.deepEqual(store.getSnapshot().threadsById.get("a")?.resolution, resolution);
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
