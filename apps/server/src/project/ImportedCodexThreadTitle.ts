import { EventId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/shared/randomUuid";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";

const isThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  return Effect.fn("ImportedCodexThreadTitle.refresh")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly title: string;
  }) {
    yield* threadCommands.withLock(
      input.threadId,
      Effect.gen(function* () {
        const current = yield* orchestrator.getThreadRecords(input.threadId, []).pipe(
          Effect.catchIf(
            (error) => isThreadNotFound(error.cause),
            () => Effect.succeed(null),
          ),
        );
        const thread = current?.thread;
        if (
          thread === undefined ||
          thread.projectId !== input.projectId ||
          thread.historyOrigin !== "v1_import" ||
          thread.deletedAt != null ||
          thread.titleRenamed === true ||
          thread.title === input.title
        ) {
          return;
        }
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(yield* randomUuidV4),
              type: "thread.metadata-updated",
              threadId: thread.id,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, title: input.title },
            },
          ],
        });
      }),
    );
  });
});
