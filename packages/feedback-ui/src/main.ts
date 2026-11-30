import { TransportError } from "@agent-feedback/protocol";
import {
  HttpWsTransport,
  isDemoModeRequested,
  type ServerInfoResponse,
} from "./transports/http-ws.js";
import { createDemoTransport } from "./transports/mock-memory.js";
import { mountApp, type MountedStudio } from "./ui/app.js";

async function bootBrowserStudio(): Promise<void> {
  if (typeof document === "undefined") return;
  const root =
    document.getElementById("app") ??
    document.getElementById("root") ??
    document.body;

  if (isDemoModeRequested()) {
    const demoTransport = await createDemoTransport();
    const serverInfo = await demoTransport.fetchServerInfo();
    mountApp(root, {
      transport: demoTransport,
      serverInfo,
      initialTargetPath: serverInfo.initial_target,
      isDemo: true,
    });
    return;
  }

  let studio: MountedStudio | void;
  const transport = new HttpWsTransport({
    onConnectionChange(connected) {
      studio?.store.setWsConnected(connected);
    },
  });

  let serverInfo: ServerInfoResponse | undefined;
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

  studio = mountApp(root, {
    transport,
    serverInfo,
    initialTargetPath:
      transport.initialTarget ?? serverInfo?.initial_target ?? null,
    isDemo: false,
    startupError,
  });
}

void bootBrowserStudio();
