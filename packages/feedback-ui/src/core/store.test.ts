import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Author } from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";
import { extractTextQuote } from "./selection.js";
import {
  getTargetPath,
  StudioStore,
  type StorageAdapter,
  type StudioUiEffect,
} from "./store.js";
import { MockMemoryTransport } from "../transports/mock-memory.js";

function createMemoryStorage(): StorageAdapter {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

test("StudioStore + MockMemoryTransport full triage workflow: clarify -> reply reopen -> address -> j/k/a -> bulkResolve", async () => {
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

  const storage = createMemoryStorage();
  const store = new StudioStore(transport, {
    storage,
    initialAuthorName: "Sven",
  });

  const effects: StudioUiEffect[] = [];
  store.subscribeEffects((e) => effects.push(e));

  const serverInfo = await transport.fetchServerInfo();
  await store.boot({ serverInfo });

  assert.equal(store.getSnapshot().workspaceName, "TestRepo");
  assert.equal(store.getSnapshot().files.length, 2);
  assert.equal(
    getTargetPath(store.getSnapshot().selectedTarget),
    "fixtures/artifacts/sample.rs"
  );

  // 1. Human creates comment on sample.rs
  const t1 = await store.createThread(
    {
      target: store.getSnapshot().selectedTarget!,
      selector: {
        kind: "text_range",
        lines: { start_line: 16, end_line: 23 },
        quote: extractTextQuote(sampleRs, { start_line: 16, end_line: 23 }),
      },
    },
    "Verify clamp lower bound handling.",
    "major"
  );
  assert.ok(t1);
  assert.equal(t1.item.status, "open");
  assert.equal(store.getSnapshot().counts.open, 1);

  // 2. Agent requests clarification -> transitions to needs_clarification & updates store live
  const agent: Author = { kind: "agent", name: "Codex", model: "gpt-5" };
  const clarified = await transport.replyFeedback(t1.item.id, {
    author: agent,
    body: "Should negative inputs return Err instead of clamping?",
    needs_clarification: true,
    expected_etag: t1.etag,
  });
  // Allow async HostEvent handler to complete
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clarified.item.status, "needs_clarification");
  assert.equal(store.getSnapshot().counts.needs_clarification, 1);
  assert.equal(
    store.getSnapshot().detailsById.get(t1.item.id)?.item.status,
    "needs_clarification"
  );

  // 3. Human replies -> automatically reopens to Open!
  const reopened = await store.replyThread(
    t1.item.id,
    "Clamping to 0.0 is intended; just add a doc note."
  );
  assert.ok(reopened);
  assert.equal(reopened.item.status, "open");
  assert.equal(store.getSnapshot().counts.open, 1);
  assert.equal(store.getSnapshot().counts.needs_clarification, 0);

  // 4. Create two more threads (one on sample.md, one on sample.rs) and have Agent address all 3
  const t2 = await store.createThread(
    {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
      },
      selector: {
        kind: "markdown_block",
        heading_path: ["Architecture", "Overview"],
        block_kind: "paragraph",
        block_ordinal: 3,
        source_lines: { start_line: 7, end_line: 7 },
        quote: extractTextQuote(sampleMd, { start_line: 7, end_line: 7 }),
      },
    },
    "Mention .gitattributes LF normalization here.",
    "minor"
  );
  assert.ok(t2);

  const t3 = await store.createThread(
    {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.rs",
        media_type: "text",
      },
      selector: {
        kind: "whole_artifact",
      },
    },
    "Add module-level example.",
    "nit"
  );
  assert.ok(t3);

  await transport.addressFeedback(reopened.item.id, {
    author: agent,
    summary: "Documented clamping semantics",
    files_touched: ["fixtures/artifacts/sample.rs"],
    commit_oid: "abc1234",
  });
  await transport.addressFeedback(t2.item.id, {
    author: agent,
    summary: "Added .gitattributes detail",
    files_touched: ["fixtures/artifacts/sample.md"],
  });
  await transport.addressFeedback(t3.item.id, {
    author: agent,
    summary: "Added doc example",
    files_touched: ["fixtures/artifacts/sample.rs"],
  });

  await store.setStatusFilter("addressed");
  assert.equal(store.getSnapshot().counts.addressed, 3);
  assert.equal(store.getSnapshot().summaries.length, 3);

  // 5. Keyboard navigation `j` / `k` + `r` + editable guard + `Escape`
  // Clear selection first, then press `j` to select t1 (sample.rs)
  await store.selectThread(null);
  const j1 = store.handleKeyShortcut("j", {}, false);
  assert.equal(j1.handled, true);
  await j1.promise;
  assert.equal(store.getSnapshot().selectedThreadId, t1.item.id);
  assert.equal(
    getTargetPath(store.getSnapshot().selectedTarget),
    "fixtures/artifacts/sample.rs"
  );
  assert.ok(
    effects.some(
      (e) => e.kind === "scroll_to_thread" && e.threadId === t1.item.id
    )
  );

  // Press `j` again -> selects t2 and automatically switches active file to sample.md!
  const j2 = store.handleKeyShortcut("j", {}, false);
  await j2.promise;
  assert.equal(store.getSnapshot().selectedThreadId, t2.item.id);
  assert.equal(
    getTargetPath(store.getSnapshot().selectedTarget),
    "fixtures/artifacts/sample.md"
  );

  // Press `k` -> goes back to t1 (sample.rs)
  const k1 = store.handleKeyShortcut("k", {}, false);
  await k1.promise;
  assert.equal(store.getSnapshot().selectedThreadId, t1.item.id);

  // Press `r` -> emits focus_reply
  const r1 = store.handleKeyShortcut("r", {}, false);
  assert.equal(r1.handled, true);
  assert.equal(r1.action, "focus_reply");
  assert.ok(
    effects.some((e) => e.kind === "focus_reply" && e.threadId === t1.item.id)
  );

  // Editable target ignores `j`, `k`, `a`, `r`
  assert.equal(store.handleKeyShortcut("j", {}, true).handled, false);
  assert.equal(store.handleKeyShortcut("a", {}, true).handled, false);
  assert.equal(store.handleKeyShortcut("r", {}, true).handled, false);

  // Escape closes active draft EVEN inside editable target
  store.setDraftAnchor({
    target: store.getSnapshot().selectedTarget!,
    selector: { kind: "whole_artifact" },
  });
  store.setDraftBody("Unsaved draft text");
  assert.ok(store.getSnapshot().draftAnchor !== null);
  const esc = store.handleKeyShortcut("Escape", {}, true);
  assert.equal(esc.handled, true);
  assert.equal(esc.action, "close_draft");
  assert.equal(store.getSnapshot().draftAnchor, null);

  // 6. Keyboard `a` approves t1 (fixed) and advances automatically to t2 (addressed)!
  const a1 = store.handleKeyShortcut("a", {}, false);
  assert.equal(a1.handled, true);
  assert.equal(a1.action, "approve_and_advance");
  await a1.promise;

  assert.equal(store.getSnapshot().counts.addressed, 2);
  assert.equal(store.getSnapshot().counts.resolved, 1);
  assert.equal(store.getSnapshot().selectedThreadId, t2.item.id);
  assert.equal(
    getTargetPath(store.getSnapshot().selectedTarget),
    "fixtures/artifacts/sample.md"
  );

  // 7. Bulk resolve remaining 2 addressed threads
  const bulk = await store.bulkResolveAddressed("fixed");
  assert.ok(bulk);
  assert.equal(bulk.resolved_count, 2);
  assert.equal(store.getSnapshot().counts.addressed, 0);
  assert.equal(store.getSnapshot().counts.resolved, 3);

  // 8. Live artifact.changed reloads content while preserving active draft text
  store.setDraftAnchor({
    target: {
      kind: "workspace_file",
      path: "fixtures/artifacts/sample.md",
      media_type: "markdown",
    },
    selector: { kind: "whole_artifact" },
  });
  store.setDraftBody("Do not lose this draft!");
  transport.setFileContent(
    "fixtures/artifacts/sample.md",
    `${sampleMd}\n- Extra bullet.`
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getSnapshot().draftBody, "Do not lose this draft!");
  const activeContent = store.getSnapshot().activeContent;
  assert.ok(
    activeContent?.kind === "text" &&
      activeContent.content.includes("Extra bullet.")
  );

  // 9. Preferences persistence & viewer mode tracking
  store.setAuthorName("Alice");
  store.setTheme("dark");
  store.setViewerMode("fixtures/artifacts/sample.md", "raw");
  assert.equal(storage.getItem("agent-feedback.authorName"), "Alice");
  assert.equal(storage.getItem("agent-feedback.theme"), "dark");
  assert.equal(store.getViewerMode("fixtures/artifacts/sample.md"), "raw");

  store.dispose();
});

test("MockMemoryTransport rejects agent resolve and enforces etag CAS", async () => {
  const transport = new MockMemoryTransport({
    files: [
      { path: "a.rs", content: "fn main() {}\n", mediaType: "text" },
    ],
  });

  const detail = await transport.createFeedback({
    author: { kind: "human", name: "Dev" },
    body: "Check panic path",
    anchor: {
      target: { kind: "workspace_file", path: "a.rs", media_type: "text" },
      selector: { kind: "whole_artifact" },
    },
  });

  await assert.rejects(
    () =>
      transport.resolveFeedback(detail.item.id, {
        author: { kind: "agent", name: "Bot" },
        disposition: "fixed",
      }),
    (err: unknown) =>
      err instanceof TransportError && err.code === "unauthorized_actor"
  );

  await assert.rejects(
    () =>
      transport.replyFeedback(detail.item.id, {
        author: { kind: "human", name: "Dev" },
        body: "Stale write",
        needs_clarification: false,
        expected_etag: "0".repeat(64),
      }),
    (err: unknown) =>
      err instanceof TransportError && err.code === "etag_conflict"
  );
});
