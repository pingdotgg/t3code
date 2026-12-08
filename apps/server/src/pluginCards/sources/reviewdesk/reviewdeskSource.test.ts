import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PluginCardError,
  type PluginCard,
  type PluginThreadCards,
  type ReviewdeskQueueCardData,
  ServerSettingsError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as PluginCards from "../../core/PluginCards.ts";
import type { PluginCardRef } from "../../core/PluginCardSource.ts";
import { PluginThreadIndex } from "../../core/PluginThreadIndex.ts";
import { ThreadCommands, type ThreadCommandItem } from "../../core/threadCommands.ts";
import { reviewdeskSource } from "./reviewdeskSource.ts";

const THREAD = ThreadId.make("thread-a");
const OTHER_THREAD = ThreadId.make("thread-b");
const NOW = "2026-11-21T10:00:00.000Z";
const AT = "2026-11-21T09:00:00Z";
const REF = { kind: "reviewdesk.queue", key: "mine" } as const;
const REFRESH = { id: "refresh", label: "Refresh", type: "command" } as const;

const ROW = {
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  turn: { who: "you", name: "Ada" },
  why: { text: "Tove replied on your thread", at: AT },
  ballSince: AT,
} as const;

const OTHER_ROW = {
  ref: "group/app!12",
  title: "Review the retry pipeline",
  url: "https://gitlab.example.com/group/app/-/merge_requests/12",
  role: "reviewer",
  turn: null,
  why: null,
  ballSince: AT,
} as const;

const CLI_ROW = {
  ...ROW,
  projectId: 42,
  iid: 51,
  section: "needs-you",
  turn: { ...ROW.turn, username: "ada" },
  why: { ...ROW.why, kind: "thread-reply", count: 1, people: [{ name: "Tove", username: "tove" }] },
};
const CLI_OTHER_ROW = { ...OTHER_ROW, projectId: 42, iid: 12, section: "needs-you" };

const command = (text: string, ordinal = 1): ThreadCommandItem => ({
  threadId: THREAD,
  turnItemId: TurnItemId.make(`item-${ordinal}`),
  ordinal,
  command: text,
  output: "ignored command transcript",
  exitCode: 0,
  cwd: "/repo",
  completedAt: NOW,
});

const output = (stdout: string, code: number | null = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const queue = (...rows: ReadonlyArray<unknown>) =>
  output(JSON.stringify({ schemaVersion: 1, rows }));
const failed = output("", 1);
const unpaired = output("", 3);
const unsupported = output("[]");
const timedOut = { ...output("", null), timedOut: true };
const missing = Effect.fail(
  new ProcessRunner.ProcessSpawnError({
    command: "reviewdesk",
    argumentCount: 3,
    cause: new Error("ENOENT"),
  }),
);
const populated = Effect.succeed(queue(CLI_ROW));

const placedCard = (data: ReviewdeskQueueCardData, ordinal = 1, updatedAt = NOW) =>
  ({
    id: "reviewdesk.queue:mine",
    kind: "reviewdesk.queue",
    threadId: THREAD,
    placement: { type: "turnItem", turnItemId: TurnItemId.make(`item-${ordinal}`) },
    updatedAt,
    data,
    actions: [REFRESH],
  }) as const satisfies PluginCard;

const populatedCard = placedCard({ status: "ok", rows: [ROW], total: 1, readAt: NOW });
const failedData = { status: "failed", rows: [], total: 0, readAt: NOW } as const;

const setup = Effect.fnUntraced(function* (
  options: {
    readonly enabled?: boolean;
    readonly settings?: "missing" | "unreadable";
    readonly existing?: ReadonlyArray<ThreadCommandItem>;
  } = {},
) {
  yield* TestClock.setTime(Date.parse(NOW));

  const settings = yield* ServerSettingsService.pipe(
    Effect.provide(
      ServerSettingsService.layerTest({ reviewdeskQueueCardEnabled: options.enabled ?? true }),
    ),
  );
  const updates = yield* PubSub.unbounded<Effect.Success<typeof settings.getSettings>>();
  const settingsService = {
    ...settings,
    getSettings:
      options.settings === "unreadable"
        ? Effect.fail(new ServerSettingsError({ settingsPath: "<test>", operation: "read-file" }))
        : settings.getSettings,
    updateSettings: (patch) =>
      settings.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(updates, next))),
    streamChanges: Stream.fromPubSub(updates),
  } satisfies ServerSettingsService["Service"];
  const withSettings =
    options.settings === "missing"
      ? Layer.empty
      : Layer.succeed(ServerSettingsService, settingsService);

  const calls: Array<ProcessRunner.ProcessRunInput> = [];
  let reply: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError> =
    populated;
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.suspend(() => {
      calls.push(input);
      return reply;
    });

  const complete = yield* Queue.unbounded<ThreadCommandItem>();
  const services = Layer.mergeAll(
    withSettings,
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    NodeServices.layer,
    Layer.mock(PluginThreadIndex)({}),
    Layer.mock(ThreadManagementService)({}),
    Layer.succeed(ThreadCommands, {
      list: () => Effect.succeed(options.existing ?? []),
      revision: () => Effect.succeed(null),
      follow: () =>
        Effect.succeed({
          existing: options.existing ?? [],
          completed: Stream.fromQueue(complete),
        }),
    }),
  );
  const source = yield* reviewdeskSource.pipe(Effect.provide(services));
  const openThread = Effect.gen(function* () {
    const cards = yield* PluginCards.make({
      cardSources: [Effect.succeed(source)],
      liveSources: [],
      decisionSource: null,
    }).pipe(Effect.provide(services));
    const snapshots = yield* Queue.unbounded<PluginThreadCards>();
    yield* cards.subscribeThread(THREAD).pipe(
      Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
      Effect.forkScoped({ startImmediately: true }),
    );
    return { snapshots, next: Queue.take(snapshots), cards };
  });
  return {
    calls,
    source,
    complete,
    openThread,
    updateSettings: settingsService.updateSettings,
    resolve: (ref: PluginCardRef = REF, thread = THREAD) =>
      source.resolve(ref, thread).pipe(Effect.provide(services)),
    replaceReply: (next: typeof reply) => {
      reply = next;
    },
    action: (card: PluginCard, id: string) =>
      source.runAction!(card, id).pipe(Effect.provide(services)),
    changes: source.changes?.pipe(Stream.provide(services)),
  };
});

it.effect.each([
  "reviewdesk queue --mine",
  "reviewdesk queue --mine --json | jq .",
  "cd x && ~/.reviewdesk/bin/reviewdesk queue --json --mine",
  "env MODE=test reviewdesk --json queue --mine",
  "reviewdesk queue --mine && reviewdesk queue --mine --json",
])("recognizes one queue ref for %s", (text) =>
  Effect.gen(function* () {
    const { source, calls } = yield* setup();
    expect(source.recognize(command(text))).toStrictEqual([
      { kind: "reviewdesk.queue", key: "mine" },
    ]);
    expect(calls).toStrictEqual([]);
  }),
);

it.effect.each([
  "reviewdesk queue",
  "reviewdesk inbox",
  "reviewdesk inbox --mine queue",
  "echo reviewdesk queue --mine",
  "other-reviewdesk queue --mine",
  "reviewdesk queue --mine=false",
  "reviewdesk queue | echo --mine",
  "reviewdesk --mine",
  "   ",
  "",
])("recognizes nothing for %j", (text) =>
  Effect.gen(function* () {
    const { source } = yield* setup();
    expect(source.recognize(command(text))).toStrictEqual([]);
  }),
);

it.effect(
  "anchors one ordered card to the earliest completed command even when it arrives late",
  () =>
    Effect.gen(function* () {
      const match = "reviewdesk queue --mine";
      const harness = yield* setup({
        existing: [command("echo hello", 1), command(match, 5), command(match, 8)],
      });
      harness.replaceReply(Effect.succeed(queue(CLI_ROW, CLI_OTHER_ROW)));
      const { next } = yield* harness.openThread;
      const data = { status: "ok", rows: [ROW, OTHER_ROW], total: 2, readAt: NOW } as const;

      expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [placedCard(data, 5)] });
      yield* Queue.offer(harness.complete, command(match, 2));
      yield* TestClock.adjust("150 millis");

      expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [placedCard(data, 2)] });
      expect(harness.calls).toHaveLength(1);
    }),
);

it.effect("keeps the source inert with no settings service", () =>
  Effect.gen(function* () {
    const { source, calls, resolve } = yield* setup({ settings: "missing" });
    expect(source.id).toBe("reviewdesk");
    expect(source.recognize(command("reviewdesk queue --mine"))).toStrictEqual([]);
    expect(yield* resolve()).toBeNull();
    expect(calls).toStrictEqual([]);
  }),
);

it.effect.each([
  ["off", { enabled: false }],
  ["unreadable", { settings: "unreadable" }],
] as const)("does not resolve or spawn with settings %s", ([, options]) =>
  Effect.gen(function* () {
    const { calls, resolve } = yield* setup(options);
    expect(yield* resolve()).toBeNull();
    expect(calls).toStrictEqual([]);
  }),
);

it.effect("rejects an unrelated ref without reading the CLI", () =>
  Effect.gen(function* () {
    const { calls, resolve } = yield* setup();
    expect(yield* resolve({ kind: "gitty.push", key: "mine" })).toBeNull();
    expect(calls).toStrictEqual([]);
  }),
);

it.effect.each([
  ["not paired", Effect.succeed(unpaired)],
  ["missing", missing],
  ["unsupported", Effect.succeed(unsupported)],
] as const)("drops the card for %s without failing the thread stream", ([, reply]) =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    harness.replaceReply(reply);
    const { next } = yield* harness.openThread;

    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [] });
    expect(harness.calls).toHaveLength(1);
  }),
);

it.effect.each([
  ["exit 1", failed],
  ["exit 2", output("", 2)],
  ["timeout", timedOut],
  ["null exit code", output("", null)],
] as const)("shows the failed card and its Refresh action for %s", ([, reply]) =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    harness.replaceReply(Effect.succeed(reply));
    const { next } = yield* harness.openThread;

    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [placedCard(failedData)] });
  }),
);

it.effect.each([
  [0, 0],
  [1, 1],
  [49, 49],
  [50, 50],
  [51, 50],
  [60, 50],
] as const)("carries %i returned rows as %i visible rows in CLI order", ([total, visible]) =>
  Effect.gen(function* () {
    const harness = yield* setup();
    const refs = Array.from({ length: total }, (_, index) => `group/app!${total - index}`);
    harness.replaceReply(Effect.succeed(queue(...refs.map((ref) => ({ ...CLI_ROW, ref })))));
    const card = yield* harness.resolve();
    expect(
      card?.kind === "reviewdesk.queue" ? card.data.rows.map((row) => row.ref) : null,
    ).toStrictEqual(Array.from({ length: visible }, (_, index) => `group/app!${total - index}`));
    expect(card).toMatchObject({
      kind: "reviewdesk.queue",
      data: { status: "ok", total, readAt: NOW },
      actions: [REFRESH],
    });
  }),
);

it.effect("keeps a shown card's read until it is invalidated", () =>
  Effect.gen(function* () {
    const { calls, resolve, replaceReply } = yield* setup();
    expect(yield* resolve()).toMatchObject({ updatedAt: NOW, data: { readAt: NOW } });
    replaceReply(Effect.succeed(unpaired));

    yield* TestClock.adjust("1 hour");
    expect(yield* resolve()).toMatchObject({ updatedAt: NOW, data: { readAt: NOW } });
    expect(calls).toHaveLength(1);
  }),
);

it.effect("reads again for a thread new to the card once the read is 30 seconds old", () =>
  Effect.gen(function* () {
    const { calls, resolve, replaceReply } = yield* setup();
    yield* resolve();

    yield* TestClock.adjust("29999 millis");
    expect(yield* resolve(REF, OTHER_THREAD)).toMatchObject({ data: { readAt: NOW } });
    expect(calls).toHaveLength(1);

    replaceReply(Effect.succeed(failed));
    yield* TestClock.adjust("1 millis");
    const at = "2026-11-21T10:00:30.000Z";
    expect(yield* resolve(REF, ThreadId.make("thread-c"))).toMatchObject({
      updatedAt: at,
      data: { status: "failed", rows: [], total: 0, readAt: at },
    });
    expect(calls).toHaveLength(2);
  }),
);

it.effect("updates the open thread when another thread's first card reads again", () =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    const { next } = yield* harness.openThread;
    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [populatedCard] });

    harness.replaceReply(Effect.succeed(unpaired));
    yield* TestClock.adjust("31 seconds");
    expect(yield* harness.resolve(REF, OTHER_THREAD)).toBeNull();
    yield* TestClock.adjust("150 millis");

    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [] });
    expect(harness.calls).toHaveLength(2);
  }),
);

it.effect("caches an absent reviewdesk for 30 seconds only", () =>
  Effect.gen(function* () {
    const { calls, resolve, replaceReply } = yield* setup();
    replaceReply(Effect.succeed(unpaired));
    expect(yield* resolve()).toBeNull();

    replaceReply(populated);
    yield* TestClock.adjust("29999 millis");
    expect(yield* resolve()).toBeNull();
    expect(calls).toHaveLength(1);

    yield* TestClock.adjust("1 millis");
    expect(yield* resolve()).toMatchObject({ data: { status: "ok", rows: [ROW] } });
    expect(calls).toHaveLength(2);
  }),
);

it.effect.each([
  ["an unchanged queue", Effect.succeed(queue(CLI_ROW)), { status: "ok", rows: [ROW], total: 1 }],
  [
    "updated rows",
    Effect.succeed(queue(CLI_OTHER_ROW)),
    { status: "ok", rows: [OTHER_ROW], total: 1 },
  ],
  ["empty queue", Effect.succeed(queue()), { status: "ok", rows: [], total: 0 }],
  ["failed card", Effect.succeed(failed), { status: "failed", rows: [], total: 0 }],
  ["no card", Effect.succeed(unpaired), null],
  ["no card when missing", missing, null],
  ["no card when unsupported", Effect.succeed(unsupported), null],
] as const)("refreshes an old card with one read to show %s", ([, reply, data]) =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    const { cards, next } = yield* harness.openThread;
    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [populatedCard] });

    harness.replaceReply(reply);
    yield* TestClock.adjust("31 seconds");
    const input = { threadId: THREAD, cardId: "reviewdesk.queue:mine", actionId: "refresh" };
    yield* cards.runAction(input);
    expect(harness.calls).toHaveLength(1);
    yield* TestClock.adjust("150 millis");

    const at = "2026-11-21T10:00:31.150Z";
    expect(yield* next).toStrictEqual({
      threadId: THREAD,
      cards: data === null ? [] : [placedCard({ ...data, readAt: at }, 1, at)],
    });
    expect(harness.calls).toHaveLength(2);
  }),
);

it.effect(
  "coalesces duplicate refreshes before the next resolve and defers CLI work to that resolve",
  () =>
    Effect.gen(function* () {
      const { action, calls, resolve, replaceReply } = yield* setup();
      yield* resolve();
      replaceReply(Effect.succeed(queue()));

      yield* Effect.all([action(populatedCard, "refresh"), action(populatedCard, "refresh")], {
        concurrency: 2,
      });
      expect(calls).toHaveLength(1);
      expect(yield* resolve()).toMatchObject({ data: { status: "ok", rows: [], total: 0 } });
      expect(calls).toHaveLength(2);
    }),
);

it.effect("recovers from a failed card through its Refresh action", () =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    harness.replaceReply(Effect.succeed(failed));
    const { cards, next } = yield* harness.openThread;
    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [placedCard(failedData)] });

    harness.replaceReply(populated);
    yield* cards.runAction({
      threadId: THREAD,
      cardId: "reviewdesk.queue:mine",
      actionId: "refresh",
    });
    yield* TestClock.adjust("150 millis");
    const at = "2026-11-21T10:00:00.150Z";
    expect(yield* next).toStrictEqual({
      threadId: THREAD,
      cards: [placedCard({ status: "ok", rows: [ROW], total: 1, readAt: at }, 1, at)],
    });
    expect(harness.calls).toHaveLength(2);
  }),
);

it.effect.each(["nope", "", "Refresh"])("rejects action %j with unknown-action", (id) =>
  Effect.gen(function* () {
    const { action, calls } = yield* setup();
    expect(yield* action(populatedCard, id).pipe(Effect.flip)).toStrictEqual(
      new PluginCardError({ reason: "unknown-action" }),
    );
    expect(calls).toStrictEqual([]);
  }),
);

it.effect("rejects refresh on another card kind", () =>
  Effect.gen(function* () {
    const { action, calls } = yield* setup();
    const other = {
      ...populatedCard,
      kind: "gitty.push",
      data: { branch: "main", batches: [], mergeRequest: null },
    } satisfies PluginCard;
    expect(yield* action(other, "refresh").pipe(Effect.flip)).toStrictEqual(
      new PluginCardError({ reason: "unknown-action" }),
    );
    expect(calls).toStrictEqual([]);
  }),
);

it.effect("adds and removes the card on the same open thread when the flag changes", () =>
  Effect.gen(function* () {
    const harness = yield* setup({
      enabled: false,
      existing: [command("reviewdesk queue --mine")],
    });
    const { next, snapshots } = yield* harness.openThread;
    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [] });

    yield* harness.updateSettings({ reviewdeskQueueCardEnabled: true });
    yield* TestClock.adjust("150 millis");
    const at = "2026-11-21T10:00:00.150Z";
    expect(yield* next).toStrictEqual({
      threadId: THREAD,
      cards: [placedCard({ status: "ok", rows: [ROW], total: 1, readAt: at }, 1, at)],
    });

    yield* harness.updateSettings({ reviewdeskQueueCardEnabled: false });
    yield* TestClock.adjust("150 millis");
    expect(yield* next).toStrictEqual({ threadId: THREAD, cards: [] });
    expect(yield* Queue.size(snapshots)).toBe(0);
    expect(harness.calls).toHaveLength(1);

    harness.replaceReply(Effect.succeed(queue()));
    yield* harness.updateSettings({ reviewdeskQueueCardEnabled: true });
    yield* TestClock.adjust("150 millis");
    const again = "2026-11-21T10:00:00.450Z";
    expect(yield* next).toStrictEqual({
      threadId: THREAD,
      cards: [placedCard({ status: "ok", rows: [], total: 0, readAt: again }, 1, again)],
    });
    expect(harness.calls).toHaveLength(2);
  }),
);

it.effect("emits on flag changes only after the initial value", () =>
  Effect.gen(function* () {
    const { changes, updateSettings } = yield* setup();
    const seen = yield* Queue.unbounded<void>();
    yield* changes!.pipe(
      Stream.runForEach(() => Queue.offer(seen, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* updateSettings({ promptSuggestionsEnabled: false });
    yield* updateSettings({ reviewdeskQueueCardEnabled: true });
    yield* TestClock.adjust(0);
    expect(yield* Queue.size(seen)).toBe(0);

    yield* updateSettings({ reviewdeskQueueCardEnabled: false });
    expect(yield* Queue.take(seen)).toBeUndefined();
    yield* updateSettings({ reviewdeskQueueCardEnabled: true });
    expect(yield* Queue.take(seen)).toBeUndefined();
  }),
);

it.effect.each([
  ["rows", queue(CLI_ROW), { status: "ok", rows: [ROW], total: 1 }],
  ["an empty card", queue(), { status: "ok", rows: [], total: 0 }],
  ["a failed card", failed, { status: "failed", rows: [], total: 0 }],
  ["no card", unpaired, null],
] as const)("sends %s only after the CLI settles", ([, reply, data]) =>
  Effect.gen(function* () {
    const harness = yield* setup({ existing: [command("reviewdesk queue --mine")] });
    const started = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
    harness.replaceReply(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(settled))),
    );
    const { next, snapshots } = yield* harness.openThread;

    yield* Deferred.await(started);
    const concurrent = yield* harness
      .resolve(REF, OTHER_THREAD)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.size(snapshots)).toBe(0);
    expect(concurrent.pollUnsafe()).toBeUndefined();
    expect(harness.calls).toHaveLength(1);

    yield* Deferred.succeed(settled, reply);
    const at = "2026-11-21T10:00:01.000Z";
    expect(yield* next).toStrictEqual({
      threadId: THREAD,
      cards: data === null ? [] : [placedCard({ ...data, readAt: at }, 1, at)],
    });
    const other = yield* Fiber.join(concurrent);
    expect(other?.data ?? null).toStrictEqual(data === null ? null : { ...data, readAt: at });
    expect(harness.calls).toHaveLength(1);
  }),
);

it.effect("discards a read that settles after the feature is disabled", () =>
  Effect.gen(function* () {
    const harness = yield* setup();
    const started = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
    harness.replaceReply(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(settled))),
    );
    const inFlight = yield* harness.resolve().pipe(Effect.forkScoped({ startImmediately: true }));

    yield* Deferred.await(started);
    yield* harness.updateSettings({ reviewdeskQueueCardEnabled: false });
    expect(yield* harness.resolve()).toBeNull();
    yield* Deferred.succeed(settled, queue(CLI_ROW));
    expect(yield* Fiber.join(inFlight)).toBeNull();
    expect(harness.calls).toHaveLength(1);
  }),
);
