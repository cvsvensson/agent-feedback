import type { ThreadRef } from "@agent-feedback/protocol";

export type IncomingDecision = "feedback.adopt" | "feedback.dismiss";

export interface IncomingDecisionResult {
  done: string[];
  skipped: string[];
}

function errorCode(err: unknown): unknown {
  return typeof err === "object" && err !== null && "code" in err
    ? (err as { code: unknown }).code
    : undefined;
}

/**
 * Sends one request per thread. Threads that changed or are gone are not held against
 * the rest: they are skipped, or counted as done when `goneIsDone`. Other failures are thrown.
 */
async function eachThread(
  threads: readonly ThreadRef[],
  send: (thread: ThreadRef) => Promise<unknown>,
  goneIsDone: boolean
): Promise<IncomingDecisionResult> {
  const result: IncomingDecisionResult = { done: [], skipped: [] };
  for (const thread of threads) {
    try {
      await send(thread);
      result.done.push(thread.id);
    } catch (err) {
      const code = errorCode(err);
      if (code !== "etag_conflict" && code !== "not_found") throw err;
      const gone = goneIsDone && code === "not_found";
      (gone ? result.done : result.skipped).push(thread.id);
    }
  }
  return result;
}

/**
 * Uses or dismisses threads in one request. The server stops at the first thread that
 * changed since it was shown, so on failure each thread is retried alone and the ones
 * that changed or are gone are returned as skipped instead of holding back the rest.
 * Any other failure is thrown, so the caller can show it.
 */
export async function decideIncoming(
  request: (method: IncomingDecision, params: unknown) => Promise<unknown>,
  method: IncomingDecision,
  threads: readonly ThreadRef[]
): Promise<IncomingDecisionResult> {
  if (threads.length === 0) return { done: [], skipped: [] };
  try {
    await request(method, { threads });
    return { done: threads.map((t) => t.id), skipped: [] };
  } catch {
    // Retried one by one below.
  }
  // The failed batch may already have dismissed some of them.
  return eachThread(
    threads,
    (thread) => request(method, { threads: [thread] }),
    method === "feedback.dismiss"
  );
}

/** Deletes each thread pinned to its etag; threads that changed since are skipped and stay. */
export function deleteThreads(
  request: (method: "feedback.delete", params: unknown) => Promise<unknown>,
  threads: readonly ThreadRef[]
): Promise<IncomingDecisionResult> {
  return eachThread(
    threads,
    (thread) =>
      request("feedback.delete", {
        id: thread.id,
        request: { expected_etag: thread.expected_etag ?? null },
      }),
    true
  );
}

/** Resolves each thread as the user, pinned to its etag; threads that changed since are skipped. */
export function acceptThreads(
  request: (method: "feedback.resolve", params: unknown) => Promise<unknown>,
  threads: readonly ThreadRef[]
): Promise<IncomingDecisionResult> {
  return eachThread(
    threads,
    (thread) =>
      request("feedback.resolve", {
        id: thread.id,
        request: { author: "user", expected_etag: thread.expected_etag ?? null },
      }),
    false
  );
}
