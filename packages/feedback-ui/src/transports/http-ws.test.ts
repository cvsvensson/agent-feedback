import test from "node:test";
import assert from "node:assert/strict";
import { TransportError } from "@agent-feedback/protocol";
import {
  discoverAuthFromLocation,
  HttpWsTransport,
  type WebSocketLike,
} from "./http-ws.js";

test("discoverAuthFromLocation saves #token to sessionStorage and strips #token while keeping #target", () => {
  const sessionMap = new Map<string, string>();
  let replacedUrl: string | null = null;

  const discovered = discoverAuthFromLocation({
    locationLike: {
      protocol: "http:",
      host: "127.0.0.1:49152",
      pathname: "/",
      search: "",
      hash: "#token=secret-xyz&target=fixtures%2Fsample.md",
    },
    sessionStorageLike: {
      getItem: (k) => sessionMap.get(k) ?? null,
      setItem: (k, v) => {
        sessionMap.set(k, v);
      },
    },
    historyLike: {
      replaceState: (_d, _u, url) => {
        replacedUrl = String(url);
      },
    },
  });

  assert.equal(discovered.token, "secret-xyz");
  assert.equal(discovered.initialTarget, "fixtures/sample.md");
  assert.equal(sessionMap.get("af_token:127.0.0.1:49152"), "secret-xyz");
  assert.equal(replacedUrl, "/#target=fixtures%2Fsample.md");

  // Reload without #token restores token from sessionStorage
  const reloaded = discoverAuthFromLocation({
    locationLike: {
      protocol: "http:",
      host: "127.0.0.1:49152",
      pathname: "/",
      search: "",
      hash: "#target=fixtures%2Fsample.md",
    },
    sessionStorageLike: {
      getItem: (k) => sessionMap.get(k) ?? null,
      setItem: (k, v) => {
        sessionMap.set(k, v);
      },
    },
  });
  assert.equal(reloaded.token, "secret-xyz");
  assert.equal(reloaded.initialTarget, "fixtures/sample.md");
});

test("HttpWsTransport sends Bearer token, serializes query params, appends ?token= to URLs, and parses structured errors", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];

  const transport = new HttpWsTransport({
    baseUrl: "http://127.0.0.1:5000",
    token: "tok_123",
    fetchFn: async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers["Authorization"] ?? null,
        body: init?.body ? String(init.body) : undefined,
      });

      if (url.endsWith("/api/info")) {
        return new Response(
          JSON.stringify({
            workspace_name: "Repo",
            initial_target: "README.md",
            capabilities: {
              supportsGitDiff: false,
              supportsBlobUpload: true,
              supportsOfflinePatchExport: false,
              supportsResolve: true,
              supportsRefresh: true,
              isReadOnly: false,
            },
          }),
          { status: 200 }
        );
      }

      if (url.includes("/api/artifact")) {
        return new Response(
          JSON.stringify({
            kind: "binary",
            target: {
              kind: "workspace_file",
              path: "plot.png",
              media_type: "raster_image",
            },
            media_type: "raster_image",
            sha256: "a".repeat(64),
            size_bytes: 128,
            mime_type: "image/png",
            raw_url: "/api/raw?path=plot.png",
          }),
          { status: 200 }
        );
      }

      if (url.includes("/api/feedback") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }

      if (url.includes("/api/feedback/refresh")) {
        return new Response(null, { status: 204 });
      }

      if (url.includes("/api/feedback/missing")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "not_found",
              message: "Thread missing not found",
              details: { id: "missing" },
            },
          }),
          { status: 404 }
        );
      }

      return new Response(
        JSON.stringify({
          counts: {
            open: 0,
            needs_clarification: 0,
            addressed: 0,
            resolved: 0,
            total: 0,
          },
          items: [],
          total_matched: 0,
        }),
        { status: 200 }
      );
    },
  });

  const info = await transport.fetchServerInfo();
  assert.equal(info.workspace_name, "Repo");
  assert.equal(transport.capabilities.supportsBlobUpload, true);

  assert.equal(
    transport.blobUrl("b".repeat(64)),
    `http://127.0.0.1:5000/api/blobs/${"b".repeat(64)}?token=tok_123`
  );

  const binArtifact = await transport.readArtifact({
    kind: "workspace_file",
    path: "plot.png",
    media_type: "raster_image",
  });
  assert.equal(binArtifact.kind, "binary");
  if (binArtifact.kind === "binary") {
    assert.equal(binArtifact.raw_url, "/api/raw?path=plot.png&token=tok_123");
  }

  // Status list comma-joined; omitted when all 4 statuses requested
  await transport.listFeedback({
    status: ["open", "addressed"],
    path: "src/lib.rs",
    limit: 25,
  });
  assert.ok(
    calls[calls.length - 1]!.url.includes("status=open%2Caddressed")
  );
  assert.ok(calls[calls.length - 1]!.url.includes("path=src%2Flib.rs"));

  await transport.listFeedback({
    status: ["open", "needs_clarification", "addressed", "resolved"],
  });
  assert.equal(calls[calls.length - 1]!.url.includes("status="), false);

  await transport.deleteFeedback("id-1", { expected_etag: "c".repeat(64) });
  assert.ok(
    calls[calls.length - 1]!.url.endsWith(
      `/api/feedback/id-1?expected_etag=${"c".repeat(64)}`
    )
  );
  await transport.refreshFeedback({ path: "src/lib.rs" });

  await assert.rejects(
    () => transport.getFeedback("missing"),
    (err: unknown) =>
      err instanceof TransportError &&
      err.code === "not_found" &&
      err.status === 404 &&
      err.message === "Thread missing not found"
  );

  for (const call of calls) {
    assert.equal(call.auth, "Bearer tok_123");
  }
});

test("HttpWsTransport WebSocket subscribes with ?token=, delivers events, and reconnects on close", async () => {
  const wsUrls: string[] = [];
  const sockets: WebSocketLike[] = [];
  const connStates: boolean[] = [];

  const transport = new HttpWsTransport({
    baseUrl: "http://127.0.0.1:4000",
    token: "ws-secret",
    reconnectBaseDelayMs: 15,
    reconnectMaxDelayMs: 30,
    onConnectionChange: (c) => connStates.push(c),
    webSocketFactory: (url) => {
      wsUrls.push(url);
      const sock: WebSocketLike = {
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        close: () => {},
      };
      sockets.push(sock);
      return sock;
    },
  });

  const received: unknown[] = [];
  const unsub = transport.subscribe((ev) => received.push(ev));

  assert.equal(wsUrls[0], "ws://127.0.0.1:4000/api/events?token=ws-secret");
  sockets[0]!.onopen?.({});
  sockets[0]!.onmessage?.({
    data: JSON.stringify({ event: "store.updated", action: "create" }),
  });
  assert.equal(received.length, 1);

  // Trigger unexpected close -> schedules backoff reconnect
  sockets[0]!.onclose?.({});
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(wsUrls.length, 2);
  assert.deepEqual(connStates.slice(0, 2), [true, false]);

  unsub();
  transport.dispose();
});
