import * as vscode from "vscode";
import type {
  ArtifactTarget,
  FeedbackDetail,
  HostEvent,
  ShowChangeResponse,
  StatusCounts,
  ThreadId,
} from "@agent-feedback/protocol";
import { FeedbackCommentsManager, type ThreadActionTarget } from "./comments";
import { BASELINE_SCHEME, BaselineDocuments, openShowChange } from "./show-change";
import {
  resolvedSectionThreads,
  resolveThreadReviewPosition,
  stepReviewThread,
} from "./feedback-view-model";
import {
  formatMultiWorkspaceOpenPromptForAgent,
  formatThreadPromptForAgent,
  type WorkspacePromptSectionInput,
} from "@agent-feedback/protocol";
import { StdioRpcClient } from "./rpc-client";
import type { WorkspaceSession } from "./session";
import type { IncomingDecision } from "./incoming";
import {
  FeedbackTreeDataProvider,
  type FeedbackTreeNode,
  type FeedbackTreeGroupNode,
  type FeedbackTreeSourceNode,
  type FeedbackTreeThreadNode,
  openFeedbackThreadNode,
  revealFeedbackThread,
} from "./tree-view";
import { parseGitUriQuery, uriToWorkspaceRelativePath } from "./uri-anchor";
import {
  registerWebviewEditors,
  type WebviewEditorsController,
} from "./webview-editors";

function getConfiguredBinaryPath(): string {
  return (
    vscode.workspace
      .getConfiguration("agentFeedback")
      .get<string>("binaryPath", "") ?? ""
  );
}

function getWorkspaceFolderForUri(
  uri: vscode.Uri
): vscode.WorkspaceFolder | undefined {
  if (uri.scheme === "git") {
    const parsed = parseGitUriQuery(uri.query, uri.fsPath || uri.path);
    if (parsed) {
      return vscode.workspace.getWorkspaceFolder(
        vscode.Uri.file(parsed.fsPath)
      );
    }
  }
  return vscode.workspace.getWorkspaceFolder(uri);
}

function getActiveResourceUri(): vscode.Uri | undefined {
  if (vscode.window.activeTextEditor?.document.uri) {
    return vscode.window.activeTextEditor.document.uri;
  }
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

export interface SidebarSnapshot {
  item: vscode.TreeItem;
  node: FeedbackTreeNode;
  children: SidebarSnapshot[];
}

/** Read-only view of state the VS Code API does not expose; returned only in `ExtensionMode.Test`. */
export interface ExtensionTestSurface {
  statusBarText(): string;
  sidebar(): SidebarSnapshot[];
  editorThreads(): { thread: vscode.CommentThread; id: ThreadId | null }[];
  activeThreadId(): ThreadId | null;
}

export function activate(
  context: vscode.ExtensionContext
): ExtensionTestSurface | undefined {
  const output = vscode.window.createOutputChannel("Agent Feedback");
  const sessions = new Map<string, WorkspaceSession>();
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBar.command = "agentFeedback.threadsView.focus";
  context.subscriptions.push(output, statusBar);
  // Stamped into the packaged package.json by `xtask dist`; absent when run from source.
  const build: unknown = context.extension.packageJSON.agentFeedbackBuild;
  const buildNote = typeof build === "string" ? `\n\nAgentFeedback build ${build}` : "";

  const log = (line: string): void => {
    output.appendLine(`[${new Date().toISOString()}] ${line}`);
  };

  const updateStatusBar = (): void => {
    if (sessions.size === 0) {
      void vscode.commands.executeCommand(
        "setContext",
        "agentFeedback.hasComments",
        false
      );
      void vscode.commands.executeCommand(
        "setContext",
        "agentFeedback.hasOpenComments",
        false
      );
      statusBar.backgroundColor = undefined;
      statusBar.color = undefined;
      statusBar.hide();
      return;
    }

    let open = 0;
    let resolved = 0;
    let toReview = 0;
    let incoming = 0;
    let missingBinary = false;
    for (const session of sessions.values()) {
      open += session.counts.open;
      resolved += session.counts.resolved;
      toReview += session.counts.awaiting_review;
      incoming += session.counts.incoming ?? 0;
      if (session.rpc.getStatus() === "missing_binary") {
        missingBinary = true;
      }
    }

    void vscode.commands.executeCommand(
      "setContext",
      "agentFeedback.hasComments",
      open + resolved + incoming > 0
    );
    void vscode.commands.executeCommand(
      "setContext",
      "agentFeedback.hasOpenComments",
      open > 0
    );

    if (missingBinary) {
      statusBar.text = "$(warning) Agent Feedback";
      statusBar.command = "agentFeedback.threadsView.focus";
      statusBar.backgroundColor = undefined;
      statusBar.color = undefined;
      statusBar.tooltip =
        "agent-feedback binary not found. Set agentFeedback.binaryPath to an absolute path in user settings, or install agent-feedback on PATH." +
        buildNote;
      statusBar.show();
      return;
    }

    const reviewSuffix = toReview > 0 ? ` · ${toReview} to review` : "";
    const incomingSuffix = incoming > 0 ? ` · ${incoming} incoming` : "";
    const summary = `Agent Feedback: ${open} open, ${toReview} to review, ${resolved - toReview} resolved, ${incoming} incoming (annotations found in PDFs, waiting for you to keep or delete them).`;
    if (open > 0) {
      statusBar.text = `$(clippy) Copy ${open} open${reviewSuffix}${incomingSuffix}`;
      statusBar.command = "agentFeedback.copyOpenForAgent";
      statusBar.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.prominentBackground"
      );
      statusBar.color = new vscode.ThemeColor(
        "statusBarItem.prominentForeground"
      );
      statusBar.tooltip = `${summary} Click to copy open feedback instructions for your agent.${buildNote}`;
    } else {
      statusBar.text =
        toReview > 0
          ? `$(eye) ${toReview} to review${incomingSuffix}`
          : incoming > 0
            ? `$(mail) ${incoming} incoming`
            : "$(comment) 0 open";
      statusBar.command = "agentFeedback.threadsView.focus";
      statusBar.backgroundColor = undefined;
      statusBar.color = undefined;
      statusBar.tooltip = `${summary} Click to open the Feedback sidebar.${buildNote}`;
    }
    statusBar.show();
  };

  const resolveSessionForUri = (
    uri: vscode.Uri
  ): WorkspaceSession | undefined => {
    const folder = getWorkspaceFolderForUri(uri);
    if (folder) {
      return sessions.get(folder.uri.fsPath);
    }
    if (sessions.size === 1) {
      return sessions.values().next().value;
    }
    return undefined;
  };

  let treeProvider: FeedbackTreeDataProvider | null = null;
  let webviewEditors: WebviewEditorsController | null = null;

  const commentsManager = new FeedbackCommentsManager({
    resolveSessionForUri,
    onCountsUpdated: () => {
      updateStatusBar();
      updateActiveFileContext();
    },
    onThreadsUpdated: () => {
      treeProvider?.refresh();
      webviewEditors?.syncReviewStates();
      updateActiveFileContext();
    },
    onLog: log,
  });

  const targetMatchesRelPath = (
    target: ArtifactTarget,
    relPath: string
  ): boolean => {
    if (target.kind === "workspace_file") {
      return target.path === relPath;
    }
    return target.new_path === relPath || target.old_path === relPath;
  };

  const resolveRelPathForUri = (
    session: WorkspaceSession,
    uri: vscode.Uri
  ): string | null => {
    if (uri.scheme === "git") {
      const parsed = parseGitUriQuery(uri.query, uri.fsPath || uri.path);
      if (parsed) {
        return uriToWorkspaceRelativePath(
          vscode.Uri.file(parsed.fsPath),
          session.workspaceRoot
        );
      }
    }
    return uriToWorkspaceRelativePath(uri, session.workspaceRoot);
  };

  const updateActiveFileContext = (): void => {
    const activeUri = getActiveResourceUri();
    const session = activeUri ? resolveSessionForUri(activeUri) : undefined;
    const relPath =
      activeUri && session ? resolveRelPathForUri(session, activeUri) : null;
    const hasOpen =
      Boolean(session && relPath) &&
      commentsManager
        .getAllThreads()
        .some(
          (rec) =>
            rec.session === session &&
            rec.detail.item.status === "open" &&
            !rec.detail.item.incoming &&
            targetMatchesRelPath(rec.detail.item.anchor.target, relPath!)
        );
    void vscode.commands.executeCommand(
      "setContext",
      "agentFeedback.activeFileHasOpenComments",
      hasOpen
    );
  };

  treeProvider = new FeedbackTreeDataProvider(() =>
    commentsManager.getAllThreads()
  );
  const treeView = vscode.window.createTreeView("agentFeedback.threadsView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  treeProvider.attachTreeView(treeView);
  context.subscriptions.push(commentsManager, treeProvider, treeView);

  const stepWorkspaceComment = async (
    direction: "prev" | "next",
    explicitCurrent?:
      | vscode.CommentThread
      | ThreadActionTarget
      | { currentThreadId?: ThreadId }
  ): Promise<void> => {
    if (!webviewEditors) {
      return;
    }

    let currentThreadId: ThreadId | null = null;
    if (explicitCurrent) {
      if ("currentThreadId" in explicitCurrent) {
        currentThreadId = explicitCurrent.currentThreadId ?? null;
      } else {
        currentThreadId =
          commentsManager.resolveActionTarget(
            explicitCurrent as vscode.CommentThread | ThreadActionTarget
          )?.id ?? null;
      }
    }

    if (!currentThreadId) {
      const activeWebview = webviewEditors.getActiveWebviewThread();
      if (activeWebview) {
        currentThreadId = activeWebview.threadId;
      }
    }

    if (!currentThreadId) {
      const inspected = commentsManager.getActiveInspectedThread();
      if (inspected) {
        currentThreadId = inspected.detail.item.id;
      }
    }

    if (!currentThreadId) {
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor) {
        const nearby = commentsManager.findThreadAtPosition(
          activeEditor.document.uri,
          activeEditor.selection.active
        );
        if (nearby) {
          currentThreadId = nearby.detail.item.id;
        }
      }
    }

    const step = stepReviewThread(commentsManager.getAllThreads(), {
      direction,
      currentThreadId,
      pinned: commentsManager.getPinnedWalk(),
    });

    if (!step.target) {
      void vscode.window.showInformationMessage(
        "No Agent Feedback comments to step through."
      );
      return;
    }

    commentsManager.setPinnedWalk(step.pinned);
    await revealFeedbackThread(step.target.session, step.target.detail, {
      commentsManager,
      webviewEditors,
      onLog: log,
      reviewPosition: { index: step.index, total: step.total },
    });
  };

  const baselineDocuments = new BaselineDocuments();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselineDocuments)
  );
  const showChange = async (session: WorkspaceSession, id: ThreadId): Promise<void> => {
    commentsManager.setActiveInspectedThread(session, id);
    try {
      const change = await session.rpc.request<ShowChangeResponse>("feedback.showChange", { id });
      await openShowChange(session.workspaceRoot, change, baselineDocuments);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Failed to show the change: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  webviewEditors = registerWebviewEditors(context, {
    extensionPath: context.extensionPath,
    resolveSessionForUri,
    getThreadDetail: (session, threadId) =>
      commentsManager.getThreadDetail(session, threadId),
    getReviewPosition: (_session, threadId) => {
      const pos = resolveThreadReviewPosition(
        commentsManager.getAllThreads(),
        threadId,
        commentsManager.getPinnedWalk()
      );
      return { index: pos.index, total: pos.total };
    },
    onStepThread: async (_session, direction, currentThreadId) => {
      await stepWorkspaceComment(direction, { currentThreadId });
    },
    onWebviewThreadFocused: (session, threadId) => {
      commentsManager.setActiveInspectedThread(session, threadId, {
        collapsePreviousResolved: true,
        expandCurrent: false,
      });
    },
    onShowChange: showChange,
    onCopyFilePrompt: async (session, target) => {
      const relPath =
        target.kind === "workspace_file" ? target.path : target.new_path;
      await copyFileOpenForAgent(session, relPath);
    },
    onLog: log,
  });

  const copySingleThreadPrompt = async (
    session: WorkspaceSession,
    detail: FeedbackDetail,
    noticeMessage: string
  ): Promise<void> => {
    if (detail.item.incoming) {
      void vscode.window.showInformationMessage(
        "Use this comment before copying it for an agent."
      );
      return;
    }
    if (detail.item.status !== "open") {
      void vscode.window.showInformationMessage(
        "Only open comments can be copied for an agent."
      );
      return;
    }
    const prompt = formatThreadPromptForAgent(detail, {
      workspaceName: session.workspaceName,
      workspaceRoot: session.workspaceRoot,
      binaryPath: session.rpc.getSpawnedBinaryPath(),
    });
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.setStatusBarMessage(noticeMessage, 2500);
    void vscode.window.showInformationMessage(noticeMessage);
  };

  type IncomingTarget =
    | FeedbackTreeGroupNode
    | FeedbackTreeSourceNode
    | FeedbackTreeThreadNode
    | vscode.CommentThread
    | undefined;

  /**
   * The Incoming section or one of its sources is decided in one go (Delete after one
   * confirmation); a single thread directly.
   */
  const decideIncomingFromUi = async (
    target: IncomingTarget,
    method: IncomingDecision
  ): Promise<void> => {
    if (!target) return;
    if ("kind" in target && target.kind !== "thread") {
      const key = target.kind === "source" ? target.key : `group:${target.section}`;
      if (method === "feedback.dismiss") {
        const n = target.items.length;
        const under = target.kind === "source" ? ` under "${target.label}"` : "";
        const choice = await vscode.window.showWarningMessage(
          `Delete ${n} incoming comment${n === 1 ? "" : "s"}${under}?`,
          {
            modal: true,
            detail: "They are deleted for good and do not come back.",
          },
          "Delete"
        );
        if (choice !== "Delete") return;
      }
      const skipped = await commentsManager.decideIncomingThreads(target.items, method);
      treeProvider?.setSkipped(key, skipped);
      return;
    }
    const skipped = await commentsManager.decideIncomingThreads([target], method);
    if (skipped > 0) {
      void vscode.window.showWarningMessage(
        "Comment thread was updated concurrently and has been refreshed. Please try again."
      );
    }
  };

  const clearResolved = async (): Promise<void> => {
    const threads = resolvedSectionThreads(commentsManager.getAllThreads());
    const n = threads.length;
    if (n === 0) {
      void vscode.window.showInformationMessage("There are no resolved comments.");
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Delete ${n} resolved comment${n === 1 ? "" : "s"}?`,
      {
        modal: true,
        detail: "They are deleted for good and do not come back.",
      },
      "Delete"
    );
    if (choice !== "Delete") return;
    const skipped = await commentsManager.deleteThreadsPinned(threads);
    treeProvider?.setSkipped("group:resolved", skipped);
  };

  const copyFileOpenForAgent = async (
    session: WorkspaceSession,
    relPath: string
  ): Promise<void> => {
    const openDetails = await commentsManager.fetchOpenDetails(session);
    const fileDetails = openDetails.filter((detail) =>
      targetMatchesRelPath(detail.item.anchor.target, relPath)
    );
    if (fileDetails.length === 0) {
      void vscode.window.showInformationMessage(
        `No open feedback comments in ${relPath}.`
      );
      return;
    }
    const prompt = formatMultiWorkspaceOpenPromptForAgent([
      {
        workspaceName: session.workspaceName,
        workspaceRoot: session.workspaceRoot,
        binaryPath: session.rpc.getSpawnedBinaryPath(),
        details: fileDetails,
      },
    ]);
    await vscode.env.clipboard.writeText(prompt);
    const notice = `Copied ${fileDetails.length} open comment(s) in ${relPath} — paste into your agent`;
    vscode.window.setStatusBarMessage(notice, 2500);
    void vscode.window.showInformationMessage(notice);
  };

  const getTargetSessions = (): WorkspaceSession[] => {
    const activeUri = getActiveResourceUri();
    const activeSession = activeUri ? resolveSessionForUri(activeUri) : undefined;
    return activeSession ? [activeSession] : [...sessions.values()];
  };

  const collectOpenSections = async (
    targetSessions: readonly WorkspaceSession[]
  ): Promise<{ sections: WorkspacePromptSectionInput[]; totalOpen: number }> => {
    const sections: WorkspacePromptSectionInput[] = [];
    let totalOpen = 0;

    for (const session of targetSessions) {
      try {
        const details = await commentsManager.fetchOpenDetails(session);
        if (details.length > 0) {
          totalOpen += details.length;
          sections.push({
            workspaceName: session.workspaceName,
            workspaceRoot: session.workspaceRoot,
            binaryPath: session.rpc.getSpawnedBinaryPath(),
            details,
          });
        }
      } catch (err) {
        log(
          `[${session.workspaceName}] Failed to fetch open feedback: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    return { sections, totalOpen };
  };

  const startSessionForFolder = (folder: vscode.WorkspaceFolder): void => {
    const key = folder.uri.fsPath;
    if (sessions.has(key)) {
      return;
    }

    const rpc = new StdioRpcClient({
      workspaceRoot: key,
      extensionPath: context.extensionPath,
      configuredBinaryPath: getConfiguredBinaryPath(),
      developmentMode:
        context.extensionMode === vscode.ExtensionMode.Development,
      onLog: (line) => log(`[${folder.name}] ${line}`),
      onStatusChange: (status, detail) => {
        if (status === "missing_binary") {
          log(
            `[${folder.name}] agent-feedback binary missing${detail ? ` (${detail})` : ""}. Set agentFeedback.binaryPath to an absolute path in user settings.`
          );
        }
        updateStatusBar();
      },
      onReconnect: () => {
        const existing = sessions.get(key);
        if (existing) {
          void commentsManager.syncWorkspace(existing, true);
        }
      },
    });

    const session: WorkspaceSession = {
      folder,
      workspaceRoot: key,
      workspaceName: folder.name,
      rpc,
      counts: {
        open: 0,
        resolved: 0,
        awaiting_review: 0,
        incoming: 0,
        total: 0,
      } satisfies StatusCounts,
      dispose: () => {
        unsubscribe();
        rpc.dispose();
      },
    };

    const unsubscribe = rpc.onEvent((event: HostEvent) => {
      void commentsManager.handleHostEvent(session, event);
    });

    sessions.set(key, session);
    rpc.start();
    updateStatusBar();
    void commentsManager.syncWorkspace(session, false);
  };

  const stopSessionForFolder = (folder: vscode.WorkspaceFolder): void => {
    const key = folder.uri.fsPath;
    const session = sessions.get(key);
    if (!session) {
      return;
    }
    commentsManager.disposeWorkspace(key);
    session.dispose();
    sessions.delete(key);
    updateStatusBar();
  };

  // Only spawn worker(s) when workspace folders exist.
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    startSessionForFolder(folder);
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateActiveFileContext();
    }),
    vscode.window.tabGroups.onDidChangeTabs(() => {
      updateActiveFileContext();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders((ev) => {
      for (const removed of ev.removed) {
        stopSessionForFolder(removed);
      }
      for (const added of ev.added) {
        startSessionForFolder(added);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((ev) => {
      if (ev.affectsConfiguration("agentFeedback.binaryPath")) {
        const binaryPath = getConfiguredBinaryPath();
        for (const session of sessions.values()) {
          session.rpc.restart(binaryPath);
          void commentsManager.syncWorkspace(session, true);
        }
      }
    }),
    vscode.commands.registerCommand("agentFeedback.addComment", () =>
      commentsManager.addComment()
    ),
    vscode.commands.registerCommand(
      "agentFeedback.submitComment",
      (reply: vscode.CommentReply) => commentsManager.submitComment(reply)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.cancelComment",
      (arg: vscode.CommentReply | vscode.CommentThread) =>
        commentsManager.cancelComment(arg)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.resolveThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.resolveThread(target)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.acceptThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.acceptThread(target)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.showChange",
      async (target: vscode.CommentThread | ThreadActionTarget) => {
        const resolved = commentsManager.resolveActionTarget(target);
        if (resolved) await showChange(resolved.session, resolved.id);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.reopenThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.reopenThread(target)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.deleteThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.deleteThread(target)
    ),
    vscode.commands.registerCommand("agentFeedback.clearResolved", clearResolved),
    vscode.commands.registerCommand(
      "agentFeedback.acceptAllReview",
      async (group: FeedbackTreeGroupNode) => {
        const skipped = await commentsManager.acceptThreadsPinned(group.items);
        treeProvider?.setSkipped("group:review", skipped);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.useIncoming",
      (target: IncomingTarget) => decideIncomingFromUi(target, "feedback.adopt")
    ),
    vscode.commands.registerCommand(
      "agentFeedback.dismissIncoming",
      (target: IncomingTarget) => decideIncomingFromUi(target, "feedback.dismiss")
    ),
    vscode.commands.registerCommand(
      "agentFeedback.copyThreadInstructions",
      async (target?: vscode.CommentThread | ThreadActionTarget) => {
        const resolved = commentsManager.resolveActionTarget(target);
        if (!resolved) {
          const active = commentsManager.getActiveInspectedThread();
          if (!active) {
            void vscode.window.showInformationMessage(
              "Select a feedback comment to copy instructions."
            );
            return;
          }
          const detail =
            (await commentsManager.getThreadDetail(
              active.session,
              active.detail.item.id
            )) ?? active.detail;
          await copySingleThreadPrompt(
            active.session,
            detail,
            "Copied comment instructions — paste into your agent"
          );
          return;
        }

        const detail =
          (await commentsManager.getThreadDetail(resolved.session, resolved.id)) ??
          (target && "detail" in target ? target.detail : null);
        if (!detail) {
          void vscode.window.showWarningMessage(
            "Could not load feedback comment details."
          );
          return;
        }
        await copySingleThreadPrompt(
          resolved.session,
          detail,
          "Copied comment instructions — paste into your agent"
        );
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.prevThread",
      async (target?: vscode.CommentThread | ThreadActionTarget) => {
        await stepWorkspaceComment("prev", target);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.nextThread",
      async (target?: vscode.CommentThread | ThreadActionTarget) => {
        await stepWorkspaceComment("next", target);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.openThread",
      (node: FeedbackTreeThreadNode | undefined) => {
        if (!webviewEditors) return;
        return openFeedbackThreadNode(node, {
          commentsManager,
          webviewEditors,
          onLog: log,
        });
      }
    ),
    vscode.commands.registerCommand("agentFeedback.refresh", async () => {
      if (sessions.size === 0) {
        void vscode.window.showInformationMessage(
          "Open a workspace folder to refresh Agent Feedback comments."
        );
        return;
      }
      const binaryPath = getConfiguredBinaryPath();
      await Promise.all(
        [...sessions.values()].map(async (session) => {
          if (session.rpc.getStatus() === "missing_binary") {
            session.rpc.restart(binaryPath);
          }
          await commentsManager.syncWorkspace(session, true);
        })
      );
    }),
    vscode.commands.registerCommand(
      "agentFeedback.copyOpenForAgent",
      async () => {
        const targetSessions = getTargetSessions();
        if (targetSessions.length === 0) {
          void vscode.window.showInformationMessage(
            "Open a workspace folder to copy open Agent Feedback comments."
          );
          return;
        }

        const { sections, totalOpen } =
          await collectOpenSections(targetSessions);
        if (totalOpen === 0) {
          void vscode.window.showInformationMessage(
            "No open feedback comments to copy."
          );
          return;
        }

        const prompt = formatMultiWorkspaceOpenPromptForAgent(sections);
        await vscode.env.clipboard.writeText(prompt);
        const notice = `Copied ${totalOpen} open comment(s) — paste into your agent`;
        vscode.window.setStatusBarMessage(notice, 2500);
        void vscode.window.showInformationMessage(notice);
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.copyFileOpenForAgent",
      async (resourceUri?: vscode.Uri) => {
        const uri =
          resourceUri instanceof vscode.Uri
            ? resourceUri
            : getActiveResourceUri();
        if (!uri) {
          void vscode.window.showInformationMessage(
            "Open a workspace file to copy its open feedback comments."
          );
          return;
        }
        const session = resolveSessionForUri(uri);
        if (!session) {
          void vscode.window.showInformationMessage(
            "Open a workspace folder to copy open Agent Feedback comments."
          );
          return;
        }
        const relPath = resolveRelPathForUri(session, uri);
        if (!relPath) {
          void vscode.window.showInformationMessage(
            "This file is outside the active workspace."
          );
          return;
        }
        await copyFileOpenForAgent(session, relPath);
      }
    ),
    {
      dispose: () => {
        for (const session of sessions.values()) {
          session.dispose();
        }
        sessions.clear();
      },
    }
  );

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined;
  }
  const tree = treeProvider;
  const snapshot = (node: FeedbackTreeNode): SidebarSnapshot => ({
    item: tree.getTreeItem(node),
    node,
    children: tree.getChildren(node).map(snapshot),
  });
  return {
    statusBarText: () => statusBar.text,
    sidebar: () => tree.getChildren().map(snapshot),
    editorThreads: () => commentsManager.editorThreads(),
    activeThreadId: () =>
      commentsManager.getActiveInspectedThread()?.detail.item.id ?? null,
  };
}

export function deactivate(): void {
  // All sessions, comment controllers, and RPC workers are disposed via context.subscriptions.
}
