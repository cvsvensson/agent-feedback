import { TransportError } from "@agent-feedback/protocol";
import type { DocumentServerInfo } from "./core/store.js";
import { HttpWsTransport } from "./transports/http-ws.js";
import {
  detectVsCodeWebviewContext,
  VsCodeWebviewTransport,
} from "./transports/vscode-webview.js";
import { mountApp } from "./ui/app.js";

async function bootDocumentViewer(): Promise<void> {
  if (typeof document === "undefined") return;
  const root =
    document.getElementById("app") ??
    document.getElementById("root") ??
    document.body;

  let transport: HttpWsTransport | VsCodeWebviewTransport;
  let serverInfo: DocumentServerInfo | undefined;
  let failure = "Failed to connect to Agent Feedback server";
  if (detectVsCodeWebviewContext()) {
    try {
      transport = new VsCodeWebviewTransport();
    } catch (err) {
      mountApp(root);
      console.error("Failed to initialize VsCodeWebviewTransport:", err);
      return;
    }
    // A webview opened on one document already knows all it needs from the server.
    if (transport.initialTarget) {
      serverInfo = { workspace_name: transport.workspaceName };
    }
    failure = "Failed to query server info from VS Code extension host";
  } else {
    transport = new HttpWsTransport();
  }

  let startupError: string | null = null;
  if (!serverInfo) {
    try {
      serverInfo = await transport.fetchServerInfo();
    } catch (err) {
      startupError =
        err instanceof TransportError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : failure;
    }
  }

  mountApp(root, {
    transport,
    serverInfo,
    initialTarget: transport.initialTarget ?? serverInfo?.initial_target ?? null,
    startupError,
  });
}

void bootDocumentViewer();
