import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId, WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const warmThreadSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:thread:warm-session",
  tag: WS_METHODS.threadWarmSession,
});

/**
 * Starts the thread's agent session while a dictation is still being spoken. It only saves the
 * message time: a server without it, or one out of reach, starts the session on send.
 */
export function warmThreadSession(environmentId: EnvironmentId, threadId: ThreadId): void {
  void runAtomCommand(
    appAtomRegistry,
    warmThreadSessionCommand,
    { environmentId, input: { threadId } },
    { reportFailure: false, reportDefect: false },
  );
}
