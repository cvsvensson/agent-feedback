import type {
  AnchorResolution,
  ArtifactContent,
  ArtifactTarget,
  BlobRef,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  FeedbackDetail,
  FeedbackItem,
  FeedbackSummary,
  GitDiffFileSummary,
  HostEvent,
  IncomingDecisionRequest,
  ListFeedbackQuery,
  ListFeedbackResponse,
  MediaType,
  ReopenFeedbackRequest,
  ReplyFeedbackRequest,
  ResolveFeedbackRequest,
  SafeRelativePath,
  Sha256Hex,
  StatusCounts,
  ThreadId,
  ThreadOrigin,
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
  Unsubscribe,
  UploadBlobMeta,
} from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";
import {
  extractSelectorLineSpan,
  extractTextQuote,
} from "../core/selection.js";
import {
  type DocumentServerInfo,
  inferMediaTypeFromPath,
} from "../core/store.js";

/** Compact pure-TS SHA-256 returning 64 lowercase hex characters (browser + Node safe). */
export function sha256BytesHex(bytes: Uint8Array): Sha256Hex {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15]!, 7) ^ rotr(W[i - 15]!, 18) ^ (W[i - 15]! >>> 3);
      const s1 = rotr(W[i - 2]!, 17) ^ rotr(W[i - 2]!, 19) ^ (W[i - 2]! >>> 10);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H as unknown as number[];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (h! + S1 + ch + K[i]! + W[i]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d! + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0]! + a!) >>> 0;
    H[1] = (H[1]! + b!) >>> 0;
    H[2] = (H[2]! + c!) >>> 0;
    H[3] = (H[3]! + d!) >>> 0;
    H[4] = (H[4]! + e!) >>> 0;
    H[5] = (H[5]! + f!) >>> 0;
    H[6] = (H[6]! + g!) >>> 0;
    H[7] = (H[7]! + h!) >>> 0;
  }

  return Array.from(H)
    .map((w) => w.toString(16).padStart(8, "0"))
    .join("");
}

export function sha256Hex(input: string): Sha256Hex {
  return sha256BytesHex(new TextEncoder().encode(input));
}

function makeUuid(seq: number): string {
  const hex = seq.toString(16).padStart(12, "0");
  const head = ((0x10000000 + seq * 0x10001) >>> 0)
    .toString(16)
    .padStart(8, "0");
  return `${head}-4000-8000-${hex.slice(0, 4)}${hex.slice(4, 12)}`;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24) {
    throw new TransportError(
      "validation_error",
      "PNG blob is truncated (< 24 bytes)",
      { status: 400 }
    );
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new TransportError(
        "validation_error",
        "Blob payload must be a valid PNG image",
        { status: 400 }
      );
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width < 1 || height < 1 || width > 2048 || height > 2048) {
    throw new TransportError(
      "validation_error",
      `PNG dimensions (${width}x${height}) must be within 1..=2048 px`,
      { status: 400 }
    );
  }
  return { width, height };
}

function defaultMimeForMedia(mediaType: MediaType): string {
  switch (mediaType) {
    case "pdf":
      return "application/pdf";
    case "svg":
      return "image/svg+xml";
    case "raster_image":
      return "image/png";
    case "markdown":
      return "text/markdown; charset=utf-8";
    default:
      return "text/plain; charset=utf-8";
  }
}

export interface MockFileSeed {
  path: SafeRelativePath;
  content: string | Uint8Array;
  mediaType?: MediaType;
  mimeType?: string;
}

export interface MockDiffSeed {
  summary: GitDiffFileSummary;
  content: Extract<ArtifactContent, { kind: "diff" }>;
}

export interface MockMemoryTransportOptions {
  workspaceName?: string;
  initialTarget?: string | null;
  files?: MockFileSeed[];
  diffs?: MockDiffSeed[];
}

interface StoredMockFile {
  path: string;
  mediaType: MediaType;
  mimeType: string;
  textContent: string | null;
  bytes: Uint8Array;
  sha256: Sha256Hex;
}

export class MockMemoryTransport implements FeedbackTransport {
  readonly kind = "mock" as const;
  readonly capabilities: TransportCapabilities = {
    supportsGitDiff: true,
    supportsBlobUpload: true,
    supportsResolve: true,
    supportsRefresh: true,
    isReadOnly: false,
  };

  private readonly workspaceName: string;
  private readonly initialTarget: string | null;
  private readonly files = new Map<string, StoredMockFile>();
  private readonly diffs = new Map<string, MockDiffSeed>();
  private readonly blobs = new Map<
    Sha256Hex,
    { bytes: Uint8Array; ref: BlobRef }
  >();
  private readonly items = new Map<ThreadId, FeedbackItem>();
  private readonly origins = new Map<ThreadId, ThreadOrigin>();
  private readonly incomingIds = new Set<ThreadId>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private idSeq = 1;
  private clockMs = Date.parse("2026-11-30T08:00:00.000Z");

  constructor(options: MockMemoryTransportOptions = {}) {
    this.workspaceName = options.workspaceName ?? "AgentFeedback Demo";
    this.initialTarget = options.initialTarget ?? null;

    for (const file of options.files ?? []) {
      this.setFileContent(
        file.path,
        file.content,
        file.mediaType ?? inferMediaTypeFromPath(file.path),
        false,
        file.mimeType
      );
    }

    for (const diff of options.diffs ?? []) {
      this.setDiffFixture(diff.summary, diff.content, false);
    }
  }

  fetchServerInfo(): Promise<DocumentServerInfo> {
    return Promise.resolve({
      workspace_name: this.workspaceName,
      initial_target: this.initialTarget,
      capabilities: { ...this.capabilities },
    });
  }

  setFileContent(
    path: string,
    content: string | Uint8Array,
    mediaType = inferMediaTypeFromPath(path),
    emit = true,
    mimeType?: string
  ): void {
    const encoder = new TextEncoder();
    const bytes =
      typeof content === "string"
        ? encoder.encode(content)
        : new Uint8Array(content);
    const textContent =
      typeof content === "string"
        ? content
        : mediaType === "text" || mediaType === "markdown" || mediaType === "svg"
          ? new TextDecoder().decode(bytes)
          : null;

    this.files.set(path, {
      path,
      mediaType,
      mimeType: mimeType ?? defaultMimeForMedia(mediaType),
      textContent,
      bytes,
      sha256: sha256BytesHex(bytes),
    });
    if (emit) {
      this.emitEvent({ event: "artifact.changed", paths: [path] });
    }
  }

  setDiffFixture(
    summary: GitDiffFileSummary,
    content: Extract<ArtifactContent, { kind: "diff" }>,
    emit = true
  ): void {
    this.diffs.set(`${summary.basis.kind}:${summary.new_path}`, {
      summary: structuredClone(summary),
      content: structuredClone(content),
    });
    if (emit) {
      this.emitEvent({ event: "git.changed", head_oid: null });
    }
  }

  emitEvent(event: HostEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private nextIsoTimestamp(): string {
    this.clockMs += 1000;
    return new Date(this.clockMs).toISOString();
  }

  private computeEtag(item: FeedbackItem): Sha256Hex {
    return sha256Hex(JSON.stringify(item));
  }

  private resolveAnchor(item: FeedbackItem): AnchorResolution {
    const target = item.anchor.target;
    if (target.kind !== "workspace_file") {
      return {
        status: { kind: "exact" },
        confidence: "deterministic",
      };
    }
    const file = this.files.get(target.path);
    if (!file) {
      return {
        status: { kind: "detached" },
        confidence: "heuristic",
        note: `Target file ${target.path} not found`,
      };
    }
    const selector = item.anchor.selector;
    if (selector.kind === "whole_artifact") {
      return { status: { kind: "exact" }, confidence: "deterministic" };
    }
    if (
      (selector.kind === "text_range" || selector.kind === "markdown_block") &&
      file.textContent !== null
    ) {
      const span =
        selector.kind === "text_range"
          ? selector.lines
          : selector.source_lines;
      if (!span) {
        return { status: { kind: "exact" }, confidence: "high" };
      }
      try {
        const currentQuote = extractTextQuote(file.textContent, span, 0);
        if (currentQuote.exact === selector.quote.exact) {
          return { status: { kind: "exact" }, confidence: "deterministic" };
        }
      } catch {
        // Fall through to quote search
      }
      if (
        selector.quote.exact &&
        file.textContent.includes(selector.quote.exact)
      ) {
        const idx = file.textContent.indexOf(selector.quote.exact);
        const startLine = file.textContent.slice(0, idx).split("\n").length;
        const lineCount = selector.quote.exact.split("\n").length;
        const shiftedSpan = {
          start_line: startLine,
          end_line: startLine + lineCount - 1,
        };
        const resolvedSelector =
          selector.kind === "text_range"
            ? { ...selector, lines: shiftedSpan }
            : { ...selector, source_lines: shiftedSpan };
        return {
          status: { kind: "shifted" },
          confidence: "high",
          resolved_selector: resolvedSelector,
        };
      }
      return {
        status: { kind: "modified_in_place" },
        confidence: "heuristic",
      };
    }

    return { status: { kind: "exact" }, confidence: "deterministic" };
  }

  /** Makes a thread Incoming with the given origin, as if it arrived from outside. */
  markIncoming(id: ThreadId, origin: ThreadOrigin): void {
    this.findItemOrThrow(id);
    this.origins.set(id, origin);
    this.incomingIds.add(id);
  }

  private toDetail(item: FeedbackItem): FeedbackDetail {
    const clone = structuredClone(item);
    return {
      item: clone,
      etag: this.computeEtag(clone),
      resolution: this.resolveAnchor(clone),
      origin: this.origins.get(item.id) ?? { kind: "local" },
      incoming: this.incomingIds.has(item.id),
    };
  }

  private toSummary(item: FeedbackItem): FeedbackSummary {
    const target = item.anchor.target;
    const targetPath =
      target.kind === "workspace_file"
        ? target.path
        : target.kind === "git_diff_entry"
          ? target.new_path
          : null;
    const span = extractSelectorLineSpan(item.anchor.selector);
    const targetSummary = targetPath
      ? span
        ? `${targetPath}:${span.start_line}${span.end_line > span.start_line ? `-${span.end_line}` : ""}`
        : targetPath
      : target.kind === "external_artifact"
        ? target.display_name
        : "artifact";

    let quoteExcerpt: string | null = null;
    if (
      "quote" in item.anchor.selector &&
      item.anchor.selector.quote?.exact
    ) {
      const q = item.anchor.selector.quote.exact.replace(/\s+/g, " ").trim();
      quoteExcerpt = q.length > 200 ? `${q.slice(0, 197)}...` : q;
    }

    const snap =
      item.anchor.selector.kind === "spatial_region"
        ? item.anchor.selector.snapshot
        : null;
    const resolution = this.resolveAnchor(item);
    const firstComment = item.comments[0]?.body ?? "";
    const lastComment =
      item.comments.length > 1
        ? item.comments[item.comments.length - 1]?.body ?? null
        : null;

    return {
      id: item.id,
      short_id: item.id.slice(0, 8),
      etag: this.computeEtag(item),
      status: item.status,
      awaiting_review: item.awaiting_review,
      selector_kind: item.anchor.selector.kind,
      target_summary: targetSummary,
      target_path: targetPath,
      best_source_hint: item.source_hints?.[0] ?? null,
      quote_excerpt: quoteExcerpt,
      has_snapshot: Boolean(snap),
      snapshot_rel_path: snap ? `.agent-feedback/blobs/${snap.sha256}.png` : null,
      first_comment: firstComment,
      last_comment: lastComment,
      comment_count: item.comments.length,
      created_at: item.created_at,
      updated_at: item.updated_at,
      drift_status: resolution.status,
      origin: this.origins.get(item.id) ?? { kind: "local" },
      incoming: this.incomingIds.has(item.id),
    };
  }

  private findItemOrThrow(idOrPrefix: string): FeedbackItem {
    const trimmed = idOrPrefix.trim();
    const direct = this.items.get(trimmed);
    if (direct) {
      return direct;
    }

    const normalized = trimmed.replace(/-/g, "").toLowerCase();
    if (normalized.length < 6) {
      throw new TransportError(
        "short_id_too_short",
        `Short ID '${idOrPrefix}' must be at least 6 hex characters`,
        { status: 400 }
      );
    }

    const matches: FeedbackItem[] = [];
    for (const item of this.items.values()) {
      if (item.id.replace(/-/g, "").toLowerCase().startsWith(normalized)) {
        matches.push(item);
      }
    }

    if (matches.length === 0) {
      throw new TransportError("not_found", `Thread '${idOrPrefix}' not found`, {
        status: 404,
      });
    }
    if (matches.length > 1) {
      throw new TransportError(
        "short_id_ambiguous",
        `Short ID '${idOrPrefix}' is ambiguous`,
        { status: 409 }
      );
    }
    return matches[0]!;
  }

  private assertEtag(item: FeedbackItem, expected?: Sha256Hex | null): void {
    if (!expected) return;
    const actual = this.computeEtag(item);
    if (actual !== expected) {
      throw new TransportError(
        "etag_conflict",
        `ETag mismatch for thread ${item.id}`,
        { status: 409, details: { expected, actual } }
      );
    }
  }

  async listWorkspaceFiles(
    query?: ListWorkspaceFilesQuery
  ): Promise<WorkspaceFileEntry[]> {
    const activeItems = [...this.items.values()];
    const entries: WorkspaceFileEntry[] = [];

    for (const file of this.files.values()) {
      if (query?.prefix && !file.path.startsWith(query.prefix)) {
        continue;
      }
      const forFile = activeItems.filter((item) => {
        const t = item.anchor.target;
        return t.kind === "workspace_file" && t.path === file.path;
      });
      entries.push({
        path: file.path,
        media_type: file.mediaType,
        size_bytes: file.bytes.byteLength,
        open_count: forFile.filter((i) => i.status === "open").length,
        resolved_count: forFile.filter((i) => i.status === "resolved").length,
        total_count: forFile.length,
      });
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async listGitDiffs(
    query?: ListGitDiffsQuery
  ): Promise<GitDiffFileSummary[]> {
    const out: GitDiffFileSummary[] = [];
    for (const entry of this.diffs.values()) {
      if (query?.basis && entry.summary.basis.kind !== query.basis.kind) {
        continue;
      }
      out.push(structuredClone(entry.summary));
    }
    return out;
  }

  async readArtifact(
    target: ArtifactTarget,
    _options?: ReadArtifactOptions
  ): Promise<ArtifactContent> {
    if (target.kind === "git_diff_entry") {
      const hit = this.diffs.get(`${target.basis.kind}:${target.new_path}`);
      if (!hit) {
        throw new TransportError(
          "not_found",
          `Diff '${target.new_path}' not found`,
          { status: 404 }
        );
      }
      return structuredClone(hit.content);
    }
    if (target.kind !== "workspace_file") {
      throw new TransportError(
        "unsupported",
        "MockMemoryTransport only reads workspace_file or seeded git_diff_entry targets",
        { status: 400 }
      );
    }
    const file = this.files.get(target.path);
    if (!file) {
      throw new TransportError("not_found", `File '${target.path}' not found`, {
        status: 404,
      });
    }
    if (file.mediaType === "text" || file.mediaType === "markdown") {
      return {
        kind: "text",
        path: file.path,
        media_type: file.mediaType,
        sha256: file.sha256,
        size_bytes: file.bytes.byteLength,
        content: file.textContent ?? "",
        git_head_oid: null,
      };
    }
    return {
      kind: "binary",
      target: {
        kind: "workspace_file",
        path: file.path,
        media_type: file.mediaType,
        sha256: file.sha256,
      },
      media_type: file.mediaType,
      sha256: file.sha256,
      size_bytes: file.bytes.byteLength,
      mime_type: file.mimeType,
      raw_url: `/api/raw?path=${encodeURIComponent(file.path)}`,
    };
  }

  async readArtifactBytes(target: ArtifactTarget): Promise<ArtifactBytes> {
    const path =
      target.kind === "workspace_file"
        ? target.path
        : target.kind === "git_diff_entry"
          ? target.new_path
          : null;
    if (!path) {
      throw new TransportError("unsupported", "External artifact has no path");
    }
    const file = this.files.get(path);
    if (!file) {
      throw new TransportError("not_found", `File '${path}' not found`, {
        status: 404,
      });
    }
    return {
      bytes: new Uint8Array(file.bytes),
      mimeType: file.mimeType,
    };
  }

  blobUrl(sha256: Sha256Hex): string {
    return `/api/blobs/${sha256}`;
  }

  async uploadBlob(
    pngBytes: Uint8Array,
    _meta?: UploadBlobMeta
  ): Promise<BlobRef> {
    const { width, height } = parsePngDimensions(pngBytes);
    const sha256 = sha256BytesHex(pngBytes);
    const copy = new Uint8Array(pngBytes);
    const ref: BlobRef = {
      sha256,
      media_type: "image/png",
      width,
      height,
      byte_size: copy.byteLength,
    };
    this.blobs.set(sha256, { bytes: copy, ref });
    return structuredClone(ref);
  }

  async readBlobBytes(sha256: Sha256Hex): Promise<Uint8Array> {
    const hit = this.blobs.get(sha256);
    if (!hit) {
      throw new TransportError("not_found", `Blob '${sha256}' not found`, {
        status: 404,
      });
    }
    return new Uint8Array(hit.bytes);
  }

  async listFeedback(
    query?: ListFeedbackQuery
  ): Promise<ListFeedbackResponse> {
    const allItems = [...this.items.values()];

    let pathScoped = allItems;
    if (query?.path) {
      const targetPathFilter = query.path;
      pathScoped = allItems.filter((i) => {
        const t = i.anchor.target;
        const matchTarget =
          (t.kind === "workspace_file" && t.path === targetPathFilter) ||
          (t.kind === "git_diff_entry" &&
            (t.new_path === targetPathFilter ||
              t.old_path === targetPathFilter));
        const matchHint = i.source_hints?.some(
          (h) => h.path === targetPathFilter
        );
        return matchTarget || Boolean(matchHint);
      });
    }

    const trusted = pathScoped.filter((i) => !this.incomingIds.has(i.id));
    const counts: StatusCounts = {
      open: trusted.filter((i) => i.status === "open").length,
      resolved: trusted.filter((i) => i.status === "resolved").length,
      awaiting_review: trusted.filter((i) => i.awaiting_review).length,
      incoming: pathScoped.length - trusted.length,
      total: trusted.length,
    };

    let filtered = query?.include_incoming ? pathScoped : trusted;
    if (query?.status && query.status.length > 0) {
      const set = new Set(query.status);
      filtered = filtered.filter((i) => set.has(i.status));
    }
    if (query?.kind) {
      filtered = filtered.filter((i) => i.anchor.selector.kind === query.kind);
    }
    if (query?.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (i) =>
          i.id.toLowerCase().includes(q) ||
          i.comments.some((m) => m.body.toLowerCase().includes(q))
      );
    }

    filtered.sort((a, b) => a.created_at.localeCompare(b.created_at));
    const totalMatched = filtered.length;
    const offset = query?.offset ?? 0;
    const limit = query?.limit ?? filtered.length;
    const paged = filtered.slice(offset, offset + limit);

    return {
      counts,
      items: paged.map((i) => this.toSummary(i)),
      total_matched: totalMatched,
    };
  }

  async getFeedback(id: ThreadId | string): Promise<FeedbackDetail> {
    return this.toDetail(this.findItemOrThrow(id));
  }

  async createFeedback(
    input: CreateFeedbackRequest
  ): Promise<FeedbackDetail> {
    if (!input.body.trim()) {
      throw new TransportError(
        "validation_error",
        "Feedback comment body must not be empty",
        { status: 400 }
      );
    }

    const now = this.nextIsoTimestamp();
    const id = makeUuid(this.idSeq++);
    const msgId = makeUuid(this.idSeq++);

    const item: FeedbackItem = {
      schema_version: 1,
      id,
      status: "open",
      anchor: structuredClone(input.anchor),
      source_hints: input.source_hints
        ? structuredClone(input.source_hints)
        : [],
      created_at: now,
      updated_at: now,
      comments: [
        {
          id: msgId,
          author: input.author,
          body: input.body,
          created_at: now,
        },
      ],
    };

    this.items.set(id, item);
    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "created",
    });
    return detail;
  }

  async replyFeedback(
    id: ThreadId,
    input: ReplyFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input.expected_etag);

    if (!input.body.trim()) {
      throw new TransportError(
        "validation_error",
        "Reply body must not be empty",
        { status: 400 }
      );
    }

    const now = this.nextIsoTimestamp();
    item.comments.push({
      id: makeUuid(this.idSeq++),
      author: input.author,
      body: input.body,
      created_at: now,
    });
    // Mirrors `FeedbackItem::reply`: user reopens, agent puts it back up for review.
    if (item.status === "resolved") {
      if (input.author === "user") {
        item.status = "open";
        item.awaiting_review = false;
      } else {
        item.awaiting_review = true;
      }
    }
    item.updated_at = now;

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "replied",
    });
    return detail;
  }

  async resolveFeedback(
    id: ThreadId,
    input?: ResolveFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input?.expected_etag);

    const now = this.nextIsoTimestamp();
    const reply = input?.reply?.trim();
    if (reply) {
      item.comments.push({
        id: makeUuid(this.idSeq++),
        author: input?.author ?? "user",
        body: reply,
        created_at: now,
      });
    }
    item.status = "resolved";
    item.awaiting_review = input?.author === "agent";
    item.updated_at = now;

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "resolved",
    });
    return detail;
  }

  async reopenFeedback(
    id: ThreadId,
    input?: ReopenFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input?.expected_etag);

    const now = this.nextIsoTimestamp();
    const reply = input?.reply?.trim();
    if (reply) {
      item.comments.push({
        id: makeUuid(this.idSeq++),
        author: input?.author ?? "user",
        body: reply,
        created_at: now,
      });
    }
    item.status = "open";
    item.awaiting_review = false;
    item.updated_at = now;

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "reopened",
    });
    return detail;
  }

  async deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input?.expected_etag);

    this.items.delete(item.id);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: null,
      action: "deleted",
    });
  }

  async refreshFeedback(_input?: RefreshFeedbackInput): Promise<void> {
    this.emitEvent({ event: "store.updated", action: "refreshed" });
  }

  async adoptFeedback(input: IncomingDecisionRequest): Promise<FeedbackDetail[]> {
    return input.threads.map((ref) => {
      const item = this.findItemOrThrow(ref.id);
      this.assertEtag(item, ref.expected_etag);
      this.incomingIds.delete(item.id);
      const detail = this.toDetail(item);
      this.emitEvent({
        event: "store.updated",
        thread_id: item.id,
        etag: detail.etag,
        action: "adopted",
      });
      return detail;
    });
  }

  async dismissFeedback(input: IncomingDecisionRequest): Promise<void> {
    for (const ref of input.threads) {
      await this.deleteFeedback(ref.id, { expected_etag: ref.expected_etag });
    }
  }

  subscribe(listener: (event: HostEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

const SAMPLE_RS = `//! Sample Rust module used for deterministic anchor and UTF-16 column tests.

use std::collections::BTreeMap;

/// Represents a normalized bounding box in viewport coordinates \`[0.0, 1.0]\`.
#[derive(Debug, Clone, PartialEq)]
pub struct ViewportRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ViewportRect {
    /// Creates a new \`ViewportRect\` after clamping coordinates to \`[0.0, 1.0]\`.
    pub fn clamped(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x: x.clamp(0.0, 1.0),
            y: y.clamp(0.0, 1.0),
            width: width.clamp(0.0, 1.0),
            height: height.clamp(0.0, 1.0),
        }
    }

    /// Computes the normalized area of the bounding box.
    pub fn area(&self) -> f64 {
        self.width * self.height
    }
}

/// Counts status buckets across review threads.
pub fn summarize_statuses(items: &[(&str, usize)]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for (status, delta) in items {
        *counts.entry((*status).to_string()).or_insert(0) += delta;
    }
    // UTF-16 column test: 🚀 rocket emoji occupies 2 UTF-16 code units (4 UTF-8 bytes).
    let label = "Status 🚀 summary";
    debug_assert!(label.encode_utf16().count() > 10);
    counts
}`;

const SAMPLE_MD = `# Architecture

AgentFeedback coordinates human and AI agent review rounds through immutable anchors and ephemeral live re-anchoring.

## Overview

Every thread lives in its own deterministic JSON file under \`.agent-feedback/threads/\` so parallel branches merge cleanly.

| Component | Responsibility | Storage |
| :--- | :--- | :--- |
| \`feedback-domain\` | Canonical types & state machine | In-memory |
| \`feedback-store\` | Locks, \`etag\` CAS, blobs | \`.agent-feedback/\` |
| \`feedback-resolvers\` | Source tracing (\`SyncTeX\`, \`Typst\`) | Ephemeral cache |

### Details

Anchor selectors normalize spatial coordinates using the energy-preserving scaling invariant $E = mc^2$ as a simple inline math check, and support display equations:

$$
\\text{score} = 0.45 \\cdot \\text{prefix} + 0.45 \\cdot \\text{suffix} + 0.10 \\cdot \\text{proximity}
$$

#### Checklist

- Verify \`etag\` optimistic concurrency before mutating a thread.
- Keep \`list_feedback\` free of base64 image payloads.
- Re-anchor shifted text spans dynamically without rewriting thread history.`;

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 200" width="360" height="200">
  <rect width="360" height="200" rx="12" fill="#f6f8fa" stroke="#d0d7de" />
  <rect x="30" y="50" width="110" height="80" rx="8" fill="#0969da" opacity="0.16" stroke="#0969da" />
  <text x="85" y="95" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#1f2328">Viewer</text>
  <rect x="220" y="50" width="110" height="80" rx="8" fill="#1a7f37" opacity="0.16" stroke="#1a7f37" />
  <text x="275" y="95" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#1f2328">Rust Core</text>
  <line x1="140" y1="90" x2="220" y2="90" stroke="#636c76" stroke-width="2" />
</svg>`;

/** Creates a demo `MockMemoryTransport` seeded with v3 2-state sample files & threads. */
export async function createDemoTransport(): Promise<MockMemoryTransport> {
  const transport = new MockMemoryTransport({
    workspaceName: "AgentFeedback Demo (?demo=1)",
    initialTarget: null,
    files: [
      {
        path: "fixtures/artifacts/sample.md",
        content: SAMPLE_MD,
        mediaType: "markdown",
      },
      {
        path: "fixtures/artifacts/sample.rs",
        content: SAMPLE_RS,
        mediaType: "text",
      },
      {
        path: "fixtures/artifacts/sample.svg",
        content: SAMPLE_SVG,
        mediaType: "svg",
      },
    ],
  });

  const t1 = await transport.createFeedback({
    author: "user",
    body: "Clarify that negative widths clamp to 0.0 instead of returning an error.",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.rs",
        media_type: "text",
      },
      selector: {
        kind: "text_range",
        lines: { start_line: 15, end_line: 23 },
        quote: extractTextQuote(SAMPLE_RS, { start_line: 15, end_line: 23 }),
      },
    },
  });
  await transport.resolveFeedback(t1.item.id, {
    author: "agent",
    reply: "Added explicit doc comment explaining `[0.0, 1.0]` clamping.",
    expected_etag: t1.etag,
  });

  await transport.createFeedback({
    author: "user",
    body: "Should the resolver storage column specify `.agent-feedback/.cache/`?",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
      },
      selector: {
        kind: "markdown_block",
        heading_path: ["Architecture", "Overview"],
        block_kind: "table",
        block_ordinal: 4,
        source_lines: { start_line: 9, end_line: 13 },
        quote: extractTextQuote(SAMPLE_MD, { start_line: 9, end_line: 13 }),
      },
    },
  });

  await transport.createFeedback({
    author: "user",
    body: "Increase contrast on the arrow between Viewer and Rust Core.",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.svg",
        media_type: "svg",
      },
      selector: {
        kind: "spatial_region",
        geometry: { kind: "rect", x: 0.38, y: 0.35, w: 0.24, h: 0.22 },
        viewport: { width: 360, height: 200, rotation_deg: 0 },
      },
    },
  });

  return transport;
}
