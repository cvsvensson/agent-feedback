import * as vscode from "vscode";

export function activate(context: vscode.ExtensionContext): void {
  const openStudio = vscode.commands.registerCommand(
    "agentFeedback.openStudio",
    () => {
      vscode.window.showInformationMessage(
        "AgentFeedback Studio extension stub activated."
      );
    }
  );
  context.subscriptions.push(openStudio);
}

export function deactivate(): void {
  // Cleaned up in Task 3C.
}
