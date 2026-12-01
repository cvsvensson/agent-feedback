import type {
  ArtifactContent,
  ArtifactTarget,
  BlobRef,
  BlobUploadResponse,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  FeedbackDetail,
  FeedbackStatus,
  GitDiffFileSummary,
  HostEvent,
  IncomingDecisionRequest,
  ListFeedbackQuery,
  ListFeedbackResponse,
  ReopenFeedbackRequest,
  ReplyFeedbackRequest,
  ResolveFeedbackRequest,
  Sha256Hex,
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

export interface BrowserLocationLike {
  protocol: string;
  host: string;
  pathname: string;
  search: string;
  hash: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface HttpWsTransportOptions {
  baseUrl?: string;
  wsBaseUrl?: string;
  token?: string | null;
  fetchFn?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  locationLike?: BrowserLocationLike;
  sessionStorageLike?: StorageLike;
  historyLike?: HistoryLike;
  onConnectionChange?: (connected: boolean) => void;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

const ALL_STATUSES: readonly FeedbackStatus[] = ["open", "resolved"];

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

function mapStatusToErrorCode(status: number): TransportErrorCode {
  switch (status) {
    case 400:
    case 422:
      return "validation_error";
    case 401:
    case 403:
      return "unauthorized_actor";
    case 404:
      return "not_found";
    case 409:
      return "etag_conflict";
    case 423:
    case 503:
      return "lock_timeout";
    case 501:
      return "unsupported";
    default:
      return "internal_error";
  }
}

export interface HashAuthDiscovery {
  token: string | null;
  initialTarget: string | null;
}

/**
 * Discovers `#token=<secret>` and optional `&target=<relPath>` from the URL hash,
 * persists the token in `sessionStorage` keyed by `host`, and strips `#token=...`
 * via `history.replaceState` while preserving `#target=...` if present.
 */
export function discoverAuthFromLocation(opts?: {
  locationLike?: BrowserLocationLike;
  sessionStorageLike?: StorageLike;
  historyLike?: HistoryLike;
}): HashAuthDiscovery {
  const loc =
    opts?.locationLike ??
    (typeof window !== "undefined" ? window.location : undefined);
  const storage =
    opts?.sessionStorageLike ??
    (typeof window !== "undefined" ? window.sessionStorage : undefined);
  const hist =
    opts?.historyLike ??
    (typeof window !== "undefined" ? window.history : undefined);

  if (!loc) {
    return { token: null, initialTarget: null };
  }

  const storageKey = `af_token:${loc.host || "localhost"}`;
  const rawHash = loc.hash.startsWith("#") ? loc.hash.slice(1) : loc.hash;
  const hashParams = new URLSearchParams(rawHash);

  const hashToken = hashParams.get("token")?.trim() || null;
  const initialTarget = hashParams.get("target")?.trim() || null;

  let token = hashToken;
  if (hashToken) {
    try {
      storage?.setItem(storageKey, hashToken);
    } catch {
      // Ignore storage failures in restricted contexts.
    }

    hashParams.delete("token");
    const remainingHash = hashParams.toString();
    const nextUrl = `${loc.pathname}${loc.search}${remainingHash ? `#${remainingHash}` : ""}`;
    try {
      hist?.replaceState(null, "", nextUrl);
    } catch {
      // Ignore history errors in restricted frames.
    }
  } else {
    try {
      token = storage?.getItem(storageKey)?.trim() || null;
    } catch {
      token = null;
    }
  }

  return { token, initialTarget };
}

export function isDemoModeRequested(search?: string): boolean {
  const query =
    search ??
    (typeof window !== "undefined" ? window.location.search : "");
  return new URLSearchParams(query).get("demo") === "1";
}

export class HttpWsTransport implements FeedbackTransport {
  readonly kind = "http" as const;
  capabilities: TransportCapabilities = {
    supportsGitDiff: false,
    supportsBlobUpload: true,
    supportsResolve: true,
    supportsRefresh: true,
    isReadOnly: false,
  };

  readonly initialTarget: string | null;
  private readonly baseUrl: string;
  private readonly wsBaseUrl: string;
  private readonly token: string | null;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly onConnectionChange?: (connected: boolean) => void;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private readonly listeners = new Set<(event: HostEvent) => void>();
  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private disposed = false;

  constructor(options: HttpWsTransportOptions = {}) {
    const discovered = discoverAuthFromLocation({
      locationLike: options.locationLike,
      sessionStorageLike: options.sessionStorageLike,
      historyLike: options.historyLike,
    });

    this.token = options.token !== undefined ? options.token : discovered.token;
    this.initialTarget = discovered.initialTarget;

    const loc =
      options.locationLike ??
      (typeof window !== "undefined" ? window.location : undefined);

    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");

    if (options.wsBaseUrl) {
      this.wsBaseUrl = options.wsBaseUrl.replace(/\/+$/, "");
    } else if (
      this.baseUrl.startsWith("http://") ||
      this.baseUrl.startsWith("https://")
    ) {
      this.wsBaseUrl = this.baseUrl.replace(/^http/i, "ws");
    } else if (loc?.host) {
      const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
      this.wsBaseUrl = `${wsProto}//${loc.host}`;
    } else {
      this.wsBaseUrl = "ws://127.0.0.1";
    }

    this.fetchFn =
      options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));

    this.webSocketFactory =
      options.webSocketFactory ??
      ((url) => new WebSocket(url) as unknown as WebSocketLike);

    this.onConnectionChange = options.onConnectionChange;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 250;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 5000;
  }

  getAuthToken(): string | null {
    return this.token;
  }

  /** Appends `?token=...` (or `&token=...`) onto binary/blob/WS URLs when a token is configured. */
  authorizeUrl(url: string): string {
    if (!this.token) return url;
    const hashIdx = url.indexOf("#");
    const basePart = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const hashPart = hashIdx >= 0 ? url.slice(hashIdx) : "";
    if (/[?&]token=/.test(basePart)) {
      return url;
    }
    const sep = basePart.includes("?") ? "&" : "?";
    return `${basePart}${sep}token=${encodeURIComponent(this.token)}${hashPart}`;
  }

  blobUrl(sha256: Sha256Hex): string {
    return this.authorizeUrl(
      `${this.baseUrl}/api/blobs/${encodeURIComponent(sha256)}`
    );
  }

  async fetchServerInfo(): Promise<DocumentServerInfo> {
    const info = await this.requestJson<DocumentServerInfo>("GET", "/api/info");
    if (info.capabilities) {
      this.capabilities = { ...info.capabilities };
    }
    return info;
  }

  async listWorkspaceFiles(
    query?: ListWorkspaceFilesQuery
  ): Promise<WorkspaceFileEntry[]> {
    const params = new URLSearchParams();
    if (query?.prefix) {
      params.set("prefix", query.prefix);
    }
    const qs = params.toString();
    return this.requestJson<WorkspaceFileEntry[]>(
      "GET",
      `/api/files${qs ? `?${qs}` : ""}`
    );
  }

  async listGitDiffs(
    query?: ListGitDiffsQuery
  ): Promise<GitDiffFileSummary[]> {
    const params = new URLSearchParams();
    if (query?.basis) {
      params.set("basis", JSON.stringify(query.basis));
    }
    const qs = params.toString();
    return this.requestJson<GitDiffFileSummary[]>(
      "GET",
      `/api/diffs${qs ? `?${qs}` : ""}`
    );
  }

  async readArtifact(
    target: ArtifactTarget,
    options?: ReadArtifactOptions
  ): Promise<ArtifactContent> {
    const params = new URLSearchParams();
    if (target.kind === "workspace_file") {
      params.set("path", target.path);
    } else {
      params.set("target", JSON.stringify(target));
    }
    if (options?.diffView) {
      params.set("diff_view", options.diffView);
    }

    const content = await this.requestJson<ArtifactContent>(
      "GET",
      `/api/artifact?${params.toString()}`
    );

    if (content.kind === "binary") {
      return {
        ...content,
        raw_url: this.authorizeUrl(content.raw_url),
      };
    }
    if (content.kind === "diff") {
      return {
        ...content,
        old_raw_url: content.old_raw_url
          ? this.authorizeUrl(content.old_raw_url)
          : content.old_raw_url,
        new_raw_url: content.new_raw_url
          ? this.authorizeUrl(content.new_raw_url)
          : content.new_raw_url,
      };
    }
    return content;
  }

  async readArtifactBytes(target: ArtifactTarget): Promise<ArtifactBytes> {
    const path =
      target.kind === "workspace_file"
        ? target.path
        : target.kind === "git_diff_entry"
          ? target.new_path
          : null;
    if (!path) {
      throw new TransportError(
        "unsupported",
        "External artifacts cannot be fetched from /api/raw"
      );
    }
    const res = await this.performFetch(
      "GET",
      `/api/raw?path=${encodeURIComponent(path)}`
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type") ?? "application/octet-stream";
    return { bytes, mimeType };
  }

  async uploadBlob(
    pngBytes: Uint8Array,
    meta?: UploadBlobMeta
  ): Promise<BlobRef> {
    const headers: Record<string, string> = {
      "Content-Type": meta?.mediaType ?? "image/png",
    };
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    const copy = new Uint8Array(pngBytes.byteLength);
    copy.set(pngBytes);

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/api/blobs`, {
        method: "POST",
        headers,
        body: copy,
      });
    } catch (err) {
      throw new TransportError(
        "network_error",
        err instanceof Error ? err.message : "Blob upload network request failed"
      );
    }

    if (!response.ok) {
      throw await this.parseErrorResponse(response);
    }
    const parsed = (await response.json()) as BlobUploadResponse;
    return parsed.blob;
  }

  async readBlobBytes(sha256: Sha256Hex): Promise<Uint8Array> {
    const res = await this.performFetch(
      "GET",
      `/api/blobs/${encodeURIComponent(sha256)}`
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  async listFeedback(
    query?: ListFeedbackQuery
  ): Promise<ListFeedbackResponse> {
    const params = new URLSearchParams();
    if (query?.status && query.status.length > 0) {
      const unique = new Set(query.status);
      const isAll = ALL_STATUSES.every((s) => unique.has(s));
      if (!isAll) {
        params.set("status", [...unique].join(","));
      }
    }
    if (query?.path) params.set("path", query.path);
    if (query?.kind) params.set("kind", query.kind);
    if (query?.search) params.set("search", query.search);
    if (query?.include_incoming) params.set("include_incoming", "true");
    if (query?.limit !== undefined && query.limit !== null) {
      params.set("limit", String(query.limit));
    }
    if (query?.offset !== undefined && query.offset !== null) {
      params.set("offset", String(query.offset));
    }

    const qs = params.toString();
    return this.requestJson<ListFeedbackResponse>(
      "GET",
      `/api/feedback${qs ? `?${qs}` : ""}`
    );
  }

  async getFeedback(id: ThreadId | string): Promise<FeedbackDetail> {
    return this.requestJson<FeedbackDetail>(
      "GET",
      `/api/feedback/${encodeURIComponent(id)}`
    );
  }

  async createFeedback(
    input: CreateFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.requestJson<FeedbackDetail>("POST", "/api/feedback", input);
  }

  async replyFeedback(
    id: ThreadId,
    input: ReplyFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.requestJson<FeedbackDetail>(
      "POST",
      `/api/feedback/${encodeURIComponent(id)}/reply`,
      input
    );
  }

  async resolveFeedback(
    id: ThreadId,
    input?: ResolveFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.requestJson<FeedbackDetail>(
      "POST",
      `/api/feedback/${encodeURIComponent(id)}/resolve`,
      input ?? { author: "user" }
    );
  }

  async reopenFeedback(
    id: ThreadId,
    input?: ReopenFeedbackRequest
  ): Promise<FeedbackDetail> {
    return this.requestJson<FeedbackDetail>(
      "POST",
      `/api/feedback/${encodeURIComponent(id)}/reopen`,
      input ?? { author: "user" }
    );
  }

  async deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void> {
    const params = new URLSearchParams();
    if (input?.expected_etag) {
      params.set("expected_etag", input.expected_etag);
    }
    const qs = params.toString();
    await this.requestVoid(
      "DELETE",
      `/api/feedback/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`
    );
  }

  async refreshFeedback(input?: RefreshFeedbackInput): Promise<void> {
    await this.requestVoid("POST", "/api/feedback/refresh", input ?? {});
  }

  async adoptFeedback(input: IncomingDecisionRequest): Promise<FeedbackDetail[]> {
    return this.requestJson<FeedbackDetail[]>("POST", "/api/feedback/adopt", input);
  }

  async dismissFeedback(input: IncomingDecisionRequest): Promise<void> {
    await this.requestVoid("POST", "/api/feedback/dismiss", input);
  }

  subscribe(listener: (event: HostEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    if (!this.disposed && !this.socket && !this.reconnectTimer) {
      this.connectWebSocket();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.closeSocket();
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.closeSocket();
  }

  private connectWebSocket(): void {
    if (this.disposed || this.listeners.size === 0) return;

    const wsUrl = this.authorizeUrl(`${this.wsBaseUrl}/api/events`);
    let ws: WebSocketLike;
    try {
      ws = this.webSocketFactory(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.onConnectionChange?.(true);
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const parsed = JSON.parse(ev.data) as HostEvent;
        if (parsed && typeof parsed.event === "string") {
          for (const listener of this.listeners) {
            listener(parsed);
          }
        }
      } catch {
        // Ignore malformed non-JSON event frames.
      }
    };

    ws.onerror = () => {
      // Rely on onclose to trigger backoff reconnect.
    };

    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
      }
      this.onConnectionChange?.(false);
      if (!this.disposed && this.listeners.size > 0) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.disposed || this.listeners.size === 0) {
      return;
    }
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempts)
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, delay);
  }

  private closeSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.onConnectionChange?.(false);
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const res = await this.performFetch(method, path, body);
    const text = await res.text();
    if (!text) {
      throw new TransportError(
        "internal_error",
        `Empty response body from ${method} ${path}`,
        { status: res.status }
      );
    }
    return JSON.parse(text) as T;
  }

  private async requestVoid(
    method: string,
    path: string,
    body?: unknown
  ): Promise<void> {
    await this.performFetch(method, path, body);
  }

  private async performFetch(
    method: string,
    path: string,
    body?: unknown
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: serializedBody,
      });
    } catch (err) {
      throw new TransportError(
        "network_error",
        err instanceof Error ? err.message : "Network request failed"
      );
    }

    if (!response.ok) {
      throw await this.parseErrorResponse(response);
    }
    return response;
  }

  private async parseErrorResponse(response: Response): Promise<TransportError> {
    const rawText = await response.text().catch(() => "");
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as {
          error?: {
            code?: string;
            message?: string;
            details?: unknown;
          };
        };
        if (parsed?.error) {
          const rawCode = parsed.error.code;
          const code: TransportErrorCode =
            rawCode && KNOWN_ERROR_CODES.has(rawCode as TransportErrorCode)
              ? (rawCode as TransportErrorCode)
              : mapStatusToErrorCode(response.status);
          return new TransportError(
            code,
            parsed.error.message ||
              response.statusText ||
              `HTTP ${response.status}`,
            { status: response.status, details: parsed.error.details }
          );
        }
      } catch {
        // Fall through to plain text error.
      }
    }

    return new TransportError(
      mapStatusToErrorCode(response.status),
      rawText || response.statusText || `HTTP ${response.status}`,
      { status: response.status }
    );
  }
}
