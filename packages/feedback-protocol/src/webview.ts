import type { ArtifactTarget, HostEvent, SourceHint, ThreadId } from "./generated/index.js";

export type StepDirection = "prev" | "next";

/** Position of a thread in the host's review order. */
export interface HostReviewState {
  threadId?: ThreadId | null;
  index: number;
  total: number;
}

export interface WebviewRpcError {
  code: string;
  rpcCode?: number;
  message: string;
  details?: unknown;
}

/** Messages the VS Code webview posts to the extension. */
export type WebviewToHostMessage =
  | { type: "webview.ready" }
  | { type: "rpc.request"; id: string; method: string; params?: unknown }
  | { type: "editor.openSourceHint"; hint: SourceHint }
  | { type: "clipboard.copyThreadPrompt"; threadId: ThreadId }
  | { type: "clipboard.copyFilePrompt"; target: ArtifactTarget }
  | { type: "review.showChange"; threadId: ThreadId }
  | { type: "review.stepThread"; direction: StepDirection; currentThreadId: ThreadId };

/** Messages the VS Code extension posts to the webview. */
export type HostToWebviewMessage =
  | { type: "rpc.response"; id: string; result?: unknown; error?: WebviewRpcError }
  | { type: "host.event"; event: HostEvent }
  | {
      type: "webview.selectThread";
      threadId: ThreadId;
      reviewIndex: number;
      reviewTotal: number;
    }
  | { type: "webview.reviewState"; threadId: ThreadId; index: number; total: number };
