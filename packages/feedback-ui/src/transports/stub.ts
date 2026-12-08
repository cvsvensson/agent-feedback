import type {
  ArtifactContent,
  ArtifactTarget,
  FeedbackDetail,
  FeedbackItem,
  FeedbackSummary,
  HostEvent,
  ListFeedbackResponse,
  ThreadId,
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import {
  type FeedbackTransport,
  TransportError,
  type Unsubscribe,
} from "@agent-feedback/protocol";
import { inferMediaTypeFromPath } from "../core/store.js";

let version = 0;

/** A thread on the whole of `path`, open and created by the user unless `patch` says otherwise. */
export function stubThread(
  id: ThreadId,
  path: string,
  patch: Partial<FeedbackItem> = {}
): FeedbackDetail {
  const created_at = patch.created_at ?? "2026-01-01T00:00:00Z";
  return {
    etag: String(++version).padStart(64, "0"),
    item: {
      schema_version: 1,
      id,
      status: "open",
      anchor: {
        target: { kind: "workspace_file", path, media_type: inferMediaTypeFromPath(path) },
        selector: { kind: "whole_artifact" },
      },
      created_at,
      updated_at: created_at,
      comments: [{ id: `${id}-1`, author: "user", body: "Comment", created_at }],
      ...patch,
    },
  };
}

/**
 * A transport for tests. Reads serve `files` (path to text) and `threads`; a mutation of a
 * thread returns it from `threads` as it stands, so a test first sets the state the server
 * would have after the call. `on` overrides any method, and `calls` records every call.
 */
export class StubTransport implements FeedbackTransport {
  readonly capabilities = {
    supportsBlobUpload: true,
    supportsResolve: true,
    supportsRefresh: true,
    isReadOnly: false,
  };
  readonly calls: Array<{ method: string; args: any[] }> = [];
  readonly files: Map<string, string>;
  readonly threads: Map<ThreadId, FeedbackDetail>;
  on: Partial<FeedbackTransport> = {};
  private readonly listeners = new Set<(event: HostEvent) => void>();

  constructor(files: Record<string, string> = {}, threads: FeedbackDetail[] = []) {
    this.files = new Map(Object.entries(files));
    this.threads = new Map(threads.map((d) => [d.item.id, d]));
  }

  /** Sends a host event and waits until the store has handled it. */
  emit(event: HostEvent): Promise<void> {
    for (const listener of this.listeners) listener(event);
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Sets a thread's state and announces the change, as the server does. */
  update(detail: FeedbackDetail): Promise<void> {
    this.threads.set(detail.item.id, detail);
    return this.emit({ event: "store.updated", thread_id: detail.item.id, etag: detail.etag });
  }

  private call<T>(method: keyof FeedbackTransport, args: unknown[], fallback: () => T): T {
    this.calls.push({ method, args });
    const override = this.on[method] as ((...a: unknown[]) => T) | undefined;
    return override ? override(...args) : fallback();
  }

  private thread(id: ThreadId): FeedbackDetail {
    const detail = this.threads.get(id);
    if (!detail) throw new TransportError("not_found", `Thread '${id}' not found`);
    return detail;
  }

  private unscripted(method: string): never {
    throw new TransportError("unsupported", `StubTransport.${method} is not scripted`);
  }

  async listWorkspaceFiles(...args: unknown[]): Promise<WorkspaceFileEntry[]> {
    return this.call("listWorkspaceFiles", args, () =>
      [...this.files].map(([path, content]) => ({
        path,
        media_type: inferMediaTypeFromPath(path),
        size_bytes: content.length,
        open_count: 0,
        resolved_count: 0,
        total_count: 0,
      }))
    );
  }

  async readArtifact(target: ArtifactTarget): Promise<ArtifactContent> {
    return this.call("readArtifact", [target], () => {
      const path = target.kind === "workspace_file" ? target.path : "";
      const content = this.files.get(path);
      if (content === undefined) throw new TransportError("not_found", `No file '${path}'`);
      return {
        kind: "text",
        path,
        media_type: inferMediaTypeFromPath(path),
        sha256: "0".repeat(64),
        size_bytes: content.length,
        content,
      };
    });
  }

  async readArtifactBytes(...args: unknown[]): Promise<never> {
    return this.call("readArtifactBytes", args, () => this.unscripted("readArtifactBytes"));
  }

  blobUrl(sha256: string): string {
    return `blob/${sha256}`;
  }

  async uploadBlob(...args: unknown[]): Promise<never> {
    return this.call("uploadBlob", args, () => this.unscripted("uploadBlob"));
  }

  async listFeedback(...args: unknown[]): Promise<ListFeedbackResponse> {
    return this.call("listFeedback", args, () => ({
      counts: { open: 0, resolved: 0, awaiting_review: 0, total: 0 },
      items: [...this.threads.keys()].map((id) => ({ id }) as FeedbackSummary),
      total_matched: this.threads.size,
    }));
  }

  async getFeedback(id: ThreadId): Promise<FeedbackDetail> {
    return this.call("getFeedback", [id], () => this.thread(id));
  }

  async createFeedback(...args: unknown[]): Promise<never> {
    return this.call("createFeedback", args, () => this.unscripted("createFeedback"));
  }

  async replyFeedback(id: ThreadId, ...rest: unknown[]): Promise<FeedbackDetail> {
    return this.call("replyFeedback", [id, ...rest], () => this.thread(id));
  }

  async resolveFeedback(id: ThreadId, ...rest: unknown[]): Promise<FeedbackDetail> {
    return this.call("resolveFeedback", [id, ...rest], () => this.thread(id));
  }

  async reopenFeedback(id: ThreadId, ...rest: unknown[]): Promise<FeedbackDetail> {
    return this.call("reopenFeedback", [id, ...rest], () => this.thread(id));
  }

  async deleteFeedback(...args: unknown[]): Promise<void> {
    return this.call("deleteFeedback", args, () => undefined);
  }

  async adoptFeedback(input: { threads: Array<{ id: ThreadId }> }): Promise<FeedbackDetail[]> {
    return this.call("adoptFeedback", [input], () => input.threads.map((t) => this.thread(t.id)));
  }

  async dismissFeedback(...args: unknown[]): Promise<void> {
    return this.call("dismissFeedback", args, () => undefined);
  }

  subscribe(listener: (event: HostEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
