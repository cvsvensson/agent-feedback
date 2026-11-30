import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { HostEvent } from "@agent-feedback/protocol";
import {
  resolveAgentFeedbackBinary,
  RpcClientError,
  type RpcStreams,
  StdioRpcClient,
} from "./rpc-client";

function createMockPipePair() {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();

  const streams: RpcStreams = {
    stdin: toServer,
    stdout: fromServer,
    stderr,
  };

  return { toServer, fromServer, stderr, streams };
}

test("resolveAgentFeedbackBinary checks priority order on POSIX and Windows", () => {
  const existing = new Set<string>([
    "/ext/bin/agent-feedback",
    "/ws/target/release/agent-feedback",
    "/ws/target/debug/agent-feedback",
    "/ws/target/verify/debug/agent-feedback",
  ]);

  // 1. Explicit setting wins over everything
  assert.equal(
    resolveAgentFeedbackBinary({
      configuredPath: "/custom/agent-feedback",
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/custom/agent-feedback"
  );

  // Relative configured path resolves against workspaceRoot
  assert.equal(
    resolveAgentFeedbackBinary({
      configuredPath: "./bin/dev-af",
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/ws/bin/dev-af"
  );

  // 2. <extensionPath>/bin/agent-feedback
  assert.equal(
    resolveAgentFeedbackBinary({
      configuredPath: "   ",
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/ext/bin/agent-feedback"
  );

  // 3. target/release
  existing.delete("/ext/bin/agent-feedback");
  assert.equal(
    resolveAgentFeedbackBinary({
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/ws/target/release/agent-feedback"
  );

  // 4. target/debug
  existing.delete("/ws/target/release/agent-feedback");
  assert.equal(
    resolveAgentFeedbackBinary({
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/ws/target/debug/agent-feedback"
  );

  // 5. target/verify/debug
  existing.delete("/ws/target/debug/agent-feedback");
  assert.equal(
    resolveAgentFeedbackBinary({
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: (p) => existing.has(p),
    }),
    "/ws/target/verify/debug/agent-feedback"
  );

  // 6. Fallback to PATH
  existing.clear();
  assert.equal(
    resolveAgentFeedbackBinary({
      extensionPath: "/ext",
      workspaceRoot: "/ws",
      platform: "linux",
      existsSync: () => false,
    }),
    "agent-feedback"
  );

  // Windows .exe suffix
  assert.equal(
    resolveAgentFeedbackBinary({
      extensionPath: "C:\\ext",
      workspaceRoot: "C:\\ws",
      platform: "win32",
      existsSync: (p) => p === "C:\\ws\\target\\verify\\debug\\agent-feedback.exe",
    }),
    "C:\\ws\\target\\verify\\debug\\agent-feedback.exe"
  );
});

test("StdioRpcClient correlates out-of-order responses and buffers split UTF-8 chunks", async () => {
  const { toServer, fromServer, streams } = createMockPipePair();
  const client = StdioRpcClient.fromStreams(streams);

  const sentLines: Array<{ id: number; method: string; params: unknown }> = [];
  let sentCarry = "";
  toServer.on("data", (chunk: Buffer) => {
    sentCarry += chunk.toString("utf8");
    let nl = sentCarry.indexOf("\n");
    while (nl !== -1) {
      const line = sentCarry.slice(0, nl);
      sentCarry = sentCarry.slice(nl + 1);
      sentLines.push(JSON.parse(line));
      nl = sentCarry.indexOf("\n");
    }
  });

  const p1 = client.request<{ label: string }>("server.info", { foo: 1 });
  const p2 = client.request<{ count: number }>("feedback.list", { limit: 10 });

  await new Promise((r) => setImmediate(r));
  assert.equal(sentLines.length, 2);
  assert.equal(sentLines[0].method, "server.info");
  assert.equal(sentLines[1].method, "feedback.list");

  // Respond out-of-order (id 2 first, then id 1), split across chunks including multi-byte UTF-8
  const resp2 = JSON.stringify({
    jsonrpc: "2.0",
    id: sentLines[1].id,
    result: { count: 42 },
  });
  const resp1 = JSON.stringify({
    jsonrpc: "2.0",
    id: sentLines[0].id,
    result: { label: "🚀 café — workspace" },
  });

  const combined = Buffer.from(`${resp2}\n${resp1}\n`, "utf8");
  // Split right inside multi-byte UTF-8 sequence in resp1
  const splitPoint = Buffer.byteLength(resp2, "utf8") + 1 + resp1.indexOf("🚀") + 2;
  fromServer.write(combined.subarray(0, splitPoint));
  await new Promise((r) => setTimeout(r, 10));
  fromServer.write(combined.subarray(splitPoint));

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r2, { count: 42 });
  assert.deepEqual(r1, { label: "🚀 café — workspace" });

  client.dispose();
});

test("StdioRpcClient converts JSON-RPC errors into typed RpcClientError", async () => {
  const { toServer, fromServer, streams } = createMockPipePair();
  const client = StdioRpcClient.fromStreams(streams);

  let capturedId = 0;
  toServer.once("data", (chunk: Buffer) => {
    const parsed = JSON.parse(chunk.toString("utf8").trim());
    capturedId = parsed.id;
    fromServer.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: capturedId,
        error: {
          code: -32004,
          message: "etag mismatch",
          data: {
            code: "etag_conflict",
            details: { expected: "abc" },
          },
        },
      }) + "\n"
    );
  });

  await assert.rejects(
    client.request("feedback.resolve", { id: "123456" }),
    (err: unknown) => {
      assert.ok(err instanceof RpcClientError);
      assert.equal(err.code, "etag_conflict");
      assert.equal(err.rpcCode, -32004);
      assert.equal(err.message, "etag mismatch");
      assert.deepEqual(err.details, { expected: "abc" });
      return true;
    }
  );

  client.dispose();
});

test("StdioRpcClient dispatches host.event notifications and stderr logs", async () => {
  const { toServer, fromServer, stderr, streams } = createMockPipePair();
  const logs: string[] = [];
  const client = StdioRpcClient.fromStreams(streams, {
    onLog: (line) => logs.push(line),
  });

  const events: HostEvent[] = [];
  const unsub = client.onEvent((ev) => events.push(ev));

  toServer.once("data", (chunk: Buffer) => {
    const parsed = JSON.parse(chunk.toString("utf8").trim());
    const notif1 = JSON.stringify({
      jsonrpc: "2.0",
      method: "host.event",
      params: {
        event: "store.updated",
        thread_id: "00000000-0000-4000-8000-000000000001",
        action: "resolved",
      },
    });
    const resp = JSON.stringify({
      jsonrpc: "2.0",
      id: parsed.id,
      result: { ok: true },
    });
    const notif2 = JSON.stringify({
      jsonrpc: "2.0",
      method: "host.event",
      params: {
        event: "artifact.changed",
        paths: ["src/main.rs"],
      },
    });
    fromServer.write(`${notif1}\n${resp}\n${notif2}\n`);
  });

  stderr.write("worker ready");
  stderr.write("\nsecond warning\n");

  const res = await client.request<{ ok: boolean }>("feedback.refresh", {});
  assert.deepEqual(res, { ok: true });
  await new Promise((r) => setImmediate(r));

  assert.equal(events.length, 2);
  assert.equal(events[0].event, "store.updated");
  assert.equal(events[1].event, "artifact.changed");
  assert.deepEqual(logs, ["worker ready", "second warning"]);

  unsub();
  client.dispose();
});

test("StdioRpcClient dispose closes stdin cleanly and stops pending calls", async () => {
  const { toServer, streams } = createMockPipePair();
  const client = StdioRpcClient.fromStreams(streams);

  let stdinEnded = false;
  toServer.on("finish", () => {
    stdinEnded = true;
  });

  const inflight = client.request("feedback.list", {});
  client.dispose();

  await assert.rejects(inflight, (err: unknown) => {
    assert.ok(err instanceof RpcClientError);
    assert.equal(err.code, "network_error");
    return true;
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(stdinEnded, true);

  await assert.rejects(client.request("server.info"), /disposed/);
});

test("StdioRpcClient respawns on unexpected exit and stops on ENOENT", async () => {
  let spawnCount = 0;
  let reconnectedCount = 0;
  const emitters: EventEmitter[] = [];

  const client = new StdioRpcClient({
    workspaceRoot: "/ws",
    baseBackoffMs: 15,
    maxBackoffMs: 30,
    resolveBinary: () => "mock-agent-feedback",
    spawnStreams: () => {
      spawnCount += 1;
      const emitter = new EventEmitter();
      emitters.push(emitter);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      return {
        stdin,
        stdout,
        onExit: (cb) => emitter.on("exit", cb),
        onError: (cb) => emitter.on("error", cb),
      };
    },
    onReconnect: () => {
      reconnectedCount += 1;
    },
  });

  client.start();
  assert.equal(spawnCount, 1);
  assert.equal(client.getStatus(), "connected");

  // Simulate unexpected crash of first process
  emitters[0].emit("exit", 1, null);
  assert.equal(client.getStatus(), "reconnecting");

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 2);
  assert.equal(reconnectedCount, 1);
  assert.equal(client.getStatus(), "connected");

  // Simulate missing binary ENOENT: must NOT loop respawns
  const enoent = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  emitters[1].emit("error", enoent);
  assert.equal(client.getStatus(), "missing_binary");

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawnCount, 2);

  client.dispose();
});
