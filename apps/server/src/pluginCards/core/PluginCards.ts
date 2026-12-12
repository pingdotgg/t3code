import {
  type PluginCard,
  type PluginCardActionInput,
  type PluginCardAsset,
  type PluginCardAssetInput,
  PluginCardError,
  type PluginBoardMoveInput,
  type PluginBoardMoveResult,
  type PluginBoardState,
  type PluginDecisionAnswerInput,
  type PluginDecisionAnswerResult,
  type PluginDispatchReadiness,
  type PluginInitiativeCloseInput,
  type PluginInitiativeCloseResult,
  type PluginInitiativeDropInput,
  type PluginInitiativeDropResult,
  type PluginInitiativeReopenInput,
  type PluginInitiativeReopenResult,
  type PluginPairCloseInput,
  type PluginPairCloseResult,
  type PluginLiveState,
  type PluginRun,
  type PluginRunAttention,
  type PluginRunMessageRef,
  type PluginRunSendInput,
  type PluginRunSendResult,
  type PluginRunSessionsInput,
  type PluginRunSessionsPage,
  type PluginThreadCards,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { boardPlacementPath, makeBoardPlacementStore } from "../board/BoardPlacementStore.ts";
import type { BoardObservation } from "../board/boardReconcile.ts";
import { makeInitiativeReopen } from "../board/initiativeReopen.ts";
import {
  type DispatchDecisionLive,
  type DispatchDecisionSource,
  makeDispatchDecisionSource,
} from "../dispatch/decisionSource.ts";
import { dispatchInitiativesRoot } from "../dispatch/liveRegistry.ts";
import { ExternalSessionHolds } from "../../orchestration-v2/ExternalSessionHolds.ts";
import { pluginLiveSources } from "../live/index.ts";
import { makeInitiativeClose } from "../runs/initiativeClose.ts";
import { makeInitiativeDrop } from "../runs/initiativeDrop.ts";
import { makePairClose } from "../runs/pairClose.ts";
import { makeDispatchReadiness } from "../runs/readiness.ts";
import { makeRunsSource, type RunsSource } from "../runs/runsSource.ts";
import { runAttentionTransitions } from "../runs/runState.ts";
import { makeSteeringQueue } from "../runs/steeringQueue.ts";
import { pluginCardSources } from "../sources/index.ts";
import { makeDispatchSummary } from "../summary/dispatchSummary.ts";
import type {
  PluginCardRef,
  PluginCardSource,
  PluginCardSourceFactory,
  PluginCardSourceServices,
  PluginLiveSource,
  PluginLiveSourceFactory,
} from "./PluginCardSource.ts";
import * as DecisionAnswerFlow from "./decisionAnswerFlow.ts";
import * as PluginThreadIndex from "./PluginThreadIndex.ts";
import * as ThreadCommands from "./threadCommands.ts";

/** Card images travel base64-encoded in one RPC response, so they stay small. */
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const REFRESH_DEBOUNCE = Duration.millis(150);
const RESOLVE_CONCURRENCY = 8;
const READINESS_TTL = Duration.minutes(10);

/** Only the dispatch live source reports closures and read health; the others leave them out. */
type LiveFragment = Effect.Success<PluginLiveSource["snapshot"]> &
  Partial<Pick<PluginLiveState, "closedInitiatives" | "readAt" | "readFailure">>;
type LiveSourceFactory = Effect.Effect<
  Omit<PluginLiveSource, "snapshot"> & {
    readonly snapshot: Effect.Effect<LiveFragment, never, PluginCardSourceServices>;
  },
  never,
  PluginCardSourceServices | Scope.Scope
>;

const builtInLiveSources: ReadonlyArray<PluginLiveSourceFactory> = [];
const noDecisions: DispatchDecisionLive = {
  decisions: [],
  waitingThreadIds: [],
  lastActivityByInitiative: new Map(),
};
const emptyFragment: LiveFragment = { initiatives: [], children: [] };

const OPEN_PAIR_STATES: ReadonlySet<PluginRun["state"]> = new Set([
  "running",
  "degraded",
  "maintenance",
]);

/**
 * A native registration no seat has launched for is recorded as maintenance with reason `start`
 * and reported as proposed; `PluginRun` carries no stage, so no seat session is how it shows here.
 */
const pairIsOpen = (run: PluginRun) =>
  OPEN_PAIR_STATES.has(run.state) &&
  !(
    run.state === "maintenance" &&
    run.stateReason === "start" &&
    run.roles.driver.sessionId === null &&
    run.roles.supervisor.sessionId === null
  );

/** `runs` is null when there is no trustworthy runs read. */
const boardObservation = (
  now: string,
  dispatch: LiveFragment,
  runs: ReadonlyArray<PluginRun> | null,
): BoardObservation => {
  const pairs = runs && new Map(runs.map((run) => [run.slug, pairIsOpen(run)]));
  return {
    now,
    open: dispatch.initiatives
      .filter((initiative) => !initiative.closed)
      .map((initiative) => ({
        slug: initiative.slug,
        startedFromChat: initiative.orchestratorThreadId !== null,
        pairOpen: pairs === null ? "unread" : (pairs.get(initiative.slug) ?? "unlisted"),
      })),
    closed: (dispatch.closedInitiatives ?? []).flatMap(({ slug, outcome, closedAt }) =>
      closedAt === null ? [] : [{ slug, outcome, closedAt }],
    ),
  };
};

export class PluginCards extends Context.Service<
  PluginCards,
  {
    readonly subscribeThread: (
      threadId: ThreadId,
    ) => Stream.Stream<PluginThreadCards, PluginCardError>;
    readonly subscribeLive: Stream.Stream<PluginLiveState, PluginCardError>;
    readonly answerDecision: (
      input: PluginDecisionAnswerInput,
    ) => Effect.Effect<PluginDecisionAnswerResult, PluginCardError>;
    readonly runAction: (input: PluginCardActionInput) => Effect.Effect<void, PluginCardError>;
    readonly readAsset: (
      input: PluginCardAssetInput,
    ) => Effect.Effect<PluginCardAsset, PluginCardError>;
    readonly sendRunMessage: (
      input: PluginRunSendInput,
    ) => Effect.Effect<PluginRunSendResult, PluginCardError>;
    readonly cancelRunMessage: (input: PluginRunMessageRef) => Effect.Effect<void, PluginCardError>;
    readonly retryRunMessage: (
      input: PluginRunMessageRef,
    ) => Effect.Effect<PluginRunSendResult, PluginCardError>;
    readonly dropInitiative: (
      input: PluginInitiativeDropInput,
    ) => Effect.Effect<PluginInitiativeDropResult, PluginCardError>;
    readonly closePair: (
      input: PluginPairCloseInput,
    ) => Effect.Effect<PluginPairCloseResult, PluginCardError>;
    readonly closeInitiative: (
      input: PluginInitiativeCloseInput,
    ) => Effect.Effect<PluginInitiativeCloseResult, PluginCardError>;
    readonly reopenInitiative: (
      input: PluginInitiativeReopenInput,
    ) => Effect.Effect<PluginInitiativeReopenResult, PluginCardError>;
    readonly moveBoardInitiative: (
      input: PluginBoardMoveInput,
    ) => Effect.Effect<PluginBoardMoveResult, PluginCardError>;
    readonly refreshDispatchReadiness: Effect.Effect<PluginDispatchReadiness, PluginCardError>;
    readonly listRunSessions: (
      input: PluginRunSessionsInput,
    ) => Effect.Effect<PluginRunSessionsPage, PluginCardError>;
    /**
     * One event per transition into needs-you, degraded or done, for notification delivery. A new
     * subscriber starts from no attention, so it first hears about conditions already present.
     */
    readonly runAttention: Stream.Stream<PluginRunAttention>;
  }
>()("t3/pluginCards/core/PluginCards") {}

const unavailableError = new PluginCardError({ reason: "unavailable" });

// A close still running elsewhere, or one whose outcome is unknown, may yet land as the Board's
// own; its expectation expires by itself if it never does.
const closeMayHaveLanded = (error: PluginCardError) =>
  error.reason === "close-in-progress" || error.reason === "close-outcome-unknown";

/** For a server built without the service. */
export const unavailable: PluginCards["Service"] = {
  subscribeThread: () => Stream.fail(unavailableError),
  subscribeLive: Stream.fail(unavailableError),
  answerDecision: () => Effect.fail(unavailableError),
  runAction: () => Effect.fail(unavailableError),
  readAsset: () => Effect.fail(unavailableError),
  sendRunMessage: () => Effect.fail(unavailableError),
  cancelRunMessage: () => Effect.fail(unavailableError),
  retryRunMessage: () => Effect.fail(unavailableError),
  dropInitiative: () => Effect.fail(unavailableError),
  closePair: () => Effect.fail(unavailableError),
  closeInitiative: () => Effect.fail(unavailableError),
  reopenInitiative: () => Effect.fail(unavailableError),
  moveBoardInitiative: () => Effect.fail(unavailableError),
  refreshDispatchReadiness: Effect.fail(unavailableError),
  listRunSessions: () => Effect.fail(unavailableError),
  runAttention: Stream.empty,
};

interface Anchor {
  readonly source: PluginCardSource;
  readonly ref: PluginCardRef;
  readonly turnItemId: TurnItemId;
  readonly ordinal: number;
}

interface PlacedCard {
  readonly card: PluginCard;
  readonly source: PluginCardSource;
  /** Turn item ordinal, or null for a card placed by time. */
  readonly ordinal: number | null;
}

const cardIdOf = (ref: PluginCardRef) => `${ref.kind}:${ref.key}`;

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const byId =
  <A>(id: (value: A) => string) =>
  (left: A, right: A) =>
    compareStrings(id(left), id(right));

const withoutReadFailureTime = (state: Omit<PluginLiveState, "asOf" | "readAt">) => {
  const { readFailure, ...rest } = state;
  return readFailure === undefined
    ? rest
    : { ...rest, readFailure: readFailure === null ? null : readFailure.detail };
};

const placementAt = (card: PluginCard) => (card.placement.type === "time" ? card.placement.at : "");

/** Anchored cards in turn item order, then time-placed cards in time order. */
const comparePlaced = (left: PlacedCard, right: PlacedCard): number => {
  if (left.ordinal !== right.ordinal) {
    if (left.ordinal === null) return 1;
    if (right.ordinal === null) return -1;
    return left.ordinal - right.ordinal;
  }
  return (
    compareStrings(placementAt(left.card), placementAt(right.card)) ||
    compareStrings(left.card.id, right.card.id)
  );
};

export const make = Effect.fn("PluginCards.make")(function* (options?: {
  readonly cardSources?: ReadonlyArray<PluginCardSourceFactory>;
  readonly liveSources?: ReadonlyArray<LiveSourceFactory>;
  /** Null leaves dispatch decisions out, and answering them unavailable. */
  readonly decisionSource?: Effect.Effect<
    DispatchDecisionSource,
    never,
    PluginCardSourceServices | Scope.Scope
  > | null;
  /** Where the steering queue persists and which dispatch root it reads; omitted leaves runs out. */
  readonly runs?: { readonly stateDir: string; readonly initiativesRoot: string } | null;
  /** Serves the live state's runs in place of the source `runs` builds. */
  readonly runsSource?: Effect.Effect<Pick<RunsSource, "snapshot" | "changes">>;
  readonly summary?: Parameters<typeof makeDispatchSummary>[0] | null;
  /** Where the board's placements persist, and the settings its quiet window follows. */
  readonly board?: {
    readonly placementPath: string;
    readonly settings: Pick<
      ServerSettings.ServerSettingsService["Service"],
      "getSettings" | "subscribeChanges"
    >;
  } | null;
}) {
  const threadCommands = yield* ThreadCommands.ThreadCommands;
  const services = yield* Effect.context<PluginCardSourceServices>();
  const path = yield* Path.Path;
  const decisionSource =
    options?.decisionSource === null
      ? null
      : yield* (
          options?.decisionSource ??
          makeDispatchDecisionSource({
            commandsOf: threadCommands.list,
            commandsRevision: threadCommands.revision,
          })
        );
  const cardSources: ReadonlyArray<PluginCardSource> = [
    ...(decisionSource === null ? [] : [decisionSource]),
    ...(yield* Effect.all(options?.cardSources ?? pluginCardSources)),
  ];
  const liveSources: ReadonlyArray<Effect.Success<LiveSourceFactory>> = yield* Effect.all(
    options?.liveSources ?? [...builtInLiveSources, ...pluginLiveSources],
  );

  // A source must not throw, but one that does must not take every chat's cards with it.
  const guard = <A>(
    effect: Effect.Effect<A, never, PluginCardSourceServices>,
    fallback: A,
    source: string,
  ) =>
    effect.pipe(
      Effect.provideContext(services),
      Effect.catchDefect((cause) =>
        Effect.logWarning("plugin card source failed", { source, cause }).pipe(Effect.as(fallback)),
      ),
    );

  const sourceChanges = yield* PubSub.unbounded<ThreadId | null>();
  for (const source of cardSources) {
    if (source.changes === undefined) continue;
    yield* source.changes.pipe(
      Stream.runForEach(() => PubSub.publish(sourceChanges, null)),
      (run) => guard(run, undefined, source.id),
      Effect.forkScoped,
    );
  }

  if (decisionSource !== null) {
    // A hold changes every decision card's answerable value, in whichever chat it sits.
    yield* ((yield* ExternalSessionHolds).changes ?? Stream.empty).pipe(
      Stream.runForEach(() => PubSub.publish(sourceChanges, null)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* decisionSource.progressChanges.pipe(
      Stream.runForEach((threadId) => PubSub.publish(sourceChanges, threadId)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  /**
   * Anchors each recognised card at its earliest command, owned when any command owns it. True when
   * an anchor was added, moved or became owned.
   */
  const recognize = Effect.fnUntraced(function* (
    recognized: Map<string, Anchor>,
    command: ThreadCommands.ThreadCommandItem,
  ) {
    let changed = false;
    for (const source of cardSources) {
      const refs = yield* Effect.try({
        try: () => source.recognize(command),
        catch: (cause) => new PluginCardError({ reason: "source-failed", cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("plugin card source failed", {
            source: source.id,
            cause: error.cause,
          }).pipe(Effect.as<ReadonlyArray<PluginCardRef>>([])),
        ),
      );
      for (const ref of refs) {
        const id = cardIdOf(ref);
        const existing = recognized.get(id);
        const owns = ref.owns === true || existing?.ref.owns === true;
        if (existing !== undefined && existing.ordinal <= command.ordinal) {
          if (owns === (existing.ref.owns === true)) continue;
          recognized.set(id, { ...existing, ref: { ...existing.ref, owns } });
        } else {
          recognized.set(id, {
            source,
            ref: owns ? { ...ref, owns } : ref,
            turnItemId: command.turnItemId,
            ordinal: command.ordinal,
          });
        }
        changed = true;
      }
    }
    return changed;
  });

  const placeCards = Effect.fnUntraced(function* (
    threadId: ThreadId,
    recognized: ReadonlyMap<string, Anchor>,
  ) {
    const mapped = yield* Effect.forEach(
      cardSources,
      (source) =>
        source.cardsForThread === undefined
          ? Effect.succeed([])
          : guard(source.cardsForThread(threadId), [], source.id).pipe(
              Effect.map((cards) => cards.map((card) => ({ card, source }))),
            ),
      { concurrency: RESOLVE_CONCURRENCY },
    );

    const mappedDecisions = new Set(
      mapped.flatMap((cards) =>
        cards.flatMap(({ card, source }) => (source === decisionSource ? [card.id] : [])),
      ),
    );

    const anchored = yield* Effect.forEach(
      [...recognized].filter(
        ([id, anchor]) => anchor.source !== decisionSource || !mappedDecisions.has(id),
      ),
      ([id, anchor]) =>
        guard(anchor.source.resolve(anchor.ref, threadId), null, anchor.source.id).pipe(
          Effect.map((resolved): PlacedCard | null =>
            resolved === null
              ? null
              : {
                  card: {
                    ...resolved,
                    id,
                    threadId,
                    placement: { type: "turnItem", turnItemId: anchor.turnItemId },
                  },
                  source: anchor.source,
                  ordinal: anchor.ordinal,
                },
          ),
        ),
      { concurrency: RESOLVE_CONCURRENCY },
    );
    const placed = new Map<string, PlacedCard>();
    for (const entry of anchored) {
      if (entry !== null) placed.set(entry.card.id, entry);
    }
    for (const { card, source } of mapped.flat()) {
      if (placed.has(card.id)) continue;
      const anchor = recognized.get(card.id);
      placed.set(
        card.id,
        anchor === undefined
          ? { card: { ...card, threadId }, source, ordinal: null }
          : {
              card: {
                ...card,
                threadId,
                placement: { type: "turnItem", turnItemId: anchor.turnItemId },
              },
              source,
              ordinal: anchor.ordinal,
            },
      );
    }
    return [...placed.values()].toSorted(comparePlaced);
  });

  const currentCards = Effect.fnUntraced(function* (threadId: ThreadId) {
    const recognized = new Map<string, Anchor>();
    for (const command of yield* threadCommands.list(threadId)) {
      yield* recognize(recognized, command);
    }
    return yield* placeCards(threadId, recognized);
  });

  const subscribeThread = (threadId: ThreadId): Stream.Stream<PluginThreadCards, PluginCardError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const signals = yield* PubSub.subscribe(sourceChanges);
        const { existing, completed } = yield* threadCommands.follow(threadId);
        const recognized = new Map<string, Anchor>();
        for (const command of existing) yield* recognize(recognized, command);
        const snapshot = placeCards(threadId, recognized).pipe(
          Effect.map((placed) => ({ threadId, cards: placed.map((entry) => entry.card) })),
        );
        const recognizedChanges = completed.pipe(
          Stream.filterEffect((command) => recognize(recognized, command)),
          Stream.as(undefined),
        );
        const sourceRefreshes = Stream.fromSubscription(signals).pipe(
          Stream.filter((changedThread) => changedThread === null || changedThread === threadId),
          Stream.as(undefined),
        );
        const refreshes = Stream.merge(recognizedChanges, sourceRefreshes).pipe(
          Stream.debounce(REFRESH_DEBOUNCE),
          Stream.mapEffect(() => snapshot),
        );
        return Stream.concat(Stream.fromEffect(snapshot), refreshes).pipe(
          Stream.changesWith((left, right) => Equal.equals(left, right)),
        );
      }).pipe(Effect.withSpan("PluginCards.subscribeThread", { attributes: { threadId } })),
    );

  const findCard = Effect.fn("PluginCards.findCard")(function* (
    threadId: ThreadId,
    cardId: string,
  ) {
    const placed = (yield* currentCards(threadId)).find((entry) => entry.card.id === cardId);
    if (placed === undefined) return yield* new PluginCardError({ reason: "unknown-card" });
    return placed;
  });

  const runAction = Effect.fn("PluginCards.runAction")(function* (input: PluginCardActionInput) {
    const { card, source } = yield* findCard(input.threadId, input.cardId);
    const action = card.actions.find((candidate) => candidate.id === input.actionId);
    if (action?.type !== "command" || source.runAction === undefined) {
      return yield* new PluginCardError({ reason: "unknown-action" });
    }
    yield* source.runAction(card, input.actionId).pipe(Effect.provideContext(services));
  });

  const readAsset = Effect.fn("PluginCards.readAsset")(function* (input: PluginCardAssetInput) {
    const { card, source } = yield* findCard(input.threadId, input.cardId);
    if (source.readAsset === undefined) {
      return yield* new PluginCardError({ reason: "unknown-asset" });
    }
    const asset = yield* source
      .readAsset(card, input.assetId)
      .pipe(Effect.provideContext(services));
    if (asset.bytes.byteLength > MAX_ASSET_BYTES) {
      return yield* new PluginCardError({
        reason: "unknown-asset",
        detail: "It is larger than 4 MiB.",
      });
    }
    return asset;
  });

  const runsOptions = options?.runs ?? null;
  const runs =
    runsOptions === null
      ? null
      : yield* Effect.gen(function* () {
          const readiness = yield* makeDispatchReadiness({ ttl: READINESS_TTL });
          const queue = yield* makeSteeringQueue({
            statePath: path.join(runsOptions.stateDir, "dispatch-runs", "steering.json"),
            initiativesRoot: runsOptions.initiativesRoot,
          });
          const { drop } = yield* makeInitiativeDrop;
          const pairClose = yield* makePairClose({ readiness });
          const { close: closeInitiative } = yield* makeInitiativeClose({ pairClose });
          const { reopen: reopenInitiative } = yield* makeInitiativeReopen();
          const source = yield* makeRunsSource({
            initiativesRoot: runsOptions.initiativesRoot,
            queue,
            readiness,
          });
          return {
            readiness,
            queue,
            drop,
            close: pairClose.close,
            closeInitiative,
            reopenInitiative,
            source,
          };
        });

  const liveRuns =
    options?.runsSource === undefined ? (runs?.source ?? null) : yield* options.runsSource;

  const summaryOptions = options?.summary ?? null;
  const summary = summaryOptions === null ? null : yield* makeDispatchSummary(summaryOptions);

  const boardOptions = options?.board ?? null;
  const board =
    boardOptions === null
      ? null
      : {
          store: yield* makeBoardPlacementStore(boardOptions.placementPath),
          quietAfterDays: boardOptions.settings.getSettings.pipe(
            Effect.map((settings) => settings.sidebarAutoSettleAfterDays),
            // Unknown settings must not tuck anything away as quiet.
            Effect.orElseSucceed(() => null),
          ),
          settingsChanges: (yield* boardOptions.settings.subscribeChanges).pipe(
            Stream.map((settings) => settings.sidebarAutoSettleAfterDays),
            Stream.changes,
            Stream.as(undefined),
          ),
        };

  /** Null leaves placement as it is, read but never reconciled. */
  const readBoard = (current: NonNullable<typeof board>, observed: BoardObservation | null) =>
    Effect.all([
      observed === null ? current.store.read : current.store.reconcile(observed),
      current.quietAfterDays,
    ]).pipe(
      Effect.map(
        ([{ revision, cards, placements, unreadable }, quietAfterDays]): PluginBoardState => ({
          revision,
          placements: placements.toSorted(byId((placement) => placement.slug)),
          cards,
          quietAfterDays,
          ...(unreadable === null ? {} : { unreadable }),
        }),
      ),
    );

  const live = yield* SubscriptionRef.make<PluginLiveState | null>(null);
  const liveRefreshPermit = yield* Semaphore.make(1);
  const refreshLive = liveRefreshPermit
    .withPermits(1)(
      Effect.gen(function* () {
        const [fragments, decisionFragment, runsFragment, summaryFragment] = yield* Effect.all(
          [
            Effect.forEach(
              liveSources,
              (source) => guard(source.snapshot, emptyFragment, source.id),
              { concurrency: "unbounded" },
            ),
            decisionSource === null
              ? Effect.succeed(noDecisions)
              : guard(decisionSource.live, noDecisions, decisionSource.id),
            liveRuns === null
              ? Effect.succeed(null)
              : guard<Effect.Success<RunsSource["snapshot"]> | null>(
                  liveRuns.snapshot,
                  null,
                  "runs",
                ),
            summary?.current ?? Effect.succeed(null),
          ],
          { concurrency: "unbounded" },
        );
        // Reconcile only on evidence: a failed dispatch read serves stale lists, and runs that
        // could not be read must leave each card's recorded pair state alone.
        const dispatchRead = fragments.find((fragment) => fragment.readFailure === null);
        const runsTrusted =
          liveRuns === null || (runsFragment !== null && runsFragment.dispatch.dp.status === "ok");
        const observed =
          dispatchRead === undefined
            ? null
            : boardObservation(
                DateTime.formatIso(yield* DateTime.now),
                dispatchRead,
                runsTrusted ? (runsFragment?.runs ?? []) : null,
              );
        const boardState =
          board === null ? null : yield* guard(readBoard(board, observed), null, "board");
        const cliSessions = fragments.flatMap((fragment) => fragment.cliSessions ?? []);
        const sortedRuns = runsFragment?.runs.toSorted(byId((run) => run.slug)) ?? [];
        const runWaiting = sortedRuns.flatMap((run) =>
          run.needsPersonCount > 0 &&
          run.state !== "closed" &&
          run.roles.supervisor.threadId !== null
            ? [run.roles.supervisor.threadId]
            : [],
        );
        const closedFragments = fragments.flatMap((fragment) =>
          fragment.closedInitiatives === undefined ? [] : [fragment.closedInitiatives],
        );
        const readAt = fragments.find((fragment) => fragment.readAt !== undefined)?.readAt;
        const readFailure = fragments.find(
          (fragment) => fragment.readFailure !== undefined,
        )?.readFailure;
        const content: Omit<PluginLiveState, "asOf" | "readAt"> = {
          initiatives: fragments
            .flatMap((fragment) => fragment.initiatives)
            .map((initiative) => ({
              ...initiative,
              lastDecisionActivityAt:
                decisionFragment.lastActivityByInitiative.get(initiative.slug) ?? null,
            }))
            .toSorted(byId((initiative) => initiative.slug)),
          children: fragments
            .flatMap((fragment) => fragment.children)
            .toSorted(byId((child) => child.id)),
          decisions: decisionFragment.decisions.toSorted(byId((decision) => decision.cardId)),
          waitingThreadIds: [
            ...new Set([...decisionFragment.waitingThreadIds, ...runWaiting]),
          ].toSorted(),
          ...(cliSessions.length === 0
            ? {}
            : { cliSessions: cliSessions.toSorted(byId((session) => session.threadId)) }),
          ...(runsFragment === null ? {} : { runs: sortedRuns, dispatch: runsFragment.dispatch }),
          ...(summaryFragment === null ? {} : { summary: summaryFragment }),
          ...(closedFragments.length === 0
            ? {}
            : {
                closedInitiatives: closedFragments.flat().toSorted(byId((closed) => closed.slug)),
              }),
          ...(readFailure === undefined ? {} : { readFailure }),
          ...(boardState === null ? {} : { board: boardState }),
        };
        const current = yield* SubscriptionRef.get(live);
        if (current !== null) {
          // Every dispatch read moves readAt and a failing one moves readFailure.at, so neither
          // alone may republish.
          const { asOf: _asOf, readAt: _readAt, ...previous } = current;
          if (Equal.equals(withoutReadFailureTime(previous), withoutReadFailureTime(content))) {
            return;
          }
        }
        const asOf = DateTime.formatIso(yield* DateTime.now);
        yield* SubscriptionRef.set(live, {
          asOf,
          ...content,
          ...(readAt === undefined ? {} : { readAt }),
        });
      }),
    )
    .pipe(Effect.withSpan("PluginCards.refreshLive"));

  yield* Stream.mergeAll(
    [
      ...liveSources.map((source) => source.changes),
      ...(decisionSource === null ? [] : [decisionSource.changes]),
      ...(liveRuns === null ? [] : [liveRuns.changes]),
      ...(summary === null ? [] : [summary.changes]),
      ...(board === null ? [] : [board.settingsChanges]),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.debounce(REFRESH_DEBOUNCE),
    Stream.runForEach(() => refreshLive),
    (run) => guard(Effect.andThen(refreshLive, run), undefined, "live"),
    Effect.forkScoped,
  );

  // A close, reopen, or move answers only after the live state reflects it, so the client that made the
  // change never sees the state from before it.
  const refreshAfter = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.tap(() => refreshLive.pipe(Effect.ignoreCause({ log: true }))));

  const subscribeLive: Stream.Stream<PluginLiveState, PluginCardError> = SubscriptionRef.changes(
    live,
  ).pipe(Stream.filter((state): state is PluginLiveState => state !== null));

  const runAttention: Stream.Stream<PluginRunAttention> = SubscriptionRef.changes(live).pipe(
    Stream.filter((state): state is PluginLiveState => state !== null),
    Stream.mapAccum(
      (): ReadonlyArray<PluginRun> => [],
      (previous, state) => {
        const next = state.runs ?? [];
        return [next, runAttentionTransitions(previous, next, state.asOf)] as const;
      },
    ),
  );

  const sendRunMessage = Effect.fn("PluginCards.sendRunMessage")(function* (
    input: PluginRunSendInput,
  ) {
    if (runs === null) return yield* unavailableError;
    const { steering } = yield* runs.readiness.current;
    if (!steering.available) {
      return yield* new PluginCardError({
        reason: "steering-unavailable",
        ...(steering.reason === null ? {} : { detail: steering.reason }),
      });
    }
    return yield* runs.queue.send(input);
  });

  const ownsDecision = Effect.fn("PluginCards.ownsDecision")(function* (
    threadId: ThreadId,
    cardId: string,
  ) {
    const card = (yield* currentCards(threadId)).find((entry) => entry.card.id === cardId)?.card;
    return card?.kind === "dispatch.decision" && card.data.answerable === "yes";
  });

  const answerFlow =
    decisionSource === null ? null : yield* DecisionAnswerFlow.make(decisionSource, ownsDecision);

  return PluginCards.of({
    subscribeThread,
    subscribeLive,
    answerDecision: answerFlow === null ? unavailable.answerDecision : answerFlow.answer,
    runAction,
    readAsset,
    sendRunMessage,
    cancelRunMessage: runs === null ? unavailable.cancelRunMessage : runs.queue.cancel,
    retryRunMessage: runs === null ? unavailable.retryRunMessage : runs.queue.retry,
    dropInitiative: runs === null ? unavailable.dropInitiative : runs.drop,
    closePair: runs === null ? unavailable.closePair : runs.close,
    closeInitiative:
      runs === null
        ? unavailable.closeInitiative
        : (input) =>
            refreshAfter(
              board === null || input.origin !== "board"
                ? runs.closeInitiative(input)
                : board.store.expect(input.slug, "close").pipe(
                    Effect.andThen(runs.closeInitiative(input)),
                    Effect.tapError((error) =>
                      closeMayHaveLanded(error)
                        ? Effect.void
                        : board.store.clearExpectation(input.slug, "close"),
                    ),
                  ),
            ),
    reopenInitiative:
      runs === null
        ? unavailable.reopenInitiative
        : (input) =>
            refreshAfter(
              runs.reopenInitiative(
                input,
                board === null || input.origin !== "board"
                  ? undefined
                  : (run) =>
                      board.store.expect(input.slug, "reopen").pipe(
                        Effect.andThen(run),
                        Effect.onError(() => board.store.clearExpectation(input.slug, "reopen")),
                      ),
              ),
            ),
    moveBoardInitiative:
      board === null
        ? unavailable.moveBoardInitiative
        : (input) => refreshAfter(board.store.edit(input)),
    refreshDispatchReadiness:
      runs === null ? unavailable.refreshDispatchReadiness : runs.readiness.refresh,
    listRunSessions: runs === null ? unavailable.listRunSessions : runs.source.sessions,
    runAttention,
  });
});

export const layer = Layer.effect(
  PluginCards,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    return yield* make({
      runs: { stateDir, initiativesRoot: yield* dispatchInitiativesRoot },
      summary: {},
      board: {
        placementPath: boardPlacementPath(stateDir),
        settings: yield* ServerSettings.ServerSettingsService,
      },
    });
  }),
).pipe(Layer.provide(Layer.mergeAll(PluginThreadIndex.layer, ThreadCommands.layer)));
