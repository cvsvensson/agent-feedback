import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ShowChangeResponse } from "@agent-feedback/protocol";
import { resolveSafeWorkspaceAbsPath } from "./uri-anchor";

export const BASELINE_SCHEME = "agent-feedback-baseline";

/** Read-only documents holding a file's text as it was when a comment was written. */
export class BaselineDocuments implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();

  /** A URI whose document is `text`; its path keeps the file name for syntax highlighting. */
  add(relPath: string, text: string): vscode.Uri {
    const hash = crypto.createHash("sha256").update(text).digest("hex");
    const uri = vscode.Uri.from({ scheme: BASELINE_SCHEME, path: `/${relPath}`, query: hash });
    this.texts.set(uri.toString(), text);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const text = this.texts.get(uri.toString());
    if (text === undefined) {
      throw new Error("This copy is gone; use Show Change on the comment again.");
    }
    return text;
  }
}

/**
 * Opens VS Code's diff editor from the file as commented to the file now, with the commented
 * lines selected; says so instead when the file has not changed.
 */
export async function openShowChange(
  workspaceRoot: string,
  change: ShowChangeResponse,
  documents: BaselineDocuments
): Promise<void> {
  if (!change.changed) {
    void vscode.window.showInformationMessage(
      `${change.path} has not changed since this comment was written.`
    );
    return;
  }
  const absPath = resolveSafeWorkspaceAbsPath(workspaceRoot, change.path);
  if (!absPath) {
    void vscode.window.showWarningMessage(`Refusing to open a file outside the workspace: ${change.path}`);
    return;
  }
  const current = vscode.Uri.file(absPath);
  const column = vscode.window.visibleTextEditors.find(
    (ed) => ed.document.uri.fsPath === current.fsPath
  )?.viewColumn;
  const start = Math.max(0, change.lines.start_line - 1);
  await vscode.commands.executeCommand(
    "vscode.diff",
    documents.add(change.path, change.baseline_text),
    current,
    `${path.posix.basename(change.path)} (when commented ↔ now)`,
    {
      viewColumn: column ?? vscode.ViewColumn.One,
      selection: new vscode.Range(start, 0, Math.max(start, change.lines.end_line - 1), 0),
    } satisfies vscode.TextDocumentShowOptions
  );
}
