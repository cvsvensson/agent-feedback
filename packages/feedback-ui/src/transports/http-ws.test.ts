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
});

test("HttpWsTransport supports v3 endpoints, blobs, raw bytes, git diff targets, and structured errors", async () => {
  const calls: Array<{
    url: string;
    method: string;
    auth: string | null;
    contentType: string | null;
    body?: string;
  }> = [];

  const pngFixture = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const blobSha = "b".repeat(64);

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
        contentType: headers["Content-Type"] ?? null,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.endsWith("/api/info")) {
        return new Response(
          JSON.stringify({
            workspace_name: "Repo",
            initial_target: "README.md",
            capabilities: {
              supportsGitDiff: true,
              supportsBlobUpload: true,
              supportsResolve: true,
              supportsRefresh: true,
              isReadOnly: false,
            },
          }),
          { status: 200 }
        );
      }

      if (url.includes("/api/raw?path=")) {
        return new Response(pngFixture, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }

      if (url.endsWith("/api/blobs") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            blob: {
              sha256: blobSha,
              media_type: "image/png",
              width: 100,
              height: 50,
              byte_size: pngFixture.byteLength,
            },
          }),
          { status: 201 }
        );
      }

      if (url.includes(`/api/blobs/${blobSha}`)) {
        return new Response(pngFixture, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }

      if (url.includes("/api/artifact")) {
        if (url.includes("target=")) {
          return new Response(
            JSON.stringify({
              kind: "diff",
              new_path: "src/lib.rs",
              change_kind: "modified",
              basis: { kind: "working_tree_vs_index" },
              media_type: "text",
              is_binary: false,
              hunks: [],
            }),
            { status: 200 }
          );
        }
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

      if (
        url.includes("/api/feedback/id-1/resolve") ||
        url.includes("/api/feedback/id-1/reopen") ||
        url.includes("/api/feedback/id-1/reply")
      ) {
        return new Response(
          JSON.stringify({
            etag: "e".repeat(64),
            item: {
              schema_version: 1,
              id: "id-1",
              status: url.includes("/resolve") ? "resolved" : "open",
              anchor: {
                target: {
                  kind: "workspace_file",
                  path: "README.md",
                  media_type: "markdown",
                },
                selector: { kind: "whole_artifact" },
              },
              created_at: "2026-11-30T08:00:00Z",
              updated_at: "2026-11-30T08:01:00Z",
              comments: [
                {
                  id: "m-1",
                  author: "user",
                  body: "hello",
                  created_at: "2026-11-30T08:00:00Z",
                },
              ],
            },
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
          counts: { open: 0, resolved: 0, total: 0 },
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
  assert.equal(transport.capabilities.supportsGitDiff, true);

  assert.equal(
    transport.blobUrl(blobSha),
    `http://127.0.0.1:5000/api/blobs/${blobSha}?token=tok_123`
  );

  // Blob upload & download
  const uploaded = await transport.uploadBlob(pngFixture);
  assert.equal(uploaded.sha256, blobSha);
  const downloaded = await transport.readBlobBytes(blobSha);
  assert.deepEqual(downloaded, pngFixture);

  // Binary artifact & raw bytes
  const binTarget = {
    kind: "workspace_file" as const,
    path: "plot.png",
    media_type: "raster_image" as const,
  };
  const binArtifact = await transport.readArtifact(binTarget);
  assert.equal(binArtifact.kind, "binary");
  if (binArtifact.kind === "binary") {
    assert.equal(binArtifact.raw_url, "/api/raw?path=plot.png&token=tok_123");
  }
  const rawBytes = await transport.readArtifactBytes(binTarget);
  assert.equal(rawBytes.mimeType, "image/png");
  assert.deepEqual(rawBytes.bytes, pngFixture);

  // Git diff artifact read sends ?target=JSON
  const diffArtifact = await transport.readArtifact({
    kind: "git_diff_entry",
    new_path: "src/lib.rs",
    change_kind: "modified",
    basis: { kind: "working_tree_vs_index" },
    media_type: "text",
  });
  assert.equal(diffArtifact.kind, "diff");

  // 2-state status filters: omitted when both ["open", "resolved"] requested
  await transport.listFeedback({ status: ["open"], path: "src/lib.rs" });
  assert.ok(calls[calls.length - 1]!.url.includes("status=open"));

  await transport.listFeedback({ status: ["open", "resolved"] });
  assert.equal(calls[calls.length - 1]!.url.includes("status="), false);

  // Resolve / reopen / reply / delete
  const resDetail = await transport.resolveFeedback("id-1", {
    author: "user",
    reply: "Looks good",
  });
  assert.equal(resDetail.item.status, "resolved");

  const reopDetail = await transport.reopenFeedback("id-1", { author: "user" });
  assert.equal(reopDetail.item.status, "open");

  await transport.replyFeedback("id-1", { author: "user", body: "Follow up" });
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
      err.status === 404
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
    data: JSON.stringify({ event: "store.updated", action: "created" }),
  });
  assert.equal(received.length, 1);

  sockets[0]!.onclose?.({});
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(wsUrls.length, 2);
  assert.deepEqual(connStates.slice(0, 2), [true, false]);

  unsub();
  transport.dispose();
});
