import test from "node:test";
import assert from "node:assert/strict";
import type { HostEvent, SourceHint } from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";
import {
  base64ToBytes,
  bytesToBase64,
  VsCodeWebviewTransport,
  type WebviewDocumentLike,
  type WebviewWindowLike,
} from "./vscode-webview.js";

test("VsCodeWebviewTransport sends webview.ready, maps VS Code CSS variables, correlates RPC & events, and posts source hints", async () => {
  const posted: unknown[] = [];
  const listeners = new Set<(ev: { data: unknown }) => void>();
  const setCssProps = new Map<string, string>();
  const setAttrs = new Map<string, string>();

  const target = {
    kind: "workspace_file" as const,
    path: "paper.pdf",
    media_type: "pdf" as const,
  };

  const windowMock: WebviewWindowLike = {
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
    __AGENT_FEEDBACK_VSCODE_INIT__: {
      target,
      workspaceName: "PaperRepo",
      capabilities: {
        supportsGitDiff: true,
        supportsBlobUpload: true,
        supportsResolve: true,
        supportsRefresh: true,
        isReadOnly: false,
      },
    },
  };

  const docMock: WebviewDocumentLike = {
    documentElement: {
      style: {
        setProperty(name, value) {
          setCssProps.set(name, value);
        },
      },
      setAttribute(name, value) {
        setAttrs.set(name, value);
      },
    },
    body: {
      classList: {
        contains: (cls) => cls === "vscode-dark",
      },
    },
  };

  const dispatchFromHost = (data: unknown) => {
    for (const fn of listeners) {
      fn({ data });
    }
  };

  const transport = new VsCodeWebviewTransport({
    vscodeApi: {
      postMessage(msg) {
        posted.push(msg);
        const rec = msg as Record<string, unknown>;
        if (rec.type === "rpc.request") {
          const id = String(rec.id);
          const method = String(rec.method);
          const params = rec.params as Record<string, unknown>;
          queueMicrotask(() => {
            if (method === "artifact.readBytes") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: {
                  base64: bytesToBase64(new Uint8Array([37, 80, 68, 70])),
                  mime_type: "application/pdf",
                },
              });
            } else if (method === "blobs.upload") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: {
                  blob: {
                    sha256: "a".repeat(64),
                    media_type: "image/png",
                    width: 120,
                    height: 80,
                    byte_size: 42,
                  },
                },
              });
            } else if (method === "blobs.get") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: {
                  base64: bytesToBase64(new Uint8Array([1, 2, 3, 4])),
                  media_type: "image/png",
                },
              });
            } else if (method === "feedback.get" && params.id === "missing") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                error: {
                  code: -32003,
                  message: "Thread not found",
                  data: { code: "not_found" },
                },
              });
            } else if (method === "feedback.resolve") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: {
                  etag: "b".repeat(64),
                  item: {
                    schema_version: 1,
                    id: params.id,
                    status: "resolved",
                    anchor: { target, selector: { kind: "whole_artifact" } },
                    created_at: "2026-11-30T08:00:00Z",
                    updated_at: "2026-11-30T08:01:00Z",
                    comments: [],
                  },
                },
              });
            } else if (method === "feedback.delete") {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: { deleted: true },
              });
            } else {
              dispatchFromHost({
                type: "rpc.response",
                id,
                result: { ok: true },
              });
            }
          });
        }
      },
    },
    windowLike: windowMock,
    documentLike: docMock,
  });

  // 1. Sent webview.ready and mapped VS Code theme CSS variables
  assert.deepEqual(posted[0], { type: "webview.ready" });
  assert.equal(setAttrs.get("data-vscode"), "true");
  assert.equal(setAttrs.get("data-theme"), "dark");
  assert.ok(setCssProps.get("--af-bg")?.includes("--vscode-editor-background"));
  assert.ok(setCssProps.get("--af-text")?.includes("--vscode-editor-foreground"));
  assert.ok(setCssProps.get("--af-border")?.includes("--vscode-panel-border"));
  assert.ok(setCssProps.get("--af-accent")?.includes("--vscode-focusBorder"));

  // 2. Binary & blob RPC calls
  const rawPdf = await transport.readArtifactBytes(target);
  assert.equal(rawPdf.mimeType, "application/pdf");
  assert.deepEqual(Array.from(rawPdf.bytes), [37, 80, 68, 70]);

  const blobRef = await transport.uploadBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(blobRef.sha256, "a".repeat(64));

  const blobBytes = await transport.readBlobBytes("a".repeat(64));
  assert.deepEqual(Array.from(blobBytes), [1, 2, 3, 4]);

  // 3. Feedback RPC methods & error mapping
  const resolved = await transport.resolveFeedback("t-1", {
    author: "user",
    reply: "Done",
  });
  assert.equal(resolved.item.status, "resolved");

  await transport.deleteFeedback("t-1", { expected_etag: "b".repeat(64) });

  await assert.rejects(
    () => transport.getFeedback("missing"),
    (err: unknown) =>
      err instanceof TransportError &&
      err.code === "not_found" &&
      err.message === "Thread not found"
  );

  // Verify exact stdio_rpc.rs method names used
  const rpcMethods = posted
    .filter((m) => (m as Record<string, unknown>).type === "rpc.request")
    .map((m) => (m as Record<string, unknown>).method);
  assert.deepEqual(rpcMethods, [
    "artifact.readBytes",
    "blobs.upload",
    "blobs.get",
    "feedback.resolve",
    "feedback.delete",
    "feedback.get",
  ]);

  // 4. Host event, selectThread & reviewState notifications
  const events: HostEvent[] = [];
  const selectedIds: Array<string | null> = [];
  const reviewStates: Array<{ threadId?: string | null; index: number; total: number }> = [];
  transport.subscribe((ev) => events.push(ev));
  transport.onSelectThreadRequest((tid) => selectedIds.push(tid));
  transport.onReviewState((st) => reviewStates.push(st));

  dispatchFromHost({
    type: "host.event",
    event: { event: "store.updated", thread_id: "t-1", action: "created" },
  });
  dispatchFromHost({
    type: "webview.selectThread",
    threadId: "t-1",
    reviewIndex: 2,
    reviewTotal: 4,
  });
  dispatchFromHost({
    type: "webview.reviewState",
    threadId: "t-1",
    index: 3,
    total: 5,
  });

  assert.equal(events.length, 1);
  assert.deepEqual(selectedIds, ["t-1"]);
  assert.deepEqual(reviewStates, [
    { threadId: "t-1", index: 2, total: 4 },
    { threadId: "t-1", index: 3, total: 5 },
  ]);
  assert.deepEqual(transport.getLatestReviewState(), {
    threadId: "t-1",
    index: 3,
    total: 5,
  });

  // 5. Outgoing bridge messages: openSourceHint, copyThreadPrompt, stepThread
  const hint: SourceHint = {
    path: "sample.tex",
    lines: { start_line: 14, end_line: 14 },
    confidence: "deterministic",
    resolver: "synctex",
  };
  transport.openSourceHint(hint);
  assert.deepEqual(posted[posted.length - 1], {
    type: "editor.openSourceHint",
    hint,
  });

  transport.copyThreadPrompt("t-1");
  assert.deepEqual(posted[posted.length - 1], {
    type: "clipboard.copyThreadPrompt",
    threadId: "t-1",
  });

  transport.stepThread("next", "t-1");
  assert.deepEqual(posted[posted.length - 1], {
    type: "review.stepThread",
    direction: "next",
    currentThreadId: "t-1",
  });

  // Base64 roundtrip on > 16KB buffer (verifies chunked encoding without stack overflow)
  const big = new Uint8Array(24 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  assert.deepEqual(base64ToBytes(bytesToBase64(big)), big);

  transport.dispose();
});
