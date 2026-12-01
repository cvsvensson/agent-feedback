import type {
  ArtifactContent,
  ArtifactTarget,
  BlobRef,
  BlobUploadResponse,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  FeedbackDetail,
  GitDiffFileSummary,
  HostEvent,
  IncomingDecisionRequest,
  ListFeedbackQuery,
  ListFeedbackResponse,
  ReopenFeedbackRequest,
  ReplyFeedbackRequest,
  ResolveFeedbackRequest,
  Sha256Hex,
  SourceHint,
  ThreadId,
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import type {
  ArtifactBytes,
  FeedbackTransport,
  ListGitDiffsQuery,
  ListWorkspaceFilesQuery,
  ReadArtifactOptions,
  RefreshFeedbackInput,
  TransportCapabilities,
  TransportErrorCode,
  Unsubscribe,
  UploadBlobMeta,
} from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";
import type { DocumentServerInfo } from "../core/store.js";

export interface VsCodeApiLike {
  postMessage(message: unknown): void;
  getState?(): unknown;
  setState?(state: unknown): void;
}

export interface VsCodeWebviewInit {
  target?: ArtifactTarget | null;
  workspaceName?: string;
  capabilities?: Partial<TransportCapabilities>;
}

export interface WebviewWindowLike {
  addEventListener(type: string, listener: (ev: { data: unknown }) => void): void;
  removeEventListener(
    type: string,
    listener: (ev: { data: unknown }) => void
  ): void;
  acquireVsCodeApi?: () => VsCodeApiLike;
  __AGENT_FEEDBACK_VSCODE_INIT__?: VsCodeWebviewInit;
}

export interface WebviewDocumentLike {
  documentElement: {
    style: {
      setProperty(name: string, value: string): void;
    };
    setAttribute(name: string, value: string): void;
  };
  body?: {
    classList?: {
      contains(token: string): boolean;
    };
  } | null;
}

export interface VsCodeWebviewTransportOptions {
  vscodeApi?: VsCodeApiLike;
  initData?: VsCodeWebviewInit;
  windowLike?: WebviewWindowLike;
  documentLike?: WebviewDocumentLike | null;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

const KNOWN_ERROR_CODES = new Set<TransportErrorCode>([
  "validation_error",
  "short_id_too_short",
  "not_found",
  "short_id_ambiguous",
  "etag_conflict",
  "unauthorized_actor",
  "lock_timeout",
  "network_error",
  "unsupported",
  "internal_error",
]);

function mapRpcError(err: {
  code?: number | string;
  message?: string;
  data?: { code?: string; details?: unknown };
}): TransportError {
  const rawCode = err.data?.code ?? (typeof err.code === "string" ? err.code : undefined);
  const code: TransportErrorCode =
    rawCode && KNOWN_ERROR_CODES.has(rawCode as TransportErrorCode)
      ? (rawCode as TransportErrorCode)
      : "internal_error";
  return new TransportError(
    code,
    err.message ?? "VS Code RPC error",
    { details: err.data?.details ?? err.data }
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      "base64"
    );
  }
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    let chunk = "";
    for (let j = 0; j < slice.length; j++) {
      chunk += String.fromCharCode(slice[j]!);
    }
    binary += chunk;
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.trim();
  if (!cleaned) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(cleaned, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Maps VS Code theme CSS variables (`--vscode-editor-background`, `--vscode-editor-foreground`,
 * `--vscode-panel-border`, `--vscode-focusBorder`, etc.) onto `--af-*` CSS tokens.
 */
export function applyVsCodeThemeTokens(doc?: WebviewDocumentLike | null): void {
  const targetDoc =
    doc !== undefined
      ? doc
      : typeof document !== "undefined"
        ? (document as unknown as WebviewDocumentLike)
        : null;
  if (!targetDoc?.documentElement) return;

  const isDark = Boolean(
    targetDoc.body?.classList?.contains("vscode-dark") ||
      targetDoc.body?.classList?.contains("vscode-high-contrast")
  );
  const isLight = Boolean(
    targetDoc.body?.classList?.contains("vscode-light") ||
      targetDoc.body?.classList?.contains("vscode-high-contrast-light")
  );

  targetDoc.documentElement.setAttribute("data-vscode", "true");
  if (isDark) {
    targetDoc.documentElement.setAttribute("data-theme", "dark");
  } else if (isLight) {
    targetDoc.documentElement.setAttribute("data-theme", "light");
  }

  const style = targetDoc.documentElement.style;
  style.setProperty(
    "--af-bg",
    `var(--vscode-editor-background, ${isDark ? "#0d1117" : "#ffffff"})`
  );
  style.setProperty(
    "--af-surface",
    `var(--vscode-sideBar-background, var(--vscode-editorWidget-background, ${isDark ? "#161b22" : "#f6f8fa"}))`
  );
  style.setProperty(
    "--af-surface-elevated",
    `var(--vscode-editorWidget-background, var(--vscode-editor-background, ${isDark ? "#1c2128" : "#ffffff"}))`
  );
  style.setProperty(
    "--af-text",
    `var(--vscode-editor-foreground, ${isDark ? "#e6edf3" : "#1f2328"})`
  );
  style.setProperty(
    "--af-text-muted",
    `var(--vscode-descriptionForeground, ${isDark ? "#8b949e" : "#636c76"})`
  );
  style.setProperty(
    "--af-border",
    `var(--vscode-panel-border, ${isDark ? "#30363d" : "#d0d7de"})`
  );
  style.setProperty(
    "--af-accent",
    `var(--vscode-focusBorder, var(--vscode-button-background, ${isDark ? "#2f81f7" : "#0969da"}))`
  );
  style.setProperty(
    "--af-accent-fg",
    "var(--vscode-button-foreground, #ffffff)"
  );
  style.setProperty(
    "--af-font-sans",
    'var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)'
  );
  style.setProperty(
    "--af-font-mono",
    "var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)"
  );
}

export function detectVsCodeWebviewContext(
  win?: Partial<WebviewWindowLike>
): boolean {
  const g =
    win ??
    (typeof window !== "undefined"
      ? (window as unknown as Partial<WebviewWindowLike>)
      : (globalThis as unknown as Partial<WebviewWindowLike>));
  return (
    typeof g.acquireVsCodeApi === "function" ||
    Boolean(g.__AGENT_FEEDBACK_VSCODE_INIT__)
  );
}

export interface WebviewReviewState {
  threadId?: ThreadId | null;
  index: number;
  total: number;
}

export class VsCodeWebviewTransport implements FeedbackTransport {
  readonly kind = "vscode" as const;
  capabilities: TransportCapabilities;
  readonly initialTarget: ArtifactTarget | null;
  readonly workspaceName: string;

  private readonly vscodeApi: VsCodeApiLike;
  private readonly win: WebviewWindowLike;
  private readonly doc: WebviewDocumentLike | null;
  private readonly pending = new Map<string, PendingRpcCall>();
  private readonly hostListeners = new Set<(event: HostEvent) => void>();
  private readonly selectThreadListeners = new Set<
    (threadId: ThreadId | null) => void
  >();
  private readonly reviewStateListeners = new Set<
    (state: WebviewReviewState) => void
  >();
  private pendingSelectThread: ThreadId | null | undefined = undefined;
  private latestReviewState: WebviewReviewState | null = null;
  private readonly onMessageBound: (ev: { data: unknown }) => void;
  private bodyObserver: MutationObserver | null = null;
  private rpcSeq = 0;
  private disposed = false;

  constructor(options: VsCodeWebviewTransportOptions = {}) {
    const win =
      options.windowLike ??
      (typeof window !== "undefined"
        ? (window as unknown as WebviewWindowLike)
        : undefined);
    if (!win) {
      throw new TransportError(
        "unsupported",
        "VsCodeWebviewTransport requires a window/postMessage context"
      );
    }

    const globalAcquire =
      typeof (globalThis as unknown as { acquireVsCodeApi?: () => VsCodeApiLike })
        .acquireVsCodeApi === "function"
        ? (globalThis as unknown as { acquireVsCodeApi: () => VsCodeApiLike })
            .acquireVsCodeApi
        : win.acquireVsCodeApi;

    const api = options.vscodeApi ?? globalAcquire?.();
    if (!api) {
      throw new TransportError(
        "unsupported",
        "VS Code webview API (acquireVsCodeApi) is unavailable"
      );
    }

    const init =
      options.initData ?? win.__AGENT_FEEDBACK_VSCODE_INIT__ ?? {};

    this.win = win;
    this.doc =
      options.documentLike !== undefined
        ? options.documentLike
        : typeof document !== "undefined"
          ? (document as unknown as WebviewDocumentLike)
          : null;
    this.vscodeApi = api;
    this.initialTarget = init.target ?? null;
    this.workspaceName = init.workspaceName ?? "Workspace";
    this.capabilities = {
      supportsGitDiff: init.capabilities?.supportsGitDiff ?? true,
      supportsBlobUpload: init.capabilities?.supportsBlobUpload ?? true,
      supportsResolve: init.capabilities?.supportsResolve ?? true,
      supportsRefresh: init.capabilities?.supportsRefresh ?? true,
      isReadOnly: init.capabilities?.isReadOnly ?? false,
    };

    applyVsCodeThemeTokens(this.doc);
    if (
      typeof MutationObserver !== "undefined" &&
      typeof document !== "undefined" &&
      document.body
    ) {
      this.bodyObserver = new MutationObserver(() => {
        applyVsCodeThemeTokens(this.doc);
      });
      this.bodyObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    this.onMessageBound = (ev) => this.handleWindowMessage(ev);
    this.win.addEventListener("message", this.onMessageBound);
    this.vscodeApi.postMessage({ type: "webview.ready" });
  }

  private handleWindowMessage(ev: { data: unknown }): void {
    const msg = ev.data as Record<string, unknown> | null | undefined;
    if (!msg || typeof msg !== "object") return;

    switch (msg.type) {
      case "rpc.response": {
        const id = typeof msg.id === "string" ? msg.id : "";
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        if (msg.error && typeof msg.error === "object") {
          pending.reject(
            mapRpcError(
              msg.error as {
                code?: number | string;
                message?: string;
                data?: { code?: string; details?: unknown };
              }
            )
          );
        } else {
          pending.resolve(msg.result);
        }
        break;
      }

      case "host.event": {
        const event = msg.event as HostEvent | undefined;
        if (event && typeof event.event === "string") {
          for (const listener of this.hostListeners) {
            listener(event);
          }
        }
        break;
      }

      case "webview.selectThread": {
        const threadId =
          typeof msg.threadId === "string" ? msg.threadId : null;
        if (
          typeof msg.reviewIndex === "number" &&
          typeof msg.reviewTotal === "number"
        ) {
          this.emitReviewState({
            threadId,
            index: msg.reviewIndex,
            total: msg.reviewTotal,
          });
        }
        if (this.selectThreadListeners.size === 0) {
          this.pendingSelectThread = threadId;
        } else {
          for (const listener of this.selectThreadListeners) {
            listener(threadId);
          }
        }
        break;
      }

      case "webview.reviewState": {
        if (typeof msg.index === "number" && typeof msg.total === "number") {
          this.emitReviewState({
            threadId: typeof msg.threadId === "string" ? msg.threadId : undefined,
            index: msg.index,
            total: msg.total,
          });
        }
        break;
      }
    }
  }

  private emitReviewState(state: WebviewReviewState): void {
    this.latestReviewState = state;
    for (const listener of this.reviewStateListeners) {
      listener(state);
    }
  }

  private rpc<T>(method: string, params: unknown = {}): Promise<T> {
    if (this.disposed) {
      return Promise.reject(
        new TransportError("network_error", "VsCodeWebviewTransport is disposed")
      );
    }
    const id = `af-rpc-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.vscodeApi.postMessage({
        type: "rpc.request",
        id,
        method,
        params,
      });
    });
  }

  async fetchServerInfo(): Promise<DocumentServerInfo> {
    const info = await this.rpc<DocumentServerInfo>("server.info", {});
    if (info.capabilities) {
      this.capabilities = { ...info.capabilities };
    }
    return info;
  }

  async listWorkspaceFiles(
    query?: ListWorkspaceFilesQuery
  ): Promise<WorkspaceFileEntry[]> {
    return this.rpc<WorkspaceFileEntry[]>("files.list", query ?? {});
  }

  async listGitDiffs(
    query?: ListGitDiffsQuery
  ): Promise<GitDiffFileSummary[]> {
    return this.rpc<GitDiffFileSummary[]>("diffs.list", query ?? {});
  }

  async readArtifact(
    target: ArtifactTarget,
    _options?: ReadArtifactOptions
  ): Promise<ArtifactContent> {
    return this.rpc<ArtifactContent>("artifact.read", { target });
  }

  async readArtifactBytes(target: ArtifactTarget): Promise<ArtifactBytes> {
    const res = await this.rpc<{ base64: string; mime_type: string }>(
      "artifact.readBytes",
      { target }
    );
    return {
      bytes: base64ToBytes(res.base64),
      mimeType: res.mime_type || "application/octet-stream",
    };
  }

  blobUrl(sha256: Sha256Hex): string {
    return `af-blob://${sha256}`;
  }

  async uploadBlob(
    pngBytes: Uint8Array,
    _meta?: UploadBlobMeta
  ): Promise<BlobRef> {
    const res = await this.rpc<BlobUploadResponse>("blobs.upload", {
      base64: bytesToBase64(pngBytes),
    });
    return res.blob;
  }

  async readBlobBytes(sha256: Sha256Hex): Promise<Uint8Array> {
    const res = await this.rpc<{ base64: string; media_type: string }>(
      "blobs.get",
      { sha256 }
    );
    return base64ToBytes(res.base64);
  }

  async listFeedback(
    query?: ListFeedbackQuery
  ): Promise<ListFeedbackResponse> {
    return this.rpc<ListFeedbackResponse>("feedback.list", query ?? {});
  }

  async getFeedback(id: ThreadId | string): Promise<FeedbackDetail> {
    return this.rpc<FeedbackDetail>("feedback.get", { id });
  }

  async createFeedback(
    input: CreateFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.rpc<FeedbackDetail>("feedback.create", input);
  }

  async replyFeedback(
    id: ThreadId,
    input: ReplyFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.rpc<FeedbackDetail>("feedback.reply", {
      id,
      request: input,
    });
  }

  async resolveFeedback(
    id: ThreadId,
    input?: ResolveFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.rpc<FeedbackDetail>("feedback.resolve", {
      id,
      request: input ?? { author: "user" },
    });
  }

  async reopenFeedback(
    id: ThreadId,
    input?: ReopenFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.rpc<FeedbackDetail>("feedback.reopen", {
      id,
      request: input ?? { author: "user" },
    });
  }

  async deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void> {
    await this.rpc<{ deleted: boolean }>("feedback.delete", {
      id,
      request: input ?? {},
    });
  }

  async refreshFeedback(input?: RefreshFeedbackInput): Promise<void> {
    await this.rpc<{ ok: boolean }>("feedback.refresh", input ?? {});
  }

  async adoptFeedback(input: IncomingDecisionRequest): Promise<FeedbackDetail[]> {
    return this.rpc<FeedbackDetail[]>("feedback.adopt", input);
  }

  async dismissFeedback(input: IncomingDecisionRequest): Promise<void> {
    await this.rpc<{ dismissed: number }>("feedback.dismiss", input);
  }

  openSourceHint(hint: SourceHint): void {
    if (this.disposed) return;
    this.vscodeApi.postMessage({
      type: "editor.openSourceHint",
      hint,
    });
  }

  copyThreadPrompt(threadId: ThreadId): void {
    if (this.disposed) return;
    this.vscodeApi.postMessage({
      type: "clipboard.copyThreadPrompt",
      threadId,
    });
  }

  showChange(threadId: ThreadId): void {
    if (this.disposed) return;
    this.vscodeApi.postMessage({ type: "review.showChange", threadId });
  }

  stepThread(direction: "prev" | "next", currentThreadId: ThreadId): void {
    if (this.disposed) return;
    this.vscodeApi.postMessage({
      type: "review.stepThread",
      direction,
      currentThreadId,
    });
  }

  getLatestReviewState(): WebviewReviewState | null {
    return this.latestReviewState;
  }

  subscribe(listener: (event: HostEvent) => void): Unsubscribe {
    this.hostListeners.add(listener);
    return () => {
      this.hostListeners.delete(listener);
    };
  }

  onSelectThreadRequest(
    listener: (threadId: ThreadId | null) => void
  ): Unsubscribe {
    this.selectThreadListeners.add(listener);
    if (this.pendingSelectThread !== undefined) {
      const queued = this.pendingSelectThread;
      this.pendingSelectThread = undefined;
      queueMicrotask(() => {
        if (!this.disposed && this.selectThreadListeners.has(listener)) {
          listener(queued);
        }
      });
    }
    return () => {
      this.selectThreadListeners.delete(listener);
    };
  }

  onReviewState(listener: (state: WebviewReviewState) => void): Unsubscribe {
    this.reviewStateListeners.add(listener);
    if (this.latestReviewState !== null) {
      const latest = this.latestReviewState;
      queueMicrotask(() => {
        if (!this.disposed && this.reviewStateListeners.has(listener)) {
          listener(latest);
        }
      });
    }
    return () => {
      this.reviewStateListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win.removeEventListener("message", this.onMessageBound);
    this.bodyObserver?.disconnect();
    this.bodyObserver = null;
    for (const pending of this.pending.values()) {
      pending.reject(
        new TransportError("network_error", "VsCodeWebviewTransport disposed")
      );
    }
    this.pending.clear();
    this.hostListeners.clear();
    this.selectThreadListeners.clear();
    this.reviewStateListeners.clear();
  }
}
