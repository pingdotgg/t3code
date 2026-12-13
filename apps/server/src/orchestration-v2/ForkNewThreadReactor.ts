import {
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  MessageId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** The message the configured thread gets for a new thread. */
const newThreadMessage = (thread: Pick<OrchestrationV2AppThread, "id" | "title">) =>
  `New thread: ${thread.id} · ${thread.title}`;

/** The id of both the send command and its message, so one thread is announced once, ever. */
const announcementId = (threadId: ThreadId) => `server:fork-new-thread:${threadId}`;

/**
 * Whether a new thread is one the configured thread should hear about: a live top-level thread
 * with no bot, made here, that the configured thread did not launch itself.
 */
export function announcesNewThread(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly targetThreadId: ThreadId;
  /** The thread whose agent sent the new thread's first message, when one did. */
  readonly launchedByThreadId: ThreadId | undefined;
}): boolean {
  const { thread } = input;
  return (
    thread.id !== input.targetThreadId &&
    input.launchedByThreadId !== input.targetThreadId &&
    !thread.botId &&
    thread.lineage.parentThreadId === null &&
    isListedThreadLineage(thread.lineage) &&
    !isDelegatedAppThread(thread) &&
    // A thread imported or moved here from another machine is not new.
    thread.historyOrigin !== "v1_import" &&
    thread.archivedAt === null &&
    thread.deletedAt === null
  );
}

/**
 * Fork: queues one message to the thread named by `forkNewThreadNotifyThreadId` when a new
 * top-level thread is created, so the bot there can take it up at once.
 */
export class ForkNewThreadReactor extends Context.Service<
  ForkNewThreadReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ForkNewThreadReactor") {}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const announce = Effect.fn("ForkNewThreadReactor.announce")(
    function* (created: OrchestrationV2AppThread) {
      const setting = (yield* serverSettings.getSettings).forkNewThreadNotifyThreadId;
      if (setting === "") return;
      const targetThreadId = ThreadId.make(setting);
      // Most new threads are subagents: rule those out before reading anything.
      if (!announcesNewThread({ thread: created, targetThreadId, launchedByThreadId: undefined })) {
        return;
      }
      // The thread as it is now: it may already have been given a bot, archived or deleted.
      const { thread, messages } = yield* projections.getThreadRecords(created.id, ["messages"], {
        messageRoles: ["user"],
      });
      const launchedByThreadId = messages[0]?.senderThreadId;
      if (!announcesNewThread({ thread, targetThreadId, launchedByThreadId })) return;
      // The command's receipt is the lasting record that this thread was announced.
      const commandId = CommandId.make(announcementId(thread.id));
      if (yield* threads.hasReceipt(commandId)) return;
      const target = yield* projections.getThreadRecords(targetThreadId, []).pipe(Effect.option);
      if (target._tag === "None") {
        yield* Effect.logWarning("new thread not announced: the configured thread is not here", {
          threadId: thread.id,
          targetThreadId,
        });
        return;
      }
      yield* threads.sendToThread({
        projectId: target.value.thread.projectId,
        commandId,
        threadId: targetThreadId,
        messageId: MessageId.make(announcementId(thread.id)),
        text: newThreadMessage(thread),
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      });
    },
    (effect, created) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("new thread not announced", {
              threadId: created.id,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const worker = yield* makeDrainableWorker(announce);

  // ponytail: follows live events only, so a thread created in the instant before a crash is
  // never announced. A stored cursor would close that if it ever matters.
  const start: ForkNewThreadReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "thread.created" ? worker.enqueue(event.payload) : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("new thread event stream failed", { cause }),
        ),
      ),
    );

  return ForkNewThreadReactor.of({ start, drain: worker.drain });
});

export const layer = Layer.effect(ForkNewThreadReactor, make);
