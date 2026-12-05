import * as Predicate from "effect/Predicate";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

import { antigravityToolOutlivesPrompt } from "../../provider/acp/AntigravityProtocol.ts";

/**
 * Antigravity `IsDaemon: true` commands do not hold turns Working, but still need the ACP session
 * kept alive while idle so the agent can deliver its reply when the daemon exits.
 */
export function antigravityToolKeepsSessionAlive(toolCall: AcpToolCallState): boolean {
  return (
    toolCall.kind === "execute" &&
    !antigravityToolOutlivesPrompt(toolCall) &&
    Predicate.isObject(toolCall.data.rawInput) &&
    toolCall.data.rawInput.IsDaemon === true
  );
}
