import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export type AdapterEvent = ProviderAdapter.ProviderAdapterV2Event;
type EventType = AdapterEvent["type"];
export type AdapterEventOf<Type extends EventType> = Extract<AdapterEvent, { readonly type: Type }>;
type StreamExit = Exit.Exit<void, ProviderAdapter.ProviderAdapterV2Error>;

export class AdapterHarnessWaitError extends Schema.TaggedError<AdapterHarnessWaitError>()(
  "AdapterHarnessWaitError",
  { waitingFor: Schema.String, reason: Schema.String, eventsSeen: Schema.String },
) {
  override get message(): string {
    return `The adapter stopped while a test waited for ${this.waitingFor}: ${this.reason}\nEvents seen:\n${this.eventsSeen}`;
  }
}

type TurnRef = Pick<ProviderAdapter.ProviderAdapterV2TurnInput, "threadId" | "runId">;

const belongsTo = (
  value: { readonly threadId: ThreadId | null; readonly runId: RunId | null },
  turn: TurnRef | undefined,
) => turn === undefined || (value.threadId === turn.threadId && value.runId === turn.runId);

interface Waiter {
  readonly label: string;
  readonly matches: (event: AdapterEvent) => boolean;
  readonly deferred: Deferred.Deferred<AdapterEvent, AdapterHarnessWaitError>;
}

const describeEvent = (event: AdapterEvent, index: number) =>
  `  [${index}] ${event.type}${event.type === "turn.terminal" ? ` status=${event.status}` : ""}`;

/** Records a session's events as they arrive and lets tests wait for one without polling. */
export const collectAdapterEvents = Effect.fn("AdapterHarness.collectAdapterEvents")(function* (
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
) {
  const recorded: Array<AdapterEvent> = [];
  let waiters: ReadonlyArray<Waiter> = [];
  let ended: StreamExit | undefined;

  const waitError = (label: string, exit: StreamExit) =>
    new AdapterHarnessWaitError({
      waitingFor: label,
      reason: Exit.isFailure(exit)
        ? `the event stream failed with ${Cause.pretty(exit.cause)}`
        : "the event stream ended",
      eventsSeen: recorded.map(describeEvent).join("\n"),
    });

  const record = (event: AdapterEvent) =>
    Effect.suspend(() => {
      recorded.push(event);
      if (event.type === "turn_item.updated") session.onTurnItemDelivered?.(event.turnItem);
      const matched = waiters.filter((waiter) => waiter.matches(event));
      waiters = waiters.filter((waiter) => !matched.includes(waiter));
      return Effect.forEach(matched, (waiter) => Deferred.succeed(waiter.deferred, event), {
        discard: true,
      });
    });

  const finish = (exit: StreamExit) =>
    Effect.suspend(() => {
      ended = exit;
      const pending = waiters;
      waiters = [];
      return Effect.forEach(
        pending,
        (waiter) => Deferred.fail(waiter.deferred, waitError(waiter.label, exit)),
        { discard: true },
      );
    });

  yield* Stream.runForEach(session.events, record).pipe(
    Effect.exit,
    Effect.flatMap(finish),
    Effect.forkScoped({ startImmediately: true }),
  );

  const eventsOf = <Type extends EventType>(type: Type): ReadonlyArray<AdapterEventOf<Type>> =>
    recorded.filter((event): event is AdapterEventOf<Type> => event.type === type);

  /** Answers with the first matching event, including one that was already recorded. */
  const awaitMatchingEvent = (
    matches: (event: AdapterEvent) => boolean,
    label = "matching adapter event",
  ): Effect.Effect<AdapterEvent, AdapterHarnessWaitError> =>
    Effect.gen(function* () {
      const existing = recorded.find(matches);
      if (existing !== undefined) return existing;
      if (ended !== undefined) return yield* waitError(label, ended);
      const deferred = yield* Deferred.make<AdapterEvent, AdapterHarnessWaitError>();
      waiters = [...waiters, { label, matches, deferred }];
      return yield* Deferred.await(deferred);
    });

  const awaitEventOf = <Type extends EventType>(
    type: Type,
    predicate: (event: AdapterEventOf<Type>) => boolean = () => true,
    label: string = type,
  ) =>
    awaitMatchingEvent(
      (event) => event.type === type && predicate(event as AdapterEventOf<Type>),
      label,
    ) as Effect.Effect<AdapterEventOf<Type>, AdapterHarnessWaitError>;

  const latestBy = <A extends { readonly id: string }>(values: ReadonlyArray<A>) => [
    ...new Map(values.map((value) => [value.id, value])).values(),
  ];

  return {
    events: (): ReadonlyArray<AdapterEvent> => recorded.slice(),
    eventsOf,
    awaitMatchingEvent,
    awaitEventOf,
    terminals: () => eventsOf("turn.terminal"),
    subagents: (): ReadonlyArray<OrchestrationV2Subagent> =>
      latestBy(eventsOf("subagent.updated").map((event) => event.subagent)),
    providerTurns: (): ReadonlyArray<OrchestrationV2ProviderTurn> =>
      latestBy(eventsOf("provider_turn.updated").map((event) => event.providerTurn)),
    turnItems: (turn?: TurnRef): ReadonlyArray<OrchestrationV2TurnItem> =>
      latestBy(eventsOf("turn_item.updated").map((event) => event.turnItem)).filter((item) =>
        belongsTo(item, turn),
      ),
  };
});
