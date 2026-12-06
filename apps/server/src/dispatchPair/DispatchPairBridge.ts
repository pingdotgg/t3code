import {
  type DispatchPairActionResult,
  DispatchPairError,
  type DispatchPairNote,
  type DispatchPairRole,
  type DispatchPairSetNotNowInput,
  type DispatchPairSnapshot,
  type EnvironmentId,
  MessageId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import type * as ProcessRunner from "../processRunner.ts";
import * as DispatchPairActions from "./DispatchPairActions.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";
import {
  dispatchPairIds,
  type DpPairIntent,
  DpPairIntentsDocument,
  type DpPairReceipt,
  type DpPairStateEntry,
  runDpPair,
} from "./dpPairCli.ts";
import { type ExecutorOutcome, type ExecutorPair, IntentExecutor } from "./IntentExecutor.ts";

export class DispatchPairBridge extends Context.Service<
  DispatchPairBridge,
  {
    readonly kick: Effect.Effect<void>;
    readonly inFlight: Effect.Effect<number>;
    /** DispatchPairState's snapshots, reading "operator-unbound" while dp refuses the bridge's receipts. */
    readonly changes: Stream.Stream<DispatchPairSnapshot, DispatchPairError>;
  }
>()("t3/dispatchPair/DispatchPairBridge") {}

const SIGNAL_FILE = ".native-signal";
const SIGNAL_DEBOUNCE = Duration.millis(250);
const RECONCILE_INTERVAL = Duration.seconds(60);
const IN_FLIGHT_INTERVAL = Duration.seconds(5);
const PASS_CONCURRENCY = 4;
/** dp contract: a locked ledger is retried after these waits, then left for the next pass. */
const LOCKED_RETRY_DELAYS = [Duration.millis(250), Duration.seconds(1), Duration.seconds(4)];
const ROLES: ReadonlyArray<DispatchPairRole> = ["driver", "supervisor"];
const CLOSED_LIFECYCLES: ReadonlySet<string> = new Set(["stopped", "settled", "declined"]);
const RESTART_REPORT_LIFECYCLES: ReadonlySet<string> = new Set(["running", "degraded"]);
const TERMINAL_RECEIPT_STAGES: ReadonlySet<string> = new Set(["accepted", "failed", "void"]);

type PendingPair = DpPairIntentsDocument["pairs"][number];
type NoteIntent = Extract<DpPairIntent, { readonly kind: "deliver" | "wake" | "reset" }>;
type Reported = { readonly stage: string; readonly providerSessionId: string };

interface Tracked {
  readonly intent: DpPairIntent;
  pair: ExecutorPair;
  outcome: ExecutorOutcome;
  reported: Reported | null;
  noted: string | null;
}

type StepResult = "finished" | "pending" | "halt";

const unavailableError = new DispatchPairError({
  reason: "failed",
  dpCode: "",
  dpReason: "",
  message: "Pair bridge unavailable on this server.",
});

const roleKey = (slug: string, generation: number, role: DispatchPairRole) =>
  `${slug}\n${generation}\n${role}`;

const isNoteIntent = (intent: DpPairIntent): intent is NoteIntent =>
  intent.kind === "deliver" || intent.kind === "wake" || intent.kind === "reset";

const noteBody = (intent: NoteIntent) =>
  intent.kind === "deliver"
    ? (intent.payload.body ?? intent.payload.text ?? "")
    : intent.payload.text;

/** Pending by dp's own rule, for the full history that also lists finished intents. */
const pendingFromHistory = (document: DpPairIntentsDocument): ReadonlyArray<PendingPair> =>
  document.pairs
    .filter((pair) => pair.environment_id !== "")
    .map((pair) => ({
      ...pair,
      intents: pair.intents.filter(
        (intent) =>
          intent.generation === pair.generation &&
          !TERMINAL_RECEIPT_STAGES.has(intent.receipt?.stage ?? ""),
      ),
    }));

const make = Effect.gen(function* () {
  const state = yield* DispatchPairState.DispatchPairState;
  const actions = yield* DispatchPairActions.DispatchPairActions;
  const executor = yield* IntentExecutor;
  const store = yield* DispatchPairStore.DispatchPairStore;
  const environmentId: EnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironment)
    .getEnvironmentId;
  const path = yield* Path.Path;
  const dpContext = yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >();
  const pairsDir = path.join(yield* dispatchInitiativesRoot, ".pairs");

  const tracked = new Map<string, Tracked>();
  const finished = new Set<string>();
  const acceptedLaunches = new Set<string>();
  const launchedThreads = new Map<string, string>();
  const warned = new Set<string>();
  const unbound = yield* SubscriptionRef.make<string | null>(null);
  let reconcileDue = true;
  let restartReported = false;

  const triggers = yield* Queue.dropping<void>(1);
  const kick = Queue.offer(triggers, undefined).pipe(Effect.asVoid);

  const awaitingSession = (entry: Tracked) =>
    entry.intent.kind === "launch" &&
    entry.reported?.stage === "accepted" &&
    entry.outcome.providerSessionId === "";

  const owesReceipt = ({ reported, outcome }: Tracked) =>
    reported === null ||
    reported.stage !== outcome.stage ||
    reported.providerSessionId !== outcome.providerSessionId;

  const finish = (entry: Tracked) => {
    tracked.delete(entry.intent.id);
    finished.add(entry.intent.id);
  };

  const warnOnce = (intent: DpPairIntent, error: DispatchPairError) =>
    Effect.suspend(() => {
      if (warned.has(intent.id)) return Effect.void;
      warned.add(intent.id);
      return Effect.logWarning("dp refused a pair receipt; the bridge stops acting on the intent", {
        intent: intent.id,
        reason: error.reason,
        dpReason: error.dpReason,
        message: error.message,
      });
    });

  const writeReceipt = Effect.fnUntraced(function* (entry: Tracked) {
    const { intent, outcome } = entry;
    const receipt: DpPairReceipt = {
      v: 1,
      intent: intent.id,
      environment_id: environmentId,
      stage: outcome.stage ?? "failed",
      thread_id: outcome.threadId,
      provider_session_id: outcome.providerSessionId,
      message_id: outcome.messageId,
      delivery: outcome.delivery,
      reason: outcome.reason,
      at: DateTime.formatIso(yield* DateTime.now),
    };
    const attempt = actions.writeReceipt(intent.initiative, receipt).pipe(Effect.result);
    let result = yield* attempt;
    for (const delay of LOCKED_RETRY_DELAYS) {
      if (Result.isSuccess(result) || result.failure.reason !== "locked") break;
      yield* Effect.sleep(delay);
      result = yield* attempt;
    }
    return result;
  });

  const upsertNote = Effect.fnUntraced(function* (
    entry: Tracked,
    stage: DispatchPairNote["stage"],
  ) {
    const { intent } = entry;
    if (!isNoteIntent(intent) || entry.noted === stage) return;
    const threadId = entry.outcome.threadId || entry.pair.seats[intent.role].threadId;
    if (threadId === "") return;
    entry.noted = stage;
    yield* store.upsertNote(intent.initiative, intent.generation, {
      intentId: intent.id,
      to: intent.role,
      threadId: ThreadId.make(threadId),
      messageId: MessageId.make(dispatchPairIds(environmentId, intent.id).messageId),
      from: intent.kind === "deliver" ? (intent.payload.from ?? "dp") : "dp",
      kind: intent.kind,
      body: noteBody(intent),
      stage,
      at: intent.at,
    });
  });

  const settle = (entry: Tracked): StepResult => {
    const { intent, outcome } = entry;
    if (outcome.stage === "failed") {
      finish(entry);
      return "finished";
    }
    if (outcome.stage !== "accepted") return "pending";
    if (intent.kind === "launch") {
      acceptedLaunches.add(roleKey(intent.initiative, intent.generation, intent.role));
      if (outcome.threadId !== "") {
        launchedThreads.set(
          roleKey(intent.initiative, intent.generation, intent.role),
          outcome.threadId,
        );
      }
      if (awaitingSession(entry)) return "finished";
    }
    finish(entry);
    return "finished";
  };

  const report = Effect.fnUntraced(function* (entry: Tracked) {
    const { outcome } = entry;
    if (!owesReceipt(entry)) return settle(entry);
    const result = yield* writeReceipt(entry);
    if (Result.isSuccess(result)) {
      entry.reported = { stage: outcome.stage ?? "", providerSessionId: outcome.providerSessionId };
      yield* SubscriptionRef.set(unbound, null);
      return settle(entry);
    }
    const error = result.failure;
    switch (error.reason) {
      case "operator-unbound":
        yield* SubscriptionRef.set(unbound, error.message);
        yield* Effect.logWarning("dp refused RuCode as the pair operator; pair intents wait", {
          intent: entry.intent.id,
          message: error.message,
        });
        return "halt";
      case "refused":
      case "not-found":
        yield* warnOnce(entry.intent, error);
        finish(entry);
        // Only a successful receipt lifts the refusal, and with none owed none could be written.
        if (![...tracked.values()].some(owesReceipt)) yield* SubscriptionRef.set(unbound, null);
        return "finished";
      default:
        yield* Effect.logWarning("Could not write a pair receipt; trying again on the next pass", {
          intent: entry.intent.id,
          reason: error.reason,
          message: error.message,
        });
        return "pending";
    }
  });

  const step = Effect.fnUntraced(function* (pair: ExecutorPair, intent: DpPairIntent) {
    let entry = tracked.get(intent.id);
    if (entry === undefined) {
      const draft: Tracked = { intent, pair, outcome: emptyOutcome, reported: null, noted: null };
      yield* upsertNote(draft, "sending");
      const outcome = yield* executor.execute(environmentId, pair, intent);
      if (outcome.stage === null) return "pending" as const;
      entry = { ...draft, outcome };
      tracked.set(intent.id, entry);
    } else {
      entry.pair = pair;
      const observed = yield* executor.observe(environmentId, pair, intent, entry.outcome);
      if (observed.stage !== null) entry.outcome = observed;
    }
    if (entry.outcome.stage !== null) yield* upsertNote(entry, entry.outcome.stage);
    return yield* report(entry);
  });

  const runRole = Effect.fnUntraced(function* (
    pairView: () => ExecutorPair,
    role: DispatchPairRole,
    intents: ReadonlyArray<DpPairIntent>,
  ) {
    for (const intent of intents) {
      // Rebuilt per intent: a launch accepted earlier in this pass gives the seat its thread.
      const pair = pairView();
      if (finished.has(intent.id)) continue;
      const entry = tracked.get(intent.id);
      if (entry !== undefined && awaitingSession(entry)) continue;
      if (
        intent.kind !== "launch" &&
        !acceptedLaunches.has(roleKey(pair.initiative, pair.generation, role))
      ) {
        return;
      }
      if ((yield* SubscriptionRef.get(unbound)) !== null) return;
      if ((yield* step(pair, intent)) !== "finished") return;
    }
  });

  const observeSession = Effect.fnUntraced(function* (entry: Tracked) {
    if ((yield* SubscriptionRef.get(unbound)) !== null) return;
    const observed = yield* executor.observe(
      environmentId,
      entry.pair,
      entry.intent,
      entry.outcome,
    );
    if (observed.stage === null) return;
    entry.outcome = observed;
    yield* report(entry);
  });

  const executorPair = (
    pending: Pick<PendingPair, "initiative" | "generation" | "parent_thread_id">,
    entry: DpPairStateEntry | undefined,
  ): ExecutorPair => {
    const seat = (role: DispatchPairRole) => {
      const recorded = entry?.seats.find((candidate) => candidate.role === role);
      return {
        threadId:
          recorded?.thread_id ||
          launchedThreads.get(roleKey(pending.initiative, pending.generation, role)) ||
          "",
        sessionIds: recorded?.session_ids ?? [],
      };
    };
    return {
      initiative: pending.initiative,
      generation: pending.generation,
      parentThreadId: entry?.parent_thread_id || pending.parent_thread_id,
      seats: { driver: seat("driver"), supervisor: seat("supervisor") },
    };
  };

  /** Reads what dp's pending list drops: accepted launches, launches missing a session, and voids. */
  const reconcile = Effect.fnUntraced(function* (entries: ReadonlyMap<string, DpPairStateEntry>) {
    const history = yield* runDpPair({
      args: ["pair", "intents", "--all", "--json"],
      type: "pair-intents",
      schema: DpPairIntentsDocument,
    }).pipe(Effect.provideContext(dpContext));
    if (history._tag === "error") {
      yield* Effect.logWarning("Could not read dp's pair intent history", {
        reason: history.error.reason,
        message: history.error.message,
      });
      return null;
    }
    const pairs = history.value.pairs.filter((pair) => pair.environment_id === environmentId);
    const { pairs: stored } = yield* store.read;
    for (const pair of pairs) {
      for (const intent of pair.intents) {
        const receipt = intent.receipt ?? null;
        if (receipt === null || intent.generation !== pair.generation) continue;
        if (intent.kind === "launch" && receipt.stage === "accepted") {
          const key = roleKey(pair.initiative, pair.generation, intent.role);
          acceptedLaunches.add(key);
          if (receipt.thread_id !== "") launchedThreads.set(key, receipt.thread_id);
          if (
            receipt.provider_session_id === "" &&
            !tracked.has(intent.id) &&
            !finished.has(intent.id)
          ) {
            const outcome: ExecutorOutcome = {
              stage: "accepted",
              threadId: receipt.thread_id,
              messageId: receipt.message_id,
              providerSessionId: "",
              delivery: receipt.delivery === "started" ? "started" : "",
              reason: "",
            };
            tracked.set(intent.id, {
              intent,
              pair: executorPair(pair, entries.get(pair.initiative)),
              outcome,
              reported: { stage: "accepted", providerSessionId: "" },
              noted: null,
            });
          }
        }
        if (receipt.stage === "void" && isNoteIntent(intent)) {
          const entry = tracked.get(intent.id);
          if (entry !== undefined) finish(entry);
          const local = stored[pair.initiative];
          const note =
            local?.generation === intent.generation
              ? local.notes.find((candidate) => candidate.intentId === intent.id)
              : undefined;
          if (note !== undefined && note.stage !== "void") {
            yield* store.upsertNote(pair.initiative, intent.generation, { ...note, stage: "void" });
          }
        }
      }
    }
    return pendingFromHistory(history.value);
  });

  /** While dp refuses the operator, only receipts already owed are retried, to learn when it stops. */
  const probe = Effect.gen(function* () {
    for (const entry of tracked.values()) {
      if ((yield* SubscriptionRef.get(unbound)) === null) return;
      if (owesReceipt(entry)) yield* report(entry);
    }
  });

  const reportRestart = Effect.fnUntraced(function* (entries: ReadonlyArray<DpPairStateEntry>) {
    if (restartReported) return;
    restartReported = true;
    for (const entry of entries) {
      if (entry.environment_id !== environmentId) continue;
      if (!RESTART_REPORT_LIFECYCLES.has(entry.lifecycle)) continue;
      yield* actions.hostEvent(entry.initiative).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not tell dp this server restarted", {
            slug: entry.initiative,
            reason: error.reason,
            message: error.message,
          }),
        ),
      );
    }
  });

  const pass = Effect.gen(function* () {
    const read = yield* state.read;
    if (read.snapshot.status !== "ready") return;
    if ((yield* SubscriptionRef.get(unbound)) !== null) {
      yield* probe;
      if ((yield* SubscriptionRef.get(unbound)) !== null) return;
    }

    const entries = new Map(
      read.entries
        .filter((entry) => entry.environment_id === environmentId)
        .map((entry) => [entry.initiative, entry]),
    );
    let pending: ReadonlyArray<PendingPair> = read.pending;
    if (reconcileDue) {
      const derived = yield* reconcile(entries);
      if (derived !== null) {
        reconcileDue = false;
        pending = derived;
      }
    }
    pending = pending.filter((pair) => pair.environment_id === environmentId);

    const pendingIds = new Set(pending.flatMap((pair) => pair.intents.map((intent) => intent.id)));
    for (const entry of tracked.values()) {
      if (awaitingSession(entry)) {
        const current = entries.get(entry.intent.initiative);
        if (
          current === undefined ||
          current.generation !== entry.intent.generation ||
          CLOSED_LIFECYCLES.has(current.lifecycle)
        ) {
          finish(entry);
        }
      } else if (!pendingIds.has(entry.intent.id)) {
        finish(entry);
      }
    }

    const roleRuns = pending.flatMap((pair) => {
      const executorView = () => executorPair(pair, entries.get(pair.initiative));
      return ROLES.flatMap((role) => {
        const intents = pair.intents
          .filter((intent) => intent.role === role)
          .toSorted((left, right) => left.seq - right.seq);
        return intents.length === 0 ? [] : [runRole(executorView, role, intents)];
      });
    });
    const sessionRuns = [...tracked.values()].filter(awaitingSession).map((entry) => {
      const current = entries.get(entry.intent.initiative);
      if (current !== undefined) entry.pair = executorPair(current, current);
      return observeSession(entry);
    });
    yield* Effect.forEach([...roleRuns, ...sessionRuns], (run) => run, {
      concurrency: PASS_CONCURRENCY,
      discard: true,
    });

    yield* reportRestart(read.entries);
  }).pipe(
    Effect.catchDefect((cause) => Effect.logWarning("dispatch pair bridge pass failed", { cause })),
    Effect.withSpan("DispatchPairBridge.pass"),
  );

  const watcher = yield* makeDirectoryWatcher({
    debounce: SIGNAL_DEBOUNCE,
    accept: (_dir, fileName) => fileName === SIGNAL_FILE,
  });

  yield* Effect.gen(function* () {
    while (true) {
      yield* Queue.take(triggers);
      yield* watcher.watch(pairsDir);
      yield* pass;
    }
  }).pipe(Effect.forkScoped);

  yield* watcher.changes.pipe(
    Stream.runForEach(() => kick),
    Effect.forkScoped,
  );
  yield* Effect.sleep(RECONCILE_INTERVAL).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        reconcileDue = true;
        return kick;
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.sleep(IN_FLIGHT_INTERVAL).pipe(
    Effect.andThen(Effect.suspend(() => (tracked.size > 0 ? kick : Effect.void))),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* kick;

  return DispatchPairBridge.of({
    kick,
    inFlight: Effect.sync(() => tracked.size),
    changes: Stream.zipLatestWith(
      state.changes,
      SubscriptionRef.changes(unbound),
      (snapshot, refusal): DispatchPairSnapshot =>
        refusal === null || snapshot.status !== "ready"
          ? snapshot
          : { ...snapshot, status: "operator-unbound", detail: refusal },
    ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right))),
  });
});

const emptyOutcome: ExecutorOutcome = {
  stage: null,
  threadId: "",
  messageId: "",
  providerSessionId: "",
  delivery: "",
  reason: "",
};

export const layer = Layer.effect(DispatchPairBridge, make);

type Actions = DispatchPairActions.DispatchPairActions["Service"];
type Store = DispatchPairStore.DispatchPairStore["Service"];
type Bridge = DispatchPairBridge["Service"];
type Resolved = { readonly bridge: Bridge; readonly actions: Actions; readonly store: Store };

/** Every action runs through dp, then kicks the bridge so the intents it recorded run at once. */
export const rpcHandlers = (services: {
  readonly bridge: Option.Option<Bridge>;
  readonly actions: Option.Option<Actions>;
  readonly store: Option.Option<Store>;
  /** From the authenticated session; a payload never names who answered. */
  readonly actor: Effect.Effect<{ readonly subject: string; readonly label: string }>;
}) => {
  const available: Option.Option<Resolved> = Option.all({
    bridge: services.bridge,
    actions: services.actions,
    store: services.store,
  });
  const run = <A>(action: (resolved: Resolved) => Effect.Effect<A, DispatchPairError>) =>
    Option.match(available, {
      onNone: () => Effect.fail(unavailableError),
      onSome: (resolved) => action(resolved).pipe(Effect.tap(() => resolved.bridge.kick)),
    });
  const forSlug = <A>(
    slug: string,
    action: (resolved: Resolved) => Effect.Effect<A, DispatchPairError>,
  ) =>
    Effect.annotateCurrentSpan({ "dispatch.initiative_slug": slug }).pipe(
      Effect.andThen(run(action)),
    );
  const done: DispatchPairActionResult = { ok: true, coalesced: false };

  return {
    [WS_METHODS.dispatchPairSubscribe]: () =>
      Option.match(services.bridge, {
        onNone: () => Stream.fail(unavailableError),
        onSome: (bridge) => bridge.changes,
      }),
    [WS_METHODS.dispatchPairAuthorize]: (input: Parameters<Actions["authorize"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.authorize(input)),
    [WS_METHODS.dispatchPairDecline]: (input: Parameters<Actions["decline"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.decline(input)),
    [WS_METHODS.dispatchPairSetNotNow]: (input: DispatchPairSetNotNowInput) =>
      forSlug(input.slug, ({ store }) =>
        store.setNotNow(input.slug, input.generation, input.notNow).pipe(Effect.as(done)),
      ),
    [WS_METHODS.dispatchPairStart]: (input: Parameters<Actions["start"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.start(input)),
    [WS_METHODS.dispatchPairSetSupervision]: (input: Parameters<Actions["setSupervision"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.setSupervision(input)),
    [WS_METHODS.dispatchPairCheckIn]: (input: Parameters<Actions["checkIn"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.checkIn(input)),
    [WS_METHODS.dispatchPairStop]: (input: Parameters<Actions["stop"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.stop(input)),
    [WS_METHODS.dispatchPairSettle]: (input: Parameters<Actions["settle"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.settle(input)),
    [WS_METHODS.dispatchPairRaiseCeiling]: (input: Parameters<Actions["raiseCeiling"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.raiseCeiling(input)),
    [WS_METHODS.dispatchPairAnswerDecision]: (input: Parameters<Actions["answerDecision"]>[0]) =>
      forSlug(input.slug, ({ actions }) =>
        services.actor.pipe(Effect.flatMap((actor) => actions.answerDecision(input, actor))),
      ),
    [WS_METHODS.dispatchPairPackInitiative]: (input: Parameters<Actions["packInitiative"]>[0]) =>
      forSlug(input.slug, ({ actions }) => actions.packInitiative(input)),
    [WS_METHODS.dispatchPairUnpackInitiative]: (
      input: Parameters<Actions["unpackInitiative"]>[0],
    ) => run(({ actions }) => actions.unpackInitiative(input)),
    [WS_METHODS.dispatchPairReleaseInitiative]: (
      input: Parameters<Actions["releaseInitiative"]>[0],
    ) => forSlug(input.slug, ({ actions }) => actions.releaseInitiative(input)),
  } as const;
};
