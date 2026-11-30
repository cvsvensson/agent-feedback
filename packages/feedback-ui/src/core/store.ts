import type {
  ArtifactContent,
  ArtifactTarget,
  Author,
  BulkResolveResponse,
  CreateFeedbackRequest,
  FeedbackDetail,
  FeedbackStatus,
  FeedbackSummary,
  HostEvent,
  MediaType,
  ResolutionDisposition,
  SafeRelativePath,
  Severity,
  StatusCounts,
  ThreadId,
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import type {
  DraftAnchorInput,
  FeedbackTransport,
  TransportCapabilities,
  Unsubscribe,
} from "@agent-feedback/protocol";
import { TransportError } from "@agent-feedback/protocol";

export type ThemePreference = "system" | "dark" | "light";
export type StatusFilter = "all" | FeedbackStatus;
export type SidebarTab = "files" | "threads";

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
        // Safari `file://` or restricted sandboxes throw SecurityError.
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

export interface StudioServerInfo {
  workspace_name?: string;
  initial_target?: string | null;
  capabilities?: TransportCapabilities;
}

export interface KeyModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface KeyShortcutResult {
  handled: boolean;
  action?:
    | "close_draft"
    | "next_thread"
    | "prev_thread"
    | "approve_and_advance"
    | "focus_reply";
  threadId?: ThreadId;
  promise?: Promise<void>;
}

export interface StudioUiEffect {
  kind: "scroll_to_thread" | "scroll_to_line" | "focus_reply";
  threadId?: ThreadId;
  line?: number;
}

export interface StudioState {
  workspaceName: string;
  files: WorkspaceFileEntry[];
  selectedTarget: ArtifactTarget | null;
  activeContent: ArtifactContent | null;
  summaries: FeedbackSummary[];
  detailsById: Map<ThreadId, FeedbackDetail>;
  counts: StatusCounts;
  statusFilter: StatusFilter;
  sidebarTab: SidebarTab;
  fileSearch: string;
  selectedThreadId: ThreadId | null;
  draftAnchor: DraftAnchorInput | null;
  draftBody: string;
  draftSeverity: Severity | null;
  viewerModeByPath: Record<string, string>;
  currentAuthor: Author;
  theme: ThemePreference;
  capabilities: TransportCapabilities;
  loading: boolean;
  wsConnected: boolean;
  error: string | null;
}

const AUTHOR_STORAGE_KEY = "agent-feedback.authorName";
const THEME_STORAGE_KEY = "agent-feedback.theme";

const EMPTY_COUNTS: StatusCounts = {
  open: 0,
  needs_clarification: 0,
  addressed: 0,
  resolved: 0,
  total: 0,
};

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
    lower.endsWith(".webp")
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
      return `diff:${target.new_path}`;
    case "external_artifact":
      return `ext:${target.sha256}`;
  }
}

export function getTargetPath(target: ArtifactTarget | null): SafeRelativePath | null {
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

export function summaryMatchesTarget(
  summary: FeedbackSummary,
  target: ArtifactTarget | null
): boolean {
  if (!target) return false;
  switch (target.kind) {
    case "workspace_file":
      return summary.target_path === target.path;
    case "git_diff_entry":
      return (
        summary.target_path === target.new_path ||
        summary.target_path === target.old_path
      );
    case "external_artifact":
      return summary.target_summary.includes(target.display_name);
  }
}

export class StudioStore {
  private readonly transport: FeedbackTransport;
  private readonly storage: StorageAdapter;
  private readonly listeners = new Set<(state: StudioState) => void>();
  private readonly effectListeners = new Set<(effect: StudioUiEffect) => void>();
  private unsubscribeHost: Unsubscribe | null = null;
  private refreshSeq = 0;
  private openSeq = 0;
  private disposed = false;
  private state: StudioState;

  constructor(
    transport: FeedbackTransport,
    options?: {
      storage?: StorageAdapter;
      workspaceName?: string;
      initialAuthorName?: string;
      initialTheme?: ThemePreference;
    }
  ) {
    this.transport = transport;
    this.storage = options?.storage ?? createSafeStorageAdapter();

    const storedAuthor = this.storage.getItem(AUTHOR_STORAGE_KEY);
    const authorName =
      options?.initialAuthorName?.trim() ||
      storedAuthor?.trim() ||
      "Reviewer";

    const storedTheme = this.storage.getItem(THEME_STORAGE_KEY);
    const theme: ThemePreference =
      options?.initialTheme ??
      (storedTheme === "dark" || storedTheme === "light" || storedTheme === "system"
        ? storedTheme
        : "system");

    this.state = {
      workspaceName: options?.workspaceName ?? "Workspace",
      files: [],
      selectedTarget: null,
      activeContent: null,
      summaries: [],
      detailsById: new Map(),
      counts: { ...EMPTY_COUNTS },
      statusFilter: "all",
      sidebarTab: "files",
      fileSearch: "",
      selectedThreadId: null,
      draftAnchor: null,
      draftBody: "",
      draftSeverity: null,
      viewerModeByPath: {},
      currentAuthor: {
        kind: "human",
        name: authorName,
        role: "author",
      },
      theme,
      capabilities: { ...transport.capabilities },
      loading: false,
      wsConnected: false,
      error: null,
    };
  }

  getSnapshot(): StudioState {
    return this.state;
  }

  subscribe(listener: (state: StudioState) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeEffects(listener: (effect: StudioUiEffect) => void): Unsubscribe {
    this.effectListeners.add(listener);
    return () => {
      this.effectListeners.delete(listener);
    };
  }

  private emitEffect(effect: StudioUiEffect): void {
    for (const listener of this.effectListeners) {
      listener(effect);
    }
  }

  private setState(patch: Partial<StudioState>): void {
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

  setAuthorName(name: string): void {
    const trimmed = name.trim() || "Reviewer";
    this.storage.setItem(AUTHOR_STORAGE_KEY, trimmed);
    this.setState({
      currentAuthor: {
        ...this.state.currentAuthor,
        kind: "human",
        name: trimmed,
      },
    });
  }

  setTheme(theme: ThemePreference): void {
    this.storage.setItem(THEME_STORAGE_KEY, theme);
    this.setState({ theme });
  }

  cycleTheme(): ThemePreference {
    const order: ThemePreference[] = ["system", "dark", "light"];
    const next =
      order[(order.indexOf(this.state.theme) + 1) % order.length] ?? "system";
    this.setTheme(next);
    return next;
  }

  setSidebarTab(tab: SidebarTab): void {
    this.setState({ sidebarTab: tab });
  }

  setFileSearch(search: string): void {
    this.setState({ fileSearch: search });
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
      draftSeverity: sameAnchor ? this.state.draftSeverity : null,
    });
  }

  setDraftBody(body: string): void {
    this.setState({ draftBody: body });
  }

  setDraftSeverity(severity: Severity | null): void {
    this.setState({ draftSeverity: severity });
  }

  getFilteredFiles(): WorkspaceFileEntry[] {
    const q = this.state.fileSearch.trim().toLowerCase();
    if (!q) return this.state.files;
    return this.state.files.filter((f) => f.path.toLowerCase().includes(q));
  }

  getFilteredSummaries(): FeedbackSummary[] {
    const q = this.state.fileSearch.trim().toLowerCase();
    if (!q) return this.state.summaries;
    return this.state.summaries.filter(
      (s) =>
        s.short_id.toLowerCase().includes(q) ||
        s.target_summary.toLowerCase().includes(q) ||
        (s.quote_excerpt?.toLowerCase().includes(q) ?? false) ||
        (s.severity?.toLowerCase().includes(q) ?? false)
    );
  }

  /**
   * Returns hydrated `FeedbackDetail` records belonging to the currently open artifact.
   * Respects `statusFilter` while always keeping `selectedThreadId` visible if it targets this file.
   */
  getActiveTargetThreads(): FeedbackDetail[] {
    const target = this.state.selectedTarget;
    if (!target) return [];
    const targetKey = getTargetKey(target);
    const matches: FeedbackDetail[] = [];

    for (const detail of this.state.detailsById.values()) {
      if (getTargetKey(detail.item.anchor.target) !== targetKey) {
        // Fallback match by workspace file path in case sha256/git_head_oid differs on target metadata.
        const detailPath = getTargetPath(detail.item.anchor.target);
        const activePath = getTargetPath(target);
        if (!detailPath || !activePath || detailPath !== activePath) {
          continue;
        }
      }
      if (detail.item.deleted_at) continue;
      if (
        this.state.statusFilter !== "all" &&
        detail.item.status !== this.state.statusFilter &&
        detail.item.id !== this.state.selectedThreadId
      ) {
        continue;
      }
      matches.push(detail);
    }

    matches.sort((a, b) =>
      a.item.created_at.localeCompare(b.item.created_at)
    );
    return matches;
  }

  getSelectedThreadDetail(): FeedbackDetail | null {
    if (!this.state.selectedThreadId) return null;
    return this.state.detailsById.get(this.state.selectedThreadId) ?? null;
  }

  async boot(options?: {
    initialTargetPath?: string | null;
    serverInfo?: StudioServerInfo;
  }): Promise<void> {
    if (this.unsubscribeHost) {
      this.unsubscribeHost();
    }
    this.unsubscribeHost = this.transport.subscribe((event) => {
      void this.handleHostEvent(event);
    });

    if (options?.serverInfo) {
      this.setState({
        workspaceName:
          options.serverInfo.workspace_name ?? this.state.workspaceName,
        capabilities:
          options.serverInfo.capabilities ?? this.state.capabilities,
      });
    }

    this.setState({ loading: true, error: null });
    try {
      await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);

      const preferredPath =
        options?.initialTargetPath ?? options?.serverInfo?.initial_target ?? null;

      if (preferredPath) {
        await this.openPath(preferredPath);
      } else if (!this.state.selectedTarget && this.state.files.length > 0) {
        const firstActive =
          this.state.files.find(
            (f) => f.open_count > 0 || f.addressed_count > 0
          ) ?? this.state.files[0]!;
        await this.openEntry(firstActive);
      }
      this.setState({ loading: false });
    } catch (err) {
      this.captureError(err);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.unsubscribeHost) {
      this.unsubscribeHost();
      this.unsubscribeHost = null;
    }
    this.listeners.clear();
    this.effectListeners.clear();
  }

  async refreshFiles(): Promise<void> {
    const files = await this.transport.listWorkspaceFiles();
    this.setState({ files });
  }

  async refreshFeedbackList(): Promise<void> {
    const seq = ++this.refreshSeq;
    const status =
      this.state.statusFilter === "all"
        ? undefined
        : [this.state.statusFilter];
    const response = await this.transport.listFeedback({
      status,
      limit: 500,
    });
    if (seq !== this.refreshSeq || this.disposed) {
      return;
    }

    // Prune deleted threads from details cache if they vanished from unfiltered results
    const nextDetails = new Map(this.state.detailsById);
    if (this.state.statusFilter === "all") {
      const liveIds = new Set(response.items.map((i) => i.id));
      for (const id of nextDetails.keys()) {
        if (!liveIds.has(id)) {
          nextDetails.delete(id);
        }
      }
    }

    this.setState({
      summaries: response.items,
      counts: response.counts,
      detailsById: nextDetails,
    });

    await this.hydrateActiveTargetDetails();
  }

  private async hydrateActiveTargetDetails(): Promise<void> {
    const target = this.state.selectedTarget;
    if (!target) return;

    const matchingSummaries = this.state.summaries.filter((s) =>
      summaryMatchesTarget(s, target)
    );
    const idsToLoad = new Set<ThreadId>(matchingSummaries.map((s) => s.id));
    if (this.state.selectedThreadId) {
      idsToLoad.add(this.state.selectedThreadId);
    }

    if (idsToLoad.size === 0) return;

    const nextDetails = new Map(this.state.detailsById);
    const fetched = await Promise.all(
      [...idsToLoad].map(async (id) => {
        try {
          return await this.transport.getFeedback(id);
        } catch {
          nextDetails.delete(id);
          return null;
        }
      })
    );

    for (const detail of fetched) {
      if (detail) {
        nextDetails.set(detail.item.id, detail);
      }
    }
    if (!this.disposed) {
      this.setState({ detailsById: nextDetails });
    }
  }

  async setStatusFilter(filter: StatusFilter): Promise<void> {
    if (this.state.statusFilter === filter) return;
    this.setState({ statusFilter: filter, error: null });
    try {
      await this.refreshFeedbackList();
    } catch (err) {
      this.captureError(err);
    }
  }

  async openEntry(entry: WorkspaceFileEntry): Promise<void> {
    const target: ArtifactTarget = {
      kind: "workspace_file",
      path: entry.path,
      media_type: entry.media_type,
    };
    await this.selectTarget(target);
  }

  async openPath(
    path: string,
    options?: { line?: number }
  ): Promise<void> {
    const known = this.state.files.find((f) => f.path === path);
    const mediaType = known?.media_type ?? inferMediaTypeFromPath(path);
    const target: ArtifactTarget = {
      kind: "workspace_file",
      path,
      media_type: mediaType,
    };
    await this.selectTarget(target);
    if (options?.line !== undefined) {
      this.emitEffect({ kind: "scroll_to_line", line: options.line });
    }
  }

  async selectTarget(target: ArtifactTarget): Promise<void> {
    const seq = ++this.openSeq;
    const prevKey = getTargetKey(this.state.selectedTarget);
    const nextKey = getTargetKey(target);
    const isSame = prevKey === nextKey && this.state.activeContent !== null;

    this.setState({
      selectedTarget: target,
      loading: !isSame,
      error: null,
      // Clear draft only when navigating to a different file
      draftAnchor: isSame ? this.state.draftAnchor : null,
      draftBody: isSame ? this.state.draftBody : "",
      draftSeverity: isSame ? this.state.draftSeverity : null,
    });

    try {
      const content = await this.transport.readArtifact(target);
      if (seq !== this.openSeq || this.disposed) return;

      // Enrich target with current sha256 if workspace_file
      const enrichedTarget: ArtifactTarget =
        target.kind === "workspace_file" && content.kind === "text"
          ? {
              ...target,
              sha256: content.sha256,
              git_head_oid: content.git_head_oid ?? target.git_head_oid,
            }
          : target;

      this.setState({
        selectedTarget: enrichedTarget,
        activeContent: content,
        loading: false,
      });
      await this.hydrateActiveTargetDetails();
    } catch (err) {
      if (seq === this.openSeq) {
        this.captureError(err);
      }
    }
  }

  async selectThread(
    threadId: ThreadId | null,
    options?: { openFile?: boolean; scroll?: boolean }
  ): Promise<FeedbackDetail | null> {
    if (!threadId) {
      this.setState({ selectedThreadId: null });
      return null;
    }

    this.setState({ selectedThreadId: threadId, error: null });
    try {
      const detail = await this.transport.getFeedback(threadId);
      const nextDetails = new Map(this.state.detailsById);
      nextDetails.set(detail.item.id, detail);
      this.setState({ detailsById: nextDetails });

      const openFile = options?.openFile ?? true;
      const anchorTarget = detail.item.anchor.target;
      const targetPath = getTargetPath(anchorTarget);
      const currentPath = getTargetPath(this.state.selectedTarget);

      if (
        openFile &&
        ((targetPath && targetPath !== currentPath) ||
          (!targetPath &&
            getTargetKey(anchorTarget) !==
              getTargetKey(this.state.selectedTarget)))
      ) {
        await this.selectTarget(anchorTarget);
      }

      if (options?.scroll ?? true) {
        this.emitEffect({ kind: "scroll_to_thread", threadId: detail.item.id });
      }
      return detail;
    } catch (err) {
      this.captureError(err);
      return null;
    }
  }

  async createThread(
    draft: DraftAnchorInput,
    body: string,
    severity?: Severity | null
  ): Promise<FeedbackDetail | null> {
    const trimmed = body.trim();
    if (!trimmed) {
      this.setState({ error: "Comment body must not be empty." });
      return null;
    }

    this.setState({ error: null });
    try {
      const request: CreateFeedbackRequest = {
        anchor: {
          target: draft.target,
          selector: draft.selector,
        },
        body: trimmed,
        author: this.state.currentAuthor,
        severity: severity ?? null,
        source_hints: draft.sourceHints,
      };
      const detail = await this.transport.createFeedback(request);
      const nextDetails = new Map(this.state.detailsById);
      nextDetails.set(detail.item.id, detail);

      const shouldBroadenFilter =
        this.state.statusFilter !== "all" &&
        this.state.statusFilter !== detail.item.status;

      this.setState({
        detailsById: nextDetails,
        selectedThreadId: detail.item.id,
        draftAnchor: null,
        draftBody: "",
        draftSeverity: null,
        statusFilter: shouldBroadenFilter ? "all" : this.state.statusFilter,
      });

      await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);
      this.emitEffect({ kind: "scroll_to_thread", threadId: detail.item.id });
      return detail;
    } catch (err) {
      this.captureError(err);
      return null;
    }
  }

  async replyThread(
    threadId: ThreadId,
    body: string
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
        author: this.state.currentAuthor,
        needs_clarification: false,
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
    disposition: ResolutionDisposition = "fixed",
    note?: string | null
  ): Promise<FeedbackDetail | null> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const updated = await this.transport.resolveFeedback(threadId, {
        disposition,
        author: this.state.currentAuthor,
        note: note?.trim() ? note.trim() : null,
        expected_etag: existing?.etag ?? null,
      });
      await this.commitThreadUpdate(updated);
      return updated;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return null;
    }
  }

  async reopenThread(
    threadId: ThreadId,
    reason?: string | null
  ): Promise<FeedbackDetail | null> {
    this.setState({ error: null });
    try {
      const existing = await this.ensureDetail(threadId);
      const updated = await this.transport.reopenFeedback(threadId, {
        author: this.state.currentAuthor,
        reason: reason?.trim() ? reason.trim() : null,
        expected_etag: existing?.etag ?? null,
      });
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
      const nextDetails = new Map(this.state.detailsById);
      nextDetails.delete(threadId);
      this.setState({
        detailsById: nextDetails,
        selectedThreadId:
          this.state.selectedThreadId === threadId
            ? null
            : this.state.selectedThreadId,
      });
      await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);
      return true;
    } catch (err) {
      await this.handleMutationError(threadId, err);
      return false;
    }
  }

  async bulkResolveAddressed(
    disposition: ResolutionDisposition = "fixed"
  ): Promise<BulkResolveResponse | null> {
    this.setState({ error: null });
    try {
      const res = await this.transport.bulkResolveFeedback({
        author: this.state.currentAuthor,
        status: "addressed",
        disposition,
      });
      await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);
      return res;
    } catch (err) {
      this.captureError(err);
      return null;
    }
  }

  /**
   * Resolves an `addressed` thread with `disposition: "fixed"` and automatically advances
   * selection to the next `addressed` thread in the current list (`DESIGN.md §6.3`).
   */
  async approveAndAdvance(threadId: ThreadId): Promise<void> {
    const list = this.getFilteredSummaries();
    const currentIdx = list.findIndex((s) => s.id === threadId);

    // Find next addressed thread after currentIdx (wrapping around), excluding `threadId`.
    let nextAddressedId: ThreadId | null = null;
    if (list.length > 0) {
      const start = currentIdx >= 0 ? currentIdx + 1 : 0;
      for (let offset = 0; offset < list.length; offset++) {
        const candidate = list[(start + offset) % list.length]!;
        if (candidate.id !== threadId && candidate.status === "addressed") {
          nextAddressedId = candidate.id;
          break;
        }
      }
    }

    const updated = await this.resolveThread(threadId, "fixed");
    if (!updated) return;

    if (nextAddressedId) {
      await this.selectThread(nextAddressedId, { openFile: true, scroll: true });
    } else if (this.state.statusFilter === "addressed") {
      // No addressed threads remain in filtered view; keep UI clean.
      this.setState({ selectedThreadId: null });
    }
  }

  async navigateThread(delta: 1 | -1): Promise<ThreadId | null> {
    const list = this.getFilteredSummaries();
    if (list.length === 0) return null;

    const currentIdx = this.state.selectedThreadId
      ? list.findIndex((s) => s.id === this.state.selectedThreadId)
      : -1;

    let nextIdx: number;
    if (currentIdx < 0) {
      nextIdx = delta > 0 ? 0 : list.length - 1;
    } else {
      nextIdx = Math.max(0, Math.min(list.length - 1, currentIdx + delta));
    }

    const nextSummary = list[nextIdx]!;
    await this.selectThread(nextSummary.id, { openFile: true, scroll: true });
    return nextSummary.id;
  }

  /**
   * Pure PR verification keyboard controller (`j`/`k`/`a`/`r`/`Escape`).
   * Ignores shortcuts when focus is inside an editable element (except `Escape` to close draft).
   */
  handleKeyShortcut(
    key: string,
    modifiers: KeyModifiers = {},
    isEditableTarget = false
  ): KeyShortcutResult {
    if (key === "Escape") {
      if (this.state.draftAnchor !== null) {
        this.setDraftAnchor(null);
        return { handled: true, action: "close_draft" };
      }
      return { handled: false };
    }

    if (
      isEditableTarget ||
      modifiers.ctrlKey ||
      modifiers.metaKey ||
      modifiers.altKey
    ) {
      return { handled: false };
    }

    if (key === "j") {
      const promise = this.navigateThread(1).then(() => undefined);
      return { handled: true, action: "next_thread", promise };
    }

    if (key === "k") {
      const promise = this.navigateThread(-1).then(() => undefined);
      return { handled: true, action: "prev_thread", promise };
    }

    if (key === "a") {
      if (!this.state.selectedThreadId || this.state.capabilities.isReadOnly) {
        return { handled: false };
      }
      const status = this.getThreadStatus(this.state.selectedThreadId);
      if (status === "addressed") {
        const threadId = this.state.selectedThreadId;
        const promise = this.approveAndAdvance(threadId);
        return {
          handled: true,
          action: "approve_and_advance",
          threadId,
          promise,
        };
      }
      return { handled: false };
    }

    if (key === "r") {
      if (!this.state.selectedThreadId) {
        return { handled: false };
      }
      const threadId = this.state.selectedThreadId;
      this.emitEffect({ kind: "focus_reply", threadId });
      return { handled: true, action: "focus_reply", threadId };
    }

    return { handled: false };
  }

  private getThreadStatus(id: ThreadId): FeedbackStatus | null {
    const detail = this.state.detailsById.get(id);
    if (detail) return detail.item.status;
    const summary = this.state.summaries.find((s) => s.id === id);
    return summary?.status ?? null;
  }

  private async ensureDetail(threadId: ThreadId): Promise<FeedbackDetail | null> {
    const cached = this.state.detailsById.get(threadId);
    if (cached) return cached;
    try {
      const fetched = await this.transport.getFeedback(threadId);
      const nextDetails = new Map(this.state.detailsById);
      nextDetails.set(fetched.item.id, fetched);
      this.setState({ detailsById: nextDetails });
      return fetched;
    } catch {
      return null;
    }
  }

  private async commitThreadUpdate(detail: FeedbackDetail): Promise<void> {
    const nextDetails = new Map(this.state.detailsById);
    nextDetails.set(detail.item.id, detail);
    this.setState({ detailsById: nextDetails });
    await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);
  }

  private async handleMutationError(
    threadId: ThreadId,
    err: unknown
  ): Promise<void> {
    if (err instanceof TransportError && err.code === "etag_conflict") {
      try {
        const latest = await this.transport.getFeedback(threadId);
        const nextDetails = new Map(this.state.detailsById);
        nextDetails.set(latest.item.id, latest);
        this.setState({ detailsById: nextDetails });
      } catch {
        // Ignore refresh error if thread disappeared
      }
    }
    this.captureError(err);
  }

  /**
   * Handles live `HostEvent`s without disturbing scroll position or in-progress draft text.
   */
  async handleHostEvent(event: HostEvent): Promise<void> {
    if (this.disposed) return;

    try {
      switch (event.event) {
        case "store.updated": {
          await Promise.all([this.refreshFiles(), this.refreshFeedbackList()]);
          if (event.thread_id) {
            const cached = this.state.detailsById.get(event.thread_id);
            if (!event.etag || !cached || cached.etag !== event.etag) {
              try {
                const detail = await this.transport.getFeedback(event.thread_id);
                const nextDetails = new Map(this.state.detailsById);
                nextDetails.set(detail.item.id, detail);
                this.setState({ detailsById: nextDetails });
              } catch {
                const nextDetails = new Map(this.state.detailsById);
                nextDetails.delete(event.thread_id);
                this.setState({
                  detailsById: nextDetails,
                  selectedThreadId:
                    this.state.selectedThreadId === event.thread_id
                      ? null
                      : this.state.selectedThreadId,
                });
              }
            }
          }
          break;
        }

        case "artifact.changed": {
          await this.refreshFiles();
          if (targetMatchesAnyPath(this.state.selectedTarget, event.paths)) {
            const target = this.state.selectedTarget!;
            const content = await this.transport.readArtifact(target);
            const enrichedTarget: ArtifactTarget =
              target.kind === "workspace_file" && content.kind === "text"
                ? {
                    ...target,
                    sha256: content.sha256,
                    git_head_oid: content.git_head_oid ?? target.git_head_oid,
                  }
                : target;
            this.setState({
              selectedTarget: enrichedTarget,
              activeContent: content,
            });
            await this.refreshFeedbackList();
          }
          break;
        }

        case "git.changed": {
          await this.refreshFiles();
          if (this.state.selectedTarget?.kind === "git_diff_entry") {
            const content = await this.transport.readArtifact(
              this.state.selectedTarget
            );
            this.setState({ activeContent: content });
            await this.refreshFeedbackList();
          }
          break;
        }
      }
    } catch (err) {
      this.captureError(err);
    }
  }
}
