import type {
  AddressFeedbackRequest,
  AnchorResolution,
  ArtifactContent,
  ArtifactTarget,
  Author,
  BulkResolveRequest,
  BulkResolveResponse,
  CreateFeedbackRequest,
  DeleteFeedbackRequest,
  FeedbackDetail,
  FeedbackItem,
  FeedbackStatus,
  FeedbackSummary,
  GitDiffFileSummary,
  HostEvent,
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
  ThreadMessage,
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import type {
  FeedbackTransport,
  ListGitDiffsQuery,
  ListWorkspaceFilesQuery,
  ReadArtifactOptions,
  RefreshFeedbackInput,
  TransportCapabilities,
  Unsubscribe,
} from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";
import {
  extractSelectorLineSpan,
  extractTextQuote,
} from "../core/selection.js";
import { inferMediaTypeFromPath } from "../core/store.js";
import type { ServerInfoResponse } from "./http-ws.js";

/** Compact pure-TS SHA-256 returning 64 lowercase hex characters (browser + Node safe). */
export function sha256Hex(input: string): Sha256Hex {
  const bytes = new TextEncoder().encode(input);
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

function makeUuid(seq: number): string {
  const hex = seq.toString(16).padStart(12, "0");
  const head = ((0x10000000 + seq * 0x10001) >>> 0)
    .toString(16)
    .padStart(8, "0");
  return `${head}-4000-8000-${hex.slice(0, 4)}${hex.slice(4, 12)}`;
}

export interface MockFileSeed {
  path: SafeRelativePath;
  content: string;
  mediaType?: MediaType;
}

export interface MockMemoryTransportOptions {
  workspaceName?: string;
  initialTarget?: string | null;
  files?: MockFileSeed[];
  allowAgentResolve?: boolean;
}

export class MockMemoryTransport implements FeedbackTransport {
  readonly kind = "mock" as const;
  readonly capabilities: TransportCapabilities = {
    supportsGitDiff: false,
    supportsBlobUpload: true,
    supportsOfflinePatchExport: false,
    supportsResolve: true,
    supportsRefresh: true,
    isReadOnly: false,
  };

  private readonly workspaceName: string;
  private readonly initialTarget: string | null;
  private readonly allowAgentResolve: boolean;
  private readonly files = new Map<
    string,
    { path: string; mediaType: MediaType; content: string; sha256: Sha256Hex }
  >();
  private readonly items = new Map<ThreadId, FeedbackItem>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private idSeq = 1;
  private clockMs = Date.parse("2026-11-30T08:00:00.000Z");

  constructor(options: MockMemoryTransportOptions = {}) {
    this.workspaceName = options.workspaceName ?? "AgentFeedback Demo";
    this.initialTarget = options.initialTarget ?? null;
    this.allowAgentResolve = options.allowAgentResolve ?? false;

    for (const file of options.files ?? []) {
      this.setFileContent(
        file.path,
        file.content,
        file.mediaType ?? inferMediaTypeFromPath(file.path),
        false
      );
    }
  }

  fetchServerInfo(): Promise<ServerInfoResponse> {
    return Promise.resolve({
      workspace_name: this.workspaceName,
      initial_target: this.initialTarget,
      capabilities: { ...this.capabilities },
    });
  }

  setFileContent(
    path: string,
    content: string,
    mediaType = inferMediaTypeFromPath(path),
    emit = true
  ): void {
    this.files.set(path, {
      path,
      mediaType,
      content,
      sha256: sha256Hex(content),
    });
    if (emit) {
      this.emitEvent({ event: "artifact.changed", paths: [path] });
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
      selector.kind === "text_range" ||
      selector.kind === "markdown_block"
    ) {
      const span =
        selector.kind === "text_range"
          ? selector.lines
          : selector.source_lines;
      if (!span) {
        return { status: { kind: "exact" }, confidence: "high" };
      }
      try {
        const currentQuote = extractTextQuote(file.content, span, 0);
        if (currentQuote.exact === selector.quote.exact) {
          return { status: { kind: "exact" }, confidence: "deterministic" };
        }
      } catch {
        // Fall through to quote search
      }
      if (selector.quote.exact && file.content.includes(selector.quote.exact)) {
        const idx = file.content.indexOf(selector.quote.exact);
        const startLine = file.content.slice(0, idx).split("\n").length;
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

  private toDetail(item: FeedbackItem): FeedbackDetail {
    const clone = structuredClone(item);
    return {
      item: clone,
      etag: this.computeEtag(clone),
      resolution: this.resolveAnchor(clone),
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

    const resolution = this.resolveAnchor(item);

    return {
      id: item.id,
      short_id: item.id.slice(0, 8),
      etag: this.computeEtag(item),
      status: item.status,
      severity: item.severity ?? null,
      tags: item.tags ?? [],
      selector_kind: item.anchor.selector.kind,
      target_summary: targetSummary,
      target_path: targetPath,
      best_source_hint: item.source_hints?.[0] ?? null,
      quote_excerpt: quoteExcerpt,
      has_snapshot: false,
      snapshot_rel_path: null,
      message_count: item.messages.length,
      created_by: structuredClone(item.created_by),
      created_at: item.created_at,
      updated_at: item.updated_at,
      drift_status: resolution.status,
    };
  }

  private findItemOrThrow(idOrPrefix: string): FeedbackItem {
    const trimmed = idOrPrefix.trim();
    const direct = this.items.get(trimmed);
    if (direct && !direct.deleted_at) {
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
      if (item.deleted_at) continue;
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
    const activeItems = [...this.items.values()].filter((i) => !i.deleted_at);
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
        size_bytes: new TextEncoder().encode(file.content).length,
        open_count: forFile.filter((i) => i.status === "open").length,
        addressed_count: forFile.filter((i) => i.status === "addressed").length,
        total_count: forFile.length,
      });
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async listGitDiffs(
    _query?: ListGitDiffsQuery
  ): Promise<GitDiffFileSummary[]> {
    return [];
  }

  async readArtifact(
    target: ArtifactTarget,
    _options?: ReadArtifactOptions
  ): Promise<ArtifactContent> {
    if (target.kind !== "workspace_file") {
      throw new TransportError(
        "unsupported",
        `MockMemoryTransport only stores workspace_file targets`,
        { status: 400 }
      );
    }
    const file = this.files.get(target.path);
    if (!file) {
      throw new TransportError("not_found", `File '${target.path}' not found`, {
        status: 404,
      });
    }
    return {
      kind: "text",
      path: file.path,
      media_type: file.mediaType,
      sha256: file.sha256,
      size_bytes: new TextEncoder().encode(file.content).length,
      content: file.content,
      git_head_oid: null,
    };
  }

  blobUrl(sha256: Sha256Hex): string {
    return `/api/blobs/${sha256}`;
  }

  async listFeedback(
    query?: ListFeedbackQuery
  ): Promise<ListFeedbackResponse> {
    const liveItems = [...this.items.values()].filter((i) => !i.deleted_at);

    const counts: StatusCounts = {
      open: liveItems.filter((i) => i.status === "open").length,
      needs_clarification: liveItems.filter(
        (i) => i.status === "needs_clarification"
      ).length,
      addressed: liveItems.filter((i) => i.status === "addressed").length,
      resolved: liveItems.filter((i) => i.status === "resolved").length,
      total: liveItems.length,
    };

    let filtered = liveItems;
    if (query?.status && query.status.length > 0) {
      const set = new Set(query.status);
      filtered = filtered.filter((i) => set.has(i.status));
    }
    if (query?.path) {
      filtered = filtered.filter((i) => {
        const t = i.anchor.target;
        const matchTarget =
          (t.kind === "workspace_file" && t.path === query.path) ||
          (t.kind === "git_diff_entry" && t.new_path === query.path);
        const matchHint = i.source_hints?.some((h) => h.path === query.path);
        return matchTarget || Boolean(matchHint);
      });
    }
    if (query?.kind) {
      filtered = filtered.filter((i) => i.anchor.selector.kind === query.kind);
    }
    if (query?.severity) {
      filtered = filtered.filter((i) => i.severity === query.severity);
    }
    if (query?.tag) {
      filtered = filtered.filter((i) => i.tags?.includes(query.tag!));
    }
    if (query?.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (i) =>
          i.id.toLowerCase().includes(q) ||
          i.messages.some(
            (m) =>
              (m.kind.kind === "comment" &&
                m.kind.body.toLowerCase().includes(q)) ||
              (m.kind.kind === "clarification_requested" &&
                m.kind.question.toLowerCase().includes(q))
          )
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
    if (!input.author.name.trim()) {
      throw new TransportError(
        "validation_error",
        "Author name must not be empty",
        { status: 400 }
      );
    }

    let status: FeedbackStatus;
    if (input.author.kind === "human") {
      if (input.initial_status && input.initial_status !== "open") {
        throw new TransportError(
          "invalid_state_transition",
          "Human threads must start in open",
          { status: 409 }
        );
      }
      status = "open";
    } else {
      status = input.initial_status ?? "needs_clarification";
      if (status !== "needs_clarification" && status !== "open") {
        throw new TransportError(
          "invalid_state_transition",
          "Agent threads must start in needs_clarification or open",
          { status: 409 }
        );
      }
    }

    const now = this.nextIsoTimestamp();
    const id = makeUuid(this.idSeq++);
    const msgId = makeUuid(this.idSeq++);

    const item: FeedbackItem = {
      schema_version: 1,
      id,
      status,
      severity: input.severity ?? null,
      tags: input.tags ? [...input.tags] : [],
      anchor: structuredClone(input.anchor),
      source_hints: input.source_hints ? structuredClone(input.source_hints) : [],
      created_by: structuredClone(input.author),
      created_at: now,
      updated_at: now,
      addressed: null,
      resolved: null,
      deleted_at: null,
      messages: [
        {
          id: msgId,
          author: structuredClone(input.author),
          created_at: now,
          kind: { kind: "comment", body: input.body },
        },
      ],
    };

    this.items.set(id, item);
    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "create",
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
      throw new TransportError("validation_error", "Reply body must not be empty", {
        status: 400,
      });
    }
    if (item.status === "resolved" && input.author.kind === "agent") {
      throw new TransportError(
        "invalid_state_transition",
        "Agents cannot mutate resolved threads",
        { status: 409 }
      );
    }

    const now = this.nextIsoTimestamp();
    const msgId = makeUuid(this.idSeq++);
    let message: ThreadMessage;

    if (input.needs_clarification) {
      if (input.author.kind !== "agent") {
        throw new TransportError(
          "invalid_state_transition",
          "Only agents can request clarification",
          { status: 409 }
        );
      }
      item.status = "needs_clarification";
      item.addressed = null;
      item.resolved = null;
      message = {
        id: msgId,
        author: structuredClone(input.author),
        created_at: now,
        kind: { kind: "clarification_requested", question: input.body },
      };
    } else {
      if (input.author.kind === "human") {
        if (
          item.status === "needs_clarification" ||
          item.status === "addressed" ||
          item.status === "resolved"
        ) {
          item.status = "open";
          item.addressed = null;
          item.resolved = null;
        }
      }
      message = {
        id: msgId,
        author: structuredClone(input.author),
        created_at: now,
        kind: { kind: "comment", body: input.body },
      };
    }

    item.messages.push(message);
    item.updated_at = now;

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: input.needs_clarification ? "request_clarification" : "reply",
    });
    return detail;
  }

  async addressFeedback(
    id: ThreadId,
    input: AddressFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input.expected_etag);

    if (item.status === "resolved") {
      throw new TransportError(
        "invalid_state_transition",
        "Resolved thread must be reopened before addressing",
        { status: 409 }
      );
    }
    if (!input.summary.trim()) {
      throw new TransportError(
        "validation_error",
        "Addressed summary must not be empty",
        { status: 400 }
      );
    }

    const now = this.nextIsoTimestamp();
    const info = {
      summary: input.summary,
      commit_oid: input.commit_oid ?? null,
      artifact_sha256: input.artifact_sha256 ?? null,
      files_touched: input.files_touched ? [...input.files_touched] : [],
      addressed_by: structuredClone(input.author),
      addressed_at: now,
    };

    item.status = "addressed";
    item.addressed = info;
    item.resolved = null;
    item.updated_at = now;
    item.messages.push({
      id: makeUuid(this.idSeq++),
      author: structuredClone(input.author),
      created_at: now,
      kind: { kind: "addressed", info: structuredClone(info) },
    });

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "address",
    });
    return detail;
  }

  async resolveFeedback(
    id: ThreadId,
    input: ResolveFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input.expected_etag);

    if (input.author.kind === "agent" && !this.allowAgentResolve) {
      throw new TransportError(
        "unauthorized_actor",
        "Agents cannot resolve feedback unless allow_agent_resolve is enabled",
        { status: 403 }
      );
    }
    if (item.status === "resolved") {
      throw new TransportError(
        "invalid_state_transition",
        "Thread is already resolved",
        { status: 409 }
      );
    }

    const now = this.nextIsoTimestamp();
    const info = {
      disposition: input.disposition,
      note: input.note ?? null,
      resolved_by: structuredClone(input.author),
      resolved_at: now,
    };

    item.status = "resolved";
    item.addressed = null;
    item.resolved = info;
    item.updated_at = now;
    item.messages.push({
      id: makeUuid(this.idSeq++),
      author: structuredClone(input.author),
      created_at: now,
      kind: { kind: "resolved", info: structuredClone(info) },
    });

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "resolve",
    });
    return detail;
  }

  async bulkResolveFeedback(
    input: BulkResolveRequest
  ): Promise<BulkResolveResponse> {
    if (input.author.kind === "agent" && !this.allowAgentResolve) {
      throw new TransportError(
        "unauthorized_actor",
        "Agents cannot resolve feedback",
        { status: 403 }
      );
    }
    const targetStatus = input.status ?? "addressed";
    const disposition = input.disposition ?? "fixed";
    const targetIds = input.thread_ids ? new Set(input.thread_ids) : null;

    const matching = [...this.items.values()].filter(
      (i) =>
        !i.deleted_at &&
        i.status === targetStatus &&
        (!targetIds || targetIds.has(i.id))
    );

    const resolvedIds: ThreadId[] = [];
    for (const item of matching) {
      await this.resolveFeedback(item.id, {
        author: input.author,
        disposition,
        note: input.note ?? null,
      });
      resolvedIds.push(item.id);
    }

    return {
      resolved_ids: resolvedIds,
      resolved_count: resolvedIds.length,
    };
  }

  async reopenFeedback(
    id: ThreadId,
    input: ReopenFeedbackRequest
  ): Promise<FeedbackDetail> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input.expected_etag);

    if (item.status === "open") {
      throw new TransportError(
        "invalid_state_transition",
        "Thread is already open",
        { status: 409 }
      );
    }
    if (item.status === "resolved" && input.author.kind === "agent") {
      throw new TransportError(
        "invalid_state_transition",
        "Agents cannot reopen resolved threads",
        { status: 409 }
      );
    }

    const now = this.nextIsoTimestamp();
    item.status = "open";
    item.addressed = null;
    item.resolved = null;
    item.updated_at = now;
    item.messages.push({
      id: makeUuid(this.idSeq++),
      author: structuredClone(input.author),
      created_at: now,
      kind: { kind: "reopened", reason: input.reason ?? null },
    });

    const detail = this.toDetail(item);
    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: detail.etag,
      action: "reopen",
    });
    return detail;
  }

  async deleteFeedback(
    id: ThreadId,
    input?: DeleteFeedbackRequest
  ): Promise<void> {
    const item = this.findItemOrThrow(id);
    this.assertEtag(item, input?.expected_etag);

    item.deleted_at = this.nextIsoTimestamp();
    item.updated_at = item.deleted_at;

    this.emitEvent({
      event: "store.updated",
      thread_id: id,
      etag: null,
      action: "delete",
    });
  }

  async refreshFeedback(_input?: RefreshFeedbackInput): Promise<void> {
    this.emitEvent({ event: "store.updated", action: "refresh" });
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamped_area_stays_within_unit_square() {
        let rect = ViewportRect::clamped(0.1, 0.2, 1.5, 0.5);
        assert!((rect.area() - 0.5).abs() < f64::EPSILON);
    }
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

For attention mechanisms and multi-document retrieval context, see [@vaswani2017].

\`\`\`rust
pub struct ArtifactAnchor {
    pub target: ArtifactTarget,
    pub selector: AnchorSelector,
}
\`\`\`

#### Checklist

- Verify \`etag\` optimistic concurrency before mutating a thread.
- Keep \`list_feedback\` free of base64 image payloads.
- Re-anchor shifted text spans dynamically without rewriting thread history.`;

const SAMPLE_PY = `"""Sample Python data processing and throughput summary script."""

from dataclasses import dataclass
from typing import Iterable, List, Tuple


@dataclass(frozen=True)
class BenchmarkPoint:
    """Single throughput observation for a given batch size."""

    batch_size: int
    items_per_second: float
    p95_latency_ms: float


def normalize_throughput(points: Iterable[BenchmarkPoint]) -> List[Tuple[int, float]]:
    """Normalize throughput scores relative to the peak batch observation."""
    collected = list(points)
    if not collected:
        return []
    peak = max(point.items_per_second for point in collected)
    if peak <= 0.0:
        return [(point.batch_size, 0.0) for point in collected]
    return [
        (point.batch_size, round(point.items_per_second / peak, 4))
        for point in collected
    ]`;

/** Creates a demo `MockMemoryTransport` seeded with sample Rust, Markdown, and Python artifacts and threads. */
export async function createDemoTransport(): Promise<MockMemoryTransport> {
  const transport = new MockMemoryTransport({
    workspaceName: "AgentFeedback Demo (?demo=1)",
    initialTarget: "fixtures/artifacts/sample.md",
    files: [
      { path: "fixtures/artifacts/sample.md", content: SAMPLE_MD, mediaType: "markdown" },
      { path: "fixtures/artifacts/sample.rs", content: SAMPLE_RS, mediaType: "text" },
      { path: "fixtures/artifacts/sample.py", content: SAMPLE_PY, mediaType: "text" },
    ],
  });

  const reviewer: Author = { kind: "human", name: "Alex", role: "author" };
  const agent: Author = { kind: "agent", name: "Codex", model: "gpt-5" };

  // 1. Addressed thread on sample.rs
  const t1 = await transport.createFeedback({
    author: reviewer,
    severity: "major",
    body: "Guard negative width/height or document why clamping to 0.0 handles negative coordinates.",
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
  await transport.addressFeedback(t1.item.id, {
    author: agent,
    summary:
      "Verified `f64::clamp(0.0, 1.0)` clamps negative inputs safely to 0.0 and added doc comment clarification.",
    commit_oid: "9f3c21a7e",
    artifact_sha256: sha256Hex(SAMPLE_RS),
    files_touched: ["fixtures/artifacts/sample.rs"],
    expected_etag: t1.etag,
  });

  // 2. Needs clarification thread on sample.md table
  const t2 = await transport.createFeedback({
    author: reviewer,
    severity: "question",
    body: "Should the resolver storage column specify `.agent-feedback/.cache/reanchor.json` explicitly?",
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
  await transport.replyFeedback(t2.item.id, {
    author: agent,
    needs_clarification: true,
    body: "Do you also want `index.json` mentioned in the same cell, or only `reanchor.json`?",
    expected_etag: t2.etag,
  });

  // 3. Open thread on sample.md checklist
  await transport.createFeedback({
    author: reviewer,
    severity: "minor",
    body: "Add a checklist bullet covering UTF-16 column validation for emoji ranges.",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.md",
        media_type: "markdown",
      },
      selector: {
        kind: "markdown_block",
        heading_path: ["Architecture", "Overview", "Details", "Checklist"],
        block_kind: "list_item",
        block_ordinal: 13,
        source_lines: { start_line: 36, end_line: 36 },
        quote: extractTextQuote(SAMPLE_MD, { start_line: 36, end_line: 36 }),
      },
    },
  });

  // 4. Addressed thread on sample.py
  const t4 = await transport.createFeedback({
    author: reviewer,
    severity: "nit",
    body: "Ensure empty iterables return `[]` before calling `max(...)`.",
    anchor: {
      target: {
        kind: "workspace_file",
        path: "fixtures/artifacts/sample.py",
        media_type: "text",
      },
      selector: {
        kind: "text_range",
        lines: { start_line: 18, end_line: 21 },
        quote: extractTextQuote(SAMPLE_PY, { start_line: 18, end_line: 21 }),
      },
    },
  });
  await transport.addressFeedback(t4.item.id, {
    author: agent,
    summary: "Confirmed early `if not collected: return []` guard precedes `max(...)`.",
    commit_oid: "a4b810d",
    files_touched: ["fixtures/artifacts/sample.py"],
    expected_etag: t4.etag,
  });

  return transport;
}
