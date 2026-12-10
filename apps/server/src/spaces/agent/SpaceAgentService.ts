import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import * as SpacesService from "../SpacesService.ts";
import { pageReferencesOf } from "./pageReferences.ts";

const SEEN_MESSAGES_MAX = 512;

export class SpaceAgentService extends Context.Service<
  SpaceAgentService,
  {
    /** Notes the sessions that referenced a page; started once with the server. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t2/spaces/agent/SpaceAgentService") {}

const make = Effect.gen(function* () {
  const spaces = yield* SpacesService.SpacesService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const seen = new Set<string>();
  const firstSight = (messageId: string) => {
    if (seen.has(messageId)) return false;
    seen.add(messageId);
    if (seen.size > SEEN_MESSAGES_MAX) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    return true;
  };

  const start = Effect.fn("SpaceAgentService.start")(function* () {
    const environmentId = yield* identity.getEnvironmentId;
    const follow = Stream.runForEach(engine.streamDomainEvents, (event) => {
      const references = pageReferencesOf(event, environmentId);
      if (references === null || !firstSight(references.messageId)) return Effect.void;
      return spaces
        .recordPageReferences({
          environmentId,
          threadId: references.threadId,
          pageIds: references.pageIds,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("space page references were not recorded", { cause }),
          ),
        );
    });
    yield* forkParked(
      follow.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("space page reference stream failed", { cause }),
        ),
      ),
    );
  });

  return { start };
});

export const layer = Layer.effect(SpaceAgentService, make);
