import type {
  FeedbackDetail,
  SourceHint,
  ThreadId,
} from "@agent-feedback/protocol";
import { formatThreadPromptForAgent } from "@agent-feedback/protocol";

export interface WebviewReviewPosition {
  index: number;
  total: number;
}

export interface PendingWebviewSelection {
  threadId: ThreadId;
  reviewIndex?: number;
  reviewTotal?: number;
}

export interface WebviewBridgeContext {
  workspaceName: string;
  workspaceRoot: string;
  binaryPath: string | null;
  postMessage: (message: unknown) => void;
  copyToClipboard: (text: string) => Promise<void>;
  showInformationMessage: (message: string) => void;
  getThreadDetail: (threadId: ThreadId) => Promise<FeedbackDetail | null>;
  getReviewPosition: (threadId: ThreadId) => WebviewReviewPosition;
  onStepThread: (
    direction: "prev" | "next",
    currentThreadId: ThreadId
  ) => Promise<void>;
  onWebviewReady: () => void;
  onThreadFocused?: (threadId: ThreadId | null) => void;
  openSourceHint: (hint: SourceHint) => Promise<void>;
  showChange: (threadId: ThreadId) => Promise<void>;
  rpcRequest: (method: string, params?: unknown) => Promise<unknown>;
  formatRpcError: (err: unknown) => {
    code: string;
    rpcCode?: number;
    message: string;
    details?: unknown;
  };
  onLog: (line: string) => void;
}

export function buildSelectThreadMessage(
  threadId: ThreadId,
  pos: WebviewReviewPosition
): {
  type: "webview.selectThread";
  threadId: ThreadId;
  reviewIndex: number;
  reviewTotal: number;
} {
  return {
    type: "webview.selectThread",
    threadId,
    reviewIndex: pos.index,
    reviewTotal: pos.total,
  };
}

export function buildReviewStateMessage(
  threadId: ThreadId,
  pos: WebviewReviewPosition
): {
  type: "webview.reviewState";
  threadId: ThreadId;
  index: number;
  total: number;
} {
  return {
    type: "webview.reviewState",
    threadId,
    index: pos.index,
    total: pos.total,
  };
}

/**
 * Dispatches incoming `webview.onDidReceiveMessage` payloads across RPC,
 * source-hint navigation, clipboard prompt copy, and workspace-wide stepping.
 */
export async function handleWebviewBridgeMessage(
  raw: unknown,
  ctx: WebviewBridgeContext
): Promise<void> {
  if (!raw || typeof raw !== "object") {
    return;
  }
  const msg = raw as Record<string, unknown>;

  if (msg.type === "webview.ready") {
    ctx.onWebviewReady();
    return;
  }

  if (msg.type === "rpc.request") {
    const id = msg.id as string | number;
    const method = msg.method;
    if (typeof method !== "string" || method.length === 0) {
      ctx.postMessage({
        type: "rpc.response",
        id,
        error: {
          code: "validation_error",
          message: "RPC method must be a non-empty string",
        },
      });
      return;
    }

    try {
      const result = await ctx.rpcRequest(method, msg.params);
      ctx.postMessage({
        type: "rpc.response",
        id,
        result,
      });
    } catch (err) {
      ctx.postMessage({
        type: "rpc.response",
        id,
        error: ctx.formatRpcError(err),
      });
    }
    return;
  }

  if (msg.type === "editor.openSourceHint") {
    await ctx.openSourceHint(msg.hint as SourceHint);
    return;
  }

  if (msg.type === "review.showChange") {
    if (typeof msg.threadId === "string" && msg.threadId.trim()) {
      await ctx.showChange(msg.threadId.trim());
    }
    return;
  }

  if (msg.type === "clipboard.copyThreadPrompt") {
    const threadId = typeof msg.threadId === "string" ? msg.threadId.trim() : "";
    if (!threadId) {
      return;
    }
    const detail = await ctx.getThreadDetail(threadId);
    if (!detail || detail.item.incoming) {
      ctx.onLog(`clipboard.copyThreadPrompt: no usable thread (${threadId})`);
      return;
    }
    const prompt = formatThreadPromptForAgent(detail, {
      workspaceName: ctx.workspaceName,
      workspaceRoot: ctx.workspaceRoot,
      binaryPath: ctx.binaryPath,
    });
    await ctx.copyToClipboard(prompt);
    ctx.showInformationMessage(
      "Copied comment instructions — paste into Antigravity or Claude Code"
    );
    return;
  }

  if (msg.type === "review.stepThread") {
    const direction = msg.direction;
    const currentThreadId =
      typeof msg.currentThreadId === "string" ? msg.currentThreadId.trim() : "";
    if (direction !== "prev" && direction !== "next") {
      return;
    }
    if (currentThreadId) {
      ctx.onThreadFocused?.(currentThreadId);
    }
    await ctx.onStepThread(direction, currentThreadId);
    return;
  }

  if (
    msg.type === "review.selectThread" ||
    msg.type === "webview.selectedThread" ||
    msg.type === "review.getState"
  ) {
    const threadId =
      typeof msg.threadId === "string" && msg.threadId.trim().length > 0
        ? msg.threadId.trim()
        : null;
    ctx.onThreadFocused?.(threadId);
    if (threadId) {
      const pos = ctx.getReviewPosition(threadId);
      ctx.postMessage(buildReviewStateMessage(threadId, pos));
    }
  }
}
