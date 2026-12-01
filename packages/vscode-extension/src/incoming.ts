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
  const result: IncomingDecisionResult = { done: [], skipped: [] };
  for (const thread of threads) {
    try {
      await request(method, { threads: [thread] });
      result.done.push(thread.id);
    } catch (err) {
      const code = errorCode(err);
      if (code !== "etag_conflict" && code !== "not_found") throw err;
      // The failed batch may already have dismissed it.
      const gone = method === "feedback.dismiss" && code === "not_found";
      (gone ? result.done : result.skipped).push(thread.id);
    }
  }
  return result;
}
