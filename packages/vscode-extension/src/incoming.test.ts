import test from "node:test";
import assert from "node:assert/strict";
import { decideIncoming, type IncomingDecision } from "./incoming";

function fakeServer(changed: Set<string>) {
  const adopted: string[] = [];
  const calls: number[] = [];
  const request = async (_method: IncomingDecision, params: unknown) => {
    const { threads } = params as { threads: { id: string }[] };
    calls.push(threads.length);
    // Like the server, stops at the first thread that changed since it was shown.
    for (const t of threads) {
      if (changed.has(t.id)) {
        throw Object.assign(new Error("etag conflict"), { code: "etag_conflict" });
      }
      adopted.push(t.id);
    }
    return [];
  };
  return { request, adopted, calls };
}

test("Use on a group adopts all threads in one request", async () => {
  const server = fakeServer(new Set());
  const result = await decideIncoming(server.request, "feedback.adopt", [
    { id: "a" },
    { id: "b" },
    { id: "c" },
  ]);
  assert.deepEqual(result, { done: ["a", "b", "c"], skipped: [] });
  assert.deepEqual(server.calls, [3]);
});

test("Use on a group still adopts the rest when one thread changed", async () => {
  const server = fakeServer(new Set(["b"]));
  const result = await decideIncoming(server.request, "feedback.adopt", [
    { id: "a" },
    { id: "b" },
    { id: "c" },
  ]);
  assert.deepEqual(result, { done: ["a", "c"], skipped: ["b"] });
  assert.ok(server.adopted.includes("c"));
});

test("A failure other than a changed thread is thrown, not reported as skipped", async () => {
  const request = async () => {
    throw Object.assign(new Error("trust record is locked"), { code: "internal_error" });
  };
  await assert.rejects(
    decideIncoming(request, "feedback.adopt", [{ id: "a" }]),
    /trust record is locked/
  );
});