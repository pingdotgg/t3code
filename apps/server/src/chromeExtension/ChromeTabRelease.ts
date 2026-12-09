import { type OrchestrationV2RunStatus, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { owningChat } from "../mcp/toolkits/chrome/handlers.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ChromeExtensionBroker from "./ChromeExtensionBroker.ts";

/** A run in one of these has stopped, so its agent is no longer driving Chrome. */
const ENDED: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export const runEnded = (status: OrchestrationV2RunStatus) => ENDED.has(status);

/**
 * When a chat's turn ends, lets go of its Chrome tabs, so Chrome's debugging banner leaves them.
 * A subagent works in its parent chat's tabs, so only the chat's own turn ending releases them.
 */
export const releaseIfOwnChat = Effect.fn("ChromeTabRelease.releaseIfOwnChat")(function* (
  threadId: string,
) {
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const chat = yield* owningChat(threadId, (id) =>
    threads.getThreadShell(ThreadId.make(id)).pipe(
      Effect.map((shell) =>
        shell === null
          ? null
          : {
              id: shell.id,
              title: shell.title,
              parentId:
                shell.lineage.relationshipToParent === "subagent"
                  ? shell.lineage.parentThreadId
                  : null,
            },
      ),
      Effect.orElseSucceed(() => null),
    ),
  );
  if (chat.id !== threadId) return;
  yield* broker.releaseChat(chat);
});

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const start = Effect.fn("ChromeTabRelease.start")(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && runEnded(event.payload.status)
          ? releaseIfOwnChat(event.threadId).pipe(
              Effect.provideService(ChromeExtensionBroker.ChromeExtensionBroker, broker),
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.catchCause((cause) =>
                Effect.logDebug("Could not release a chat's Chrome tabs", { cause }),
              ),
            )
          : Effect.void,
      ),
    );
  });
  return { start };
});
