import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { RPC_FAILURE_REASONS } from "./plan.ts";

export type RpcFailureReason = (typeof RPC_FAILURE_REASONS)[number];

let onRpcFailure: ((method: string, reason: RpcFailureReason) => void) | null = null;

/** Set by the started analytics; commands report through it without importing the SDK. */
export const setRpcFailureListener = (listener: typeof onRpcFailure) => {
  onRpcFailure = listener;
};

/** `server.getHostResources` → `server.get_host_resources`, the plan's id form. */
export const methodId = (method: string) =>
  method
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .slice(0, 48);

export function rpcFailureReason(cause: Cause.Cause<unknown>): RpcFailureReason | null {
  if (Cause.hasInterruptsOnly(cause)) return null;
  const error = Cause.squash(cause);
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  if (tag === "TimeoutError") return "timeout";
  if (tag === "EnvironmentRpcUnavailableError" || tag === "EnvironmentNotRegisteredError") {
    return "disconnected";
  }
  return Cause.hasDies(cause) || tag === "" ? "server_error" : "rejected";
}

/**
 * True while a command runs that the app started by itself (a refresh, a lookup on reconnect).
 * `rpc_failed` is about requests the person started, so these stay out of it.
 */
export class BackgroundRpc extends Context.Reference<boolean>(
  "@t3tools/client-runtime/problemAnalytics/BackgroundRpc",
  { defaultValue: () => false },
) {}

/** Reports a failed command; interruptions (the person left, the app closed) are not failures. */
export const reportRpcFailure = Effect.fn("ProblemAnalytics.reportRpcFailure")(function* (
  method: string,
  cause: Cause.Cause<unknown>,
) {
  if (onRpcFailure === null || (yield* BackgroundRpc)) return;
  const reason = rpcFailureReason(cause);
  if (reason !== null) onRpcFailure(methodId(method), reason);
});
