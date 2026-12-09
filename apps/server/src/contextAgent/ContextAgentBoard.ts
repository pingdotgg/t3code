import {
  type ContextAgentBoardUpdate,
  type ContextAgentCardAgentUpdate,
  type ContextAgentCardDetailsResult,
  ContextAgentCommandError,
  type ContextAgentCommandInput,
  ContextAgentCommandResult,
  type ContextAgentReadCardInput,
  type ContextAgentReadError,
  type ContextAgentSubscribeCardAgentInput,
  type OrchestrationV2ProviderThread,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import {
  answerDecision,
  answerToolApproval,
  changeKanban,
  ContextAgentDriver,
  ContextAgentSettings,
  makeContextAgentBoardFeeds,
  readCardDetails,
  sendAgentMessage,
  type ContextAgentBoardTarget,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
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
    /** One board agent's newest `limit` messages, now and as it works. */
    readonly subscribeAgent: (
      input: ContextAgentSubscribeCardAgentInput,
    ) => Stream.Stream<ContextAgentCardAgentUpdate>;
    /** Carries out a client's command on the thread's board, in the engine. */
    readonly command: (
      input: ContextAgentCommandInput,
    ) => Effect.Effect<ContextAgentCommandResult, ContextAgentCommandError>;
    /** One card's task and folder, read when a person opens the card. */
    readonly readCard: (
      input: ContextAgentReadCardInput,
    ) => Effect.Effect<ContextAgentCardDetailsResult, ContextAgentReadError>;
  }
>()("ca-desktop/contextAgent/ContextAgentBoard") {}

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
  const httpClient = yield* HttpClient.HttpClient;
  const feeds = yield* makeContextAgentBoardFeeds(httpClient);

  const lookup = Effect.fn("ContextAgentBoard.lookup")(function* (threadId: ThreadId) {
    const records = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
    const settings = yield* serverSettings.getSettings;
    return contextAgentBoardTarget(records.providerThreads, settings.providerInstances);
  });

  const target = (threadId: ThreadId) =>
    lookup(threadId).pipe(
      Effect.tapCause((cause) =>
        Effect.logDebug("Context-agent board lookup failed", { threadId, cause }),
      ),
      Effect.orElseSucceed(Option.none<ContextAgentBoardTarget>),
    );

  /** A new thread has no session until its first turn, so it is looked up until it has one. */
  const follow = <A>(
    threadId: ThreadId,
    view: (found: ContextAgentBoardTarget) => Stream.Stream<A>,
  ): Stream.Stream<A | null> =>
    Stream.fromEffect(target(threadId)).pipe(
      Stream.repeat(Schedule.spaced(LOOKUP_INTERVAL)),
      Stream.takeUntil(Option.isSome),
      Stream.changesWith(sameTarget),
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.succeed(null),
          onSome: view,
        }),
      ),
    );

  const command = Effect.fn("ContextAgentBoard.command")(function* ({
    threadId,
    command,
  }: ContextAgentCommandInput) {
    const found = yield* target(threadId);
    if (Option.isNone(found)) {
      return yield* new ContextAgentCommandError({
        reason: "unknown_thread",
        message: "This thread does not run on context-agent yet.",
      });
    }
    const { appUrl, sessionId } = found.value;
    const results = ContextAgentCommandResult.cases;
    return yield* Match.valueTags(command, {
      SendCardAgentMessage: (message) =>
        Effect.map(sendAgentMessage(httpClient, appUrl, sessionId, message), (delivery) =>
          results.CardAgentMessageSent.make({ delivery }),
        ),
      AnswerDecision: (answer) =>
        answerDecision(httpClient, appUrl, sessionId, answer).pipe(
          Effect.as(results.DecisionAnswered.make({})),
          // The person answered facts older than the request's: the viewers see the new ones.
          Effect.tapError((error) =>
            Effect.when(
              feeds.refreshDecisions(found.value),
              Effect.succeed(error.reason === "facts_changed"),
            ),
          ),
        ),
      ApproveCard: ({ cardId }) =>
        Effect.as(
          changeKanban(httpClient, appUrl, sessionId, { _tag: "Approve", cardId }),
          results.CardApproved.make({}),
        ),
      CancelCard: ({ cardId }) =>
        Effect.map(
          changeKanban(httpClient, appUrl, sessionId, { _tag: "Cancel", cardId }),
          (change) => results.CardCancelled.make({ requested: change === "requested" }),
        ),
      AnswerApproval: (answer) =>
        Effect.as(
          answerToolApproval(httpClient, appUrl, sessionId, answer),
          results.ApprovalAnswered.make({}),
        ),
      RestartLoop: () =>
        Effect.as(
          changeKanban(httpClient, appUrl, sessionId, { _tag: "RestartLoop" }),
          results.LoopRestarted.make({}),
        ),
    });
  });

  const readCard = Effect.fn("ContextAgentBoard.readCard")(function* ({
    threadId,
    cardId,
  }: ContextAgentReadCardInput) {
    const found = yield* target(threadId);
    if (Option.isNone(found)) return null;
    return yield* readCardDetails(httpClient, found.value.appUrl, found.value.sessionId, cardId);
  });

  return ContextAgentBoard.of({
    subscribe: (threadId) => follow(threadId, feeds.subscribe),
    subscribeAgent: ({ threadId, subagentId, limit }) =>
      follow(threadId, (found) => feeds.subscribeAgent({ ...found, subagentId, limit })),
    command,
    readCard,
  });
});

export const layer = Layer.effect(ContextAgentBoard, make);
