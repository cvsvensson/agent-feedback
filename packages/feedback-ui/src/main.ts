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

  if (detectVsCodeWebviewContext()) {
    let vsCodeTransport: VsCodeWebviewTransport;
    try {
      vsCodeTransport = new VsCodeWebviewTransport();
    } catch (err) {
      mountApp(root);
      console.error("Failed to initialize VsCodeWebviewTransport:", err);
      return;
    }

    let serverInfo: DocumentServerInfo | undefined;
    let startupError: string | null = null;
    if (!vsCodeTransport.initialTarget) {
      try {
        serverInfo = await vsCodeTransport.fetchServerInfo();
      } catch (err) {
        startupError =
          err instanceof TransportError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : "Failed to query server info from VS Code extension host";
      }
    } else {
      serverInfo = {
        workspace_name: vsCodeTransport.workspaceName,
        capabilities: vsCodeTransport.capabilities,
      };
    }

    mountApp(root, {
      transport: vsCodeTransport,
      serverInfo,
      initialTarget:
        vsCodeTransport.initialTarget ?? serverInfo?.initial_target ?? null,
      startupError,
    });
    return;
  }

  const transport = new HttpWsTransport();

  let serverInfo: DocumentServerInfo | undefined;
  let startupError: string | null = null;
  try {
    serverInfo = await transport.fetchServerInfo();
  } catch (err) {
    startupError =
      err instanceof TransportError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : "Failed to connect to AgentFeedback server";
  }

  mountApp(root, {
    transport,
    serverInfo,
    initialTarget:
      transport.initialTarget ?? serverInfo?.initial_target ?? null,
    startupError,
  });
}

void bootDocumentViewer();
