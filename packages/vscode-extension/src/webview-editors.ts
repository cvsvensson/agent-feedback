import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  ArtifactTarget,
  HostEvent,
  MediaType,
  SourceHint,
  ThreadId,
} from "@agent-feedback/protocol";
import { RpcClientError } from "./rpc-client";
import type { WorkspaceSession } from "./session";
import {
  inferMediaTypeFromPath,
  isImagePath,
  isMarkdownPath,
  isPdfPath,
  lineSpanToRange,
  resolveSafeWorkspaceAbsPath,
  uriToWorkspaceRelativePath,
} from "./uri-anchor";
import {
  buildWebviewErrorHtml,
  buildWebviewHtml,
  resolveUiDistDir,
} from "./webview-html";

interface WebviewRpcRequestMessage {
  type: "rpc.request";
  id: string | number;
  method: string;
  params?: unknown;
}

interface WebviewOpenSourceHintMessage {
  type: "editor.openSourceHint";
  hint: SourceHint;
}

type WebviewIncomingMessage =
  | WebviewRpcRequestMessage
  | WebviewOpenSourceHintMessage
  | { type: string; [key: string]: unknown };

class ReadonlyArtifactDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri) {}

  dispose(): void {
    // Nothing to release for read-only artifact documents.
  }
}

export interface WebviewEditorsOptions {
  extensionPath: string;
  resolveSessionForUri: (uri: vscode.Uri) => WorkspaceSession | undefined;
  onLog: (line: string) => void;
}

export interface WebviewEditorsController {
  openAndSelectThread(
    uri: vscode.Uri,
    viewType: "agentFeedback.pdfViewer" | "agentFeedback.imageViewer",
    threadId: ThreadId
  ): Promise<void>;
  notifyOpenMarkdownPreviewThread(uri: vscode.Uri, threadId: ThreadId): void;
}

interface TrackedPanelEntry {
  panel: vscode.WebviewPanel;
  ready: boolean;
}

function panelKeyForUri(
  uri: vscode.Uri,
  resolveSessionForUri: (uri: vscode.Uri) => WorkspaceSession | undefined
): string {
  const session = resolveSessionForUri(uri);
  if (session) {
    const relPath = uriToWorkspaceRelativePath(uri, session.workspaceRoot);
    if (relPath) {
      return `${session.workspaceRoot}::${relPath}`;
    }
  }
  return uri.toString();
}

async function mountArtifactWebview(
  panel: vscode.WebviewPanel,
  uri: vscode.Uri,
  explicitMediaType: MediaType | undefined,
  options: WebviewEditorsOptions,
  tracking?: {
    panelKey: string;
    panels: Map<string, TrackedPanelEntry>;
    pendingSelectByKey: Map<string, ThreadId>;
  }
): Promise<void> {
  const session = options.resolveSessionForUri(uri);
  if (!session) {
    panel.webview.options = { enableScripts: false };
    panel.webview.html = buildWebviewErrorHtml({
      title: "AgentFeedback",
      message:
        "Open a workspace folder containing this file to annotate it with AgentFeedback.",
    });
    return;
  }

  const relPath = uriToWorkspaceRelativePath(uri, session.workspaceRoot);
  if (!relPath) {
    panel.webview.options = { enableScripts: false };
    panel.webview.html = buildWebviewErrorHtml({
      title: "File Outside Workspace",
      message:
        "AgentFeedback can only annotate files inside the active workspace root (excluding .agent-feedback/).",
      detail: uri.fsPath || uri.toString(),
    });
    return;
  }

  const uiDistDir = resolveUiDistDir(options.extensionPath);
  if (!uiDistDir) {
    panel.webview.options = { enableScripts: false };
    panel.webview.html = buildWebviewErrorHtml({
      title: "AgentFeedback UI Not Built",
      message:
        "Could not locate built @agent-feedback/ui assets (media/index.html or packages/feedback-ui/dist/app/index.html).",
      detail: "Run: npm --workspace @agent-feedback/ui run build",
    });
    return;
  }

  let indexHtml: string;
  try {
    indexHtml = await fs.readFile(path.join(uiDistDir, "index.html"), "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    panel.webview.options = { enableScripts: false };
    panel.webview.html = buildWebviewErrorHtml({
      title: "Failed to Load AgentFeedback UI",
      message: "Unable to read index.html from UI asset directory.",
      detail: msg,
    });
    return;
  }

  const mediaType = explicitMediaType ?? inferMediaTypeFromPath(relPath);
  const target: ArtifactTarget = {
    kind: "workspace_file",
    path: relPath,
    media_type: mediaType,
  };

  const nonce = crypto.randomBytes(16).toString("hex");
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.file(uiDistDir)],
  };

  panel.webview.html = buildWebviewHtml({
    indexHtml,
    cspSource: panel.webview.cspSource,
    nonce,
    toWebviewUri: (relAssetPath) => {
      const segments = relAssetPath.split("/").filter(Boolean);
      const assetUri = vscode.Uri.file(path.join(uiDistDir, ...segments));
      return panel.webview.asWebviewUri(assetUri).toString();
    },
    initData: {
      target,
      workspaceName: session.workspaceName,
    },
  });

  let disposed = false;
  const entry: TrackedPanelEntry = { panel, ready: false };
  if (tracking) {
    tracking.panels.set(tracking.panelKey, entry);
  }

  const unsubscribeEvents = session.rpc.onEvent((event: HostEvent) => {
    if (disposed) return;
    void panel.webview.postMessage({ type: "host.event", event });
  });

  const messageDisposable = panel.webview.onDidReceiveMessage(
    async (raw: WebviewIncomingMessage) => {
      if (disposed || !raw || typeof raw !== "object") {
        return;
      }

      if (raw.type === "webview.ready") {
        entry.ready = true;
        if (tracking) {
          const pendingThread = tracking.pendingSelectByKey.get(tracking.panelKey);
          if (pendingThread) {
            tracking.pendingSelectByKey.delete(tracking.panelKey);
            void panel.webview.postMessage({
              type: "webview.selectThread",
              threadId: pendingThread,
            });
          }
        }
        return;
      }

      if (raw.type === "rpc.request") {
        const req = raw as WebviewRpcRequestMessage;
        if (typeof req.method !== "string" || req.method.length === 0) {
          void panel.webview.postMessage({
            type: "rpc.response",
            id: req.id,
            error: {
              code: "validation_error",
              message: "RPC method must be a non-empty string",
            },
          });
          return;
        }

        try {
          const result = await session.rpc.request(req.method, req.params);
          if (!disposed) {
            void panel.webview.postMessage({
              type: "rpc.response",
              id: req.id,
              result,
            });
          }
        } catch (err) {
          if (disposed) return;
          if (err instanceof RpcClientError) {
            void panel.webview.postMessage({
              type: "rpc.response",
              id: req.id,
              error: {
                code: err.code,
                rpcCode: err.rpcCode,
                message: err.message,
                details: err.details,
              },
            });
          } else {
            void panel.webview.postMessage({
              type: "rpc.response",
              id: req.id,
              error: {
                code: "internal_error",
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
        }
        return;
      }

      if (raw.type === "editor.openSourceHint") {
        const msg = raw as WebviewOpenSourceHintMessage;
        await openSourceHintInEditor(session, msg.hint, options.onLog);
      }
    }
  );

  panel.onDidDispose(() => {
    disposed = true;
    if (tracking && tracking.panels.get(tracking.panelKey) === entry) {
      tracking.panels.delete(tracking.panelKey);
    }
    unsubscribeEvents();
    messageDisposable.dispose();
  });
}

async function openSourceHintInEditor(
  session: WorkspaceSession,
  hint: SourceHint | undefined,
  onLog: (line: string) => void
): Promise<void> {
  if (!hint || typeof hint.path !== "string") {
    return;
  }

  const absPath = resolveSafeWorkspaceAbsPath(session.workspaceRoot, hint.path);
  if (!absPath) {
    void vscode.window.showWarningMessage(
      `Refusing to open source hint outside workspace: ${hint.path}`
    );
    return;
  }

  try {
    const fileUri = vscode.Uri.file(absPath);
    const doc = await vscode.workspace.openTextDocument(fileUri);

    const existingEditor = vscode.window.visibleTextEditors.find(
      (ed) => ed.document.uri.toString() === fileUri.toString()
    );
    const targetColumn =
      existingEditor?.viewColumn ?? vscode.ViewColumn.One;

    const rangeLike = lineSpanToRange(
      hint.lines,
      doc.lineCount,
      (line0) => {
        if (line0 < 0 || line0 >= doc.lineCount) return 0;
        return doc.lineAt(line0).text.length;
      }
    );
    const range = new vscode.Range(
      rangeLike.start.line,
      rangeLike.start.character,
      rangeLike.end.line,
      rangeLike.end.character
    );

    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: targetColumn,
      selection: range,
      preserveFocus: false,
    });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog(`Failed to open source hint ${hint.path}: ${msg}`);
    void vscode.window.showErrorMessage(
      `Could not open source file ${hint.path}: ${msg}`
    );
  }
}

class AgentFeedbackCustomEditorProvider
  implements vscode.CustomReadonlyEditorProvider<ReadonlyArtifactDocument>
{
  constructor(
    private readonly mediaResolver: (relPath: string) => MediaType,
    private readonly options: WebviewEditorsOptions,
    private readonly panels: Map<string, TrackedPanelEntry>,
    private readonly pendingSelectByKey: Map<string, ThreadId>
  ) {}

  openCustomDocument(uri: vscode.Uri): ReadonlyArtifactDocument {
    return new ReadonlyArtifactDocument(uri);
  }

  async resolveCustomEditor(
    document: ReadonlyArtifactDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const session = this.options.resolveSessionForUri(document.uri);
    const relPath = session
      ? uriToWorkspaceRelativePath(document.uri, session.workspaceRoot)
      : null;
    const mediaType = relPath
      ? this.mediaResolver(relPath)
      : inferMediaTypeFromPath(document.uri.path);
    const panelKey = panelKeyForUri(
      document.uri,
      this.options.resolveSessionForUri
    );

    await mountArtifactWebview(
      webviewPanel,
      document.uri,
      mediaType,
      this.options,
      {
        panelKey,
        panels: this.panels,
        pendingSelectByKey: this.pendingSelectByKey,
      }
    );
  }
}

function getActiveTabUri(): vscode.Uri | undefined {
  const activeTab = vscode.window.tabGroups.activeTabGroup?.activeTab;
  if (!activeTab) return undefined;
  const input = activeTab.input;
  if (input instanceof vscode.TabInputText) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputCustom) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputTextDiff) {
    return input.modified;
  }
  return undefined;
}

/**
 * Registers `CustomReadonlyEditorProvider`s for PDFs and images plus the
 * side-by-side Annotated Markdown Preview and Image Annotator commands.
 */
export function registerWebviewEditors(
  context: vscode.ExtensionContext,
  options: WebviewEditorsOptions
): WebviewEditorsController {
  const markdownPanels = new Map<string, vscode.WebviewPanel>();
  const customPanels = new Map<string, TrackedPanelEntry>();
  const pendingSelectByKey = new Map<string, ThreadId>();

  const pdfProvider = new AgentFeedbackCustomEditorProvider(
    () => "pdf",
    options,
    customPanels,
    pendingSelectByKey
  );
  const imageProvider = new AgentFeedbackCustomEditorProvider(
    (relPath) =>
      inferMediaTypeFromPath(relPath) === "svg" ? "svg" : "raster_image",
    options,
    customPanels,
    pendingSelectByKey
  );

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      "agentFeedback.pdfViewer",
      pdfProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    vscode.window.registerCustomEditorProvider(
      "agentFeedback.imageViewer",
      imageProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.openMarkdownPreview",
      async (uriArg?: vscode.Uri) => {
        const uri =
          uriArg ??
          vscode.window.activeTextEditor?.document.uri ??
          getActiveTabUri();
        if (!uri) {
          void vscode.window.showInformationMessage(
            "Open a Markdown file to view its AgentFeedback annotated preview."
          );
          return;
        }

        const session = options.resolveSessionForUri(uri);
        if (!session) {
          void vscode.window.showWarningMessage(
            "Open a workspace folder to preview Markdown files with AgentFeedback."
          );
          return;
        }

        const relPath = uriToWorkspaceRelativePath(uri, session.workspaceRoot);
        if (!relPath) {
          void vscode.window.showWarningMessage(
            "AgentFeedback can only preview Markdown files inside the workspace."
          );
          return;
        }

        const activeDoc = vscode.window.activeTextEditor?.document;
        const isMarkdownDoc =
          isMarkdownPath(relPath) ||
          (activeDoc?.uri.toString() === uri.toString() &&
            activeDoc.languageId === "markdown");
        if (!isMarkdownDoc) {
          void vscode.window.showInformationMessage(
            "AgentFeedback annotated preview supports Markdown files (.md, .qmd, .mdx)."
          );
          return;
        }

        const panelKey = `${session.workspaceRoot}::${relPath}`;
        const existing = markdownPanels.get(panelKey);
        if (existing) {
          existing.reveal(vscode.ViewColumn.Beside, false);
          return;
        }

        const title = `Annotated: ${path.posix.basename(relPath)}`;
        const panel = vscode.window.createWebviewPanel(
          "agentFeedback.markdownPreview",
          title,
          vscode.ViewColumn.Beside,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
          }
        );

        markdownPanels.set(panelKey, panel);
        panel.onDidDispose(() => {
          if (markdownPanels.get(panelKey) === panel) {
            markdownPanels.delete(panelKey);
          }
        });

        await mountArtifactWebview(panel, uri, "markdown", options);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.openImageAnnotator",
      async (uriArg?: vscode.Uri) => {
        const uri =
          uriArg ??
          vscode.window.activeTextEditor?.document.uri ??
          getActiveTabUri();
        if (!uri || !isImagePath(uri.path)) {
          void vscode.window.showInformationMessage(
            "Select an image file (.png, .jpg, .jpeg, .webp, .gif, .svg) to annotate."
          );
          return;
        }
        await vscode.commands.executeCommand(
          "vscode.openWith",
          uri,
          "agentFeedback.imageViewer"
        );
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.openPdfAnnotator",
      async (uriArg?: vscode.Uri) => {
        const uri =
          uriArg ??
          vscode.window.activeTextEditor?.document.uri ??
          getActiveTabUri();
        if (!uri || !isPdfPath(uri.path)) {
          void vscode.window.showInformationMessage(
            "Select a PDF file (.pdf) to annotate."
          );
          return;
        }
        await vscode.commands.executeCommand(
          "vscode.openWith",
          uri,
          "agentFeedback.pdfViewer"
        );
      }
    ),
    {
      dispose: () => {
        for (const panel of markdownPanels.values()) {
          panel.dispose();
        }
        markdownPanels.clear();
        customPanels.clear();
        pendingSelectByKey.clear();
      },
    }
  );

  return {
    async openAndSelectThread(uri, viewType, threadId) {
      const panelKey = panelKeyForUri(uri, options.resolveSessionForUri);
      pendingSelectByKey.set(panelKey, threadId);

      const existing = customPanels.get(panelKey);
      if (existing?.ready) {
        pendingSelectByKey.delete(panelKey);
        void existing.panel.webview.postMessage({
          type: "webview.selectThread",
          threadId,
        });
      }

      await vscode.commands.executeCommand("vscode.openWith", uri, viewType);

      const active = customPanels.get(panelKey);
      if (active?.ready && pendingSelectByKey.get(panelKey) === threadId) {
        pendingSelectByKey.delete(panelKey);
        void active.panel.webview.postMessage({
          type: "webview.selectThread",
          threadId,
        });
      }
    },

    notifyOpenMarkdownPreviewThread(uri, threadId) {
      const panelKey = panelKeyForUri(uri, options.resolveSessionForUri);
      const existing = markdownPanels.get(panelKey);
      if (existing) {
        void existing.webview.postMessage({
          type: "webview.selectThread",
          threadId,
        });
      }
    },
  };
}
