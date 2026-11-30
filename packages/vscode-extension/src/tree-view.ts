import * as vscode from "vscode";
import type { FeedbackDetail, FeedbackStatus } from "@agent-feedback/protocol";
import type { ManagedThreadRecord } from "./comments";
import {
  buildFeedbackTreeGroups,
  formatCommentPreview,
  formatThreadLocationLabel,
} from "./feedback-view-model";
import type { WorkspaceSession } from "./session";
import {
  detailToCommentTarget,
  effectiveSelector,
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
  status: FeedbackStatus;
  label: string;
  count: number;
  expandedByDefault: boolean;
  items: FeedbackTreeThreadNode[];
}

export type FeedbackTreeNode = FeedbackTreeGroupNode | FeedbackTreeThreadNode;

function buildThreadTooltip(detail: FeedbackDetail): vscode.MarkdownString {
  const fullLoc = formatThreadLocationLabel(detail, { fullPath: true });
  const shortId = detail.item.id.slice(0, 8);
  const status = detail.item.status === "open" ? "Open" : "Resolved";
  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.appendMarkdown(`**${fullLoc}** · \`[${shortId}]\` · _${status}_\n\n`);
  for (const msg of detail.item.comments) {
    const who = msg.author === "agent" ? "Agent" : "You";
    md.appendMarkdown(`- **${who}:** ${msg.body}\n`);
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

  constructor(private readonly getThreads: () => readonly ManagedThreadRecord[]) {}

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
      item.id = `group:${element.status}`;
      item.contextValue =
        element.status === "open" ? "groupOpen" : "groupResolved";
      return item;
    }

    const { detail, session } = element;
    const loc = formatThreadLocationLabel(detail);
    const preview = formatCommentPreview(detail);
    const item = new vscode.TreeItem(loc, vscode.TreeItemCollapsibleState.None);
    item.id = `${session.workspaceRoot}::${detail.item.id}`;
    item.description = preview;
    item.tooltip = buildThreadTooltip(detail);
    item.contextValue =
      detail.item.status === "open" ? "openThread" : "resolvedThread";
    item.iconPath =
      detail.item.status === "open"
        ? new vscode.ThemeIcon("comment")
        : new vscode.ThemeIcon("check");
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
      return groups.map((group) => ({
        kind: "group",
        status: group.status,
        label: group.label,
        count: group.count,
        expandedByDefault: group.expandedByDefault,
        items: group.items,
      }));
    }

    if (element.kind === "group") {
      return element.items;
    }

    return [];
  }

  private syncEmptyMessage(): void {
    if (!this.treeView) return;
    const records = this.getThreads();
    this.treeView.message =
      records.length === 0
        ? "No feedback comments yet. Right-click in an editor, Markdown preview, PDF, or image to add feedback."
        : undefined;
  }
}

/**
 * Opens a sidebar feedback item directly in its matching editor/custom viewer
 * and reveals/highlights the anchored line, block, pin, or highlight.
 */
export async function openFeedbackThreadNode(
  node: FeedbackTreeThreadNode | undefined,
  webviewEditors: WebviewEditorsController,
  onLog: (line: string) => void
): Promise<void> {
  if (!node || node.kind !== "thread") {
    return;
  }

  const { session, detail } = node;
  const target = detail.item.anchor.target;
  const sel = effectiveSelector(detail);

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
        detail.item.id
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
        detail.item.id
      );
      return;
    }

    const commentTarget = detailToCommentTarget(detail, session.workspaceRoot);
    if (!commentTarget) {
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

    if (
      commentTarget.scheme === "file" &&
      target.kind === "workspace_file" &&
      isMarkdownPath(target.path)
    ) {
      webviewEditors.notifyOpenMarkdownPreviewThread(uri, detail.item.id);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog(`Failed to open feedback thread ${detail.item.id}: ${msg}`);
    void vscode.window.showErrorMessage(
      `Could not open feedback comment: ${msg}`
    );
  }
}
