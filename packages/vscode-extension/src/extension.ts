import * as vscode from "vscode";
import type {
  FeedbackSummary,
  HostEvent,
  ListFeedbackResponse,
  StatusCounts,
} from "@agent-feedback/protocol";
import { FeedbackCommentsManager, type ThreadActionTarget } from "./comments";
import {
  buildSendOpenFeedbackPrompt,
  resolveChatOpenCandidates,
} from "./feedback-view-model";
import { StdioRpcClient } from "./rpc-client";
import type { WorkspaceSession } from "./session";
import {
  FeedbackTreeDataProvider,
  type FeedbackTreeThreadNode,
  openFeedbackThreadNode,
} from "./tree-view";
import { formatOpenFeedbackForAgent, parseGitUriQuery } from "./uri-anchor";
import { registerWebviewEditors } from "./webview-editors";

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

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("AgentFeedback");
  const sessions = new Map<string, WorkspaceSession>();
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBar.command = "agentFeedback.sendOpenToAgent";
  context.subscriptions.push(output, statusBar);

  const log = (line: string): void => {
    output.appendLine(`[${new Date().toISOString()}] ${line}`);
  };

  const updateStatusBar = (): void => {
    if (sessions.size === 0) {
      statusBar.hide();
      return;
    }

    let open = 0;
    let resolved = 0;
    let missingBinary = false;
    for (const session of sessions.values()) {
      open += session.counts.open;
      resolved += session.counts.resolved;
      if (session.rpc.getStatus() === "missing_binary") {
        missingBinary = true;
      }
    }

    if (missingBinary) {
      statusBar.text = "$(warning) AgentFeedback";
      statusBar.tooltip =
        "agent-feedback binary not found. Set agentFeedback.binaryPath or install agent-feedback on PATH.";
      statusBar.show();
      return;
    }

    statusBar.text =
      open > 0
        ? `$(send) Send ${open} Feedback${open === 1 ? "" : "s"} to Agent`
        : "$(comment) 0 Open Feedback";
    statusBar.tooltip = `AgentFeedback: ${open} open, ${resolved} resolved thread(s). Click to send open feedback to AI agent.`;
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
  const commentsManager = new FeedbackCommentsManager({
    resolveSessionForUri,
    onCountsUpdated: updateStatusBar,
    onThreadsUpdated: () => {
      treeProvider?.refresh();
    },
    onLog: log,
  });
  treeProvider = new FeedbackTreeDataProvider(() =>
    commentsManager.getAllThreads()
  );
  const treeView = vscode.window.createTreeView("agentFeedback.threadsView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  treeProvider.attachTreeView(treeView);
  context.subscriptions.push(commentsManager, treeProvider, treeView);

  const webviewEditors = registerWebviewEditors(context, {
    extensionPath: context.extensionPath,
    resolveSessionForUri,
    onLog: log,
  });

  const startSessionForFolder = (folder: vscode.WorkspaceFolder): void => {
    const key = folder.uri.fsPath;
    if (sessions.has(key)) {
      return;
    }

    const rpc = new StdioRpcClient({
      workspaceRoot: key,
      extensionPath: context.extensionPath,
      configuredBinaryPath: getConfiguredBinaryPath(),
      onLog: (line) => log(`[${folder.name}] ${line}`),
      onStatusChange: (status, detail) => {
        if (status === "missing_binary") {
          log(
            `[${folder.name}] agent-feedback binary missing (${detail ?? ""}). Configure agentFeedback.binaryPath.`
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
      counts: { open: 0, resolved: 0, total: 0 } satisfies StatusCounts,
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
      "agentFeedback.reopenThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.reopenThread(target)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.deleteThread",
      (target: vscode.CommentThread | ThreadActionTarget) =>
        commentsManager.deleteThread(target)
    ),
    vscode.commands.registerCommand(
      "agentFeedback.openThread",
      (node: FeedbackTreeThreadNode | undefined) =>
        openFeedbackThreadNode(node, webviewEditors, log)
    ),
    vscode.commands.registerCommand("agentFeedback.refresh", async () => {
      if (sessions.size === 0) {
        void vscode.window.showInformationMessage(
          "Open a workspace folder to refresh AgentFeedback comments."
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
      "agentFeedback.sendOpenToAgent",
      async () => {
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        const targetSessions =
          activeUri && resolveSessionForUri(activeUri)
            ? [resolveSessionForUri(activeUri)!]
            : [...sessions.values()];

        if (targetSessions.length === 0) {
          void vscode.window.showInformationMessage(
            "Open a workspace folder to send AgentFeedback comments."
          );
          return;
        }

        const openItems: FeedbackSummary[] = [];
        for (const session of targetSessions) {
          try {
            const resp = await session.rpc.request<ListFeedbackResponse>(
              "feedback.list",
              { status: ["open"], limit: 200 }
            );
            openItems.push(...resp.items);
          } catch (err) {
            log(
              `[${session.workspaceName}] Failed to list open feedback: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }

        if (openItems.length === 0) {
          void vscode.window.showInformationMessage(
            "No open feedback comments to send."
          );
          return;
        }

        const prompt = buildSendOpenFeedbackPrompt(
          openItems,
          commentsManager.getDetailsMap()
        );
        await vscode.env.clipboard.writeText(prompt);

        const availableCommands = await vscode.commands.getCommands(true);
        const { primaryQueryCommand, fallbackFocusCommands } =
          resolveChatOpenCandidates(availableCommands);

        let chatDispatched = false;
        if (primaryQueryCommand) {
          try {
            await vscode.commands.executeCommand(primaryQueryCommand, {
              query: prompt,
            });
            chatDispatched = true;
          } catch (err) {
            log(
              `Chat command ${primaryQueryCommand} failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }

        if (!chatDispatched) {
          for (const fallbackCmd of fallbackFocusCommands) {
            try {
              await vscode.commands.executeCommand(fallbackCmd);
              chatDispatched = true;
              break;
            } catch (err) {
              log(
                `Fallback chat command ${fallbackCmd} failed: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        }

        void vscode.window.showInformationMessage(
          chatDispatched
            ? "Feedback prompt sent (also copied to clipboard — Ctrl+V if needed)"
            : "Feedback prompt copied to clipboard — Ctrl+V in your AI chat to send"
        );
      }
    ),
    vscode.commands.registerCommand(
      "agentFeedback.copyOpenForAgent",
      async () => {
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        const targetSessions =
          activeUri && resolveSessionForUri(activeUri)
            ? [resolveSessionForUri(activeUri)!]
            : [...sessions.values()];

        if (targetSessions.length === 0) {
          void vscode.window.showInformationMessage(
            "Open a workspace folder to copy open AgentFeedback threads."
          );
          return;
        }

        const sections: string[] = [];
        let totalOpen = 0;

        for (const session of targetSessions) {
          try {
            const resp = await session.rpc.request<ListFeedbackResponse>(
              "feedback.list",
              { status: ["open"], limit: 200 }
            );
            if (resp.items.length > 0) {
              totalOpen += resp.items.length;
              sections.push(
                formatOpenFeedbackForAgent(session.workspaceName, resp.items)
              );
            }
          } catch (err) {
            log(
              `[${session.workspaceName}] Failed to list open feedback: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }

        if (totalOpen === 0) {
          void vscode.window.showInformationMessage(
            "No open AgentFeedback threads to copy."
          );
          return;
        }

        await vscode.env.clipboard.writeText(sections.join("\n\n---\n\n"));
        void vscode.window.showInformationMessage(
          `Copied ${totalOpen} open AgentFeedback thread(s) to clipboard.`
        );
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
}

export function deactivate(): void {
  // All sessions, comment controllers, and RPC workers are disposed via context.subscriptions.
}
