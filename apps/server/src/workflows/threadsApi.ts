// Agents' threads as a workflow file sees them: calls for inside a step.
import * as Effect from "effect/Effect";

import { WorkflowThreadError, WorkflowThreads } from "./WorkflowThreads.ts";

/** A thread as an agent step returned it. For inside `step` or `onEnd`. */
export const threads = {
  /** The tokens its turns have used so far, and what those that can be priced cost. */
  usage: (thread: { readonly threadId: string; readonly environment?: string | undefined }) => {
    const environment = thread.environment;
    return Effect.flatMap(WorkflowThreads, (all) =>
      environment === undefined
        ? all.usage(thread.threadId)
        : all.peerUsage !== undefined
          ? all.peerUsage(environment, thread.threadId)
          : Effect.fail(
              new WorkflowThreadError({
                reason:
                  "A thread in a linked environment keeps its usage there, out of this server's reach.",
              }),
            ),
    );
  },
  /** Append one run-less message to a local thread without starting an agent turn. Idempotent by `key`. */
  post: (input: {
    readonly thread: { readonly threadId: string; readonly environment?: string | undefined };
    readonly key: string;
    readonly text: string;
    readonly role?: "user" | "assistant" | undefined;
  }) =>
    input.thread.environment === undefined
      ? Effect.flatMap(WorkflowThreads, (all) =>
          all.post({
            threadId: input.thread.threadId,
            key: input.key,
            text: input.text,
            role: input.role ?? "assistant",
          }),
        )
      : Effect.fail(
          new WorkflowThreadError({
            reason:
              "A thread in a linked environment cannot be posted to directly from this server.",
          }),
        ),
  /**
   * Here and each linked machine a bot's run could go to, for `placeBot` (fork/workflows/BOTS.md, "Placement"). Each
   * linked machine is read within a time limit; one that doesn't answer is not reachable.
   */
  machines: (input: { readonly project: string; readonly instanceId: string }) =>
    Effect.flatMap(WorkflowThreads, (all) =>
      all.machines !== undefined
        ? all.machines(input)
        : Effect.fail(
            new WorkflowThreadError({
              reason: "This server can't read its machines for a bot's placement.",
            }),
          ),
    ),
  /** Resolve a configured provider instance's driver and managed ACP agent id, or null if unknown. */
  provider: (instanceId: string) =>
    Effect.flatMap(WorkflowThreads, (all) =>
      typeof all.provider === "function"
        ? all.provider(instanceId)
        : Effect.fail(
            new WorkflowThreadError({
              reason: "This server cannot look up provider drivers for workflows.",
            }),
          ),
    ),
};
