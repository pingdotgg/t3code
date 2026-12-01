import type { BatchResult, Transport } from "@gils/analytics";
import type { ProblemAnalyticsForwardResult, ProblemAnalyticsRoute } from "@t3tools/contracts";

/** Hands one post to a T3 server; null when no connected server took it. */
export type ProblemAnalyticsSend = (
  route: ProblemAnalyticsRoute,
  body: unknown,
) => Promise<ProblemAnalyticsForwardResult | null>;

// 408 and 429 can pass; every other 4xx rejects the batch itself, as in the SDK's own transport.
const isRejected = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

export function batchResult(result: ProblemAnalyticsForwardResult | null): BatchResult {
  if (result === null || result.status === 0) return { kind: "retry", status: 0 };
  if (result.status >= 200 && result.status < 300) {
    return {
      kind: "ok",
      response: result.body as Extract<BatchResult, { kind: "ok" }>["response"],
    };
  }
  return isRejected(result.status)
    ? { kind: "drop", status: result.status }
    : { kind: "retry", status: result.status };
}

/**
 * The SDK's transport over the client's T3 connection, so analytics works wherever T3 does (local,
 * remote, relay) and no client ever calls a Worker itself.
 */
export function connectionTransport(send: ProblemAnalyticsSend): Transport {
  return {
    async batch(body) {
      return batchResult(await send("batch", body).catch(() => null));
    },
    beacon(body) {
      void send("beacon", body).catch(() => null);
    },
    async delete(body) {
      const result = await send("delete", body).catch(() => null);
      const answer = result?.body as { readonly ok?: unknown } | null | undefined;
      return result !== null && result.status === 200 && answer?.ok === true;
    },
  };
}
