import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";

/**
 * Whether an environment is still coming up for the first time since the app started, so nothing
 * can be said yet about its workflows. A reconnect also presents as "connecting" (a failed probe,
 * the network coming back), and that is not a start: the environment has been connected before.
 */
export function environmentStarting(input: {
  /** Null while the catalog does not list the environment yet. */
  readonly phase: EnvironmentConnectionPhase | null;
  readonly unreachable: boolean;
  readonly hasServerConfig: boolean;
  readonly connectedBefore: boolean;
}): boolean {
  if (input.unreachable) return false;
  if (input.phase === null) return true;
  if (input.phase === "connected") return !input.hasServerConfig;
  return input.phase === "connecting" && !input.connectedBefore;
}
