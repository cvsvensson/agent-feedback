import type {
  ArtifactContent,
  ArtifactTarget,
  AuthorKind,
  CreateFeedbackRequest,
  FeedbackDetail,
  GitDiffFileSummary,
  HostEvent,
  MediaType,
  SafeRelativePath,
  StatusCounts,
  ThreadId,
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import type {
  DraftAnchorInput,
  FeedbackTransport,
  HostReviewState,
  StepDirection,
  TransportCapabilities,
  Unsubscribe,
} from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";

export interface StorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function createSafeStorageAdapter(): StorageAdapter {
  const memory = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      try {
        if (
          typeof globalThis !== "undefined" &&
          "localStorage" in globalThis &&
          globalThis.localStorage
        ) {
          const val = globalThis.localStorage.getItem(key);
          if (val !== null) return val;
        }
      } catch {
        // Restricted sandbox / CSP frames may throw SecurityError.
      }
      return memory.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      memory.set(key, value);
      try {
        if (
          typeof globalThis !== "undefined" &&
          "localStorage" in globalThis &&
          globalThis.localStorage
        ) {
          globalThis.localStorage.setItem(key, value);
        }
      } catch {
        // Keep in-memory fallback silently when storage is blocked.
      }
    },
  };
}

export interface DocumentServerInfo {
  workspace_root?: string;
  workspace_name?: string;
  initial_target?: string | ArtifactTarget | null;
  capabilities?: TransportCapabilities;
}

export interface DocumentUiEffect {
  kind: "scroll_to_thread" | "scroll_to_line";
  threadId?: ThreadId;
  line?: number;
}


export interface DocumentViewerState {
  workspaceName: string;
  workspaceRoot?: string;
  files: WorkspaceFileEntry[];
  diffs: GitDiffFileSummary[];
  target: ArtifactTarget | null;
  content: ArtifactContent | null;
  threadsById: Map<ThreadId, FeedbackDetail>;
  showResolved: boolean;
  revealedResolvedThreadId: ThreadId | null;
  selectedThreadId: ThreadId | null;
  reviewState: HostReviewState | null;
  draftAnchor: DraftAnchorInput | null;
  draftBody: string;
  viewerModeByPath: Record<string, string>;
  hasExplicitInitialTarget: boolean;
  capabilities: TransportCapabilities;
  loading: boolean;
  wsConnected: boolean;
  error: string | null;
}

export function inferMediaTypeFromPath(filePath: string): MediaType {
  const lower = filePath.toLowerCase();
  if (
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".mdx") ||
    lower.endsWith(".qmd")
  ) {
    return "markdown";
  }
  if (lower.endsWith(".pdf")) {
    return "pdf";
  }
  if (lower.endsWith(".svg")) {
    return "svg";
  }
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".bmp")
  ) {
    return "raster_image";
  }
  return "text";
}

export function getTargetKey(target: ArtifactTarget | null): string | null {
  if (!target) return null;
  switch (target.kind) {
    case "workspace_file":
      return `file:${target.path}`;
    case "git_diff_entry":
      return `diff:${target.basis.kind}:${target.new_path}`;
    case "external_artifact":
      return `ext:${target.sha256}`;
  }
}

export function getTargetPath(
  target: ArtifactTarget | null
): SafeRelativePath | null {
  if (!target) return null;
  switch (target.kind) {
    case "workspace_file":
      return target.path;
    case "git_diff_entry":
      return target.new_path;
    case "external_artifact":
      return null;
  }
}

export function targetMatchesAnyPath(
  target: ArtifactTarget | null,
  paths: readonly string[]
): boolean {
  if (!target) return false;
  switch (target.kind) {
    case "workspace_file":
      return paths.includes(target.path);
    case "git_diff_entry":
      return (
        paths.includes(target.new_path) ||
        (target.old_path ? paths.includes(target.old_path) : false)
      );
    case "external_artifact":
      return false;
  }
}

export function targetMatchesDetail(
  activeTarget: ArtifactTarget | null,
  detail: FeedbackDetail
): boolean {
  if (!activeTarget) return false;
  const threadTarget = detail.item.anchor.target;

  if (activeTarget.kind === "workspace_file") {
    return (
      threadTarget.kind === "workspace_file" &&
      threadTarget.path === activeTarget.path
    );
  }

  if (activeTarget.kind === "git_diff_entry") {
    if (threadTarget.kind !== "git_diff_entry") return false;
    const samePath =
      threadTarget.new_path === activeTarget.new_path ||
      (threadTarget.old_path !== undefined &&
        threadTarget.old_path !== null &&
        threadTarget.old_path === activeTarget.new_path);
    return samePath && threadTarget.basis.kind === activeTarget.basis.kind;
  }

  return (
    threadTarget.kind === "external_artifact" &&
    threadTarget.sha256 === activeTarget.sha256
  );
}

function parseInitialTargetInput(
  raw: string | ArtifactTarget | null | undefined,
  files: readonly WorkspaceFileEntry[]
): ArtifactTarget | null {
  if (!raw) return null;
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as ArtifactTarget;
      if (parsed && typeof parsed === "object" && "kind" in parsed) {
        return parsed;
      }
    } catch {
      // Treat as workspace path below.
    }
  }
  const known = files.find((f) => f.path === trimmed);
  return {
    kind: "workspace_file",
    path: trimmed,
    media_type: known?.media_type ?? inferMediaTypeFromPath(trimmed),
  };
}

/** Accepted resolved threads; hidden unless resolved comments are shown. */
function isHiddenWhenResolvedOff(detail: FeedbackDetail): boolean {
  return detail.item.status === "resolved" && !detail.item.awaiting_review;
}

export class DocumentViewerStore {
  private readonly transport: FeedbackTransport;
  private readonly listeners = new Set<(state: DocumentViewerState) => void>();
  private readonly effectListeners = new Set<
    (effect: DocumentUiEffect) => void
  >();
  private unsubscribeHost: Unsubscribe[] = [];
  private refreshSeq = 0;
  private openSeq = 0;
  private disposed = false;
  private state: DocumentViewerState;

  constructor(
    transport: FeedbackTransport,
    options?: {
      workspaceName?: string;
      showResolved?: boolean;
    }
  ) {
    this.transport = transport;
    this.state = {
      workspaceName: options?.workspaceName ?? "Workspace",
      workspaceRoot: undefined,
      files: [],
      diffs: [],
      target: null,
      content: null,
      threadsById: new Map(),
      showResolved: options?.showResolved ?? false,
      revealedResolvedThreadId: null,
      selectedThreadId: null,
      reviewState: null,
      draftAnchor: null,
      draftBody: "",
      viewerModeByPath: {},
      hasExplicitInitialTarget: false,
      capabilities: { ...transport.capabilities },
      loading: false,
      wsConnected: false,
      error: null,
    };
  }

  getSnapshot(): DocumentViewerState {
    return this.state;
  }

  subscribe(listener: (state: DocumentViewerState) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeEffects(listener: (effect: DocumentUiEffect) => void): Unsubscribe {
    this.effectListeners.add(listener);
    return () => {
      this.effectListeners.delete(listener);
    };
  }

  private emitEffect(effect: DocumentUiEffect): void {
    for (const listener of this.effectListeners) {
      listener(effect);
    }
  }

  private setState(patch: Partial<DocumentViewerState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  setWsConnected(connected: boolean): void {
    if (this.state.wsConnected !== connected) {
      this.setState({ wsConnected: connected });
    }
  }

  clearError(): void {
    if (this.state.error !== null) {
      this.setState({ error: null });
    }
  }

  private captureError(err: unknown): void {
    const message =
      err instanceof TransportError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    this.setState({ error: message, loading: false });
  }

  setShowResolved(show: boolean): void {
    if (this.state.showResolved === show) return;
    let nextSelected = this.state.selectedThreadId;
    if (!show && nextSelected) {
      const selected = this.state.threadsById.get(nextSelected);
      if (selected && isHiddenWhenResolvedOff(selected)) {
        nextSelected = null;
      }
    }
    this.setState({
      showResolved: show,
      revealedResolvedThreadId: null,
      selectedThreadId: nextSelected,
    });
  }

  setReviewState(reviewState: HostReviewState | null): void {
    this.setState({ reviewState });
  }

  toggleShowResolved(): boolean {
    const next = !this.state.showResolved;
    this.setShowResolved(next);
    return next;
  }

  setViewerMode(path: string, mode: string): void {
    this.setState({
      viewerModeByPath: {
        ...this.state.viewerModeByPath,
        [path]: mode,
      },
    });
  }

  getViewerMode(path: string | null): string | undefined {
    if (!path) return undefined;
    return this.state.viewerModeByPath[path];
  }

  setDraftAnchor(draft: DraftAnchorInput | null): void {
    const sameAnchor =
      draft !== null &&
      this.state.draftAnchor !== null &&
      getTargetKey(draft.target) === getTargetKey(this.state.draftAnchor.target) &&
      JSON.stringify(draft.selector) ===
        JSON.stringify(this.state.draftAnchor.selector);

    this.setState({
      draftAnchor: draft,
      draftBody: sameAnchor ? this.state.draftBody : "",
      selectedThreadId: draft ? null : this.state.selectedThreadId,
    });
  }

  setDraftBody(body: string): void {
    this.setState({ draftBody: body });
  }

  getAllTargetThreads(): FeedbackDetail[] {
    const active = this.state.target;
    if (!active) return [];
    const matches: FeedbackDetail[] = [];
    for (const detail of this.state.threadsById.values()) {
      if (targetMatchesDetail(active, detail)) {
        matches.push(detail);
      }
    }
    matches.sort((a, b) => {
      const timeCmp = a.item.created_at.localeCompare(b.item.created_at);
      return timeCmp !== 0 ? timeCmp : a.item.id.localeCompare(b.item.id);
    });
    return matches;
  }

  /** Threads with markers in the document; an Incoming thread is shown only while selected. */
  getVisibleTargetThreads(): FeedbackDetail[] {
    const { selectedThreadId, revealedResolvedThreadId, showResolved } = this.state;
    return this.getAllTargetThreads().filter((d) =>
      d.item.incoming
        ? d.item.id === selectedThreadId
        : showResolved ||
          !isHiddenWhenResolvedOff(d) ||
          d.item.id === revealedResolvedThreadId
    );
  }

  getDocumentCounts(): StatusCounts {
    let open = 0;
    let resolved = 0;
    let awaitingReview = 0;
    let incoming = 0;
    for (const d of this.getAllTargetThreads()) {
      if (d.item.incoming) incoming += 1;
      else if (d.item.status === "open") open += 1;
      else resolved += 1;
      if (d.item.awaiting_review && !d.item.incoming) awaitingReview += 1;
    }
    return {
      open,
      resolved,
      awaiting_review: awaitingReview,
      incoming,
      total: open + resolved,
    };
  }

  /** Stepping stays among Incoming threads while one is selected, and among the shown others otherwise. */
  private stepList(threadId: ThreadId | null): FeedbackDetail[] {
    const current = threadId ? this.state.threadsById.get(threadId) : undefined;
    if (current?.item.incoming) {
      return this.getAllTargetThreads().filter((d) => d.item.incoming);
    }
    return this.getVisibleTargetThreads().filter((d) => !d.item.incoming);
  }

  getSelectedThreadDetail(): FeedbackDetail | null {
    if (!this.state.selectedThreadId) return null;
    return this.state.threadsById.get(this.state.selectedThreadId) ?? null;
  }

  async boot(options?: {
    initialTarget?: ArtifactTarget | string | null;
    serverInfo?: DocumentServerInfo;
  }): Promise<void> {
    this.unsubscribeAll();
    this.unsubscribeHost = [
      this.transport.subscribe((event) => {
        void this.handleHostEvent(event);
      }),
    ];
    const onSelect = this.transport.onSelectThreadRequest?.((threadId) => {
      void this.selectThread(threadId, { scroll: true });
    });
    const onReview = this.transport.onReviewState?.((reviewState) => {
      this.setReviewState(reviewState);
    });
    if (onSelect) this.unsubscribeHost.push(onSelect);
    if (onReview) this.unsubscribeHost.push(onReview);

    if (options?.serverInfo) {
      this.setState({
        workspaceName:
          options.serverInfo.workspace_name ?? this.state.workspaceName,
        workspaceRoot:
          options.serverInfo.workspace_root ?? this.state.workspaceRoot,
        capabilities:
          options.serverInfo.capabilities ?? this.state.capabilities,
      });
    }

    const rawInitial =
      options?.initialTarget ?? options?.serverInfo?.initial_target ?? null;
    const hasExplicitInitial = Boolean(rawInitial);
    this.setState({
      hasExplicitInitialTarget: hasExplicitInitial,
      loading: true,
      error: null,
    });

    try {
      // Only fetch file/diff catalog in standalone mode without an explicit target,
      // or when non-vscode needs file type lookup.
      if (!hasExplicitInitial) {
        await this.refreshWorkspaceCatalog();
      }

      const resolvedTarget = parseInitialTargetInput(
        rawInitial,
        this.state.files
      );
      if (resolvedTarget) {
        await this.selectTarget(resolvedTarget);
      } else if (this.state.files.length > 0) {
        const firstActive =
          this.state.files.find((f) => f.open_count > 0) ??
          this.state.files[0]!;
        await this.openEntry(firstActive);
      } else if (this.state.diffs.length > 0) {
        await this.openDiffEntry(this.state.diffs[0]!);
      }
      this.setState({ loading: false });
    } catch (err) {
      this.captureError(err);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeAll();
    this.listeners.clear();
    this.effectListeners.clear();
  }

  private unsubscribeAll(): void {
    for (const unsubscribe of this.unsubscribeHost) unsubscribe();
    this.unsubscribeHost = [];
  }

  async refreshWorkspaceCatalog(): Promise<void> {
    const [files, diffs] = await Promise.all([
      this.transport.listWorkspaceFiles().catch(() => [] as WorkspaceFileEntry[]),
      this.state.capabilities.supportsGitDiff
        ? this.transport.listGitDiffs().catch(() => [] as GitDiffFileSummary[])
        : Promise.resolve([] as GitDiffFileSummary[]),
    ]);
    if (!this.disposed) {
      this.setState({ files, diffs });
    }
  }

  async refreshTargetThreads(): Promise<void> {
    const target = this.state.target;
    if (!target) return;
    const seq = ++this.refreshSeq;

    const path = getTargetPath(target);
    const response = await this.transport.listFeedback({
      path: path ?? undefined,
      limit: 500,
      include_incoming: true,
    });
    if (seq !== this.refreshSeq || this.disposed) return;

    const idsToLoad = new Set<ThreadId>();
    for (const summary of response.items) {
      if (!path) {
        // External artifact fallback
        if (
          target.kind === "external_artifact" &&
          summary.target_summary.includes(target.display_name)
        ) {
          idsToLoad.add(summary.id);
        }
      } else {
        idsToLoad.add(summary.id);
      }
    }

    const nextMap = new Map<ThreadId, FeedbackDetail>();
    if (idsToLoad.size > 0) {
      const fetched = await Promise.all(
        [...idsToLoad].map(async (id) => {
          try {
            return await this.transport.getFeedback(id);
          } catch {
            return null;
          }
        })
      );
      for (const detail of fetched) {
        if (detail && targetMatchesDetail(target, detail)) {
          nextMap.set(detail.item.id, detail);
        }
      }
    }

    if (seq !== this.refreshSeq || this.disposed) return;

    let selectedId = this.state.selectedThreadId;
    if (selectedId && !nextMap.has(selectedId)) {
      selectedId = null;
    }
    let revealedId = this.state.revealedResolvedThreadId;
    if (revealedId && !nextMap.has(revealedId)) {
      revealedId = null;
    }

    this.setState({
      threadsById: nextMap,
      selectedThreadId: selectedId,
      revealedResolvedThreadId: revealedId,
    });
  }

  async openEntry(entry: WorkspaceFileEntry): Promise<void> {
    await this.selectTarget({
      kind: "workspace_file",
      path: entry.path,
      media_type: entry.media_type,
    });
  }

  async openDiffEntry(entry: GitDiffFileSummary): Promise<void> {
    await this.selectTarget({
      kind: "git_diff_entry",
      new_path: entry.new_path,
      old_path: entry.old_path ?? null,
      change_kind: entry.change_kind,
      basis: entry.basis,
      media_type: entry.media_type,
    });
  }

  async openPath(
    path: string,
    options?: { line?: number }
  ): Promise<void> {
    const known = this.state.files.find((f) => f.path === path);
    const mediaType = known?.media_type ?? inferMediaTypeFromPath(path);
    await this.selectTarget({
      kind: "workspace_file",
      path,
      media_type: mediaType,
    });
    if (options?.line !== undefined) {
      this.emitEffect({ kind: "scroll_to_line", line: options.line });
    }
  }

  async selectTarget(target: ArtifactTarget): Promise<void> {
    const seq = ++this.openSeq;
    const prevKey = getTargetKey(this.state.target);
    const nextKey = getTargetKey(target);
    const isSame = prevKey === nextKey && this.state.content !== null;

    this.setState({
      target,
      loading: !isSame,
      error: null,
      selectedThreadId: isSame ? this.state.selectedThreadId : null,
      revealedResolvedThreadId: isSame ? this.state.revealedResolvedThreadId : null,
      draftAnchor: isSame ? this.state.draftAnchor : null,
      draftBody: isSame ? this.state.draftBody : "",
    });

    try {
      const content = await this.transport.readArtifact(target);
      if (seq !== this.openSeq || this.disposed) return;

      const enrichedTarget: ArtifactTarget =
        target.kind === "workspace_file" && content.kind === "text"
          ? {
              ...target,
              sha256: content.sha256,
              git_head_oid: content.git_head_oid ?? target.git_head_oid,
            }
          : target.kind === "workspace_file" && content.kind === "binary"
            ? {
                ...target,
                sha256: content.sha256,
              }
            : target;

      this.setState({
        target: enrichedTarget,
        content,
        loading: false,
      });
      await this.refreshTargetThreads();
    } catch (err) {
      if (seq === this.openSeq) {
        this.captureError(err);
      }
    }
  }

  async selectThread(
    threadId: ThreadId | null,
    options?: { scroll?: boolean }
  ): Promise<FeedbackDetail | null> {
    if (!threadId) {
      this.setState({
        selectedThreadId: null,
        revealedResolvedThreadId: null,
      });
      return null;
    }

    this.setState({
      selectedThreadId: threadId,
      draftAnchor: null,
      draftBody: "",
      error: null,
    });

    try {
      const detail = await this.transport.getFeedback(threadId);
      if (this.disposed) return null;

      const nextMap = new Map(this.state.threadsById);
      nextMap.set(detail.item.id, detail);

      const revealedResolvedThreadId =
        detail.item.status === "resolved" && !this.state.showResolved
          ? detail.item.id
          : null;

      this.setState({
        threadsById: nextMap,
        revealedResolvedThreadId,
      });

      if (options?.scroll ?? true) {
        this.emitEffect({ kind: "scroll_to_thread", threadId: detail.item.id });
      }
      return detail;
    } catch (err) {
      this.captureError(err);
      return null;
    }
  }

  getReviewPosition(threadId: ThreadId): { index: number; total: number } | null {
    const hostState = this.state.reviewState;
    if (
      hostState &&
      hostState.total > 0 &&
      (!hostState.threadId || hostState.threadId === threadId)
    ) {
      return { index: hostState.index, total: hostState.total };
    }
    const list = this.stepList(threadId);
    const idx = list.findIndex((d) => d.item.id === threadId);
    if (idx < 0) return null;
    return { index: idx + 1, total: list.length };
  }

  /** Steps in the host's review order while it reports one, and among this document's threads otherwise. */
  async stepThread(
    direction: StepDirection,
    currentThreadId: ThreadId | null
  ): Promise<void> {
    if (currentThreadId && this.transport.stepThread && (this.state.reviewState?.total ?? 0) > 0) {
      this.transport.stepThread(direction, currentThreadId);
      return;
    }
    const visible = this.stepList(currentThreadId);
    if (visible.length === 0) return;

    const curIdx = visible.findIndex((d) => d.item.id === currentThreadId);
    let nextIdx: number;
    if (curIdx >= 0) {
      nextIdx =
        direction === "next"
          ? (curIdx + 1) % visible.length
          : (curIdx - 1 + visible.length) % visible.length;
    } else {
      nextIdx = direction === "next" ? 0 : visible.length - 1;
    }
    await this.selectThread(visible[nextIdx]!.item.id, { scroll: true });
  }

  async cycleOpenThread(): Promise<FeedbackDetail | null> {
    return this.cycleThreadAmong((d) => !d.item.incoming && d.item.status === "open");
  }

  async cycleReviewThread(): Promise<FeedbackDetail | null> {
    return this.cycleThreadAmong((d) => !d.item.incoming && Boolean(d.item.awaiting_review));
  }

  async cycleIncomingThread(): Promise<FeedbackDetail | null> {
    return this.cycleThreadAmong((d) => Boolean(d.item.incoming));
  }

  private async cycleThreadAmong(
    include: (detail: FeedbackDetail) => boolean
  ): Promise<FeedbackDetail | null> {
    // Positioned among all threads, so the current one may itself no longer match.
    const all = this.getAllTargetThreads();
    const curIdx = all.findIndex((d) => d.item.id === this.state.selectedThreadId);
    const next = all.slice(curIdx + 1).find(include) ?? all.find(include);
    if (!next) return null;
    return this.selectThread(next.item.id, { scroll: true });
  }

  async createThread(
    draft: DraftAnchorInput,
    body: string
  ): Promise<FeedbackDetail | null> {
    const trimmed = body.trim();
    if (!trimmed) {
      this.setState({ error: "Comment body must not be empty." });
      return null;
    }

    this.setState({ error: null });
    try {
      const selector = structuredClone(draft.selector);

      if (selector.kind === "spatial_region") {
        if (draft.snapshotBytes && draft.snapshotBytes.byteLength > 0) {
          selector.snapshot = await this.transport.uploadBlob(
            draft.snapshotBytes,
            draft.snapshotMeta
              ? {
                  width: draft.snapshotMeta.width,
                  height: draft.snapshotMeta.height,
                  mediaType: "image/png",
                }
              : undefined
          );
        }
        if (
          draft.contextSnapshotBytes &&
          draft.contextSnapshotBytes.byteLength > 0
        ) {
          selector.context_snapshot = await this.transport.uploadBlob(
            draft.contextSnapshotBytes,
            draft.contextSnapshotMeta
              ? {
                  width: draft.contextSnapshotMeta.width,
                  height: draft.contextSnapshotMeta.height,
                  mediaType: "image/png",
                }
              : undefined
          );
        }
      }

      const request: CreateFeedbackRequest = {
        anchor: {
          target: draft.target,
          selector,
        },
        body: trimmed,
        author: "user",
        source_hints: draft.sourceHints,
      };
      const detail = await this.transport.createFeedback(request);

      const nextMap = new Map(this.state.threadsById);
      nextMap.set(detail.item.id, detail);

      this.setState({
        threadsById: nextMap,
        selectedThreadId: null,
        draftAnchor: null,
        draftBody: "",
      });

      await this.refreshTargetThreads();
      return detail;
    } catch (err) {
      this.captureError(err);
      return null;
    }
  }

  async replyThread(
    threadId: ThreadId,
    body: string,
    author: AuthorKind = "user"
  ): Promise<FeedbackDetail | null> {
    const trimmed = body.trim();
    if (!trimmed) {
      this.setState({ error: "Reply body must not be empty." });
      return null;
    }
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const updated = await this.transport.replyFeedback(threadId, {
        body: trimmed,
        author,
        expected_etag: existing?.etag ?? null,
      });
      await this.commitThreadUpdate(updated);
      return updated;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return null;
    }
  }

  async resolveThread(
    threadId: ThreadId,
    reply?: string | null,
    author: AuthorKind = "user"
  ): Promise<FeedbackDetail | null> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const accepting = Boolean(existing?.item.awaiting_review);
      // An accepted thread stays shown so the review can step on from it. It is
      // revealed before the request because the store event can arrive first.
      if (accepting && this.state.selectedThreadId === threadId) {
        this.setState({ revealedResolvedThreadId: threadId });
      }
      const updated = await this.transport.resolveFeedback(threadId, {
        reply: reply?.trim() ? reply.trim() : null,
        author,
        expected_etag: existing?.etag ?? null,
      });
      await this.commitThreadUpdate(updated);
      if (
        !accepting &&
        !this.state.showResolved &&
        this.state.selectedThreadId === threadId
      ) {
        this.setState({ selectedThreadId: null, revealedResolvedThreadId: null });
      }
      return updated;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return null;
    }
  }

  async reopenThread(
    threadId: ThreadId,
    reply?: string | null,
    author: AuthorKind = "user"
  ): Promise<FeedbackDetail | null> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const updated = await this.transport.reopenFeedback(threadId, {
        reply: reply?.trim() ? reply.trim() : null,
        author,
        expected_etag: existing?.etag ?? null,
      });
      if (this.state.revealedResolvedThreadId === threadId) {
        this.setState({ revealedResolvedThreadId: null });
      }
      await this.commitThreadUpdate(updated);
      return updated;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return null;
    }
  }

  async deleteThread(threadId: ThreadId): Promise<boolean> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      await this.transport.deleteFeedback(threadId, {
        expected_etag: existing?.etag ?? null,
      });
      this.forgetThread(threadId);
      await this.refreshTargetThreads();
      return true;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return false;
    }
  }

  /** Use: the thread stays selected and behaves like any other from now on. */
  async adoptThread(threadId: ThreadId): Promise<FeedbackDetail | null> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const [updated] = await this.transport.adoptFeedback({
        threads: [{ id: threadId, expected_etag: existing?.etag ?? null }],
      });
      if (updated) await this.commitThreadUpdate(updated);
      return updated ?? null;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return null;
    }
  }

  async dismissThread(threadId: ThreadId): Promise<boolean> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      await this.transport.dismissFeedback({
        threads: [{ id: threadId, expected_etag: existing?.etag ?? null }],
      });
      this.forgetThread(threadId);
      await this.refreshTargetThreads();
      return true;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return false;
    }
  }

  private forgetThread(threadId: ThreadId): void {
    const nextMap = new Map(this.state.threadsById);
    nextMap.delete(threadId);
    this.setState({
      threadsById: nextMap,
      selectedThreadId:
        this.state.selectedThreadId === threadId ? null : this.state.selectedThreadId,
      revealedResolvedThreadId:
        this.state.revealedResolvedThreadId === threadId
          ? null
          : this.state.revealedResolvedThreadId,
    });
  }

  private async ensureDetail(threadId: ThreadId): Promise<FeedbackDetail | null> {
    const cached = this.state.threadsById.get(threadId);
    if (cached) return cached;
    try {
      const fetched = await this.transport.getFeedback(threadId);
      const nextMap = new Map(this.state.threadsById);
      nextMap.set(fetched.item.id, fetched);
      this.setState({ threadsById: nextMap });
      return fetched;
    } catch {
      return null;
    }
  }

  private async commitThreadUpdate(detail: FeedbackDetail): Promise<void> {
    const nextMap = new Map(this.state.threadsById);
    nextMap.set(detail.item.id, detail);
    this.setState({ threadsById: nextMap });
    await this.refreshTargetThreads();
  }

  private async handleMutationError(
    threadId: ThreadId,
    err: unknown
  ): Promise<void> {
    if (err instanceof TransportError && err.code === "etag_conflict") {
      try {
        const latest = await this.transport.getFeedback(threadId);
        const nextMap = new Map(this.state.threadsById);
        nextMap.set(latest.item.id, latest);
        this.setState({ threadsById: nextMap });
      } catch {
        // Ignore if thread was deleted concurrently.
      }
    }
    this.captureError(err);
  }

  async handleHostEvent(event: HostEvent): Promise<void> {
    if (this.disposed) return;

    try {
      switch (event.event) {
        case "store.updated": {
          if (event.thread_id) {
            const cached = this.state.threadsById.get(event.thread_id);
            if (event.action === "deleted") {
              const nextMap = new Map(this.state.threadsById);
              nextMap.delete(event.thread_id);
              this.setState({
                threadsById: nextMap,
                selectedThreadId:
                  this.state.selectedThreadId === event.thread_id
                    ? null
                    : this.state.selectedThreadId,
                revealedResolvedThreadId:
                  this.state.revealedResolvedThreadId === event.thread_id
                    ? null
                    : this.state.revealedResolvedThreadId,
              });
            } else if (!event.etag || !cached || cached.etag !== event.etag) {
              try {
                const detail = await this.transport.getFeedback(event.thread_id);
                if (targetMatchesDetail(this.state.target, detail)) {
                  const nextMap = new Map(this.state.threadsById);
                  nextMap.set(detail.item.id, detail);
                  this.setState({ threadsById: nextMap });
                }
              } catch {
                const nextMap = new Map(this.state.threadsById);
                nextMap.delete(event.thread_id);
                this.setState({
                  threadsById: nextMap,
                  selectedThreadId:
                    this.state.selectedThreadId === event.thread_id
                      ? null
                      : this.state.selectedThreadId,
                  revealedResolvedThreadId:
                    this.state.revealedResolvedThreadId === event.thread_id
                      ? null
                      : this.state.revealedResolvedThreadId,
                });
              }
            }
          }
          await this.refreshTargetThreads();
          if (!this.state.hasExplicitInitialTarget) {
            await this.refreshWorkspaceCatalog();
          }
          break;
        }

        case "artifact.changed": {
          if (!this.state.hasExplicitInitialTarget) {
            await this.refreshWorkspaceCatalog();
          }
          if (targetMatchesAnyPath(this.state.target, event.paths)) {
            const target = this.state.target!;
            const content = await this.transport.readArtifact(target);
            const enrichedTarget: ArtifactTarget =
              target.kind === "workspace_file" &&
              (content.kind === "text" || content.kind === "binary")
                ? { ...target, sha256: content.sha256 }
                : target;
            this.setState({
              target: enrichedTarget,
              content,
            });
            await this.refreshTargetThreads();
          }
          break;
        }

        case "git.changed": {
          if (!this.state.hasExplicitInitialTarget) {
            await this.refreshWorkspaceCatalog();
          }
          if (this.state.target?.kind === "git_diff_entry") {
            const content = await this.transport.readArtifact(this.state.target);
            this.setState({ content });
            await this.refreshTargetThreads();
          }
          break;
        }
      }
    } catch (err) {
      this.captureError(err);
    }
  }
}
