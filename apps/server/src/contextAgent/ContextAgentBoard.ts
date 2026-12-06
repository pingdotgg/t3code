import type {
  ContextAgentBoardUpdate,
  OrchestrationV2ProviderThread,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import {
  ContextAgentDriver,
  ContextAgentSettings,
  makeContextAgentBoardFeeds,
  type ContextAgentBoardTarget,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettingsService from "../serverSettings.ts";

/**
 * The context-agent board of a thread: the engine conversation the thread runs as, followed while
 * anyone views it. Only the engine knows the board; nothing here is persisted.
 */
export class ContextAgentBoard extends Context.Service<
  ContextAgentBoard,
  {
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<ContextAgentBoardUpdate>;
  }
>()("t3/contextAgent/ContextAgentBoard") {}

const decodeSettings = Schema.decodeUnknownOption(ContextAgentSettings);
const DEFAULT_SETTINGS = Schema.decodeSync(ContextAgentSettings)({});

/** A thread that has not started its context-agent session yet is looked up again this often. */
const LOOKUP_INTERVAL = "5 seconds";

/**
 * The engine conversation a thread runs as: the context-agent provider thread's native id, the
 * most recently run one when the thread has several, and the app URL its instance is set to.
 */
export function contextAgentBoardTarget(
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
  providerInstances: ServerSettings["providerInstances"],
): Option.Option<ContextAgentBoardTarget> {
  const latest = providerThreads
    .filter(
      (thread) =>
        thread.driver === ContextAgentDriver.driverKind && thread.nativeThreadRef?.nativeId != null,
    )
    .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0];
  const sessionId = latest?.nativeThreadRef?.nativeId;
  if (latest === undefined || sessionId == null) return Option.none();
  const instance = Object.hasOwn(providerInstances, latest.providerInstanceId)
    ? providerInstances[latest.providerInstanceId]
    : undefined;
  const settings = Option.getOrElse(decodeSettings(instance?.config ?? {}), () => DEFAULT_SETTINGS);
  return Option.some({ appUrl: settings.appUrl, sessionId });
}

const sameTarget = (
  left: Option.Option<ContextAgentBoardTarget>,
  right: Option.Option<ContextAgentBoardTarget>,
) =>
  Option.isNone(left)
    ? Option.isNone(right)
    : Option.isSome(right) &&
      left.value.appUrl === right.value.appUrl &&
      left.value.sessionId === right.value.sessionId;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const feeds = yield* makeContextAgentBoardFeeds(yield* HttpClient.HttpClient);

  const lookup = Effect.fn("ContextAgentBoard.lookup")(function* (threadId: ThreadId) {
    const records = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
    const settings = yield* serverSettings.getSettings;
    return contextAgentBoardTarget(records.providerThreads, settings.providerInstances);
  });

  return ContextAgentBoard.of({
    // A new thread has no session until its first turn, so it is looked up until it has one.
    subscribe: (threadId) =>
      Stream.fromEffect(
        lookup(threadId).pipe(
          Effect.tapCause((cause) =>
            Effect.logDebug("Context-agent board lookup failed", { threadId, cause }),
          ),
          Effect.orElseSucceed(Option.none<ContextAgentBoardTarget>),
        ),
      ).pipe(
        Stream.repeat(Schedule.spaced(LOOKUP_INTERVAL)),
        Stream.takeUntil(Option.isSome),
        Stream.changesWith(sameTarget),
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.succeed(null),
            onSome: feeds.subscribe,
          }),
        ),
      ),
  });
});

export const layer = Layer.effect(ContextAgentBoard, make);
