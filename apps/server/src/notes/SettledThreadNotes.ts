import type { OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as IssueService from "../issue/IssueService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isAutomaticSettlementCommandId } from "../orchestration-v2/ThreadSettlementService.ts";
import { forkParked } from "../serverActivation.ts";

export class SettledThreadNotes extends Context.Service<
  SettledThreadNotes,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/notes/SettledThreadNotes") {}

export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const issues = yield* IssueService.IssueService;

  const isStillSettled = Effect.fn("SettledThreadNotes.isStillSettled")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.getThread(threadId).pipe(
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "Could not check whether the thread is still settled",
              { threadId },
              cause,
            ).pipe(Effect.as(null)),
      ),
    );
    return thread?.settledOverride === "settled" && thread.deletedAt === null;
  });

  const markLinkedNotesDone = Effect.fn("SettledThreadNotes.markLinkedNotesDone")(function* (
    stored: OrchestrationV2StoredEvent,
  ) {
    const { event, commandId } = stored;
    if (event.type !== "thread.settled" || isAutomaticSettlementCommandId(commandId)) return;
    const { threadId } = event;
    const links = (event.payload.issues ?? []).filter((link) => link.tracker === "notes");
    for (const { projectId, tracker, host, scope, key } of links) {
      if (!(yield* isStillSettled(threadId))) return;
      const ref = { projectId, tracker, host, scope, key };
      const shouldContinue = yield* Effect.gen(function* () {
        const detail = yield* issues.detail(ref);
        if (detail.state.category === "closed") return true;
        const state = detail.states.find((state) => state.category === "closed");
        if (state === undefined) return true;
        // Undo can commit while the note detail is being read.
        if (!(yield* isStillSettled(threadId))) return false;
        yield* issues.setState({ ...ref, state: state.name });
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not mark a linked note done", { threadId, key }, cause).pipe(
                Effect.as(true),
              ),
        ),
      );
      if (!shouldContinue) return;
    }
  });

  const start = Effect.fn("SettledThreadNotes.start")(function* () {
    const events = Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(
          Effect.map((latest) =>
            eventSink.stream({ afterSequence: latest, eventType: "thread.settled" }),
          ),
        ),
    );
    yield* forkParked(
      Stream.runForEach(events, markLinkedNotesDone).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.logWarning("Settled thread notes event stream failed", cause),
        ),
      ),
    );
  });

  return SettledThreadNotes.of({ start });
});
