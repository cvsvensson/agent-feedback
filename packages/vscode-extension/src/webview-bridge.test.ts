import test from "node:test";
import assert from "node:assert/strict";
import type { FeedbackDetail } from "@agent-feedback/protocol";
import {
  buildReviewStateMessage,
  buildSelectThreadMessage,
  handleWebviewBridgeMessage,
} from "./webview-bridge";

const SAMPLE_DETAIL: FeedbackDetail = {
  etag: "e".repeat(64),
  resolution: null,
  snapshot_path: `/data/agent-feedback/workspaces/k/blobs/${"a".repeat(64)}.png`,
  item: {
    schema_version: 1,
    id: "abcdef12-0000-4000-8000-000000000001",
    status: "open",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "figures/plot.png",
        media_type: "raster_image",
      },
      selector: {
        kind: "spatial_region",
        geometry: { kind: "point", x: 0.25, y: 0.75 },
        viewport: { width: 800, height: 600, rotation_deg: 0 },
        snapshot: {
          sha256: "a".repeat(64),
          media_type: "image/png",
          width: 100,
          height: 100,
          byte_size: 512,
        },
      },
    },
    source_hints: [],
    created_at: "2026-12-01T08:00:00Z",
    updated_at: "2026-12-01T08:00:00Z",
    comments: [
      {
        id: "m1",
        author: "user",
        body: "Fix axis ticks on the left margin.",
        created_at: "2026-12-01T08:00:00Z",
      },
    ],
  },
};

test("webview bridge handles clipboard.copyThreadPrompt, review.stepThread, and reviewState messages", async () => {
  const posted: unknown[] = [];
  const copied: string[] = [];
  const notices: string[] = [];
  const stepped: Array<{ direction: "prev" | "next"; id: string }> = [];
  const focused: Array<string | null> = [];
  let readyCalls = 0;

  const ctx = {
    workspaceName: "DemoWS",
    workspaceRoot: "/repo",
    binaryPath: "/repo/target/debug/agent-feedback",
    postMessage: (msg: unknown) => posted.push(msg),
    copyToClipboard: async (text: string) => {
      copied.push(text);
    },
    showInformationMessage: (msg: string) => notices.push(msg),
    getThreadDetail: async (id: string) =>
      id === SAMPLE_DETAIL.item.id ? SAMPLE_DETAIL : null,
    getReviewPosition: () => ({ index: 2, total: 4 }),
    onStepThread: async (direction: "prev" | "next", currentThreadId: string) => {
      stepped.push({ direction, id: currentThreadId });
    },
    onWebviewReady: () => {
      readyCalls += 1;
    },
    onThreadFocused: (id: string | null) => {
      focused.push(id);
    },
    openSourceHint: async () => undefined,
    showChange: async () => undefined,
    rpcRequest: async () => ({ ok: true }),
    formatRpcError: () => ({ code: "internal_error", message: "err" }),
    onLog: () => undefined,
  };

  await handleWebviewBridgeMessage({ type: "webview.ready" }, ctx);
  assert.equal(readyCalls, 1);

  await handleWebviewBridgeMessage(
    { type: "clipboard.copyThreadPrompt", threadId: SAMPLE_DETAIL.item.id },
    ctx
  );
  assert.equal(copied.length, 1);
  assert.ok(copied[0]!.includes("/repo/target/debug/agent-feedback resolve abcdef12"));
  assert.ok(copied[0]!.includes("Fix axis ticks on the left margin."));
  assert.ok(copied[0]!.includes(`/data/agent-feedback/workspaces/k/blobs/${"a".repeat(64)}.png`));
  assert.deepEqual(notices, [
    "Copied comment instructions — paste into Antigravity or Claude Code",
  ]);

  await handleWebviewBridgeMessage(
    {
      type: "review.stepThread",
      direction: "next",
      currentThreadId: SAMPLE_DETAIL.item.id,
    },
    ctx
  );
  assert.deepEqual(stepped, [{ direction: "next", id: SAMPLE_DETAIL.item.id }]);
  assert.deepEqual(focused, [SAMPLE_DETAIL.item.id]);

  await handleWebviewBridgeMessage(
    { type: "review.selectThread", threadId: SAMPLE_DETAIL.item.id },
    ctx
  );
  assert.deepEqual(posted[0], {
    type: "webview.reviewState",
    threadId: SAMPLE_DETAIL.item.id,
    index: 2,
    total: 4,
  });

  assert.deepEqual(
    buildSelectThreadMessage(SAMPLE_DETAIL.item.id, { index: 2, total: 4 }),
    {
      type: "webview.selectThread",
      threadId: SAMPLE_DETAIL.item.id,
      reviewIndex: 2,
      reviewTotal: 4,
    }
  );
  assert.deepEqual(
    buildReviewStateMessage(SAMPLE_DETAIL.item.id, { index: 2, total: 4 }),
    {
      type: "webview.reviewState",
      threadId: SAMPLE_DETAIL.item.id,
      index: 2,
      total: 4,
    }
  );
});
