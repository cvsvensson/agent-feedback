import type {
  ArtifactContent,
  ArtifactTarget,
  BlobRef,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  DiffBasis,
  FeedbackDetail,
  GitDiffFileSummary,
  HostEvent,
  IncomingDecisionRequest,
  ListFeedbackQuery,
  ListFeedbackResponse,
  ReopenFeedbackRequest,
  ReplyFeedbackRequest,
  ResolveFeedbackRequest,
  SafeRelativePath,
  Sha256Hex,
  ThreadId,
  WorkspaceFileEntry,
} from "./generated/index.js";

export type TransportErrorCode =
  | "validation_error"
  | "short_id_too_short"
  | "not_found"
  | "short_id_ambiguous"
  | "etag_conflict"
  | "unauthorized_actor"
  | "lock_timeout"
  | "network_error"
  | "unsupported"
  | "internal_error";

export class TransportError extends Error {
  readonly code: TransportErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    code: TransportErrorCode,
    message: string,
    options?: { status?: number; details?: unknown }
  ) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.status = options?.status;
    this.details = options?.details;
  }
}

export interface TransportCapabilities {
  supportsGitDiff: boolean;
  supportsBlobUpload: boolean;
  supportsResolve: boolean;
  supportsRefresh: boolean;
  isReadOnly: boolean;
}

export type Unsubscribe = () => void;

export interface ListWorkspaceFilesQuery {
  prefix?: string;
}

export interface ListGitDiffsQuery {
  basis?: DiffBasis;
}

export interface ReadArtifactOptions {
  diffView?: "unified" | "split";
}

export interface ArtifactBytes {
  bytes: Uint8Array;
  mimeType: string;
}

export interface UploadBlobMeta {
  width?: number;
  height?: number;
  mediaType?: string;
}

export interface RefreshFeedbackInput {
  id?: ThreadId;
  path?: SafeRelativePath;
}

/**
 * Host-agnostic communication contract implemented by:
 * - `HttpWsTransport` (`agent-feedback open` / `serve --http`)
 * - `VsCodeWebviewTransport` (`vscode-extension` via `--stdio-rpc`)
 * - `MockMemoryTransport` (in-memory test harness)
 */
export interface FeedbackTransport {
  readonly kind: "http" | "vscode" | "mock" | string;
  readonly capabilities: TransportCapabilities;

  // Artifact discovery & reading
  listWorkspaceFiles(
    query?: ListWorkspaceFilesQuery
  ): Promise<WorkspaceFileEntry[]>;
  listGitDiffs(query?: ListGitDiffsQuery): Promise<GitDiffFileSummary[]>;
  readArtifact(
    target: ArtifactTarget,
    options?: ReadArtifactOptions
  ): Promise<ArtifactContent>;
  readArtifactBytes?(target: ArtifactTarget): Promise<ArtifactBytes>;

  // Content-addressed visual crops & asset blobs
  blobUrl(sha256: Sha256Hex): string;
  uploadBlob(pngBytes: Uint8Array, meta?: UploadBlobMeta): Promise<BlobRef>;
  readBlobBytes?(sha256: Sha256Hex): Promise<Uint8Array>;

  // Feedback queries & mutations (2-state open | resolved, optimistic concurrency via `expected_etag`)
  listFeedback(query?: ListFeedbackQuery): Promise<ListFeedbackResponse>;
  getFeedback(id: ThreadId | string): Promise<FeedbackDetail>;
  createFeedback(input: CreateFeedbackRequest): Promise<FeedbackDetail>;
  replyFeedback(
    id: ThreadId,
    input: ReplyFeedbackRequest
  ): Promise<FeedbackDetail>;
  resolveFeedback(
    id: ThreadId,
    input?: ResolveFeedbackRequest
  ): Promise<FeedbackDetail>;
  reopenFeedback(
    id: ThreadId,
    input?: ReopenFeedbackRequest
  ): Promise<FeedbackDetail>;
  deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void>;
  refreshFeedback?(input?: RefreshFeedbackInput): Promise<void>;
  /** Keep: Incoming threads stop being Incoming and keep their origin. */
  adoptFeedback(input: IncomingDecisionRequest): Promise<FeedbackDetail[]>;
  /** Delete: deletes Incoming threads for good. */
  dismissFeedback(input: IncomingDecisionRequest): Promise<void>;
  /** Opens the host's diff of the thread's commented file since the comment was written. */
  showChange?(id: ThreadId): void;

  // Live host synchronization
  subscribe(listener: (event: HostEvent) => void): Unsubscribe;
}
