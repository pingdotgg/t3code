import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type PluginCard,
  type PluginCardAction,
  type PluginCardError,
  type PluginClosedInitiative,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginThreadCards,
  type ServerSettings,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  CliSessionsLive,
  type CliSessionsLiveValue,
  cliSessionsLiveSource,
} from "../../cliSessions/cliSessionsLiveSource.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import type { DispatchDecisionLive, DispatchDecisionSource } from "../dispatch/decisionSource.ts";
import type {
  PluginCardSource,
  PluginLiveSource,
  RecognizableCommand,
  ResolvedPluginCard,
} from "./PluginCardSource.ts";
import * as PluginCards from "./PluginCards.ts";
import * as PluginThreadIndex from "./PluginThreadIndex.ts";
import * as ThreadCommands from "./threadCommands.ts";

const THREAD = ThreadId.make("thread-1");
const DEBOUNCE = "150 millis";

const command = (ordinal: number, text: string): ThreadCommands.ThreadCommandItem => ({
  threadId: THREAD,
  turnItemId: TurnItemId.make(`item-${ordinal}`),
  ordinal,
  command: text,
  output: null,
  exitCode: 0,
  cwd: "/repo",
  completedAt: null,
});

const pushCard = (
  branch: string,
  actions: ReadonlyArray<PluginCardAction> = [],
): ResolvedPluginCard => ({
  kind: "gitty.push",
  updatedAt: "2026-11-21T10:00:00.000Z",
  actions,
  data: { branch, batches: [], mergeRequest: null },
});

/**
 * Recognises `push <key>` commands as `gitty.push:<key>` and resolves each key from `cards`.
 * Every resolve is reported on `resolves`, and `changes` drains `signals`.
 */
const makeHarness = Effect.fnUntraced(function* (options?: {
  readonly existing?: ReadonlyArray<ThreadCommands.ThreadCommandItem>;
  readonly mapped?: ReadonlyArray<PluginCard>;
  readonly source?: Partial<PluginCardSource>;
  readonly decisionSource?: DispatchDecisionSource;
  readonly cliSessions?: CliSessionsLiveValue;
  readonly liveSources?: ReadonlyArray<Effect.Effect<PluginLiveSource>>;
  readonly board?: NonNullable<Parameters<typeof PluginCards.make>[0]>["board"];
}) {
  const cards = new Map<string, ResolvedPluginCard | null>();
  const resolves = yield* Queue.unbounded<string>();
  const signals = yield* Queue.unbounded<void>();
  const completions = yield* Queue.unbounded<ThreadCommands.ThreadCommandItem>();
  const source: PluginCardSource = {
    id: "fake",
    recognize: (item: RecognizableCommand) =>
      [...item.command.matchAll(/push (\S+)/g)].map((match) => ({
        kind: "gitty.push" as const,
        key: match[1]!,
      })),
    resolve: (ref) => Queue.offer(resolves, ref.key).pipe(Effect.as(cards.get(ref.key) ?? null)),
    cardsForThread: () => Effect.succeed(options?.mapped ?? []),
    changes: Stream.fromQueue(signals),
    ...options?.source,
  };
  const threadCommands = Layer.succeed(ThreadCommands.ThreadCommands, {
    list: () => Effect.succeed(options?.existing ?? []),
    follow: () =>
      Effect.succeed({
        existing: options?.existing ?? [],
        completed: Stream.fromQueue(completions),
      }),
  });
  const service = yield* PluginCards.make({
    cardSources: [Effect.succeed(source)],
    liveSources: [
      ...(options?.cliSessions === undefined ? [] : [cliSessionsLiveSource]),
      ...(options?.liveSources ?? []),
    ],
    decisionSource:
      options?.decisionSource === undefined ? null : Effect.succeed(options.decisionSource),
    board: options?.board ?? null,
  }).pipe(
    options?.cliSessions === undefined
      ? (effect) => effect
      : Effect.provideService(CliSessionsLive, options.cliSessions),
    Effect.provide(
      Layer.mergeAll(
        threadCommands,
        Layer.mock(PluginThreadIndex.PluginThreadIndex)({}),
        Layer.mock(ProcessRunner.ProcessRunner)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        NodeServices.layer,
      ),
    ),
  );
  const snapshots = yield* Queue.unbounded<PluginThreadCards>();
  const subscribe = Stream.runForEach(service.subscribeThread(THREAD), (snapshot) =>
    Queue.offer(snapshots, snapshot),
  ).pipe(Effect.forkScoped);
  return { service, cards, resolves, signals, completions, snapshots, subscribe };
});

const placements = (snapshot: PluginThreadCards) =>
  snapshot.cards.map((card) => ({ id: card.id, placement: card.placement }));

const atItem = (ordinal: number) => ({
  type: "turnItem" as const,
  turnItemId: TurnItemId.make(`item-${ordinal}`),
});

it.effect("places a recognised card after the command that produced it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ existing: [command(1, "push main")] });
    harness.cards.set("main", pushCard("main"));
    harness.cards.set("feature", pushCard("feature"));
    yield* harness.subscribe;

    const initial = yield* Queue.take(harness.snapshots);
    assert.strictEqual(initial.threadId, THREAD);
    assert.deepStrictEqual(placements(initial), [{ id: "gitty.push:main", placement: atItem(1) }]);
    assert.deepStrictEqual(initial.cards[0], {
      ...pushCard("main"),
      id: "gitty.push:main",
      threadId: THREAD,
      placement: atItem(1),
    });

    yield* Queue.offer(harness.completions, command(4, "push feature"));
    yield* TestClock.adjust(DEBOUNCE);
    assert.deepStrictEqual(placements(yield* Queue.take(harness.snapshots)), [
      { id: "gitty.push:main", placement: atItem(1) },
      { id: "gitty.push:feature", placement: atItem(4) },
    ]);
  }),
);

it.effect("places a card named by several commands once, after the earliest", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      existing: [command(5, "push main"), command(2, "push main"), command(8, "push main")],
    });
    harness.cards.set("main", pushCard("main"));
    yield* harness.subscribe;

    assert.deepStrictEqual(placements(yield* Queue.take(harness.snapshots)), [
      { id: "gitty.push:main", placement: atItem(2) },
    ]);

    // A command that finished earlier but was reported late moves the card up.
    yield* Queue.offer(harness.completions, command(1, "push main && push main"));
    yield* TestClock.adjust(DEBOUNCE);
    assert.deepStrictEqual(placements(yield* Queue.take(harness.snapshots)), [
      { id: "gitty.push:main", placement: atItem(1) },
    ]);
  }),
);

it.effect("keeps the earliest anchor and owns a card any of its commands owns", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      existing: [command(2, "push main"), command(5, "own main"), command(7, "push main")],
      source: {
        recognize: (item) =>
          [...item.command.matchAll(/(push|own) (\S+)/g)].map((match) => ({
            kind: "gitty.push" as const,
            key: match[2]!,
            owns: match[1] === "own",
          })),
        resolve: (ref) => Effect.succeed(pushCard(ref.owns === true ? "owned" : "shown")),
      },
    });
    yield* harness.subscribe;
    const [card] = (yield* Queue.take(harness.snapshots)).cards;
    assert.deepStrictEqual(card?.placement, atItem(2));
    assert.strictEqual(card?.kind === "gitty.push" ? card.data.branch : null, "owned");
  }),
);

it.effect("sends no snapshot when a change leaves the thread's cards as they were", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ existing: [command(1, "push main")] });
    harness.cards.set("main", pushCard("main"));
    yield* harness.subscribe;
    yield* Queue.take(harness.snapshots);
    yield* Queue.take(harness.resolves);

    yield* Queue.offer(harness.signals, undefined);
    yield* TestClock.adjust(DEBOUNCE);
    yield* Queue.take(harness.resolves);
    // A later command that recognises nothing new triggers no work either.
    yield* Queue.offer(harness.completions, command(3, "push main"));
    yield* Queue.offer(harness.completions, command(4, "echo done"));
    yield* TestClock.adjust(DEBOUNCE);

    harness.cards.set("main", pushCard("main-renamed"));
    yield* Queue.offer(harness.signals, undefined);
    yield* TestClock.adjust(DEBOUNCE);
    const next = yield* Queue.take(harness.snapshots);
    assert.strictEqual(next.cards[0]?.kind, "gitty.push");
    assert.deepStrictEqual(next.cards[0]?.data, pushCard("main-renamed").data);
    assert.strictEqual(yield* Queue.size(harness.snapshots), 0);
  }),
);

it.effect("leaves out only the card whose source resolves to nothing", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      existing: [command(1, "push gone"), command(2, "push main")],
    });
    harness.cards.set("main", pushCard("main"));
    harness.cards.set("gone", null);
    yield* harness.subscribe;
    assert.deepStrictEqual(placements(yield* Queue.take(harness.snapshots)), [
      { id: "gitty.push:main", placement: atItem(2) },
    ]);
  }),
);

it.effect("keeps a mapped card at its command when a command also names it", () =>
  Effect.gen(function* () {
    const mapped = (branch: string, at: string): PluginCard => ({
      ...pushCard(branch),
      kind: "gitty.push",
      data: { branch, batches: [], mergeRequest: null },
      id: `gitty.push:${branch}`,
      threadId: THREAD,
      placement: { type: "time", at },
    });
    const harness = yield* makeHarness({
      existing: [command(3, "push main")],
      mapped: [
        mapped("later", "2026-11-21T12:00:00.000Z"),
        mapped("main", "2026-11-20T00:00:00.000Z"),
        mapped("earlier", "2026-11-21T09:00:00.000Z"),
      ],
    });
    harness.cards.set("main", pushCard("main"));
    yield* harness.subscribe;
    assert.deepStrictEqual(placements(yield* Queue.take(harness.snapshots)), [
      { id: "gitty.push:main", placement: atItem(3) },
      {
        id: "gitty.push:earlier",
        placement: { type: "time", at: "2026-11-21T09:00:00.000Z" },
      },
      { id: "gitty.push:later", placement: { type: "time", at: "2026-11-21T12:00:00.000Z" } },
    ]);
  }),
);

const failureReason = <A>(effect: Effect.Effect<A, PluginCardError>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure.reason : "succeeded")),
  );

it.effect("routes actions and assets to the card's source, and refuses unknown ones", () =>
  Effect.gen(function* () {
    const ran: Array<string> = [];
    const harness = yield* makeHarness({
      existing: [command(1, "push main")],
      source: {
        runAction: (card, actionId) => Effect.sync(() => void ran.push(`${card.id}/${actionId}`)),
        readAsset: (_card, assetId) =>
          Effect.succeed({
            mediaType: "image/png",
            bytes: new Uint8Array(assetId === "too-big" ? 4 * 1024 * 1024 + 1 : 4 * 1024 * 1024),
          }),
      },
    });
    harness.cards.set(
      "main",
      pushCard("main", [
        { id: "retry", label: "Retry", type: "command" },
        { id: "say", label: "Say", type: "message", message: "hello" },
      ]),
    );
    const { service } = harness;
    const cardId = "gitty.push:main";

    yield* service.runAction({ threadId: THREAD, cardId, actionId: "retry" });
    assert.deepStrictEqual(ran, ["gitty.push:main/retry"]);
    assert.strictEqual(
      yield* failureReason(service.runAction({ threadId: THREAD, cardId, actionId: "say" })),
      "unknown-action",
    );
    assert.strictEqual(
      yield* failureReason(service.runAction({ threadId: THREAD, cardId, actionId: "missing" })),
      "unknown-action",
    );
    assert.strictEqual(
      (yield* service.readAsset({ threadId: THREAD, cardId, assetId: "fits" })).bytes.byteLength,
      4 * 1024 * 1024,
    );
    assert.strictEqual(
      yield* failureReason(service.readAsset({ threadId: THREAD, cardId, assetId: "too-big" })),
      "unknown-asset",
    );
    assert.deepStrictEqual(ran, ["gitty.push:main/retry"]);
  }),
);

it.effect("refuses actions and assets for a card the thread does not have", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      existing: [command(1, "push main")],
      source: {
        runAction: () => Effect.die("an unknown card must not reach its source"),
        readAsset: () => Effect.die("an unknown card must not reach its source"),
      },
    });
    harness.cards.set("main", pushCard("main", [{ id: "retry", label: "Retry", type: "command" }]));
    harness.cards.set("dropped", null);
    const { service } = harness;
    for (const cardId of ["gitty.push:other", "gitty.push:dropped", "gitty.push"]) {
      assert.strictEqual(
        yield* failureReason(service.runAction({ threadId: THREAD, cardId, actionId: "retry" })),
        "unknown-card",
      );
      assert.strictEqual(
        yield* failureReason(service.readAsset({ threadId: THREAD, cardId, assetId: "shot" })),
        "unknown-card",
      );
    }
  }),
);

const liveDecision = (id: string, threadId: ThreadId | null): PluginLiveDecision => ({
  cardId: `dispatch.decision:/repo#${id}`,
  decisionId: id,
  dir: "/repo",
  kind: "batch-approval",
  question: `Approve ${id}?`,
  initiative: null,
  part: "core",
  threadId,
  needsPerson: false,
  raisedAt: "2026-11-21T10:00:00Z",
  applyAfter: null,
});

/**
 * Serves `state.live` as its live fragment and `mapped` as THREAD's cards. Each run of `changes`
 * is a subscriber, announced on `subscribed`; `signal` reaches every subscriber, and each one
 * reports on `consumed` once it has pulled the signal.
 */
const makeDecisionSource = Effect.fnUntraced(function* (mapped: ReadonlyArray<PluginCard>) {
  const subscribers: Array<Queue.Queue<void>> = [];
  const subscribed = yield* Queue.unbounded<void>();
  const consumed = yield* Queue.unbounded<void>();
  const changes = Stream.unwrap(
    Effect.gen(function* () {
      const feed = yield* Queue.unbounded<void>();
      subscribers.push(feed);
      yield* Queue.offer(subscribed, undefined);
      return Stream.fromQueue(feed).pipe(Stream.tap(() => Queue.offer(consumed, undefined)));
    }),
  );
  const signal = Effect.forEach(subscribers, (feed) => Queue.offer(feed, undefined), {
    discard: true,
  });
  const state: { live: DispatchDecisionLive } = {
    live: { decisions: [], waitingThreadIds: [], lastActivityByInitiative: new Map() },
  };
  const source: DispatchDecisionSource = {
    id: "dispatch",
    recognize: () => [],
    resolve: () => Effect.succeed(null),
    cardsForThread: (threadId) => Effect.succeed(threadId === THREAD ? mapped : []),
    changes,
    progressChanges: Stream.empty,
    live: Effect.sync(() => state.live),
    findDecision: () => Effect.succeed(null),
    setProgress: () => Effect.void,
  };
  return { source, signal, subscribed, consumed, state };
});

it.effect("fills the live state's open decisions and waiting chats from the decision source", () =>
  Effect.gen(function* () {
    const other = ThreadId.make("thread-2");
    const decisions = yield* makeDecisionSource([]);
    decisions.state.live = {
      decisions: [
        liveDecision("d-2", other),
        liveDecision("d-1", THREAD),
        liveDecision("d-3", null),
      ],
      waitingThreadIds: [other, THREAD, other],
      lastActivityByInitiative: new Map(),
    };
    const { service } = yield* makeHarness({ decisionSource: decisions.source });
    const states = yield* Queue.unbounded<PluginLiveState>();
    yield* Stream.runForEach(service.subscribeLive, (state) => Queue.offer(states, state)).pipe(
      Effect.forkScoped,
    );

    const first = yield* Queue.take(states);
    // Thread snapshots and the live state each subscribe to the source's changes.
    yield* Queue.take(decisions.subscribed);
    yield* Queue.take(decisions.subscribed);
    assert.deepStrictEqual(
      first.decisions.map((decision) => decision.decisionId),
      ["d-1", "d-2", "d-3"],
    );
    assert.deepStrictEqual(first.waitingThreadIds, [THREAD, other]);
    assert.deepStrictEqual([first.initiatives, first.children], [[], []]);

    decisions.state.live = {
      decisions: [liveDecision("d-3", null)],
      waitingThreadIds: [],
      lastActivityByInitiative: new Map(),
    };
    yield* decisions.signal;
    yield* Queue.take(decisions.consumed);
    yield* Queue.take(decisions.consumed);
    yield* TestClock.adjust(DEBOUNCE);
    const next = yield* Queue.take(states);
    assert.deepStrictEqual(
      next.decisions.map((decision) => decision.decisionId),
      ["d-3"],
    );
    assert.deepStrictEqual(next.waitingThreadIds, []);
  }),
);

it.effect("puts synced terminal sessions in the live state, sorted by chat", () =>
  Effect.gen(function* () {
    const session = (threadId: string) => ({
      threadId: ThreadId.make(threadId),
      sessionId: `session-${threadId}`,
      owner: "terminal" as const,
      status: "idle" as const,
      name: null,
      inTmux: true,
      backgroundWorkKept: false,
    });
    const current: { sessions: ReadonlyArray<ReturnType<typeof session>> } = {
      sessions: [session("thread-b"), session("thread-a")],
    };
    const signals = yield* Queue.unbounded<void>();
    const consumed = yield* Queue.unbounded<void>();
    const { service } = yield* makeHarness({
      cliSessions: {
        current: Effect.sync(() => current.sessions),
        changes: Stream.fromQueue(signals).pipe(Stream.tap(() => Queue.offer(consumed, undefined))),
      },
    });
    const states = yield* Queue.unbounded<PluginLiveState>();
    yield* Stream.runForEach(service.subscribeLive, (state) => Queue.offer(states, state)).pipe(
      Effect.forkScoped,
    );

    const first = yield* Queue.take(states);
    assert.deepStrictEqual(
      first.cliSessions?.map((entry) => entry.threadId),
      ["thread-a", "thread-b"],
    );

    current.sessions = [];
    yield* Queue.offer(signals, undefined);
    yield* Queue.take(consumed);
    yield* TestClock.adjust(DEBOUNCE);
    const next = yield* Queue.take(states);
    assert.strictEqual(next.cliSessions, undefined);
  }),
);

it.effect("adds the decision source's mapped cards to the chat and routes answers to it", () =>
  Effect.gen(function* () {
    const mapped: PluginCard = {
      ...pushCard("decision"),
      kind: "gitty.push",
      data: { branch: "decision", batches: [], mergeRequest: null },
      id: "gitty.push:decision",
      threadId: THREAD,
      placement: { type: "time", at: "2026-11-21T09:00:00.000Z" },
    };
    const decisions = yield* makeDecisionSource([mapped]);
    const harness = yield* makeHarness({ decisionSource: decisions.source });
    yield* harness.subscribe;
    assert.deepStrictEqual(
      (yield* Queue.take(harness.snapshots)).cards.map((card) => card.id),
      ["gitty.push:decision"],
    );
    assert.strictEqual(
      yield* failureReason(
        harness.service.answerDecision({
          threadId: THREAD,
          cardId: "dispatch.decision:/repo#d-1",
          optionKey: "go",
        }),
      ),
      "unknown-card",
    );
  }),
);

it.effect("answers no decision when the server runs without the decision source", () =>
  Effect.gen(function* () {
    const { service } = yield* makeHarness();
    assert.strictEqual(
      yield* failureReason(
        service.answerDecision({
          threadId: THREAD,
          cardId: "dispatch.decision:/repo#d-1",
          optionKey: "go",
        }),
      ),
      "unavailable",
    );
  }),
);

const liveInitiative = (slug: string): PluginLiveInitiative => ({
  slug,
  title: null,
  closed: false,
  wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
  settled: { count: 0, total: 0 },
  running: 0,
  openDecisions: 0,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: null,
  asOf: "2026-11-21T10:00:00.000Z",
  parts: [],
  lastLedgerEventAt: null,
  checkout: null,
  repoRoots: [],
});

const closedInitiative = (slug: string): PluginClosedInitiative => ({
  slug,
  title: `Title of ${slug}`,
  outcome: "dropped",
  closedAt: "2026-11-20T10:00:00.000Z",
  note: "moot",
  repoRoots: [],
});

type DispatchFragment = Pick<
  PluginLiveState,
  "initiatives" | "children" | "closedInitiatives" | "readAt" | "readFailure"
>;

/** A live source serving `state.fragment`; each signal is reported on `consumed` once pulled. */
const makeDispatchLive = Effect.fnUntraced(function* (fragment: DispatchFragment) {
  const signals = yield* Queue.unbounded<void>();
  const consumed = yield* Queue.unbounded<void>();
  const state = { fragment };
  const source = {
    id: "dispatch.live",
    snapshot: Effect.sync(() => state.fragment),
    changes: Stream.fromQueue(signals).pipe(Stream.tap(() => Queue.offer(consumed, undefined))),
  } satisfies PluginLiveSource;
  const signal = Effect.gen(function* () {
    yield* Queue.offer(signals, undefined);
    yield* Queue.take(consumed);
    yield* TestClock.adjust(DEBOUNCE);
  });
  return { source, state, signal };
});

const subscribeStates = (service: PluginCards.PluginCards["Service"]) =>
  Effect.gen(function* () {
    const states = yield* Queue.unbounded<PluginLiveState>();
    yield* Stream.runForEach(service.subscribeLive, (state) => Queue.offer(states, state)).pipe(
      Effect.forkScoped,
    );
    return states;
  });

it.effect("carries dispatch closures, read time and read failure into the live state", () =>
  Effect.gen(function* () {
    const live = yield* makeDispatchLive({
      initiatives: [liveInitiative("alpha")],
      children: [],
      closedInitiatives: [closedInitiative("zeta"), closedInitiative("beta")],
      readAt: "2026-11-21T10:00:00.000Z",
      readFailure: null,
    });
    const { service } = yield* makeHarness({ liveSources: [Effect.succeed(live.source)] });
    const states = yield* subscribeStates(service);

    const first = yield* Queue.take(states);
    assert.deepStrictEqual(
      first.closedInitiatives?.map((closed) => closed.slug),
      ["beta", "zeta"],
    );
    assert.strictEqual(first.readAt, "2026-11-21T10:00:00.000Z");
    assert.isNull(first.readFailure);

    live.state.fragment = {
      ...live.state.fragment,
      readFailure: { at: "2026-11-21T10:05:00.000Z", detail: "not a directory" },
    };
    yield* live.signal;
    const failed = yield* Queue.take(states);
    assert.deepStrictEqual(failed.readFailure, {
      at: "2026-11-21T10:05:00.000Z",
      detail: "not a directory",
    });
    assert.strictEqual(failed.readAt, "2026-11-21T10:00:00.000Z");
    assert.deepStrictEqual(
      failed.initiatives.map((initiative) => initiative.slug),
      ["alpha"],
    );
  }),
);

it.effect("does not republish when only the dispatch read time moves", () =>
  Effect.gen(function* () {
    const live = yield* makeDispatchLive({
      initiatives: [liveInitiative("alpha")],
      children: [],
      closedInitiatives: [],
      readAt: "2026-11-21T10:00:00.000Z",
      readFailure: null,
    });
    const { service } = yield* makeHarness({ liveSources: [Effect.succeed(live.source)] });
    const states = yield* subscribeStates(service);
    yield* Queue.take(states);

    live.state.fragment = { ...live.state.fragment, readAt: "2026-11-21T10:00:30.000Z" };
    yield* live.signal;
    live.state.fragment = {
      ...live.state.fragment,
      readAt: "2026-11-21T10:01:00.000Z",
      closedInitiatives: [closedInitiative("alpha")],
      initiatives: [],
    };
    yield* live.signal;
    const next = yield* Queue.take(states);
    assert.deepStrictEqual(
      next.closedInitiatives?.map((closed) => closed.slug),
      ["alpha"],
    );
    assert.strictEqual(next.readAt, "2026-11-21T10:01:00.000Z");
    assert.strictEqual(yield* Queue.size(states), 0);
  }),
);

it.effect("does not republish when only the time of a repeated read failure moves", () =>
  Effect.gen(function* () {
    const live = yield* makeDispatchLive({
      initiatives: [liveInitiative("alpha")],
      children: [],
      closedInitiatives: [],
      readAt: "2026-11-21T10:00:00.000Z",
      readFailure: { at: "2026-11-21T10:05:00.000Z", detail: "not a directory" },
    });
    const { service } = yield* makeHarness({ liveSources: [Effect.succeed(live.source)] });
    const states = yield* subscribeStates(service);
    yield* Queue.take(states);

    live.state.fragment = {
      ...live.state.fragment,
      readFailure: { at: "2026-11-21T10:05:30.000Z", detail: "not a directory" },
    };
    yield* live.signal;
    live.state.fragment = {
      ...live.state.fragment,
      readFailure: { at: "2026-11-21T10:06:00.000Z", detail: "permission denied" },
    };
    yield* live.signal;
    const next = yield* Queue.take(states);
    assert.strictEqual(next.readFailure?.detail, "permission denied");
    assert.strictEqual(yield* Queue.size(states), 0);

    live.state.fragment = { ...live.state.fragment, readFailure: null };
    yield* live.signal;
    assert.isNull((yield* Queue.take(states)).readFailure);
  }),
);

it.effect("leaves closures and read health out when no source reports them", () =>
  Effect.gen(function* () {
    const decisions = yield* makeDecisionSource([]);
    const { service } = yield* makeHarness({ decisionSource: decisions.source });
    const first = yield* Queue.take(yield* subscribeStates(service));
    assert.deepStrictEqual(
      [first.closedInitiatives, first.readAt, first.readFailure, first.board],
      [undefined, undefined, undefined, undefined],
    );
  }),
);

it.effect("gives each initiative its latest decision activity from the decision source", () =>
  Effect.gen(function* () {
    const decisions = yield* makeDecisionSource([]);
    decisions.state.live = {
      decisions: [],
      waitingThreadIds: [],
      lastActivityByInitiative: new Map([
        ["alpha", "2026-11-21T09:30:00.000Z"],
        ["elsewhere", "2026-11-21T11:00:00.000Z"],
      ]),
    };
    const live = yield* makeDispatchLive({
      initiatives: [liveInitiative("beta"), liveInitiative("alpha")],
      children: [],
      closedInitiatives: [],
      readAt: "2026-11-21T10:00:00.000Z",
      readFailure: null,
    });
    const { service } = yield* makeHarness({
      decisionSource: decisions.source,
      liveSources: [Effect.succeed(live.source)],
    });
    const first = yield* Queue.take(yield* subscribeStates(service));
    assert.deepStrictEqual(
      first.initiatives.map(({ slug, lastDecisionActivityAt }) => [slug, lastDecisionActivityAt]),
      [
        ["alpha", "2026-11-21T09:30:00.000Z"],
        ["beta", null],
      ],
    );
  }),
);

/**
 * A board persisted in a scratch directory. Its settings serve `sidebarAutoSettleAfterDays`, and
 * `setQuietAfterDays` changes it and waits until the change reaches the live refresh.
 */
const makeBoard = Effect.fnUntraced(function* (
  quietAfterDays: number | null,
  placementFile?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-cards-board-" });
  const placementPath = `${dir}/board.json`;
  if (placementFile !== undefined) yield* fs.writeFileString(placementPath, placementFile);
  const current = {
    settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: quietAfterDays },
  };
  const changes = yield* Queue.unbounded<ServerSettings>();
  const consumed = yield* Queue.unbounded<void>();
  const setQuietAfterDays = Effect.fnUntraced(function* (days: number | null) {
    current.settings = { ...current.settings, sidebarAutoSettleAfterDays: days };
    yield* Queue.offer(changes, current.settings);
    yield* Queue.take(consumed);
    yield* TestClock.adjust(DEBOUNCE);
  });
  return {
    option: {
      placementPath,
      settings: {
        getSettings: Effect.sync(() => current.settings),
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(Stream.tap(() => Queue.offer(consumed, undefined))),
        ),
      },
    },
    setQuietAfterDays,
  };
});

const MOVED_AT = "2026-11-30T12:00:00.000Z";

it.effect("publishes the board's placements and the environment's quiet window", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(
      14,
      JSON.stringify({
        version: 1,
        revision: 3,
        placements: {
          beta: { column: "later", movedAt: MOVED_AT },
          alpha: { column: "now", movedAt: MOVED_AT },
        },
      }),
    );
    const { service } = yield* makeHarness({ board: board.option });
    const first = yield* Queue.take(yield* subscribeStates(service));
    assert.deepStrictEqual(first.board, {
      revision: 3,
      placements: [
        { slug: "alpha", column: "now", movedAt: MOVED_AT },
        { slug: "beta", column: "later", movedAt: MOVED_AT },
      ],
      quietAfterDays: 14,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("publishes the new board revision before a move answers, and refuses a stale one", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(7);
    const { service } = yield* makeHarness({ board: board.option });
    const states = yield* subscribeStates(service);
    assert.deepStrictEqual((yield* Queue.take(states)).board, {
      revision: 0,
      placements: [],
      quietAfterDays: 7,
    });

    yield* TestClock.setTime(Date.parse(MOVED_AT));
    assert.deepStrictEqual(
      yield* service.moveBoardInitiative({ slug: "alpha", column: "now", expectedRevision: 0 }),
      { revision: 1 },
    );
    assert.deepStrictEqual((yield* Queue.take(states)).board, {
      revision: 1,
      placements: [{ slug: "alpha", column: "now", movedAt: MOVED_AT }],
      quietAfterDays: 7,
    });

    assert.strictEqual(
      yield* failureReason(
        service.moveBoardInitiative({ slug: "alpha", column: "later", expectedRevision: 0 }),
      ),
      "placement-conflict",
    );
    assert.strictEqual(yield* Queue.size(states), 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("publishes the new quiet window when the auto-settle setting changes", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(7);
    const { service } = yield* makeHarness({ board: board.option });
    const states = yield* subscribeStates(service);
    assert.strictEqual((yield* Queue.take(states)).board?.quietAfterDays, 7);

    yield* board.setQuietAfterDays(null);
    assert.strictEqual((yield* Queue.take(states)).board?.quietAfterDays, null);
    yield* board.setQuietAfterDays(3);
    assert.strictEqual((yield* Queue.take(states)).board?.quietAfterDays, 3);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports an unreadable placement file and refuses moves while it stays", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(7, "{");
    const { service } = yield* makeHarness({ board: board.option });
    const first = yield* Queue.take(yield* subscribeStates(service));
    assert.strictEqual(first.board?.revision, 0);
    assert.deepStrictEqual(first.board?.placements, []);
    assert.isString(first.board?.unreadable);
    assert.strictEqual(
      yield* failureReason(
        service.moveBoardInitiative({ slug: "alpha", column: "now", expectedRevision: 0 }),
      ),
      "placement-unreadable",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("closes and moves nothing when the server runs without runs or a board", () =>
  Effect.gen(function* () {
    const { service } = yield* makeHarness();
    assert.strictEqual(
      yield* failureReason(
        service.closeInitiative({ slug: "alpha", outcome: "dropped", note: "moot", dir: null }),
      ),
      "unavailable",
    );
    assert.strictEqual(
      yield* failureReason(
        service.moveBoardInitiative({ slug: "alpha", column: "now", expectedRevision: 0 }),
      ),
      "unavailable",
    );
  }),
);
