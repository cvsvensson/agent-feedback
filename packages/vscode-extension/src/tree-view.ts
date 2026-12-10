import * as vscode from "vscode";
import {
  commentAuthorName,
  effectiveSelector,
  type FeedbackDetail,
  incomingNote,
  originTag,
} from "@agent-feedback/protocol";
import {
  type FeedbackCommentsManager,
  type ManagedThreadRecord,
  findNotebookCell,
} from "./comments";
import {
  buildFeedbackTreeGroups,
  formatCommentPreview,
  formatThreadLocationLabel,
  resolveThreadReviewPosition,
  type ThreadSection,
  threadContextValue,
  threadSection,
} from "./feedback-view-model";
import type { WorkspaceSession } from "./session";
import {
  detailToCommentTarget,
  isImagePath,
  isMarkdownPath,
  isPdfPath,
  joinWorkspaceRelPath,
  lineSpanToRange,
} from "./uri-anchor";
import type { WebviewEditorsController } from "./webview-editors";

export interface FeedbackTreeThreadNode {
  kind: "thread";
  session: WorkspaceSession;
  detail: FeedbackDetail;
}

export interface FeedbackTreeGroupNode {
  kind: "group";
  section: ThreadSection;
  label: string;
  count: number;
  expandedByDefault: boolean;
  items: FeedbackTreeThreadNode[];
  sources?: FeedbackTreeSourceNode[];
}

/** Incoming threads from one PDF, kept or deleted together. */
export interface FeedbackTreeSourceNode {
  kind: "source";
  key: string;
  label: string;
  items: FeedbackTreeThreadNode[];
}

export type FeedbackTreeNode =
  | FeedbackTreeGroupNode
  | FeedbackTreeSourceNode
  | FeedbackTreeThreadNode;

/** Incoming source groups with more items start collapsed. */
const EXPANDED_SOURCE_MAX = 10;

const SECTION_TREE_STYLE: Record<
  ThreadSection,
  { status: string; icon: string }
> = {
  incoming: { status: "Incoming", icon: "mail" },
  open: { status: "Open", icon: "comment" },
  review: { status: "To review", icon: "eye" },
  resolved: { status: "Resolved", icon: "check" },
};

const GROUP_CONTEXT_VALUE: Record<ThreadSection, string> = {
  incoming: "groupIncoming",
  open: "groupOpen",
  review: "groupReview",
  resolved: "groupResolved",
};

function buildThreadTooltip(detail: FeedbackDetail): vscode.MarkdownString {
  const fullLoc = formatThreadLocationLabel(detail, { fullPath: true });
  const shortId = detail.item.id.slice(0, 8);
  const status = SECTION_TREE_STYLE[threadSection(detail)].status;
  const origin = incomingNote(detail) ?? originTag(detail);
  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.appendMarkdown("**");
  md.appendText(fullLoc);
  md.appendMarkdown(`** · \`[${shortId}]\` · _${status}_`);
  if (origin) {
    md.appendMarkdown(" · ");
    md.appendText(origin);
  }
  md.appendMarkdown("\n\n");
  for (const msg of detail.item.comments) {
    md.appendMarkdown("- **");
    md.appendText(commentAuthorName(detail, msg));
    md.appendMarkdown(":** ");
    md.appendText(msg.body);
    md.appendMarkdown("\n");
  }
  return md;
}

/**
 * Unified Feedback Sidebar `TreeDataProvider` covering all artifact kinds
 * (code, Git diffs, Markdown, PDFs, and images).
 */
export class FeedbackTreeDataProvider
  implements vscode.TreeDataProvider<FeedbackTreeNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    FeedbackTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.emitter.event;

  private treeView: vscode.TreeView<FeedbackTreeNode> | null = null;
  /**
   * Threads of an Incoming source, or of a section (`group:<section>`), left out of its
   * last group action because they changed.
   */
  private readonly skippedBySource = new Map<string, number>();

  constructor(private readonly getThreads: () => readonly ManagedThreadRecord[]) {}

  setSkipped(key: string, count: number): void {
    if (count > 0) this.skippedBySource.set(key, count);
    else this.skippedBySource.delete(key);
    this.refresh();
  }

  attachTreeView(view: vscode.TreeView<FeedbackTreeNode>): void {
    this.treeView = view;
    this.syncEmptyMessage();
  }

  refresh(): void {
    this.syncEmptyMessage();
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }

  getTreeItem(element: FeedbackTreeNode): vscode.TreeItem {
    if (element.kind === "group") {
      const item = new vscode.TreeItem(
        element.label,
        element.expandedByDefault
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `group:${element.section}`;
      item.contextValue = element.count > 0 ? GROUP_CONTEXT_VALUE[element.section] : undefined;
      const skipped = this.skippedBySource.get(item.id);
      if (skipped) item.description = `${skipped} changed, left as they are`;
      if (element.section === "incoming") {
        item.tooltip =
          "Annotations Agent Feedback found inside PDFs in the project. Agents see them only after you keep them.";
      }
      return item;
    }

    if (element.kind === "source") {
      const item = new vscode.TreeItem(
        `${element.label} (${element.items.length})`,
        element.items.length > EXPANDED_SOURCE_MAX
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded
      );
      item.id = `source:${element.key}`;
      item.contextValue = "incomingSource";
      const skipped = this.skippedBySource.get(element.key);
      item.description = skipped
        ? `${skipped} changed, left as they are`
        : "annotations in this PDF";
      item.tooltip =
        "Keep: make these your own comments, so agents see them. Delete: remove them for good.";
      return item;
    }

    const { detail, session } = element;
    const loc = formatThreadLocationLabel(detail);
    const preview = formatCommentPreview(detail);
    const item = new vscode.TreeItem(loc, vscode.TreeItemCollapsibleState.None);
    item.id = `${session.workspaceRoot}::${detail.item.id}`;
    item.description = preview;
    item.tooltip = buildThreadTooltip(detail);
    const style = SECTION_TREE_STYLE[threadSection(detail)];
    item.contextValue = `${threadContextValue(detail)}Thread`;
    item.iconPath = new vscode.ThemeIcon(style.icon);
    item.command = {
      command: "agentFeedback.openThread",
      title: "Open Feedback Comment",
      arguments: [element],
    };
    return item;
  }

  getChildren(element?: FeedbackTreeNode): FeedbackTreeNode[] {
    if (!element) {
      const records = this.getThreads();
      const nodes: FeedbackTreeThreadNode[] = records.map((rec) => ({
        kind: "thread",
        session: rec.session,
        detail: rec.detail,
      }));
      const groups = buildFeedbackTreeGroups(nodes);
      const liveKeys = new Set([
        ...groups.flatMap((g) => g.sources ?? []).map((s) => s.key),
        ...groups.filter((g) => g.count > 0).map((g) => `group:${g.section}`),
      ]);
      for (const key of this.skippedBySource.keys()) {
        if (!liveKeys.has(key)) this.skippedBySource.delete(key);
      }
      return groups.map((group) => ({
        kind: "group",
        section: group.section,
        label: group.label,
        count: group.count,
        expandedByDefault: group.expandedByDefault,
        items: group.items,
        sources: group.sources?.map((s) => ({ kind: "source", ...s })),
      }));
    }

    if (element.kind === "group") {
      return element.sources ?? element.items;
    }

    if (element.kind === "source") {
      return element.items;
    }

    return [];
  }

  private syncEmptyMessage(): void {
    if (!this.treeView) return;
    const records = this.getThreads();
    this.treeView.message =
      records.length === 0
        ? "No feedback comments yet. Right-click in a file and choose Add Feedback Comment; PDFs and images first need Open in Agent Feedback."
        : undefined;
  }
}

export interface RevealThreadDeps {
  commentsManager: FeedbackCommentsManager;
  webviewEditors: WebviewEditorsController;
  onLog: (line: string) => void;
  reviewPosition?: { index: number; total: number };
}

/**
 * Reveals and focuses any feedback thread across code, Git diffs, Markdown,
 * PDFs, or images—always expanding native VS Code threads (even `resolved`)
 * and marking `activeInspectedThreadId` so background sync never collapses them.
 */
export async function revealFeedbackThread(
  session: WorkspaceSession,
  detail: FeedbackDetail,
  deps: RevealThreadDeps
): Promise<void> {
  const { commentsManager, webviewEditors, onLog } = deps;
  const target = detail.item.anchor.target;
  const sel = effectiveSelector(detail);

  commentsManager.setActiveInspectedThread(session, detail.item.id);
  const pos =
    deps.reviewPosition ??
    resolveThreadReviewPosition(
      commentsManager.getAllThreads(),
      detail.item.id,
      commentsManager.getPinnedWalk()
    );

  try {
    if (
      sel.kind === "pdf_text" ||
      (target.kind === "workspace_file" && isPdfPath(target.path))
    ) {
      const relPath =
        target.kind === "workspace_file"
          ? target.path
          : target.kind === "git_diff_entry"
            ? target.new_path
            : null;
      if (!relPath) return;
      const uri = vscode.Uri.file(
        joinWorkspaceRelPath(session.workspaceRoot, relPath)
      );
      await webviewEditors.openAndSelectThread(
        uri,
        "agentFeedback.pdfViewer",
        detail.item.id,
        pos
      );
      return;
    }

    if (
      target.kind === "workspace_file" &&
      isImagePath(target.path) &&
      sel.kind !== "text_range"
    ) {
      const uri = vscode.Uri.file(
        joinWorkspaceRelPath(session.workspaceRoot, target.path)
      );
      await webviewEditors.openAndSelectThread(
        uri,
        "agentFeedback.imageViewer",
        detail.item.id,
        pos
      );
      return;
    }

    const commentTarget = detailToCommentTarget(detail, session.workspaceRoot);
    if (!commentTarget) {
      if (target.kind === "workspace_file" && isMarkdownPath(target.path)) {
        const uri = vscode.Uri.file(
          joinWorkspaceRelPath(session.workspaceRoot, target.path)
        );
        await webviewEditors.notifyOpenMarkdownPreviewThread(
          uri,
          detail.item.id,
          pos,
          { openIfClosed: true, revealIfOpen: true }
        );
      }
      return;
    }

    if (commentTarget.cell) {
      const notebook = await vscode.workspace.openNotebookDocument(
        vscode.Uri.file(commentTarget.fsPath)
      );
      const editor = await vscode.window.showNotebookDocument(notebook, {
        preserveFocus: false,
      });
      const cell = findNotebookCell(commentTarget.fsPath, commentTarget.cell);
      if (cell) {
        const cells = new vscode.NotebookRange(cell.index, cell.index + 1);
        editor.selection = cells;
        editor.revealRange(cells, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
      }
      commentsManager.expandThread(session, detail.item.id);
      return;
    }

    const uri =
      commentTarget.scheme === "file"
        ? vscode.Uri.file(commentTarget.fsPath)
        : vscode.Uri.file(commentTarget.fsPath).with({
            scheme: "git",
            query: commentTarget.gitQuery ?? "",
          });

    const doc = await vscode.workspace.openTextDocument(uri);
    const span = commentTarget.span ?? {
      start_line: 1,
      end_line: 1,
      start_col: null,
      end_col: null,
    };
    const rangeLike = lineSpanToRange(span, doc.lineCount, (line0) => {
      if (line0 < 0 || line0 >= doc.lineCount) return 0;
      return doc.lineAt(line0).text.length;
    });
    const range = new vscode.Range(
      rangeLike.start.line,
      rangeLike.start.character,
      rangeLike.end.line,
      rangeLike.end.character
    );

    const existingEditor = vscode.window.visibleTextEditors.find(
      (ed) => ed.document.uri.toString() === uri.toString()
    );
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: existingEditor?.viewColumn ?? vscode.ViewColumn.One,
      selection: range,
      preserveFocus: false,
    });
    editor.revealRange(
      range,
      vscode.TextEditorRevealType.InCenterIfOutsideViewport
    );
    commentsManager.expandThread(session, detail.item.id);

    if (
      commentTarget.scheme === "file" &&
      target.kind === "workspace_file" &&
      isMarkdownPath(target.path)
    ) {
      await webviewEditors.notifyOpenMarkdownPreviewThread(
        uri,
        detail.item.id,
        pos,
        { revealIfOpen: true, openIfClosed: false }
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog(`Failed to open feedback thread ${detail.item.id}: ${msg}`);
    void vscode.window.showErrorMessage(
      `Could not open feedback comment: ${msg}`
    );
  }
}

/**
 * Opens a sidebar feedback item directly in its matching editor/custom viewer
 * and reveals/expands the anchored thread.
 */
export async function openFeedbackThreadNode(
  node: FeedbackTreeThreadNode | undefined,
  deps: RevealThreadDeps
): Promise<void> {
  if (!node || node.kind !== "thread") {
    return;
  }
  await revealFeedbackThread(node.session, node.detail, deps);
}
