import type {
  AddressFeedbackRequest,
  ArtifactContent,
  ArtifactTarget,
  BlobRef,
  BulkResolveRequest,
  BulkResolveResponse,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  DiffBasis,
  FeedbackDetail,
  FeedbackPatchBundle,
  GitDiffFileSummary,
  HostEvent,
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
  | "invalid_state_transition"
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
  supportsOfflinePatchExport: boolean;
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

export interface UploadBlobMeta {
  width: number;
  height: number;
  mediaType?: string;
}

export interface RefreshFeedbackInput {
  id?: ThreadId;
  path?: SafeRelativePath;
}

/**
 * Host-agnostic communication contract implemented by:
 * - `HttpWsTransport` (`agent-feedback open`)
 * - `VsCodeWebviewTransport` (`vscode-extension`)
 * - `BundleOfflineTransport` (portable standalone `.html` bundle)
 * - `MockMemoryTransport` (in-memory test harness)
 */
export interface FeedbackTransport {
  readonly kind: "http" | "vscode" | "bundle" | "mock" | string;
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

  // Content-addressed visual crops & asset blobs
  blobUrl(sha256: Sha256Hex): string;
  uploadBlob?(pngBytes: Uint8Array, meta: UploadBlobMeta): Promise<BlobRef>;

  // Feedback queries & mutations (optimistic concurrency via `expected_etag`)
  listFeedback(query?: ListFeedbackQuery): Promise<ListFeedbackResponse>;
  getFeedback(id: ThreadId | string): Promise<FeedbackDetail>;
  createFeedback(input: CreateFeedbackRequest): Promise<FeedbackDetail>;
  replyFeedback(
    id: ThreadId,
    input: ReplyFeedbackRequest
  ): Promise<FeedbackDetail>;
  addressFeedback(
    id: ThreadId,
    input: AddressFeedbackRequest
  ): Promise<FeedbackDetail>;
  resolveFeedback(
    id: ThreadId,
    input: ResolveFeedbackRequest
  ): Promise<FeedbackDetail>;
  bulkResolveFeedback(input: BulkResolveRequest): Promise<BulkResolveResponse>;
  reopenFeedback(
    id: ThreadId,
    input: ReopenFeedbackRequest
  ): Promise<FeedbackDetail>;
  deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void>;
  refreshFeedback?(input?: RefreshFeedbackInput): Promise<void>;

  // Live host synchronization
  subscribe(listener: (event: HostEvent) => void): Unsubscribe;

  // Offline collaborator delta export (standalone `.html` bundles)
  exportPatchBundle?(): Promise<FeedbackPatchBundle>;
}
