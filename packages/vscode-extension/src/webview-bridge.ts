import type {
  ArtifactTarget,
  FeedbackDetail,
  HostToWebviewMessage,
  SourceHint,
  StepDirection,
  ThreadId,
  WebviewRpcError,
  WebviewToHostMessage,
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
  postMessage: (message: HostToWebviewMessage) => void;
  copyToClipboard: (text: string) => Promise<void>;
  copyFilePrompt?: (target: ArtifactTarget) => Promise<void>;
  showInformationMessage: (message: string) => void;
  getThreadDetail: (threadId: ThreadId) => Promise<FeedbackDetail | null>;
  onStepThread: (direction: StepDirection, currentThreadId: ThreadId) => Promise<void>;
  onWebviewReady: () => void;
  onThreadFocused?: (threadId: ThreadId | null) => void;
  openSourceHint: (hint: SourceHint) => Promise<void>;
  showChange: (threadId: ThreadId) => Promise<void>;
  rpcRequest: (method: string, params?: unknown) => Promise<unknown>;
  formatRpcError: (err: unknown) => WebviewRpcError;
  onLog: (line: string) => void;
}

export function buildSelectThreadMessage(
  threadId: ThreadId,
  pos: WebviewReviewPosition
): HostToWebviewMessage {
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
): HostToWebviewMessage {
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
  const msg = raw as WebviewToHostMessage;

  switch (msg.type) {
    case "webview.ready":
      ctx.onWebviewReady();
      return;

    case "rpc.request": {
      const id = msg.id;
      if (typeof msg.method !== "string" || msg.method.length === 0) {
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
        const result = await ctx.rpcRequest(msg.method, msg.params);
        ctx.postMessage({ type: "rpc.response", id, result });
      } catch (err) {
        ctx.postMessage({ type: "rpc.response", id, error: ctx.formatRpcError(err) });
      }
      return;
    }

    case "editor.openSourceHint":
      await ctx.openSourceHint(msg.hint);
      return;

    case "review.showChange": {
      const threadId = trimmedId(msg.threadId);
      if (threadId) await ctx.showChange(threadId);
      return;
    }

    case "clipboard.copyThreadPrompt": {
      const threadId = trimmedId(msg.threadId);
      if (!threadId) return;
      const detail = await ctx.getThreadDetail(threadId);
      if (!detail || detail.item.incoming || detail.item.status !== "open") {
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
        "Copied comment instructions — paste into your agent"
      );
      return;
    }

    case "clipboard.copyFilePrompt": {
      await ctx.copyFilePrompt?.(msg.target);
      return;
    }

    case "review.stepThread": {
      if (msg.direction !== "prev" && msg.direction !== "next") return;
      const currentThreadId = trimmedId(msg.currentThreadId);
      if (currentThreadId) ctx.onThreadFocused?.(currentThreadId);
      await ctx.onStepThread(msg.direction, currentThreadId);
      return;
    }
  }
}

function trimmedId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}