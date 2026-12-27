import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { extractForThread } from "./crystal/extractor.ts";
import * as Crystals from "./crystal/service.ts";
import * as Links from "./references/links.ts";
import * as Scratch from "./references/scratch.ts";

const warn = (operation: string) =>
  Effect.logWarning("Pipeline knowledge background operation failed", { operation });

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const links = yield* Links.ReferenceLinks;
    const scratch = yield* Scratch.ScratchReferences;
    const crystals = yield* Crystals.CrystalService;
    const turns = yield* Queue.unbounded<string>();
    const indexPendingMessages = Effect.fn("PipelineKnowledge.indexPendingMessages")(function* () {
      for (let batch = 0; batch < 8; batch++) {
        if ((yield* links.drain()) < 64) break;
      }
    });

    yield* forkParked(
      Stream.fromQueue(turns).pipe(
        Stream.runForEach((threadId) =>
          extractForThread(threadId).pipe(Effect.catch(() => warn("extract"))),
        ),
      ),
    );

    yield* forkParked(
      orchestrator.streamReactorEvents("withTurnItems").pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (event) {
            const finalRun =
              event.type === "run.updated" && isTerminalRunStatus(event.payload.status);
            if (finalRun) yield* Queue.offer(turns, event.threadId);
            const message =
              event.type === "turn-item.updated" &&
              (event.payload.type === "user_message" ||
                (event.payload.type === "assistant_message" && !event.payload.streaming));
            if (finalRun || message || event.type === "thread.deleted") {
              yield* indexPendingMessages().pipe(Effect.catch(() => warn("index")));
            }
          }),
        ),
      ),
    );

    // A write can commit immediately before shutdown, or without a paired turn item.
    yield* forkParked(
      indexPendingMessages().pipe(
        Effect.andThen(scratch.sweep()),
        Effect.catch(() => warn("reconcile")),
        Effect.repeat(Schedule.spaced("10 seconds")),
      ),
    );
    yield* forkParked(
      crystals.sweepIdleNuclei().pipe(
        Effect.catch(() => warn("dormancy")),
        Effect.repeat(Schedule.spaced("1 hour")),
      ),
    );
  }),
);
