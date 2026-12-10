import * as vscode from "vscode";
import type {
  AnchorDriftStatus,
  FeedbackDetail,
  FeedbackSummary,
  GitDiffFileSummary,
  HostEvent,
  LineSpan,
  ListFeedbackQuery,
  ListFeedbackResponse,
  SafeRelativePath,
  StatusCounts,
  TextQuote,
  ThreadId,
  ThreadRef,
} from "@agent-feedback/protocol";
import {
  commentAuthorName,
  effectiveSelector,
  incomingNote,
  originTag,
} from "@agent-feedback/protocol";
import {
  acceptThreads,
  decideIncoming,
  deleteThreads,
  type IncomingDecision,
  type IncomingDecisionResult,
} from "./incoming";
import {
  type PinnedWalk,
  resolveThreadReviewPosition,
  threadContextValue,
} from "./feedback-view-model";
import { RpcClientError } from "./rpc-client";
import type { WorkspaceSession } from "./session";
import {
  type DiffTabContext,
  type NotebookCellRef,
  detailToCommentTarget,
  lineSpanToRange,
  notebookCellAnchor,
  quoteEditorText,
  rangeToLineSpan,
  uriAndRangeToAnchor,
  uriToWorkspaceRelativePath,
} from "./uri-anchor";

interface ManagedThread {
  session: WorkspaceSession;
  thread: vscode.CommentThread;
  detail: FeedbackDetail;
  targetPath: SafeRelativePath | null;
}

export interface ManagedThreadRecord {
  session: WorkspaceSession;
  detail: FeedbackDetail;
  targetPath: SafeRelativePath | null;
}

export interface ThreadActionTarget {
  session: WorkspaceSession;
  detail: FeedbackDetail;
}

interface PendingSelectionHint {
  uri: string;
  span: LineSpan;
  quote: TextQuote;
  createdAt: number;
}

const PENDING_SELECTION_TTL_MS = 60_000;
const GET_BATCH_SIZE = 8;

function formatDriftSuffix(
  status: AnchorDriftStatus | undefined
): string | null {
  if (!status || status.kind === "exact") {
    return null;
  }
  switch (status.kind) {
    case "shifted":
      return "Shifted";
    case "modified_in_place":
      return "Modified";
    case "ambiguous":
      return "Ambiguous";
    case "detached":
      return "Detached";
    case "committed_in_head":
      return "Committed";
    case "reverted":
      return "Reverted";
  }
}

function formatThreadLabel(
  detail: FeedbackDetail,
  position?: { index: number; total: number }
): string {
  const posPrefix =
    position && position.index > 0 && position.total > 0
      ? `${position.index}/${position.total} · `
      : "";
  const note = incomingNote(detail);
  if (note) {
    return `${posPrefix}${note}`;
  }
  const tag = originTag(detail);
  const name = tag ? `Agent Feedback · ${tag}` : "Agent Feedback";
  const drift = formatDriftSuffix(detail.resolution?.status);
  return drift ? `${posPrefix}${name} • ${drift}` : `${posPrefix}${name}`;
}

function toVsCodeComments(detail: FeedbackDetail): vscode.Comment[] {
  return detail.item.comments.map((msg) => {
    const body = new vscode.MarkdownString();
    body.isTrusted = false;
    body.appendText(msg.body);
    const timestamp = new Date(msg.created_at);
    return {
      body,
      mode: vscode.CommentMode.Preview,
      author: {
        name: commentAuthorName(detail, msg),
      },
      timestamp: Number.isNaN(timestamp.getTime()) ? undefined : timestamp,
    };
  });
}

/** The open notebook cell whose text document has `uri`, if `uri` is a cell's. */
function notebookCellOf(uri: vscode.Uri): vscode.NotebookCell | undefined {
  if (uri.scheme !== "vscode-notebook-cell") {
    return undefined;
  }
  const key = uri.toString();
  for (const notebook of vscode.workspace.notebookDocuments) {
    const cell = notebook.getCells().find((c) => c.document.uri.toString() === key);
    if (cell) {
      return cell;
    }
  }
  return undefined;
}

/** The file a document belongs to: its notebook for a notebook cell, else its own URI. */
function fileUriOf(uri: vscode.Uri): vscode.Uri {
  return notebookCellOf(uri)?.notebook.uri ?? uri;
}

function cellRefOf(cell: vscode.NotebookCell): NotebookCellRef {
  // VS Code's ipynb serializer keeps the nbformat cell id in `metadata.id`.
  const id: unknown = cell.metadata?.id;
  return {
    index: cell.index,
    id: typeof id === "string" && id.trim() ? id : undefined,
  };
}

/** The cell `ref` names in the notebook at `fsPath`, if it is open: by id, else by index. */
export function findNotebookCell(
  fsPath: string,
  ref: NotebookCellRef
): vscode.NotebookCell | undefined {
  const key = vscode.Uri.file(fsPath).toString();
  const notebook = vscode.workspace.notebookDocuments.find(
    (nb) => nb.uri.toString() === key
  );
  if (!notebook) {
    return undefined;
  }
  const cells = notebook.getCells();
  const byId = ref.id ? cells.find((c) => cellRefOf(c).id === ref.id) : undefined;
  return byId ?? cells[ref.index];
}

function targetUriFromThreadTarget(
  target: ReturnType<typeof detailToCommentTarget>
): vscode.Uri | null {
  if (!target) {
    return null;
  }
  if (target.cell) {
    return findNotebookCell(target.fsPath, target.cell)?.document.uri ?? null;
  }
  if (target.scheme === "file") {
    return vscode.Uri.file(target.fsPath);
  }
  return vscode.Uri.file(target.fsPath).with({
    scheme: "git",
    query: target.gitQuery ?? "",
  });
}

function findDiffTabContext(uri: vscode.Uri): DiffTabContext | undefined {
  const targetStr = uri.toString();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputTextDiff) {
        if (tab.input.original.toString() === targetStr) {
          return {
            isOriginalSide: true,
            originalUri: tab.input.original,
            modifiedUri: tab.input.modified,
          };
        }
        if (tab.input.modified.toString() === targetStr) {
          return {
            isOriginalSide: false,
            originalUri: tab.input.original,
            modifiedUri: tab.input.modified,
          };
        }
      }
    }
  }
  return undefined;
}

function toVsCodeRange(
  span: LineSpan | null,
  doc?: vscode.TextDocument
): vscode.Range | undefined {
  if (!span) {
    return undefined;
  }
  const rangeLike = lineSpanToRange(
    span,
    doc?.lineCount,
    doc
      ? (line0) => {
          if (line0 < 0 || line0 >= doc.lineCount) {
            return 0;
          }
          return doc.lineAt(line0).text.length;
        }
      : undefined
  );
  return new vscode.Range(
    rangeLike.start.line,
    rangeLike.start.character,
    rangeLike.end.line,
    rangeLike.end.character
  );
}

export interface CommentsManagerOptions {
  resolveSessionForUri: (uri: vscode.Uri) => WorkspaceSession | undefined;
  onCountsUpdated: () => void;
  onThreadsUpdated?: () => void;
  onLog: (line: string) => void;
}

/**
 * Owns the native `vscode.CommentController` ("agent-feedback") and keeps
 * inline editor + Git diff comment threads synchronized with `--stdio-rpc`.
 */
export class FeedbackCommentsManager implements vscode.Disposable {
  private readonly controller: vscode.CommentController;
  private readonly options: CommentsManagerOptions;
  private readonly threadsByKey = new Map<string, ManagedThread>();
  private readonly detailsByKey = new Map<string, ManagedThreadRecord>();
  private readonly threadMeta = new WeakMap<
    vscode.CommentThread,
    { session: WorkspaceSession; id: ThreadId }
  >();
  private readonly inFlightCreates = new Set<Promise<void>>();
  private readonly diffCacheByRoot = new Map<string, GitDiffFileSummary[]>();
  private readonly disposables: vscode.Disposable[] = [];

  private pendingSelection: PendingSelectionHint | null = null;
  private draftThread: vscode.CommentThread | null = null;
  private activeInspectedThreadKey: string | null = null;
  private pinnedWalk: PinnedWalk | null = null;

  constructor(options: CommentsManagerOptions) {
    this.options = options;
    this.controller = vscode.comments.createCommentController(
      "agent-feedback",
      "Agent Feedback"
    );
    this.controller.options = {
      prompt: "Add feedback for AI agent...",
      placeHolder: "Describe the issue or change for the agent",
    };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) =>
        this.provideCommentingRanges(document),
    };

    this.disposables.push(
      this.controller,
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.refineThreadRangesForDocument(doc);
      }),
      vscode.workspace.onDidOpenNotebookDocument(() => this.syncNotebookThreads()),
      vscode.workspace.onDidCloseNotebookDocument(() => this.syncNotebookThreads())
    );
  }

  dispose(): void {
    for (const entry of this.threadsByKey.values()) {
      entry.thread.dispose();
    }
    this.threadsByKey.clear();
    this.detailsByKey.clear();
    this.diffCacheByRoot.clear();
    this.activeInspectedThreadKey = null;
    this.pinnedWalk = null;
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }

  getAllThreads(): ManagedThreadRecord[] {
    return [...this.detailsByKey.values()];
  }

  /** Editor comment threads of this controller; `id` is `null` for the unsaved draft. */
  editorThreads(): { thread: vscode.CommentThread; id: ThreadId | null }[] {
    const saved = [...this.threadsByKey.values()].map((entry) => ({
      thread: entry.thread,
      id: entry.detail.item.id,
    }));
    const draft = this.draftThread;
    return draft && !this.threadMeta.has(draft)
      ? [...saved, { thread: draft, id: null }]
      : saved;
  }

  getDetailsMap(): Map<ThreadId, FeedbackDetail> {
    const map = new Map<ThreadId, FeedbackDetail>();
    for (const rec of this.detailsByKey.values()) {
      map.set(rec.detail.item.id, rec.detail);
    }
    return map;
  }

  getActiveInspectedThread(): ManagedThreadRecord | null {
    if (!this.activeInspectedThreadKey) {
      return null;
    }
    return this.detailsByKey.get(this.activeInspectedThreadKey) ?? null;
  }

  getPinnedWalk(): PinnedWalk | null {
    return this.pinnedWalk;
  }

  setPinnedWalk(walk: PinnedWalk | null): void {
    this.pinnedWalk = walk;
    this.refreshThreadLabels();
  }

  /** Keeps the current walkthrough if it contains the thread, else pins the thread's section. */
  private pinWalkOf(session: WorkspaceSession, id: ThreadId): void {
    if (!this.detailsByKey.has(this.threadKey(session.workspaceRoot, id))) return;
    this.setPinnedWalk(
      resolveThreadReviewPosition(this.getAllThreads(), id, this.pinnedWalk).pinned
    );
  }

  /** Makes `id` the current thread of stepping and pins its walkthrough. */
  setActiveInspectedThread(
    session: WorkspaceSession,
    id: ThreadId | null,
    options?: { collapsePreviousResolved?: boolean; expandCurrent?: boolean }
  ): void {
    if (id) this.pinWalkOf(session, id);
    const nextKey = id ? this.threadKey(session.workspaceRoot, id) : null;
    const prevKey = this.activeInspectedThreadKey;
    if (
      prevKey &&
      prevKey !== nextKey &&
      options?.collapsePreviousResolved !== false
    ) {
      const prev = this.threadsByKey.get(prevKey);
      if (prev && prev.detail.item.status === "resolved") {
        prev.thread.collapsibleState =
          vscode.CommentThreadCollapsibleState.Collapsed;
      }
    }

    this.activeInspectedThreadKey = nextKey;
    if (prevKey && prevKey !== nextKey) this.syncIncomingNativeThread(prevKey);
    if (nextKey) this.syncIncomingNativeThread(nextKey);

    if (nextKey && options?.expandCurrent !== false) {
      const curr = this.threadsByKey.get(nextKey);
      if (curr) {
        curr.thread.collapsibleState =
          vscode.CommentThreadCollapsibleState.Expanded;
      }
    }
  }

  /** An Incoming thread has a native editor thread only while it is the inspected one. */
  private syncIncomingNativeThread(key: string): void {
    const record = this.detailsByKey.get(key);
    if (record?.detail.item.incoming) {
      this.upsertThread(record.session, record.detail, false);
    }
  }

  expandThread(session: WorkspaceSession, id: ThreadId): void {
    const entry = this.threadsByKey.get(
      this.threadKey(session.workspaceRoot, id)
    );
    if (entry) {
      entry.thread.collapsibleState =
        vscode.CommentThreadCollapsibleState.Expanded;
    }
  }

  findThreadAtPosition(
    uri: vscode.Uri,
    position: vscode.Position
  ): ManagedThreadRecord | null {
    const uriStr = uri.toString();
    let best: ManagedThreadRecord | null = null;
    for (const entry of this.threadsByKey.values()) {
      if (entry.thread.uri.toString() !== uriStr) {
        continue;
      }
      const range = entry.thread.range;
      if (range && range.contains(position)) {
        return {
          session: entry.session,
          detail: entry.detail,
          targetPath: entry.targetPath,
        };
      }
      if (
        range &&
        position.line >= range.start.line &&
        position.line <= range.end.line
      ) {
        best = {
          session: entry.session,
          detail: entry.detail,
          targetPath: entry.targetPath,
        };
      }
    }
    return best;
  }

  async getThreadDetail(
    session: WorkspaceSession,
    id: ThreadId
  ): Promise<FeedbackDetail | null> {
    const key = this.threadKey(session.workspaceRoot, id);
    try {
      const detail = await session.rpc.request<FeedbackDetail>(
        "feedback.get",
        { id }
      );
      this.upsertThread(session, detail, false);
      return detail;
    } catch {
      return this.detailsByKey.get(key)?.detail ?? null;
    }
  }

  async fetchOpenDetails(session: WorkspaceSession): Promise<FeedbackDetail[]> {
    const { items: openSummaries } = await this.fetchAllSummaries(session, {
      status: ["open"],
    });

    if (openSummaries.length === 0) {
      return [];
    }

    const byId = new Map<ThreadId, FeedbackDetail>();
    const missingOrStale: FeedbackSummary[] = [];

    for (const summary of openSummaries) {
      const cached = this.detailsByKey.get(
        this.threadKey(session.workspaceRoot, summary.id)
      );
      if (cached && cached.detail.etag === summary.etag) {
        byId.set(summary.id, cached.detail);
      } else {
        missingOrStale.push(summary);
      }
    }

    for (let i = 0; i < missingOrStale.length; i += GET_BATCH_SIZE) {
      const batch = missingOrStale.slice(i, i + GET_BATCH_SIZE);
      await Promise.all(
        batch.map(async (summary) => {
          try {
            const detail = await session.rpc.request<FeedbackDetail>(
              "feedback.get",
              { id: summary.id }
            );
            this.upsertThread(session, detail, false);
            byId.set(summary.id, detail);
          } catch (err) {
            if (err instanceof RpcClientError && err.code === "not_found") {
              this.removeThread(session.workspaceRoot, summary.id);
            } else {
              this.options.onLog(
                `Failed to fetch open thread ${summary.id}: ${formatError(err)}`
              );
            }
          }
        })
      );
    }

    const ordered: FeedbackDetail[] = [];
    for (const summary of openSummaries) {
      const detail = byId.get(summary.id);
      if (detail) {
        ordered.push(detail);
      }
    }
    return ordered;
  }

  refreshThreadLabels(): void {
    const records = this.getAllThreads();
    for (const entry of this.threadsByKey.values()) {
      const pos = resolveThreadReviewPosition(
        records,
        entry.detail.item.id,
        this.pinnedWalk
      );
      entry.thread.label = formatThreadLabel(entry.detail, pos);
    }
  }

  disposeWorkspace(workspaceRoot: string): void {
    const prefix = `${workspaceRoot}::`;
    if (this.activeInspectedThreadKey?.startsWith(prefix)) {
      this.activeInspectedThreadKey = null;
    }
    for (const [key, entry] of this.threadsByKey.entries()) {
      if (key.startsWith(prefix)) {
        entry.thread.dispose();
        this.threadsByKey.delete(key);
      }
    }
    for (const key of this.detailsByKey.keys()) {
      if (key.startsWith(prefix)) {
        this.detailsByKey.delete(key);
      }
    }
    this.diffCacheByRoot.delete(workspaceRoot);
    this.refreshThreadLabels();
    this.options.onCountsUpdated();
    this.options.onThreadsUpdated?.();
  }

  /**
   * Synchronizes all commentable threads and status counts for a workspace session.
   */
  async syncWorkspace(
    session: WorkspaceSession,
    forceRefresh = false
  ): Promise<void> {
    try {
      const { counts, items } = await this.fetchAllSummaries(session, {
        include_incoming: true,
      });
      session.counts = counts;
      this.options.onCountsUpdated();

      const seenKeys = new Set<string>();
      const toFetch: FeedbackSummary[] = [];

      for (const summary of items) {
        const key = this.threadKey(session.workspaceRoot, summary.id);
        seenKeys.add(key);
        const existing = this.detailsByKey.get(key);
        if (
          !existing ||
          forceRefresh ||
          existing.detail.etag !== summary.etag ||
          Boolean(existing.detail.item.incoming) !== Boolean(summary.incoming)
        ) {
          toFetch.push(summary);
        }
      }

      const prefix = `${session.workspaceRoot}::`;
      if (
        this.activeInspectedThreadKey?.startsWith(prefix) &&
        !seenKeys.has(this.activeInspectedThreadKey)
      ) {
        this.activeInspectedThreadKey = null;
      }
      for (const [key, entry] of this.threadsByKey.entries()) {
        if (key.startsWith(prefix) && !seenKeys.has(key)) {
          entry.thread.dispose();
          this.threadsByKey.delete(key);
        }
      }
      for (const key of this.detailsByKey.keys()) {
        if (key.startsWith(prefix) && !seenKeys.has(key)) {
          this.detailsByKey.delete(key);
        }
      }

      for (let i = 0; i < toFetch.length; i += GET_BATCH_SIZE) {
        const batch = toFetch.slice(i, i + GET_BATCH_SIZE);
        await Promise.all(
          batch.map(async (summary) => {
            try {
              const detail = await session.rpc.request<FeedbackDetail>(
                "feedback.get",
                { id: summary.id }
              );
              this.upsertThread(session, detail, false);
            } catch (err) {
              if (
                err instanceof RpcClientError &&
                err.code === "not_found"
              ) {
                this.removeThread(session.workspaceRoot, summary.id);
              } else {
                this.options.onLog(
                  `Failed to fetch thread ${summary.id}: ${formatError(err)}`
                );
              }
            }
          })
        );
      }
      this.refreshThreadLabels();
      this.options.onThreadsUpdated?.();
    } catch (err) {
      this.options.onLog(
        `Failed to sync workspace ${session.workspaceName}: ${formatError(err)}`
      );
    }
  }

  /**
   * Handles live `host.event` push notifications emitted over `--stdio-rpc`.
   */
  async handleHostEvent(
    session: WorkspaceSession,
    event: HostEvent
  ): Promise<void> {
    if (event.event === "store.updated") {
      if (this.inFlightCreates.size > 0) {
        await Promise.allSettled([...this.inFlightCreates]);
      }

      if (event.action === "deleted" && event.thread_id) {
        this.removeThread(session.workspaceRoot, event.thread_id);
        await this.refreshSessionCounts(session);
        return;
      }

      if (event.thread_id) {
        await this.refreshSingleThread(session, event.thread_id, true);
        await this.refreshSessionCounts(session);
        return;
      }

      await this.syncWorkspace(session, true);
      return;
    }

    if (event.event === "artifact.changed") {
      const changed = new Set(event.paths);
      const impacted: ThreadId[] = [];
      const prefix = `${session.workspaceRoot}::`;

      for (const [key, entry] of this.detailsByKey.entries()) {
        if (!key.startsWith(prefix)) continue;
        const hitsTarget = entry.targetPath && changed.has(entry.targetPath);
        const hitsHint = entry.detail.item.source_hints?.some((h) =>
          changed.has(h.path)
        );
        if (hitsTarget || hitsHint) {
          impacted.push(entry.detail.item.id);
        }
      }

      if (impacted.length === 0) {
        return;
      }

      for (let i = 0; i < impacted.length; i += GET_BATCH_SIZE) {
        const batch = impacted.slice(i, i + GET_BATCH_SIZE);
        await Promise.all(
          batch.map((id) => this.refreshSingleThread(session, id, false))
        );
      }
      return;
    }

    if (event.event === "git.changed") {
      this.diffCacheByRoot.delete(session.workspaceRoot);
      const impacted: ThreadId[] = [];
      const prefix = `${session.workspaceRoot}::`;
      for (const [key, entry] of this.detailsByKey.entries()) {
        if (
          key.startsWith(prefix) &&
          entry.detail.item.anchor.target.kind === "git_diff_entry"
        ) {
          impacted.push(entry.detail.item.id);
        }
      }
      for (let i = 0; i < impacted.length; i += GET_BATCH_SIZE) {
        const batch = impacted.slice(i, i + GET_BATCH_SIZE);
        await Promise.all(
          batch.map((id) => this.refreshSingleThread(session, id, false))
        );
      }
    }
  }

  /**
   * Right-click / hotkey handler (`agentFeedback.addComment`): opens an empty thread of
   * this controller at the selection. `workbench.action.addComment` is not used because it
   * asks the user to pick a provider when other extensions also offer comments.
   */
  async addComment(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(
        "Open a workspace file or Git diff editor to add a feedback comment."
      );
      return;
    }

    const fileUri = fileUriOf(editor.document.uri);
    const session = this.options.resolveSessionForUri(fileUri);
    if (!session) {
      void vscode.window.showWarningMessage(
        "Open a workspace folder before adding Agent Feedback comments."
      );
      return;
    }

    const relPath = uriToWorkspaceRelativePath(fileUri, session.workspaceRoot);
    if (!relPath) {
      void vscode.window.showWarningMessage(
        "Agent Feedback comments are only supported on workspace files."
      );
      return;
    }

    const span = rangeToLineSpan(editor.selection);
    const quote = quoteEditorText(editor.document.getText(), span);
    this.pendingSelection = {
      uri: editor.document.uri.toString(),
      span,
      quote,
      createdAt: Date.now(),
    };

    if (this.draftThread && !this.threadMeta.has(this.draftThread)) {
      this.draftThread.dispose();
    }
    const draft = this.controller.createCommentThread(
      editor.document.uri,
      editor.selection,
      []
    );
    draft.canReply = true;
    draft.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    this.draftThread = draft;
  }

  /**
   * Handles submission from VS Code's native comment input box (`agentFeedback.submitComment`
   * and `agentFeedback.submitAndCopyComment`). Returns the saved `{ session, detail }` on success.
   */
  async submitComment(
    reply: vscode.CommentReply
  ): Promise<ThreadActionTarget | null> {
    if (!reply?.thread) {
      return null;
    }
    const body = reply.text;
    if (!body.trim()) {
      void vscode.window.showWarningMessage("Comment text cannot be empty.");
      return null;
    }

    const existingMeta = this.threadMeta.get(reply.thread);
    if (existingMeta) {
      const updated = await this.submitReplyToExisting(
        existingMeta.session,
        existingMeta.id,
        body
      );
      return updated
        ? { session: existingMeta.session, detail: updated }
        : null;
    }

    const session = this.options.resolveSessionForUri(
      fileUriOf(reply.thread.uri)
    );
    if (!session) {
      void vscode.window.showWarningMessage(
        "Cannot create Agent Feedback comment outside an active workspace folder."
      );
      return null;
    }

    let doc: vscode.TextDocument;
    try {
      doc = await vscode.workspace.openTextDocument(reply.thread.uri);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Failed to read target document: ${formatError(err)}`
      );
      return null;
    }

    const selectionHint = this.consumeMatchingPendingSelection(
      reply.thread.uri,
      reply.thread.range
    );
    const span = selectionHint
      ? selectionHint.span
      : reply.thread.range
        ? rangeToLineSpan(reply.thread.range)
        : { start_line: 1, end_line: 1, start_col: null, end_col: null };
    const quote = selectionHint
      ? selectionHint.quote
      : quoteEditorText(doc.getText(), span);

    try {
      const created = await this.createFromNativeThread(
        session,
        reply.thread,
        body,
        doc,
        span,
        quote
      );
      return { session, detail: created };
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Failed to save Agent Feedback comment: ${formatError(err)}`
      );
      return null;
    }
  }

  cancelComment(arg: vscode.CommentReply | vscode.CommentThread): void {
    const thread =
      arg && "thread" in arg
        ? arg.thread
        : (arg as vscode.CommentThread | undefined);
    if (!thread) {
      return;
    }
    if (
      this.pendingSelection &&
      this.pendingSelection.uri === thread.uri.toString()
    ) {
      this.pendingSelection = null;
    }
    if (this.draftThread === thread) {
      this.draftThread = null;
    }
    if (!this.threadMeta.has(thread)) {
      thread.dispose();
    }
  }

  resolveActionTarget(
    target: vscode.CommentThread | ThreadActionTarget | undefined
  ): { session: WorkspaceSession; id: ThreadId; thread?: vscode.CommentThread } | null {
    if (!target) {
      return null;
    }
    if (
      typeof target === "object" &&
      "session" in target &&
      "detail" in target
    ) {
      return {
        session: target.session,
        id: target.detail.item.id,
      };
    }
    const meta = this.threadMeta.get(target);
    if (!meta) return null;
    return {
      session: meta.session,
      id: meta.id,
      thread: target,
    };
  }

  /** Resolves as the user; the thread stops being the inspected one and collapses. */
  resolveThread(target: vscode.CommentThread | ThreadActionTarget): Promise<void> {
    return this.resolveAsUser(target, false);
  }

  /** Accepts a thread awaiting review; stepping continues from it within its walkthrough. */
  acceptThread(target: vscode.CommentThread | ThreadActionTarget): Promise<void> {
    return this.resolveAsUser(target, true);
  }

  /**
   * Pins the walkthrough of a thread about to be accepted or reopened, while it is
   * still in its section. Acting from its comment header also makes it inspected.
   */
  private keepWalkthroughOf(resolved: {
    session: WorkspaceSession;
    id: ThreadId;
    thread?: vscode.CommentThread;
  }): void {
    if (resolved.thread) {
      this.setActiveInspectedThread(resolved.session, resolved.id, {
        expandCurrent: false,
      });
    } else {
      this.pinWalkOf(resolved.session, resolved.id);
    }
  }

  private async resolveAsUser(
    target: vscode.CommentThread | ThreadActionTarget,
    keepInspected: boolean
  ): Promise<void> {
    const resolved = this.resolveActionTarget(target);
    if (!resolved) return;
    const key = this.threadKey(resolved.session.workspaceRoot, resolved.id);
    const managed = this.detailsByKey.get(key);
    if (keepInspected) this.keepWalkthroughOf(resolved);
    try {
      const updated = await resolved.session.rpc.request<FeedbackDetail>(
        "feedback.resolve",
        {
          id: resolved.id,
          request: {
            author: "user",
            expected_etag: managed?.detail.etag ?? null,
          },
        }
      );
      if (!keepInspected && this.activeInspectedThreadKey === key) {
        this.activeInspectedThreadKey = null;
      }
      this.upsertThread(resolved.session, updated, true);
      await this.refreshSessionCounts(resolved.session);
    } catch (err) {
      await this.handleMutationError(
        resolved.session,
        resolved.id,
        "resolve",
        err
      );
    }
  }

  async reopenThread(
    target: vscode.CommentThread | ThreadActionTarget
  ): Promise<void> {
    const resolved = this.resolveActionTarget(target);
    if (!resolved) return;
    const managed = this.detailsByKey.get(
      this.threadKey(resolved.session.workspaceRoot, resolved.id)
    );
    this.keepWalkthroughOf(resolved);
    try {
      const updated = await resolved.session.rpc.request<FeedbackDetail>(
        "feedback.reopen",
        {
          id: resolved.id,
          request: {
            author: "user",
            expected_etag: managed?.detail.etag ?? null,
          },
        }
      );
      this.upsertThread(resolved.session, updated, true);
      await this.refreshSessionCounts(resolved.session);
    } catch (err) {
      await this.handleMutationError(
        resolved.session,
        resolved.id,
        "reopen",
        err
      );
    }
  }

  async deleteThread(
    target: vscode.CommentThread | ThreadActionTarget
  ): Promise<void> {
    const resolved = this.resolveActionTarget(target);
    if (!resolved) {
      if (target && !("session" in target)) {
        target.dispose();
      }
      return;
    }
    const managed = this.detailsByKey.get(
      this.threadKey(resolved.session.workspaceRoot, resolved.id)
    );
    try {
      await resolved.session.rpc.request("feedback.delete", {
        id: resolved.id,
        request: {
          expected_etag: managed?.detail.etag ?? null,
        },
      });
      this.removeThread(resolved.session.workspaceRoot, resolved.id);
      await this.refreshSessionCounts(resolved.session);
    } catch (err) {
      if (err instanceof RpcClientError && err.code === "not_found") {
        this.removeThread(resolved.session.workspaceRoot, resolved.id);
        await this.refreshSessionCounts(resolved.session);
        return;
      }
      await this.handleMutationError(
        resolved.session,
        resolved.id,
        "delete",
        err
      );
    }
  }

  /**
   * Uses or dismisses Incoming threads, one request per workspace, pinned to the content
   * shown. Returns how many were skipped because they changed or could not be decided.
   */
  decideIncomingThreads(
    targets: readonly (vscode.CommentThread | ThreadActionTarget)[],
    method: IncomingDecision
  ): Promise<number> {
    return this.forEachSession(targets, method, (session, refs) =>
      decideIncoming((m, params) => session.rpc.request(m, params), method, refs)
    );
  }

  /** Deletes threads pinned to the content shown; returns how many changed and were left. */
  deleteThreadsPinned(targets: readonly ThreadActionTarget[]): Promise<number> {
    return this.forEachSession(targets, "feedback.delete", (session, refs) =>
      deleteThreads((m, params) => session.rpc.request(m, params), refs)
    );
  }

  /** Accepts threads pinned to the content shown; returns how many changed and were left. */
  acceptThreadsPinned(targets: readonly ThreadActionTarget[]): Promise<number> {
    return this.forEachSession(targets, "feedback.resolve", (session, refs) =>
      acceptThreads((m, params) => session.rpc.request(m, params), refs)
    );
  }

  private async forEachSession(
    targets: readonly (vscode.CommentThread | ThreadActionTarget)[],
    method: IncomingDecision | "feedback.delete" | "feedback.resolve",
    run: (session: WorkspaceSession, refs: ThreadRef[]) => Promise<IncomingDecisionResult>
  ): Promise<number> {
    const bySession = new Map<WorkspaceSession, ThreadId[]>();
    for (const target of targets) {
      const resolved = this.resolveActionTarget(target);
      if (!resolved) continue;
      bySession.set(resolved.session, [
        ...(bySession.get(resolved.session) ?? []),
        resolved.id,
      ]);
    }
    let skipped = 0;
    for (const [session, ids] of bySession) {
      const refs = ids.map((id) => ({
        id,
        expected_etag:
          this.detailsByKey.get(this.threadKey(session.workspaceRoot, id))?.detail.etag ??
          null,
      }));
      try {
        const result = await run(session, refs);
        if (result.skipped.length > 0) {
          this.options.onLog(
            `${method}: skipped ${result.skipped.length} changed thread(s): ${result.skipped.join(", ")}`
          );
        }
        skipped += result.skipped.length;
      } catch (err) {
        const action =
          method === "feedback.adopt" ? "keep" : method === "feedback.resolve" ? "accept" : "delete";
        this.options.onLog(`${method} failed: ${formatError(err)}`);
        void vscode.window.showErrorMessage(
          `Failed to ${action} feedback thread: ${formatError(err)}`
        );
      }
      await this.syncWorkspace(session, false);
    }
    return skipped;
  }

  private provideCommentingRanges(
    document: vscode.TextDocument
  ): vscode.Range[] {
    const fileUri = fileUriOf(document.uri);
    if (fileUri.scheme !== "file" && fileUri.scheme !== "git") {
      return [];
    }
    const session = this.options.resolveSessionForUri(fileUri);
    if (!session) {
      return [];
    }
    const relPath = uriToWorkspaceRelativePath(fileUri, session.workspaceRoot);
    if (!relPath) {
      return [];
    }
    const lastLine = Math.max(0, document.lineCount - 1);
    return [new vscode.Range(0, 0, lastLine, 0)];
  }

  private async submitReplyToExisting(
    session: WorkspaceSession,
    id: ThreadId,
    body: string
  ): Promise<FeedbackDetail | null> {
    const key = this.threadKey(session.workspaceRoot, id);
    const managed = this.threadsByKey.get(key) ?? this.detailsByKey.get(key);
    const isResolved = managed?.detail.item.status === "resolved";
    try {
      const updated = isResolved
        ? await session.rpc.request<FeedbackDetail>("feedback.reopen", {
            id,
            request: {
              reply: body,
              author: "user",
              expected_etag: managed?.detail.etag ?? null,
            },
          })
        : await session.rpc.request<FeedbackDetail>("feedback.reply", {
            id,
            request: {
              body,
              author: "user",
              expected_etag: managed?.detail.etag ?? null,
            },
          });
      this.upsertThread(session, updated, true);
      await this.refreshSessionCounts(session);
      return updated;
    } catch (err) {
      await this.handleMutationError(
        session,
        id,
        isResolved ? "reopen" : "reply",
        err
      );
      return null;
    }
  }

  private async createFromNativeThread(
    session: WorkspaceSession,
    thread: vscode.CommentThread,
    body: string,
    doc: vscode.TextDocument,
    span: LineSpan,
    quote: TextQuote
  ): Promise<FeedbackDetail> {
    const createPromise = (async (): Promise<FeedbackDetail> => {
      const rangeLike = lineSpanToRange(
        span,
        doc.lineCount,
        (line0) => doc.lineAt(line0).text.length
      );
      const diffContext =
        thread.uri.scheme === "git"
          ? findDiffTabContext(thread.uri)
          : undefined;
      const knownDiff =
        thread.uri.scheme === "git"
          ? await this.findKnownDiff(session, thread.uri)
          : undefined;

      const cell = notebookCellOf(thread.uri);
      const notebookPath = cell
        ? uriToWorkspaceRelativePath(cell.notebook.uri, session.workspaceRoot)
        : null;
      const anchor =
        cell && notebookPath
          ? notebookCellAnchor(notebookPath, cellRefOf(cell), span, quote)
          : uriAndRangeToAnchor({
              uri: thread.uri,
              workspaceRoot: session.workspaceRoot,
              range: rangeLike,
              documentText: doc.getText(),
              diffContext,
              knownDiff,
            });

      if (!anchor) {
        throw new Error(
          "Target URI is outside the workspace."
        );
      }

      if (anchor.selector.kind === "text_range") {
        anchor.selector.lines = span;
        anchor.selector.quote = quote;
      } else if (anchor.selector.kind === "diff_range") {
        if (anchor.selector.side === "old") {
          anchor.selector.old_lines = span;
        } else if (anchor.selector.side === "new") {
          anchor.selector.new_lines = span;
        }
        anchor.selector.quote = quote;
      }

      const detail = await session.rpc.request<FeedbackDetail>(
        "feedback.create",
        {
          anchor,
          body,
          author: "user",
        }
      );

      this.adoptExistingThread(session, thread, detail, doc);
      await this.refreshSessionCounts(session);
      return detail;
    })();

    const tracked = createPromise.then(
      () => undefined,
      () => undefined
    );
    this.inFlightCreates.add(tracked);
    try {
      return await createPromise;
    } finally {
      this.inFlightCreates.delete(tracked);
    }
  }

  private adoptExistingThread(
    session: WorkspaceSession,
    thread: vscode.CommentThread,
    detail: FeedbackDetail,
    doc?: vscode.TextDocument
  ): void {
    const key = this.threadKey(session.workspaceRoot, detail.item.id);
    const prev = this.threadsByKey.get(key);
    if (prev && prev.thread !== thread) {
      prev.thread.dispose();
    }

    const targetPath = extractTargetPath(detail);
    this.detailsByKey.set(key, { session, detail, targetPath });

    const target = detailToCommentTarget(detail, session.workspaceRoot);
    this.threadMeta.set(thread, { session, id: detail.item.id });
    this.threadsByKey.set(key, {
      session,
      thread,
      detail,
      targetPath,
    });

    this.applyDetailToThread(
      session,
      thread,
      detail,
      target?.span ?? null,
      undefined,
      doc
    );
    this.refreshThreadLabels();
    this.options.onThreadsUpdated?.();
  }

  private upsertThread(
    session: WorkspaceSession,
    detail: FeedbackDetail,
    forceCollapsibleFromStatus: boolean
  ): void {
    const key = this.threadKey(session.workspaceRoot, detail.item.id);
    const targetPath = extractTargetPath(detail);
    this.detailsByKey.set(key, { session, detail, targetPath });

    const hidden = detail.item.incoming && key !== this.activeInspectedThreadKey;
    const target = hidden
      ? null
      : detailToCommentTarget(detail, session.workspaceRoot);
    let existing = this.threadsByKey.get(key);
    const uri = targetUriFromThreadTarget(target);

    // A notebook cell's URI changes when its notebook is reopened, and a thread can move
    // between cells, so a cell thread whose URI no longer matches is created afresh.
    const onCell = !!target?.cell || existing?.thread.uri.scheme === "vscode-notebook-cell";
    if (existing && (!target || (onCell && existing.thread.uri.toString() !== uri?.toString()))) {
      existing.thread.dispose();
      this.threadsByKey.delete(key);
      existing = undefined;
    }
    if (!target || !uri) {
      this.refreshThreadLabels();
      this.options.onThreadsUpdated?.();
      return;
    }

    const openDoc = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString()
    );
    const range = toVsCodeRange(target.span, openDoc);

    if (existing) {
      const previousStatus = existing.detail.item.status;
      existing.detail = detail;
      existing.targetPath = targetPath;
      this.applyDetailToThread(
        session,
        existing.thread,
        detail,
        target.span,
        forceCollapsibleFromStatus ? undefined : previousStatus,
        openDoc
      );
      this.refreshThreadLabels();
      this.options.onThreadsUpdated?.();
      return;
    }

    const thread = this.controller.createCommentThread(
      uri,
      range ?? new vscode.Range(0, 0, 0, 0),
      toVsCodeComments(detail)
    );
    this.threadMeta.set(thread, { session, id: detail.item.id });
    this.threadsByKey.set(key, {
      session,
      thread,
      detail,
      targetPath,
    });
    this.applyDetailToThread(
      session,
      thread,
      detail,
      target.span,
      undefined,
      openDoc
    );
    this.refreshThreadLabels();
    this.options.onThreadsUpdated?.();
  }

  private applyDetailToThread(
    session: WorkspaceSession,
    thread: vscode.CommentThread,
    detail: FeedbackDetail,
    span: LineSpan | null,
    previousStatus?: string,
    openDoc?: vscode.TextDocument
  ): void {
    thread.comments = toVsCodeComments(detail);
    thread.contextValue = threadContextValue(detail);
    thread.canReply = !detail.item.incoming;
    thread.state =
      detail.item.status === "resolved"
        ? vscode.CommentThreadState.Resolved
        : vscode.CommentThreadState.Unresolved;

    const pos = resolveThreadReviewPosition(
      this.getAllThreads(),
      detail.item.id,
      this.pinnedWalk
    );
    thread.label = formatThreadLabel(detail, pos);

    const key = this.threadKey(session.workspaceRoot, detail.item.id);
    if (this.activeInspectedThreadKey === key) {
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    } else {
      const statusChanged =
        previousStatus === undefined || previousStatus !== detail.item.status;
      if (statusChanged) {
        thread.collapsibleState =
          detail.item.status === "resolved"
            ? vscode.CommentThreadCollapsibleState.Collapsed
            : vscode.CommentThreadCollapsibleState.Expanded;
      }
    }

    thread.range = toVsCodeRange(span, openDoc);
  }

  private removeThread(workspaceRoot: string, id: ThreadId): void {
    const key = this.threadKey(workspaceRoot, id);
    if (this.activeInspectedThreadKey === key) {
      this.activeInspectedThreadKey = null;
    }
    const entry = this.threadsByKey.get(key);
    if (entry) {
      entry.thread.dispose();
      this.threadsByKey.delete(key);
    }
    if (this.detailsByKey.delete(key) || entry) {
      this.refreshThreadLabels();
      this.options.onThreadsUpdated?.();
    }
  }

  /** Shows the threads on cells of open notebooks, and drops those of closed ones. */
  private syncNotebookThreads(): void {
    for (const record of this.detailsByKey.values()) {
      if (effectiveSelector(record.detail).kind === "notebook_cell") {
        this.upsertThread(record.session, record.detail, false);
      }
    }
  }

  private refineThreadRangesForDocument(doc: vscode.TextDocument): void {
    const uriStr = doc.uri.toString();
    for (const entry of this.threadsByKey.values()) {
      if (entry.thread.uri.toString() === uriStr) {
        const target = detailToCommentTarget(
          entry.detail,
          entry.session.workspaceRoot
        );
        if (target) {
          entry.thread.range = toVsCodeRange(target.span, doc);
        }
      }
    }
  }

  private async refreshSingleThread(
    session: WorkspaceSession,
    id: ThreadId,
    forceCollapsibleFromStatus: boolean
  ): Promise<void> {
    try {
      const detail = await session.rpc.request<FeedbackDetail>(
        "feedback.get",
        { id }
      );
      this.upsertThread(session, detail, forceCollapsibleFromStatus);
    } catch (err) {
      if (err instanceof RpcClientError && err.code === "not_found") {
        this.removeThread(session.workspaceRoot, id);
      } else {
        this.options.onLog(
          `Failed to refresh thread ${id}: ${formatError(err)}`
        );
      }
    }
  }

  private async refreshSessionCounts(session: WorkspaceSession): Promise<void> {
    try {
      const resp = await session.rpc.request<ListFeedbackResponse>(
        "feedback.list",
        { limit: 1 }
      );
      session.counts = resp.counts;
      this.options.onCountsUpdated();
    } catch (err) {
      this.options.onLog(
        `Failed to update feedback counts: ${formatError(err)}`
      );
    }
  }

  private async fetchAllSummaries(
    session: WorkspaceSession,
    query: ListFeedbackQuery
  ): Promise<{ counts: StatusCounts; items: FeedbackSummary[] }> {
    const limit = 200;
    const items: FeedbackSummary[] = [];
    while (true) {
      const page = await session.rpc.request<ListFeedbackResponse>(
        "feedback.list",
        { ...query, limit, offset: items.length }
      );
      items.push(...page.items);
      if (page.items.length < limit || items.length >= page.total_matched) {
        return { counts: page.counts, items };
      }
    }
  }

  private async findKnownDiff(
    session: WorkspaceSession,
    uri: vscode.Uri
  ): Promise<GitDiffFileSummary | undefined> {
    const relPath = uriToWorkspaceRelativePath(uri, session.workspaceRoot);
    if (!relPath) {
      return undefined;
    }
    let cached = this.diffCacheByRoot.get(session.workspaceRoot);
    if (!cached) {
      try {
        cached = await session.rpc.request<GitDiffFileSummary[]>(
          "diffs.list",
          {}
        );
        this.diffCacheByRoot.set(session.workspaceRoot, cached);
      } catch {
        return undefined;
      }
    }
    return cached.find(
      (item) => item.new_path === relPath || item.old_path === relPath
    );
  }

  private async handleMutationError(
    session: WorkspaceSession,
    id: ThreadId,
    action: string,
    err: unknown
  ): Promise<void> {
    if (err instanceof RpcClientError && err.code === "etag_conflict") {
      await this.refreshSingleThread(session, id, true);
      void vscode.window.showWarningMessage(
        "Comment thread was updated concurrently and has been refreshed. Please try again."
      );
      return;
    }
    void vscode.window.showErrorMessage(
      `Failed to ${action} feedback thread: ${formatError(err)}`
    );
  }

  private consumeMatchingPendingSelection(
    uri: vscode.Uri,
    threadRange: vscode.Range | undefined
  ): PendingSelectionHint | null {
    const hint = this.pendingSelection;
    this.pendingSelection = null;
    if (!hint) {
      return null;
    }
    if (Date.now() - hint.createdAt > PENDING_SELECTION_TTL_MS) {
      return null;
    }
    if (hint.uri !== uri.toString()) {
      return null;
    }
    if (threadRange) {
      const line1 = threadRange.start.line + 1;
      const endLine1 = threadRange.end.line + 1;
      if (endLine1 < hint.span.start_line || line1 > hint.span.end_line) {
        return null;
      }
    }
    return hint;
  }

  private threadKey(workspaceRoot: string, id: ThreadId): string {
    return `${workspaceRoot}::${id}`;
  }
}

function extractTargetPath(detail: FeedbackDetail): SafeRelativePath | null {
  const target = detail.item.anchor.target;
  if (target.kind === "workspace_file") {
    return target.path;
  }
  if (target.kind === "git_diff_entry") {
    return target.new_path;
  }
  return null;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
