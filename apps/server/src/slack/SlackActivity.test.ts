import { describe, expect, it } from "@effect/vitest";
import {
  applySlackStreamEvent,
  type SlackActivityState,
  SlackChannelId,
  SlackError,
  type SlackStreamEvent,
  slackConversationKey,
  SlackTs,
  slackUnseenCount,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SlackActivity from "./SlackActivity.ts";
import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackEventSource,
  SlackGateway,
  type SlackReadTool,
  type SlackSseFrame,
  type SlackStreamCursor,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import * as SlackLocalState from "./SlackLocalState.ts";
import * as SlackSearchBudget from "./SlackSearchBudget.ts";
import * as SlackStore from "./SlackStore.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const ME = "U0000000001";
const ADA = "U0000000002";
const BEN = "U0000000003";
const STRANGER = "U9999999999";
const TEAM = "T0000000001";
const DEPLOYS = SlackChannelId.make("C0000000001");
const INCIDENTS = SlackChannelId.make("C0000000003");
const DM_ADA = SlackChannelId.make("D0000000001");
const DM_BEN = SlackChannelId.make("D0000000002");
const DM_SLACKBOT = SlackChannelId.make("D0000000009");
const GROUP_DM = SlackChannelId.make("G0000000001");
const GROUP_DM_C_ID = SlackChannelId.make("C0000000007");
const PRIVATE_G_ID = SlackChannelId.make("G0000000002");
const TS_A = SlackTs.make("1799999000.000100");
const TS_B = SlackTs.make("1799999100.000200");
const TS_C = SlackTs.make("1799999200.000300");
const recent: SlackStreamCursor = { lastEventId: "e1", lastFrameAt: NOW };
const CHANGE_WINDOW = "100 millis";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

interface FakeConnection {
  readonly frames: Queue.Queue<SlackSseFrame, SlackError | Cause.Done>;
}

const snapshotFrame: SlackSseFrame = {
  _tag: "Event",
  event: "snapshot",
  data: JSON.stringify({ user_id: ME, team_id: TEAM }),
  id: undefined,
};

const trigger = (
  eventId: string,
  state: {
    readonly channel: string;
    readonly ts: string;
    readonly kind?: string;
    readonly thread_ts?: string;
    readonly reasons?: ReadonlyArray<string>;
    readonly author?: string;
  },
): SlackSseFrame => ({
  _tag: "Event",
  event: "trigger",
  data: JSON.stringify({
    type: "trigger",
    state: { event_id: eventId, kind: "message", ...state },
  }),
  id: undefined,
});

const history = (
  messages: SlackToolResponse<"slack_get_channel_history">["messages"],
): SlackToolResponse<"slack_get_channel_history"> => ({ messages });

const start = Effect.fnUntraced(function* (options: {
  readonly cursor?: SlackStreamCursor | undefined;
  readonly handlers?: Handlers;
  readonly ticketErrors?: Readonly<Record<number, SlackError>>;
  readonly budget?: SlackSearchBudget.SlackSearchBudget["Service"];
  readonly dismissed?: ReadonlyArray<string>;
  // Runs before the service starts, so its writes reach no client.
  readonly seed?: (
    store: SlackStore.SlackStore["Service"],
  ) => Effect.Effect<void, SlackStore.SlackStoreError>;
}) {
  yield* TestClock.setTime(NOW);
  const calls: Array<{ readonly tool: SlackReadTool; readonly args: unknown }> = [];
  const connections = yield* Queue.unbounded<FakeConnection>();
  let tickets = 0;
  const handlers: Handlers = {
    slack_stream_ticket: () => {
      tickets++;
      const error = options.ticketErrors?.[tickets];
      return error === undefined
        ? Effect.succeed({
            ticket: "ticket",
            stream_url: "https://stream.example.com",
            user_id: ME,
          })
        : Effect.fail(error);
    },
    slack_get_channel_info: ({ channel_id }) =>
      Effect.succeed({ channel: { id: channel_id, name: "deploys" } }),
    slack_get_user_profile: () => Effect.succeed({ profile: { display_name: "Ada Park" } }),
    ...options.handlers,
  };
  const gateway = SlackGateway.of({
    call(tool, args) {
      calls.push({ tool, args });
      const handler = handlers[tool];
      return handler === undefined
        ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
        : handler(args);
    },
  });
  const source = SlackEventSource.of({
    connect: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const frames = yield* Queue.unbounded<SlackSseFrame, SlackError | Cause.Done>();
          yield* Queue.offer(connections, { frames });
          return Stream.fromQueue(frames);
        }),
      ),
  });

  const store = yield* SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerMemory));
  const cursor = "cursor" in options ? options.cursor : recent;
  if (cursor !== undefined) yield* store.saveStreamCursor(cursor);
  for (const key of options.dismissed ?? []) yield* store.dismiss(key);
  const localCopy = Context.get(
    yield* Layer.build(SlackStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    SlackStore.SlackStore,
  );
  yield* localCopy.claimOwner({ userId: ME, teamId: TEAM });
  yield* localCopy.setDirectoryLoadedAt(NOW);
  if (options.seed !== undefined) yield* options.seed(localCopy);
  const directory = yield* SlackDirectory.make.pipe(
    Effect.provideService(SlackGateway, gateway),
    Effect.provideService(SlackStore.SlackStore, localCopy),
  );
  const budget = options.budget ?? (yield* SlackSearchBudget.make);

  const activity = yield* SlackActivity.make({ command: Effect.succeed("my-gateway") }).pipe(
    Effect.provideService(SlackGateway, gateway),
    Effect.provideService(SlackEventSource, source),
    Effect.provideService(SlackDirectory.SlackDirectory, directory),
    Effect.provideService(SlackSearchBudget.SlackSearchBudget, budget),
    Effect.provideService(SlackLocalState.SlackLocalState, store),
    Effect.provideService(SlackStore.SlackStore, localCopy),
  );

  const subscribe = Effect.fnUntraced(function* () {
    const queue = yield* Queue.unbounded<SlackStreamEvent, Cause.Done>();
    yield* activity.events.pipe(Stream.runIntoQueue(queue), Effect.forkScoped);
    const received: Array<SlackStreamEvent> = [];
    let state: SlackActivityState | undefined;
    const next = Effect.gen(function* () {
      const event = yield* Queue.take(queue);
      received.push(event);
      state = applySlackStreamEvent(state, event);
      return event;
    });
    const until = Effect.fnUntraced(function* (done: (state: SlackActivityState) => boolean) {
      while (true) {
        if (state !== undefined && done(state)) return state;
        yield* next;
      }
    });
    const drainReady = Effect.gen(function* () {
      let polled = yield* Queue.poll(queue);
      while (Option.isSome(polled)) {
        received.push(polled.value);
        state = applySlackStreamEvent(state, polled.value);
        polled = yield* Queue.poll(queue);
      }
    });
    // Store changes reach clients only once the change window's timer fires on the test clock.
    const settle = Effect.fnUntraced(function* (done: (state: SlackActivityState) => boolean) {
      for (let window = 0; window < 50; window++) {
        yield* drainReady;
        if (state !== undefined && done(state)) return state;
        yield* TestClock.adjust(CHANGE_WINDOW);
      }
      return yield* Effect.die(new Error("The Slack event stream did not settle."));
    });
    // Lets every open change window close, so `received` holds all the events sent so far.
    const quiet = Effect.gen(function* () {
      for (let window = 0; window < 3; window++) {
        yield* TestClock.adjust(CHANGE_WINDOW);
        yield* drainReady;
      }
      if (state === undefined) return yield* Effect.die(new Error("No snapshot arrived."));
      return state;
    });
    return { queue, received, next, until, settle, quiet, drain: drainReady };
  });

  return {
    activity,
    store,
    localCopy,
    subscribe,
    callsTo: (tool: SlackReadTool) => calls.filter((call) => call.tool === tool).map((c) => c.args),
    nextConnection: Queue.take(connections),
    play: (
      connection: FakeConnection,
      frames: ReadonlyArray<SlackSseFrame>,
      ending: "open" | "end" = "open",
    ) =>
      Effect.gen(function* () {
        yield* Queue.offerAll(connection.frames, frames);
        if (ending === "end") yield* Queue.end(connection.frames);
      }),
  };
});

const keysOf = (state: SlackActivityState) => state.rows.map((row) => row.key);

describe("SlackActivity live triggers", () => {
  it.effect("turns a mention trigger into one Activity row after exactly one history read", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_user_profile: ({ user_id }) =>
            user_id === STRANGER || user_id === ADA
              ? Effect.fail(new SlackError({ reason: "not-found", message: "user_not_found" }))
              : Effect.succeed({ profile: { display_name: "Ben Ortiz" } }),
          slack_get_channel_history: () =>
            Effect.succeed(
              history([
                {
                  ts: TS_A,
                  user: ADA,
                  author_name: "  Ada Park  ",
                  text: `deploy? <@U0000000001|me> <@${BEN}> <@${BEN}> <@${STRANGER}>`,
                },
              ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* subscription.settle(
        (current) => current.rows.length === 1 && current.conversationVersions?.[DEPLOYS] === TS_A,
      );
      const state = yield* subscription.quiet;

      expect(subscription.received[0]?._tag).toBe("snapshot");
      expect(state.listsVersion).toEqual({ dms: 0, threads: 0, channels: 0 });
      expect(state.status).toEqual({ _tag: "connected", userId: ME, teamId: TEAM });
      expect(state.rows[0]).toMatchObject({
        key: "C0000000001@1799999000.000100",
        ref: { channelId: DEPLOYS },
        reason: "mention",
        preview: "deploy? @me @Ben Ortiz @Ben Ortiz @U9999999999",
        author: { id: ADA, name: "Ada Park", isBot: false },
        readable: true,
        unread: true,
      });
      expect(state.rows[0]?.conversation.teamId).toBe(TEAM);
      expect(state.rows[0]?.permalink).toContain(TEAM);
      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        { channel_id: DEPLOYS, latest: "1799999000.000101", limit: 1, resolve_names: true },
      ]);
      expect(
        slack
          .callsTo("slack_get_user_profile")
          .map((args) => (args as { readonly user_id: string }).user_id)
          .sort(),
      ).toEqual([BEN, STRANGER]);
    }),
  );

  it.effect("names the reason mention over dm over thread and lists only the direct message", () =>
    Effect.gen(function* () {
      const byChannel: Record<string, string> = {
        [DM_ADA]: TS_A,
        [INCIDENTS]: TS_B,
      };
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(history([{ ts: byChannel[channel_id] ?? "", user: ADA, text: "hi" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DM_ADA, ts: TS_A, reasons: ["thread", "dm"] }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["thread", "dm", "mention"] }),
      ]);
      yield* subscription.settle(
        (current) => current.rows.length === 2 && current.listsVersion.dms === 1,
      );
      const state = yield* subscription.quiet;

      expect(state.listsVersion).toEqual({ dms: 1, threads: 0, channels: 0 });
      expect(Object.fromEntries(state.rows.map((row) => [row.ref.channelId, row.reason]))).toEqual({
        [DM_ADA]: "dm",
        [INCIDENTS]: "mention",
      });
      expect((yield* slack.localCopy.listEntries("channels")).entries).toEqual([]);
    }),
  );

  it.effect("reads a reply through the thread and judges it unread by the parent's marker", () =>
    Effect.gen(function* () {
      const replyRead = SlackTs.make("1799999300.000400");
      const slack = yield* start({
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            Effect.succeed({
              channel: { id: channel_id, name: "deploys", last_read: "1799999999.000000" },
            }),
          slack_get_thread_replies: ({ oldest }) =>
            Effect.succeed(
              oldest === "1799999100.000199"
                ? history([
                    { ts: TS_A, user: ADA, text: "parent" },
                    { ts: TS_B, thread_ts: TS_A, user: ADA, text: "reply" },
                  ])
                : history([
                    { ts: TS_A, user: ADA, text: "parent", last_read: replyRead },
                    { ts: replyRead, thread_ts: TS_A, user: ADA, text: "seen reply" },
                  ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B, thread_ts: TS_A, reasons: ["thread"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: replyRead, thread_ts: TS_A, reasons: ["thread"] }),
      ]);
      const state = yield* subscription.until((current) => current.rows.length === 2);

      expect(slack.callsTo("slack_get_channel_history")).toEqual([]);
      expect(slack.callsTo("slack_get_thread_replies")[0]).toEqual({
        channel_id: DEPLOYS,
        thread_ts: TS_A,
        oldest: "1799999100.000199",
        limit: 1,
        resolve_names: true,
      });
      const byTs = Object.fromEntries(state.rows.map((row) => [row.ts, row]));
      expect(byTs[TS_B]).toMatchObject({
        reason: "thread",
        ref: { channelId: DEPLOYS, threadTs: TS_A },
        author: { id: ADA, name: "Ada Park", isBot: false },
        unread: true,
      });
      expect(byTs[replyRead]).toMatchObject({ reason: "thread", unread: false });
      yield* subscription.settle((current) => current.listsVersion.threads > 0);
      expect((yield* slack.localCopy.listEntries("threads")).entries).toEqual([
        { tab: "threads", channelId: DEPLOYS, threadTs: TS_A, sortTs: replyRead, reason: "thread" },
      ]);
    }),
  );

  it.effect("does not read a trigger again after a reconnect, and an edit updates the row", () =>
    Effect.gen(function* () {
      let text = "first draft";
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: () =>
            Effect.sync(() => history([{ ts: TS_A, user: ADA, text }])),
        },
      });
      const subscription = yield* slack.subscribe();
      const mention = trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] });
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame, mention], "end");
      yield* subscription.until((current) => current.rows.length === 1);
      const reconnecting = yield* subscription.until(
        (current) => current.status._tag === "reconnecting",
      );
      expect(reconnecting.status).toMatchObject({ userId: ME, teamId: TEAM });
      const retryAt = Date.parse(
        reconnecting.status._tag === "reconnecting" ? (reconnecting.status.retryAt ?? "") : "",
      );
      expect(retryAt).toBeGreaterThanOrEqual(NOW + 2_000);
      expect(retryAt).toBeLessThanOrEqual(NOW + 2_400);

      yield* TestClock.adjust("3 seconds");
      text = "final text";
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        mention,
        trigger("Ev3", { channel: DEPLOYS, ts: TS_A, reasons: ["mention", "dm"] }),
        trigger("Ev2", {
          kind: "message_changed",
          channel: DEPLOYS,
          ts: TS_A,
          reasons: ["mention"],
        }),
      ]);
      const state = yield* subscription.until(
        (current) => current.rows[0]?.preview === "final text",
      );

      expect(state.rows).toHaveLength(1);
      expect(slack.callsTo("slack_get_channel_history")).toHaveLength(2);
      expect(
        subscription.received.flatMap((event) =>
          event._tag === "status" ? [event.status._tag] : [],
        ),
      ).toEqual(["reconnecting", "connected"]);
    }),
  );

  it.effect("retries a trigger's message read that failed with a transient error", () =>
    Effect.gen(function* () {
      const firstFailed = yield* Deferred.make<void>();
      let reads = 0;
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: () =>
            Effect.suspend(() =>
              ++reads === 1
                ? Deferred.succeed(firstFailed, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(new SlackError({ reason: "unavailable", message: "Timed out" })),
                    ),
                  )
                : Effect.succeed(history([{ ts: TS_A, user: ADA, text: "hello" }])),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* Deferred.await(firstFailed);
      yield* TestClock.adjust("30 seconds");
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(state.rows[0]).toMatchObject({ key: `${DEPLOYS}@${TS_A}`, preview: "hello" });
      expect(reads).toBe(2);
    }),
  );

  it.effect("gives up on a trigger's message read after three retries", () =>
    Effect.gen(function* () {
      let reads = 0;
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === INCIDENTS
              ? Effect.succeed(history([{ ts: TS_B, user: ADA, text: "later" }]))
              : Effect.suspend(() => {
                  reads++;
                  return Effect.fail(new SlackError({ reason: "unavailable", message: "Down" }));
                }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(
        yield* slack.nextConnection,
        [
          snapshotFrame,
          trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
          trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
        ],
        "open",
      );
      yield* subscription.until((current) => current.rows.length === 1);
      yield* TestClock.adjust("1 minute");
      const state = yield* subscription.until((current) => current.rows.length >= 1);

      expect(reads).toBe(4);
      expect(state.rows.map((row) => row.ref.channelId)).toStrictEqual([INCIDENTS]);
    }),
  );

  it.effect("ignores an edit of a message that has no row", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(history([{ ts: channel_id === DEPLOYS ? TS_A : TS_B, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", {
          kind: "message_changed",
          channel: DEPLOYS,
          ts: TS_A,
          reasons: ["mention"],
        }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
      ]);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(keysOf(state)).toEqual(["C0000000003@1799999100.000200"]);
      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        expect.objectContaining({ channel_id: INCIDENTS }),
      ]);
    }),
  );

  it.effect("removes the row when the message is deleted or the mention is removed", () =>
    Effect.gen(function* () {
      const byChannel: Record<string, string> = { [DEPLOYS]: TS_A, [DM_ADA]: TS_B };
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(history([{ ts: byChannel[channel_id] ?? "", user: ADA, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      const connection = yield* slack.nextConnection;
      yield* slack.play(connection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: DM_ADA, ts: TS_B, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows.length === 2);
      yield* slack.play(connection, [
        trigger("Ev3", { kind: "message_deleted", channel: DEPLOYS, ts: TS_A }),
        trigger("Ev4", {
          kind: "message_changed",
          channel: DM_ADA,
          ts: TS_B,
          reasons: ["unmentioned"],
        }),
      ]);
      yield* subscription.until((current) => current.rows.length === 0);
      yield* subscription.quiet;

      expect(
        subscription.received.flatMap((event) =>
          event._tag === "activity-remove" ? [event.key] : [],
        ),
      ).toEqual(["C0000000001@1799999000.000100", "D0000000001@1799999100.000200"]);
      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        expect.objectContaining({ channel_id: DEPLOYS }),
        expect.objectContaining({ channel_id: DM_ADA }),
        expect.objectContaining({ channel_id: DM_ADA }),
      ]);
      expect(
        yield* slack.localCopy.messages({ channelId: DEPLOYS, threadTs: null, limit: 5 }),
      ).toEqual([]);
    }),
  );

  it.effect("makes no row and no Slack call for a reaction", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: () => Effect.succeed(history([{ ts: TS_B, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", {
          kind: "reaction_added",
          channel: DEPLOYS,
          ts: TS_A,
          reasons: ["mention"],
        }),
        trigger("Ev1b", {
          kind: "reaction_removed",
          channel: DEPLOYS,
          ts: TS_A,
          reasons: ["mention"],
        }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
      ]);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(keysOf(state)).toEqual(["C0000000003@1799999100.000200"]);
      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        expect.objectContaining({ channel_id: INCIDENTS }),
      ]);
    }),
  );

  it.effect(
    "shows a conversation Slack will not read as an unreadable row and skips failed reads",
    () =>
      Effect.gen(function* () {
        const slack = yield* start({
          handlers: {
            slack_get_channel_history: ({ channel_id }) =>
              Effect.fail(
                new SlackError({
                  reason: channel_id === DM_SLACKBOT ? "not-found" : "unavailable",
                  message: "refused",
                }),
              ),
          },
        });
        const subscription = yield* slack.subscribe();
        yield* slack.play(yield* slack.nextConnection, [
          snapshotFrame,
          trigger("Ev1", { channel: INCIDENTS, ts: TS_A, reasons: ["mention"] }),
          trigger("Ev2", { channel: DM_SLACKBOT, ts: TS_B, reasons: ["dm"], author: "USLACKBOT" }),
        ]);
        const state = yield* subscription.until((current) => current.rows.length === 1);

        expect(state.rows[0]).toMatchObject({
          key: "D0000000009@1799999100.000200",
          reason: "dm",
          readable: false,
          preview: "",
          author: { id: "USLACKBOT", isBot: true },
          unread: false,
          unreadCount: null,
        });
        expect(slackUnseenCount(state)).toBe(0);
      }),
  );
});

const heldRead = Effect.fnUntraced(function* () {
  const started = yield* Deferred.make<void>();
  const open = yield* Deferred.make<void>();
  return {
    started,
    open,
    hold: <A>(value: A) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(open)),
        Effect.as(value),
      ),
  };
});

type HeldRead = Effect.Success<ReturnType<typeof heldRead>>;

const messageIn = (ts: SlackTs) => history([{ ts, user: ADA, text: "hello" }]);

const barrierRead = (gate: HeldRead, channelId: string) =>
  channelId === INCIDENTS
    ? gate.hold(messageIn(TS_B))
    : channelId === DM_SLACKBOT
      ? Effect.succeed(messageIn(TS_C))
      : undefined;

/** The second trigger can only start a read once an earlier read has released its permit. */
const barrierFrames = [
  trigger("Eb1", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
  trigger("Eb2", { channel: DM_SLACKBOT, ts: TS_C, reasons: ["dm"] }),
];
const hasBarrierRow = (state: SlackActivityState) =>
  state.rows.some((row) => row.ref.channelId === DM_SLACKBOT);

const otherUserFrame: SlackSseFrame = {
  _tag: "Event",
  event: "snapshot",
  data: JSON.stringify({ user_id: "U0000000007", team_id: TEAM }),
  id: undefined,
};

describe("SlackActivity unread state", () => {
  it.effect("judges a row by its own message against the conversation's read marker", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            Effect.succeed({
              channel: {
                id: channel_id,
                name: "deploys",
                last_read: TS_B,
                latest: { ts: TS_C },
              },
            }),
          slack_get_channel_history: () =>
            Effect.succeed(
              history([
                { ts: TS_A, text: "old" },
                { ts: TS_C, text: "new" },
              ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: TS_C, reasons: ["mention"] }),
      ]);
      const state = yield* subscription.until((current) => current.rows.length === 2);

      expect(Object.fromEntries(state.rows.map((row) => [row.ts, row.unread]))).toEqual({
        [TS_A]: false,
        [TS_C]: true,
      });
    }),
  );

  it.effect("carries Slack's unread count on DM rows only, and zero once the DM is seen", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            channel_id === GROUP_DM
              ? Effect.fail(new SlackError({ reason: "missing-scope", message: "missing_scope" }))
              : Effect.succeed({
                  channel: {
                    id: channel_id,
                    name: "deploys",
                    ...(channel_id === DM_ADA ? { is_im: true, user: ADA } : {}),
                    ...(channel_id === GROUP_DM_C_ID ? { is_mpim: true } : {}),
                    ...(channel_id === PRIVATE_G_ID ? { is_private: true } : {}),
                    last_read: TS_A,
                    latest: { ts: TS_B },
                    unread_count_display: channel_id === DM_ADA ? 3 : 4,
                  },
                }),
          slack_get_channel_history: () => Effect.succeed(history([{ ts: TS_B, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DM_ADA, ts: TS_B, reasons: ["dm"] }),
        trigger("Ev2", { channel: GROUP_DM, ts: TS_B, reasons: ["dm"] }),
        trigger("Ev3", { channel: DEPLOYS, ts: TS_B, reasons: ["mention"] }),
        trigger("Ev4", { channel: GROUP_DM_C_ID, ts: TS_B, reasons: ["dm"] }),
        trigger("Ev5", { channel: PRIVATE_G_ID, ts: TS_B, reasons: ["mention"] }),
      ]);
      yield* subscription.settle(
        (current) => current.rows.length === 5 && current.listsVersion.dms > 0,
      );
      const state = yield* subscription.quiet;
      expect(
        (yield* slack.localCopy.listEntries("dms")).entries.map((entry) => entry.channelId).sort(),
      ).toEqual([GROUP_DM_C_ID, DM_ADA, GROUP_DM].sort());
      const countOf = (channelId: SlackChannelId) =>
        state.rows.find((row) => row.ref.channelId === channelId)?.unreadCount;

      expect([DM_ADA, GROUP_DM, DEPLOYS, GROUP_DM_C_ID, PRIVATE_G_ID].map(countOf)).toEqual([
        3,
        null,
        null,
        4,
        null,
      ]);

      yield* slack.activity.markSeen({ channelId: DM_ADA, ts: TS_B });
      expect(yield* subscription.next).toMatchObject({
        _tag: "activity-upsert",
        row: { ref: { channelId: DM_ADA }, unread: false, unreadCount: 0 },
      });
      yield* subscription.next;

      yield* slack.activity.markUnseen({ channelId: DM_ADA });
      expect(yield* subscription.next).toMatchObject({
        _tag: "activity-upsert",
        row: { ref: { channelId: DM_ADA }, unread: true, unreadCount: 3 },
      });
    }),
  );

  it.effect("gives every row of a DM the newest count, also after it is seen and unseen", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            Effect.succeed({
              channel: {
                id: channel_id,
                is_im: true,
                user: ADA,
                last_read: "1799998000.000000",
                unread_count_display: 3,
              },
            }),
          slack_get_channel_history: () =>
            Effect.succeed(
              history([
                { ts: TS_A, text: "a" },
                { ts: TS_B, text: "b" },
              ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      const connection = yield* slack.nextConnection;
      const countsByTs = (state: SlackActivityState) =>
        Object.fromEntries(state.rows.map((row) => [row.ts, row.unreadCount]));
      yield* slack.play(connection, [
        snapshotFrame,
        trigger("Ev1", { channel: DM_ADA, ts: TS_A, reasons: ["dm"] }),
      ]);
      // The local copy counts Ada's new message, so the next read of the DM sees four.
      yield* subscription.settle(
        (current) => current.rows.length === 1 && current.listsVersion.dms === 1,
      );
      expect(countsByTs(yield* subscription.quiet)).toEqual({ [TS_A]: 3 });
      yield* slack.play(connection, [
        trigger("Ev2", { channel: DM_ADA, ts: TS_B, reasons: ["dm"] }),
      ]);
      expect(countsByTs(yield* subscription.until((current) => current.rows.length === 2))).toEqual(
        {
          [TS_A]: 4,
          [TS_B]: 4,
        },
      );

      yield* slack.activity.markSeen({ channelId: DM_ADA, ts: TS_B });
      expect(
        countsByTs(
          yield* subscription.until((current) => current.rows.every((row) => !row.unread)),
        ),
      ).toEqual({ [TS_A]: 0, [TS_B]: 0 });

      yield* slack.activity.markUnseen({ channelId: DM_ADA });
      expect(
        countsByTs(yield* subscription.until((current) => current.rows.every((row) => row.unread))),
      ).toEqual({ [TS_A]: 4, [TS_B]: 4 });
    }),
  );
});

describe("SlackActivity concurrent reads", () => {
  it.effect("applies a later trigger while an earlier read is still pending", () =>
    Effect.gen(function* () {
      const slow = yield* heldRead();
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DEPLOYS ? slow.hold(messageIn(TS_A)) : Effect.succeed(messageIn(TS_B)),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
      ]);
      yield* Deferred.await(slow.started);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(keysOf(state)).toEqual(["C0000000003@1799999100.000200"]);
      yield* Deferred.succeed(slow.open, undefined);
      yield* subscription.until((current) => current.rows.length === 2);
    }),
  );

  it.effect("reads a message once when a second event names it while its read is pending", () =>
    Effect.gen(function* () {
      const slow = yield* heldRead();
      const slack = yield* start({
        handlers: {
          slack_get_user_profile: () =>
            Effect.fail(new SlackError({ reason: "not-found", message: "user_not_found" })),
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DEPLOYS
              ? slow.hold(history([{ ts: TS_A, user: ADA, author_name: "Ada Park" }]))
              : Effect.succeed(history([{ ts: TS_B, user: ADA, author_name: "Ada P." }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: TS_A, reasons: ["mention", "thread"] }),
        trigger("Ev3", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows.length === 1);
      yield* Deferred.succeed(slow.open, undefined);
      const state = yield* subscription.until((current) => current.rows.length === 2);

      expect(slack.callsTo("slack_get_channel_history")).toHaveLength(2);
      expect(slack.callsTo("slack_get_user_profile")).toStrictEqual([]);
      expect(state.rows.map(({ ts, author }) => [ts, author])).toStrictEqual([
        [TS_B, { id: ADA, name: "Ada P.", isBot: false }],
        [TS_A, { id: ADA, name: "Ada Park", isBot: false }],
      ]);
    }),
  );

  it.effect.each([
    ["a deletion", { kind: "message_deleted" }],
    ["an unmention", { kind: "message_changed", reasons: ["unmentioned"] }],
  ] as const)("%s wins over an earlier read that has not finished", ([, removal]) =>
    Effect.gen(function* () {
      const slowX = yield* heldRead();
      const slowY = yield* heldRead();
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DEPLOYS
              ? slowX.hold(messageIn(TS_A))
              : channel_id === INCIDENTS
                ? slowY.hold(messageIn(TS_B))
                : Effect.succeed(messageIn(TS_C)),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: TS_A, ...removal }),
        trigger("Ev3", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
        trigger("Ev4", { channel: DM_ADA, ts: TS_C, reasons: ["dm"] }),
      ]);
      yield* Deferred.await(slowX.started);
      yield* Deferred.await(slowY.started);
      yield* Deferred.succeed(slowX.open, undefined);
      const state = yield* subscription.until((current) => current.rows.length >= 1);

      expect(keysOf(state)).toEqual(["D0000000001@1799999200.000300"]);
      yield* Deferred.succeed(slowY.open, undefined);
    }),
  );

  it.effect("keeps a row dismissed while its read was pending out of the list", () =>
    Effect.gen(function* () {
      const slowX = yield* heldRead();
      const slowY = yield* heldRead();
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DEPLOYS
              ? slowX.hold(messageIn(TS_A))
              : channel_id === INCIDENTS
                ? slowY.hold(messageIn(TS_B))
                : Effect.succeed(messageIn(TS_C)),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_B, reasons: ["mention"] }),
        trigger("Ev3", { channel: DM_ADA, ts: TS_C, reasons: ["dm"] }),
      ]);
      yield* Deferred.await(slowX.started);
      yield* Deferred.await(slowY.started);
      yield* slack.activity.dismiss({ key: "C0000000001@1799999000.000100" });
      yield* Deferred.succeed(slowX.open, undefined);
      const state = yield* subscription.until((current) => current.rows.length >= 1);

      expect(keysOf(state)).toEqual(["D0000000001@1799999200.000300"]);
      yield* slack.activity.undismiss({ key: "C0000000001@1799999000.000100" });
      yield* subscription.until((current) => current.rows.length === 2);
      yield* Deferred.succeed(slowY.open, undefined);
    }),
  );
});

describe("SlackActivity edits racing reads", () => {
  const text = (value: string) => history([{ ts: TS_A, user: ADA, text: value }]);
  const edit = trigger("Ev2", {
    kind: "message_changed",
    channel: DEPLOYS,
    ts: TS_A,
    reasons: ["mention"],
  });

  it.effect.each(["the edit read finishes first", "the first read finishes first"] as const)(
    "shows the edited text when %s",
    (order) =>
      Effect.gen(function* () {
        const first = yield* heldRead();
        const second = yield* heldRead();
        const gate = yield* heldRead();
        let reads = 0;
        const slack = yield* start({
          handlers: {
            slack_get_channel_history: ({ channel_id }) =>
              barrierRead(gate, channel_id) ??
              (++reads === 1 ? first.hold(text("before")) : second.hold(text("after"))),
          },
        });
        const subscription = yield* slack.subscribe();
        const connection = yield* slack.nextConnection;
        yield* slack.play(connection, [
          snapshotFrame,
          trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        ]);
        yield* Deferred.await(first.started);
        yield* slack.play(connection, [edit]);

        if (order === "the first read finishes first") {
          yield* Deferred.succeed(first.open, undefined);
          yield* subscription.until((current) => current.rows[0]?.preview === "before");
          yield* Deferred.succeed(second.open, undefined);
          yield* subscription.until((current) => current.rows[0]?.preview === "after");
          return;
        }
        yield* Deferred.succeed(second.open, undefined);
        yield* subscription.until((current) => current.rows[0]?.preview === "after");
        yield* Deferred.succeed(first.open, undefined);
        yield* slack.play(connection, barrierFrames);
        const state = yield* subscription.until(hasBarrierRow);
        expect(state.rows.find((row) => row.ref.channelId === DEPLOYS)?.preview).toBe("after");
        yield* Deferred.succeed(gate.open, undefined);
      }),
  );

  it.effect("keeps the newest edit when two edits of one row finish out of order", () =>
    Effect.gen(function* () {
      const older = yield* heldRead();
      const newer = yield* heldRead();
      const gate = yield* heldRead();
      let reads = 0;
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) => {
            const read = ++reads;
            return (
              barrierRead(gate, channel_id) ??
              (read === 1
                ? Effect.succeed(text("v1"))
                : read === 2
                  ? older.hold(text("v2"))
                  : newer.hold(text("v3")))
            );
          },
        },
      });
      const subscription = yield* slack.subscribe();
      const connection = yield* slack.nextConnection;
      yield* slack.play(connection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows[0]?.preview === "v1");
      yield* slack.play(connection, [edit]);
      yield* Deferred.await(older.started);
      yield* slack.play(connection, [
        trigger("Ev3", {
          kind: "message_changed",
          channel: DEPLOYS,
          ts: TS_A,
          reasons: ["mention"],
        }),
      ]);
      yield* Deferred.await(newer.started);

      yield* Deferred.succeed(newer.open, undefined);
      yield* subscription.until((current) => current.rows[0]?.preview === "v3");
      yield* Deferred.succeed(older.open, undefined);
      yield* slack.play(connection, barrierFrames);
      const state = yield* subscription.until(hasBarrierRow);

      expect(state.rows.find((row) => row.ref.channelId === DEPLOYS)?.preview).toBe("v3");
      yield* Deferred.succeed(gate.open, undefined);
    }),
  );
});

describe("SlackActivity account changes", () => {
  it.effect("drops the rows of the previous account when a different user connects", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: { slack_get_channel_history: () => Effect.succeed(messageIn(TS_A)) },
      });
      const subscription = yield* slack.subscribe();
      const first = yield* slack.nextConnection;
      yield* slack.play(first, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows.length === 1);
      yield* slack.play(first, [], "end");
      yield* subscription.until((current) => current.status._tag === "reconnecting");
      yield* TestClock.adjust("3 seconds");
      yield* slack.play(yield* slack.nextConnection, [otherUserFrame]);
      const state = yield* subscription.until(
        (current) => current.status._tag === "connected" && current.rows.length === 0,
      );

      expect(state.status).toMatchObject({ userId: "U0000000007" });
      expect(
        subscription.received.flatMap((event) =>
          event._tag === "activity-remove" ? [event.key] : [],
        ),
      ).toEqual(["C0000000001@1799999000.000100"]);
      expect(state.listsVersion).toEqual({ dms: 1, threads: 1, channels: 1 });
    }),
  );

  it.effect("discards a read that was still pending when a different user connected", () =>
    Effect.gen(function* () {
      const held = yield* heldRead();
      const gate = yield* heldRead();
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            barrierRead(gate, channel_id) ?? held.hold(messageIn(TS_A)),
        },
      });
      const subscription = yield* slack.subscribe();
      const first = yield* slack.nextConnection;
      yield* slack.play(first, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* Deferred.await(held.started);
      yield* slack.play(first, [], "end");
      yield* subscription.until((current) => current.status._tag === "reconnecting");
      yield* TestClock.adjust("3 seconds");
      const second = yield* slack.nextConnection;
      yield* slack.play(second, [otherUserFrame]);
      yield* subscription.until((current) => current.status._tag === "connected");

      yield* Deferred.succeed(held.open, undefined);
      yield* slack.play(second, barrierFrames);
      const state = yield* subscription.until(hasBarrierRow);

      expect(state.rows.some((row) => row.ref.channelId === DEPLOYS)).toBe(false);
      yield* Deferred.succeed(gate.open, undefined);
    }),
  );
});

describe("SlackActivity catch-up", () => {
  const searchMessage = (channel: string, ts: string) => ({
    channel_id: channel,
    message_ts: ts,
    content: `<@${ME}> look`,
    author_user_id: ADA,
  });

  it.effect("runs one search from the stored cursor time and adds mentions and DMs", () =>
    Effect.gen(function* () {
      const gapStart = NOW - 2 * HOUR + 999;
      const dismissedKey = "C0000000003@1799999200.000300";
      const slack = yield* start({
        cursor: { lastEventId: "e1", lastFrameAt: gapStart },
        dismissed: [dismissedKey],
        handlers: {
          slack_get_user_profile: () =>
            Effect.fail(new SlackError({ reason: "not-found", message: "user_not_found" })),
          slack_search: () =>
            Effect.succeed({
              results: {
                messages: [
                  searchMessage(INCIDENTS, TS_C),
                  {
                    ...searchMessage(DEPLOYS, TS_A),
                    content: `<@${ME}|me> look`,
                    author_name: "  Deploy Bot  ",
                    is_author_bot: true,
                  },
                  {
                    channel_id: DM_ADA,
                    message_ts: TS_B,
                    content: "Hello",
                    author_name: "Q",
                  },
                ],
              },
            }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      yield* subscription.until((current) => current.rows.length === 2);

      expect(slack.callsTo("slack_get_user_profile")).toStrictEqual([]);
      expect(slack.callsTo("slack_search")).toEqual([
        {
          query: "<@U0000000001>",
          channel_types: ["public_channel", "private_channel", "mpim", "im"],
          after: 1_799_992_800,
          sort: "timestamp",
          limit: 20,
        },
      ]);
      const fresh = yield* slack.subscribe();
      const snapshot = yield* fresh.next;
      expect(snapshot._tag).toBe("snapshot");
      expect(
        snapshot._tag === "snapshot"
          ? snapshot.activity.map((row) => [row.key, row.reason, row.author])
          : undefined,
      ).toStrictEqual([
        ["D0000000001@1799999100.000200", "dm", { name: "Q", isBot: false }],
        ["C0000000001@1799999000.000100", "mention", { id: ADA, name: "Deploy Bot", isBot: true }],
      ]);
    }),
  );

  it.effect.each([
    {
      label: "Slackbot with an inline name and no bot flag",
      hit: { author_name: "Slackbot", author_user_id: "USLACKBOT" },
      author: { id: "USLACKBOT", name: "Slackbot", isBot: true },
      profileCalls: [],
    },
    {
      label: "an inline name with a malformed user id",
      hit: { author_name: "  Guest  ", author_user_id: "invalid" },
      author: { name: "Guest", isBot: false },
      profileCalls: [],
    },
    {
      label: "an empty inline name with a user id",
      hit: { author_name: "", author_user_id: ADA },
      author: { id: ADA, name: "Ada Legal", isBot: false },
      profileCalls: [{ user_id: ADA }],
    },
    {
      label: "a whitespace-only inline name and a failed lookup",
      hit: { author_name: " \t\n", author_user_id: STRANGER },
      author: { id: STRANGER, name: null, isBot: false },
      profileCalls: [{ user_id: STRANGER }],
    },
    {
      label: "a bot with a whitespace-only name and an empty user id",
      hit: { author_name: " \t", author_user_id: "", is_author_bot: true },
      author: { name: null, isBot: true },
      profileCalls: [],
    },
    {
      label: "a bot without a user id or an inline name",
      hit: { is_author_bot: true },
      author: { name: null, isBot: true },
      profileCalls: [],
    },
    {
      label: "no author fields",
      hit: {},
      author: null,
      profileCalls: [],
    },
    {
      label: "an empty inline name and a malformed user id",
      hit: { author_name: "", author_user_id: "invalid" },
      author: null,
      profileCalls: [],
    },
  ])("sets the catch-up author for $label", ({ hit, author, profileCalls }) =>
    Effect.gen(function* () {
      const slack = yield* start({
        cursor: { lastEventId: "e1", lastFrameAt: NOW - 2 * HOUR },
        handlers: {
          slack_search: () =>
            Effect.succeed({
              results: { messages: [{ channel_id: DEPLOYS, message_ts: TS_A, ...hit }] },
            }),
          slack_get_user_profile: ({ user_id }) =>
            user_id === STRANGER
              ? Effect.fail(new SlackError({ reason: "not-found", message: "user_not_found" }))
              : Effect.succeed({ profile: { display_name: " ", real_name: "Ada Legal" } }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(state.rows.map((row) => row.author)).toStrictEqual([author]);
      expect(slack.callsTo("slack_get_user_profile")).toStrictEqual(profileCalls);
    }),
  );

  it.effect("files a catch-up reply under its thread, and a DM reply carries no DM count", () =>
    Effect.gen(function* () {
      const reply = (channel: SlackChannelId, ts: string) => ({
        ...searchMessage(channel, ts),
        permalink: `https://example.slack.com/archives/${channel}/p1799999100000200?thread_ts=${TS_A}&cid=${channel}`,
      });
      const slack = yield* start({
        cursor: undefined,
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            Effect.succeed({
              channel: {
                id: channel_id,
                ...(channel_id === DM_ADA ? { is_im: true, user: ADA } : {}),
                last_read: "1799998000.000000",
                latest: { ts: TS_C },
                unread_count_display: 3,
              },
            }),
          slack_search: () =>
            Effect.succeed({
              results: {
                messages: [reply(DEPLOYS, TS_B), reply(DM_ADA, TS_B), searchMessage(DM_ADA, TS_C)],
              },
            }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      const state = yield* subscription.until((current) => current.rows.length === 3);
      const row = (channelId: SlackChannelId, threaded: boolean) =>
        state.rows.find(
          (candidate) =>
            candidate.ref.channelId === channelId &&
            (candidate.ref.threadTs !== undefined) === threaded,
        );

      expect(row(DEPLOYS, true)?.ref).toEqual({ channelId: DEPLOYS, threadTs: TS_A });
      expect(row(DM_ADA, true)).toMatchObject({ unreadCount: null });
      expect(row(DM_ADA, false)).toMatchObject({ unreadCount: 3 });
    }),
  );

  it.effect(
    "keeps a catch-up hit in a conversation Slack will not read out of the unread count",
    () =>
      Effect.gen(function* () {
        const slack = yield* start({
          cursor: undefined,
          handlers: {
            slack_get_channel_info: () =>
              Effect.fail(new SlackError({ reason: "not-found", message: "channel_not_found" })),
            slack_search: () =>
              Effect.succeed({ results: { messages: [searchMessage(DM_SLACKBOT, TS_B)] } }),
          },
        });
        const subscription = yield* slack.subscribe();
        yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
        const state = yield* subscription.until((current) => current.rows.length === 1);

        expect(state.rows[0]).toMatchObject({ readable: false, unread: false, unreadCount: null });
        expect(slackUnseenCount(state)).toBe(0);

        yield* slack.activity.markUnseen({ channelId: DM_SLACKBOT });
        const fresh = yield* (yield* slack.subscribe()).next;
        expect(fresh._tag === "snapshot" ? fresh.activity[0] : undefined).toMatchObject({
          unread: false,
        });
      }),
  );

  it.effect("retries the search once without group DMs when Slack lacks that scope", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        cursor: undefined,
        handlers: {
          slack_search: ({ channel_types }) =>
            channel_types?.includes("mpim")
              ? Effect.fail(new SlackError({ reason: "missing-scope", message: "mpim:read" }))
              : Effect.succeed({ results: { messages: [searchMessage(DEPLOYS, TS_A)] } }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      yield* subscription.until((current) => current.rows.length === 1);

      expect(
        slack
          .callsTo("slack_search")
          .map((args) => (args as { channel_types: unknown }).channel_types),
      ).toEqual([
        ["public_channel", "private_channel", "mpim", "im"],
        ["public_channel", "private_channel", "im"],
      ]);
    }),
  );

  it.effect("catches up on the first connect when a recent stored cursor leaves no rows", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        cursor: { lastEventId: "e1", lastFrameAt: NOW - 5 * 60_000 },
        handlers: {
          slack_search: () =>
            Effect.succeed({ results: { messages: [searchMessage(DEPLOYS, TS_A)] } }),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(state.rows[0]?.ref.channelId).toBe(DEPLOYS);
      expect(slack.callsTo("slack_search")).toHaveLength(1);
    }),
  );

  it.effect("skips the catch-up without failing when the search budget refuses", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        cursor: { lastEventId: "e1", lastFrameAt: NOW - 2 * HOUR },
        budget: SlackSearchBudget.SlackSearchBudget.of({
          acquire: Effect.fail(
            new SlackError({ reason: "rate-limited", message: "spent", retryAfterSeconds: 30 }),
          ),
          reportRateLimited: () => Effect.void,
        }),
        handlers: {
          slack_get_channel_history: () => Effect.succeed(history([{ ts: TS_A, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      const state = yield* subscription.until((current) => current.rows.length === 1);

      expect(state.status._tag).toBe("connected");
      expect(slack.callsTo("slack_search")).toEqual([]);
    }),
  );
  it.effect(
    "keeps a row that is already present when the catch-up search finds the same message",
    () =>
      Effect.gen(function* () {
        let searches = 0;
        const slack = yield* start({
          handlers: {
            slack_get_channel_history: () =>
              Effect.succeed(history([{ ts: TS_A, user: ADA, text: "live text" }])),
            slack_search: () =>
              Effect.succeed({
                results: {
                  messages:
                    ++searches === 1
                      ? []
                      : [
                          { ...searchMessage(DEPLOYS, TS_A), content: "search text" },
                          searchMessage(INCIDENTS, TS_B),
                        ],
                },
              }),
          },
        });
        const subscription = yield* slack.subscribe();
        const first = yield* slack.nextConnection;
        yield* slack.play(first, [
          snapshotFrame,
          trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        ]);
        yield* subscription.until((current) => current.rows.length === 1);
        yield* TestClock.adjust("2 hours");
        yield* slack.play(first, [], "end");
        yield* subscription.until((current) => current.status._tag === "reconnecting");
        yield* TestClock.adjust("3 seconds");
        yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
        const state = yield* subscription.until((current) => current.rows.length === 2);

        expect(slack.callsTo("slack_search")).toHaveLength(2);
        expect(state.rows.find((row) => row.ref.channelId === DEPLOYS)?.preview).toBe("live text");
        expect(
          subscription.received.filter(
            (event) => event._tag === "activity-upsert" && event.row.ref.channelId === DEPLOYS,
          ),
        ).toHaveLength(1);
      }),
  );

  it.effect.each(["the edit read finishes first", "the catch-up finishes first"] as const)(
    "shows an edit that arrives while the catch-up is still searching when %s",
    (order) =>
      Effect.gen(function* () {
        const search = yield* heldRead();
        const edit = yield* heldRead();
        const slack = yield* start({
          cursor: { lastEventId: "e1", lastFrameAt: NOW - 2 * HOUR },
          handlers: {
            slack_search: () =>
              search.hold({
                results: {
                  messages: [
                    { ...searchMessage(DEPLOYS, TS_A), content: "old" },
                    searchMessage(INCIDENTS, TS_B),
                  ],
                },
              }),
            slack_get_channel_history: ({ channel_id }) =>
              channel_id === DEPLOYS
                ? edit.hold(history([{ ts: TS_A, user: ADA, text: "new" }]))
                : Effect.succeed(messageIn(TS_C)),
          },
        });
        const subscription = yield* slack.subscribe();
        const connection = yield* slack.nextConnection;
        yield* slack.play(connection, [snapshotFrame]);
        yield* Deferred.await(search.started);
        yield* slack.play(connection, [
          trigger("Ev1", {
            kind: "message_changed",
            channel: DEPLOYS,
            ts: TS_A,
            reasons: ["mention"],
          }),
          trigger("Ev2", { channel: DM_ADA, ts: TS_C, reasons: ["dm"] }),
        ]);
        yield* subscription.until((current) =>
          current.rows.some((row) => row.ref.channelId === DM_ADA),
        );
        expect(slack.callsTo("slack_get_channel_history")).toContainEqual(
          expect.objectContaining({ channel_id: DEPLOYS }),
        );
        yield* Deferred.await(edit.started);

        const edited = (state: SlackActivityState) =>
          state.rows.find((row) => row.ref.channelId === DEPLOYS)?.preview === "new";
        if (order === "the edit read finishes first") {
          yield* Deferred.succeed(edit.open, undefined);
          yield* subscription.until(edited);
          yield* Deferred.succeed(search.open, undefined);
          yield* subscription.until((current) => current.rows.length === 3);
        } else {
          yield* Deferred.succeed(search.open, undefined);
          yield* subscription.until((current) => current.rows.length === 3);
          yield* Deferred.succeed(edit.open, undefined);
          yield* subscription.until(edited);
        }
        const fresh = yield* slack.subscribe();
        const snapshot = yield* fresh.next;

        expect(
          snapshot._tag === "snapshot"
            ? snapshot.activity.find((row) => row.ref.channelId === DEPLOYS)?.preview
            : undefined,
        ).toBe("new");
      }),
  );

  it.effect.each([
    ["a deletion", { kind: "message_deleted" }],
    ["an unmention", { kind: "message_changed", reasons: ["unmentioned"] }],
  ] as const)("%s keeps a message out of a catch-up that is still reading it", ([, removal]) =>
    Effect.gen(function* () {
      const heldInfo = yield* heldRead();
      const tailInfo = yield* heldRead();
      const slack = yield* start({
        cursor: { lastEventId: "e1", lastFrameAt: NOW - 2 * HOUR },
        handlers: {
          slack_search: () =>
            Effect.succeed({
              results: { messages: [searchMessage(DEPLOYS, TS_A), searchMessage(INCIDENTS, TS_B)] },
            }),
          slack_get_channel_info: ({ channel_id }) => {
            const info = { channel: { id: channel_id, name: "room" } };
            return channel_id === DEPLOYS
              ? heldInfo.hold(info)
              : channel_id === INCIDENTS
                ? tailInfo.hold(info)
                : Effect.succeed(info);
          },
          slack_get_channel_history: () => Effect.succeed(messageIn(TS_C)),
        },
      });
      const subscription = yield* slack.subscribe();
      const connection = yield* slack.nextConnection;
      yield* slack.play(connection, [snapshotFrame]);
      yield* Deferred.await(heldInfo.started);
      yield* Deferred.await(tailInfo.started);
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, ...removal }),
        trigger("Ev2", { channel: DM_ADA, ts: TS_C, reasons: ["dm"] }),
      ]);
      yield* subscription.until((current) =>
        current.rows.some((row) => row.ref.channelId === DM_ADA),
      );

      yield* Deferred.succeed(heldInfo.open, undefined);
      yield* TestClock.adjust("1 millis");
      yield* Deferred.succeed(tailInfo.open, undefined);
      const state = yield* subscription.until((current) =>
        current.rows.some((row) => row.ref.channelId === INCIDENTS),
      );

      expect(keysOf(state)).toEqual([
        "D0000000001@1799999200.000300",
        "C0000000003@1799999100.000200",
      ]);
    }),
  );

  it.effect("spends search budget on the fallback search as well", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const real = yield* SlackSearchBudget.make;
      yield* Effect.forEach(Array.from({ length: 9 }), () => real.acquire, { discard: true });
      const decided = yield* Deferred.make<void>();
      const slack = yield* start({
        cursor: undefined,
        budget: SlackSearchBudget.SlackSearchBudget.of({
          acquire: real.acquire.pipe(Effect.tapError(() => Deferred.succeed(decided, undefined))),
          reportRateLimited: real.reportRateLimited,
        }),
        handlers: {
          slack_search: ({ channel_types }) =>
            channel_types?.includes("mpim")
              ? Effect.fail(new SlackError({ reason: "missing-scope", message: "mpim:read" }))
              : Deferred.succeed(decided, undefined).pipe(Effect.as({ results: { messages: [] } })),
        },
      });
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      yield* Deferred.await(decided);

      expect(slack.callsTo("slack_search")).toHaveLength(1);
    }),
  );

  it.effect("reports a rate-limited catch-up search to the search budget", () =>
    Effect.gen(function* () {
      const reported = yield* Deferred.make<number>();
      const slack = yield* start({
        cursor: undefined,
        budget: SlackSearchBudget.SlackSearchBudget.of({
          acquire: Effect.void,
          reportRateLimited: (seconds) => Deferred.succeed(reported, seconds),
        }),
        handlers: {
          slack_search: () =>
            Effect.fail(
              new SlackError({ reason: "rate-limited", message: "slow", retryAfterSeconds: 30 }),
            ),
        },
      });
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);

      expect(yield* Deferred.await(reported)).toBe(30);
    }),
  );
});

describe("SlackActivity seen and dismiss", () => {
  const withOneRow = Effect.fnUntraced(function* () {
    const slack = yield* start({
      handlers: {
        slack_get_channel_history: ({ channel_id }) =>
          Effect.succeed(history([{ ts: channel_id === DEPLOYS ? TS_B : TS_C, text: "x" }])),
      },
    });
    const subscription = yield* slack.subscribe();
    const connection = yield* slack.nextConnection;
    yield* slack.play(connection, [
      snapshotFrame,
      trigger("Ev1", { channel: DEPLOYS, ts: TS_B, reasons: ["mention"] }),
    ]);
    yield* subscription.settle(
      (current) => current.rows.length === 1 && current.conversationVersions?.[DEPLOYS] === TS_B,
    );
    yield* subscription.quiet;
    return { slack, subscription, connection };
  });
  const rowKey = "C0000000001@1799999100.000200";

  it.effect("removes a dismissed row for every subscriber and restores it on undo", () =>
    Effect.gen(function* () {
      const { slack, subscription } = yield* withOneRow();
      const other = yield* slack.subscribe();
      yield* other.until((current) => current.rows.length === 1);

      yield* slack.activity.dismiss({ key: rowKey });
      yield* subscription.until((current) => current.rows.length === 0);
      yield* other.until((current) => current.rows.length === 0);
      const afterDismiss = yield* (yield* slack.subscribe()).next;
      expect(afterDismiss).toMatchObject({ _tag: "snapshot", activity: [] });
      expect(yield* slack.store.isDismissed(rowKey)).toBe(true);

      yield* slack.activity.undismiss({ key: rowKey });
      const restored = yield* subscription.until((current) => current.rows.length === 1);
      expect(keysOf(restored)).toEqual([rowKey]);
      const afterUndo = yield* (yield* slack.subscribe()).next;
      expect(
        afterUndo._tag === "snapshot" ? afterUndo.activity.map((row) => row.key) : undefined,
      ).toEqual([rowKey]);
    }),
  );

  it.effect("does not read a trigger for a message that was dismissed", () =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* withOneRow();
      yield* slack.activity.dismiss({ key: "C0000000003@1799999200.000300" });
      yield* slack.play(connection, [
        trigger("Ev2", { channel: INCIDENTS, ts: TS_C, reasons: ["mention"] }),
        trigger("Ev3", { kind: "message_changed", channel: DEPLOYS, ts: TS_B }),
      ]);
      yield* subscription.until(() => slack.callsTo("slack_get_channel_history").length >= 2);

      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        expect.objectContaining({ channel_id: DEPLOYS }),
        expect.objectContaining({ channel_id: DEPLOYS }),
      ]);
    }),
  );

  it.effect("marks a conversation's rows read for every subscriber and back", () =>
    Effect.gen(function* () {
      const { slack, subscription } = yield* withOneRow();
      const read = (yield* subscription.until(() => true)).rows[0];
      expect(read?.unread).toBe(true);
      const channels = { _tag: "lists-invalidated", tabs: ["channels"] };
      const other = yield* slack.subscribe();
      yield* other.until((current) => current.rows.length === 1);

      yield* slack.activity.markSeen({ channelId: DEPLOYS, ts: TS_A });
      expect(yield* subscription.next).toEqual(channels);
      expect(yield* other.next).toEqual(channels);

      yield* slack.activity.markSeen({ channelId: DEPLOYS, ts: TS_B });
      expect(yield* subscription.next).toMatchObject({
        _tag: "activity-upsert",
        row: { key: rowKey, unread: false },
      });
      expect(yield* subscription.next).toEqual(channels);
      expect(yield* other.next).toMatchObject({
        _tag: "activity-upsert",
        row: { key: rowKey, unread: false },
      });
      expect(yield* other.next).toEqual(channels);

      yield* slack.activity.markUnseen({ channelId: DEPLOYS });
      expect(yield* subscription.next).toMatchObject({
        _tag: "activity-upsert",
        row: { key: rowKey, unread: true },
      });
      expect(yield* subscription.next).toEqual(channels);
      expect(yield* other.next).toMatchObject({
        _tag: "activity-upsert",
        row: { key: rowKey, unread: true },
      });
      expect(yield* other.next).toEqual(channels);
    }),
  );

  it.effect("leaves a thread's rows alone when the channel is marked seen", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_thread_replies: () =>
            Effect.succeed(history([{ ts: TS_B, thread_ts: TS_A, text: "reply" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B, thread_ts: TS_A, reasons: ["thread"] }),
      ]);
      yield* subscription.settle(
        (current) => current.rows.length === 1 && current.listsVersion.threads === 1,
      );
      yield* subscription.quiet;

      yield* slack.activity.markSeen({ channelId: DEPLOYS, ts: TS_C });
      expect(yield* subscription.next).toEqual({ _tag: "lists-invalidated", tabs: ["channels"] });
      yield* slack.activity.markSeen({ channelId: DEPLOYS, threadTs: TS_A, ts: TS_B });
      expect(yield* subscription.next).toMatchObject({
        _tag: "activity-upsert",
        row: { unread: false },
      });
      expect(yield* subscription.next).toEqual({ _tag: "lists-invalidated", tabs: ["threads"] });
    }),
  );

  it.effect.each([
    { ref: { channelId: DM_ADA }, tabs: ["dms"] },
    { ref: { channelId: DEPLOYS }, tabs: ["channels"] },
    { ref: { channelId: GROUP_DM }, tabs: ["dms", "channels"] },
    { ref: { channelId: GROUP_DM, threadTs: TS_A }, tabs: ["threads"] },
  ])("invalidates exactly $tabs for each seen or unseen call on $ref", ({ ref, tabs }) =>
    Effect.gen(function* () {
      const slack = yield* start({});
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      yield* subscription.until((current) => current.status._tag === "connected");

      yield* slack.activity.markSeen({ ...ref, ts: TS_B });
      yield* slack.activity.markSeen({ ...ref, ts: TS_B });
      yield* slack.activity.markSeen({ ...ref, ts: TS_A });
      yield* slack.activity.markUnseen(ref);
      yield* slack.activity.markUnseen(ref);
      yield* Effect.all(
        [slack.activity.markSeen({ ...ref, ts: TS_B }), slack.activity.markUnseen(ref)],
        { concurrency: 2 },
      );
      yield* slack.activity.markUnseen({ channelId: PRIVATE_G_ID, threadTs: TS_A });
      yield* slack.activity.markUnseen({ channelId: PRIVATE_G_ID });

      const event = { _tag: "lists-invalidated", tabs };
      const expected = [
        event,
        event,
        event,
        event,
        event,
        event,
        event,
        { _tag: "lists-invalidated", tabs: ["threads"] },
        { _tag: "lists-invalidated", tabs: ["dms", "channels"] },
      ];
      expect(yield* Effect.forEach(expected, () => subscription.next)).toStrictEqual(expected);
    }),
  );

  it.effect("updates only the rows of the marked conversation that actually changed", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: () =>
            Effect.succeed(
              history([
                { ts: TS_A, text: "a" },
                { ts: TS_B, text: "b" },
                { ts: TS_C, text: "c" },
              ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: TS_B, reasons: ["mention"] }),
        trigger("Ev3", { channel: INCIDENTS, ts: TS_C, reasons: ["mention"] }),
      ]);
      yield* subscription.settle(
        (current) =>
          current.rows.length === 3 && current.conversationVersions?.[INCIDENTS] === TS_C,
      );
      yield* subscription.quiet;
      const keyA = "C0000000001@1799999000.000100";
      const keyB = "C0000000001@1799999100.000200";
      const upserts = Effect.fnUntraced(function* (count: number) {
        const seen: Array<string> = [];
        for (let i = 0; i < count; i++) {
          const event = yield* subscription.next;
          if (event._tag === "activity-upsert") seen.push(`${event.row.key}:${event.row.unread}`);
        }
        return seen.sort();
      });

      yield* slack.activity.markSeen({ channelId: DEPLOYS, ts: TS_A });
      expect(yield* upserts(2)).toEqual([`${keyA}:false`]);
      yield* slack.activity.markSeen({ channelId: DEPLOYS, ts: TS_B });
      expect(yield* upserts(2)).toEqual([`${keyB}:false`]);
      yield* slack.activity.markUnseen({ channelId: DEPLOYS });
      expect(yield* upserts(3)).toEqual([`${keyA}:true`, `${keyB}:true`]);
    }),
  );
});

describe("SlackActivity status and snapshot", () => {
  it.effect.each([
    ["missing-tool", "missing-tool"],
    ["unauthenticated", "unauthenticated"],
  ] as const)("reports not-connected %s with the configured command", ([reason, expected]) =>
    Effect.gen(function* () {
      const slack = yield* start({
        ticketErrors: { 1: new SlackError({ reason, message: "no" }) },
      });
      const first = yield* (yield* slack.subscribe()).next;

      const status = { _tag: "not-connected", reason: expected, command: "my-gateway" };
      expect(first).toEqual({ _tag: "snapshot", status, activity: [] });
      expect(yield* slack.activity.status).toEqual(status);
    }),
  );

  it.effect("sends the snapshot first, after at most ten seconds while the stream is silent", () =>
    Effect.gen(function* () {
      const slack = yield* start({});
      const subscription = yield* slack.subscribe();
      yield* slack.nextConnection;
      yield* TestClock.adjust("9999 millis");
      expect(yield* Queue.size(subscription.queue)).toBe(0);

      yield* TestClock.adjust("1 millis");
      expect(yield* subscription.next).toEqual({
        _tag: "snapshot",
        status: { _tag: "reconnecting" },
        activity: [],
      });
    }),
  );

  it.effect("restarts the loop and returns the status the new attempt settles on", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        ticketErrors: { 1: new SlackError({ reason: "missing-tool", message: "no" }) },
      });
      yield* (yield* slack.subscribe()).until((state) => state.status._tag === "not-connected");

      const restart = yield* Effect.forkChild(slack.activity.restart);
      yield* slack.play(yield* slack.nextConnection, [snapshotFrame]);
      expect(yield* Fiber.join(restart)).toEqual({ _tag: "connected", userId: ME, teamId: TEAM });
    }),
  );
});

describe("SlackActivity bounds and bookkeeping", () => {
  const stamp = (seconds: number) => SlackTs.make(`${seconds}.000100`);

  it.effect("saves each stream cursor it receives", () =>
    Effect.gen(function* () {
      const slack = yield* start({
        handlers: { slack_get_channel_history: () => Effect.succeed(messageIn(TS_A)) },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        { _tag: "Id", id: "e9" },
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows.length === 1);

      expect(yield* slack.store.streamCursor).toEqual({ lastEventId: "e9", lastFrameAt: NOW });
    }),
  );

  it.effect("drops rows older than seven days when a later row is inserted", () =>
    Effect.gen(function* () {
      const edge = stamp(NOW / 1_000 - 7 * 24 * 3_600);
      const stale = stamp(NOW / 1_000 - 7 * 24 * 3_600 - 1);
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(
              history([
                { ts: channel_id === DEPLOYS ? edge : channel_id === INCIDENTS ? stale : TS_B },
              ]),
            ),
        },
      });
      const subscription = yield* slack.subscribe();
      const connection = yield* slack.nextConnection;
      yield* slack.play(connection, [
        snapshotFrame,
        trigger("Ev1", { channel: INCIDENTS, ts: stale, reasons: ["mention"] }),
        trigger("Ev2", { channel: DEPLOYS, ts: edge, reasons: ["mention"] }),
      ]);
      const first = yield* subscription.until((current) => current.rows.length === 1);
      expect(first.rows[0]?.ts).toBe(edge);

      yield* TestClock.adjust("1 second");
      yield* slack.play(connection, [
        trigger("Ev3", { channel: DM_ADA, ts: TS_B, reasons: ["dm"] }),
      ]);
      const second = yield* subscription.until((current) => current.rows[0]?.ts === TS_B);

      expect(second.rows).toHaveLength(1);
      expect(
        subscription.received.filter((event) => event._tag === "activity-remove"),
      ).toHaveLength(1);
    }),
  );

  it.effect("keeps at most 200 rows and drops the oldest", () =>
    Effect.gen(function* () {
      const stamps = Array.from({ length: 201 }, (_, index) => stamp(1_799_990_000 + index));
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ latest }) =>
            Effect.succeed(history([{ ts: `${latest?.slice(0, -1)}0`, text: "x" }])),
        },
      });
      const subscription = yield* slack.subscribe();
      yield* slack.play(yield* slack.nextConnection, [
        snapshotFrame,
        ...stamps.map((ts, index) =>
          trigger(`Ev${index}`, { channel: DEPLOYS, ts, reasons: ["mention"] }),
        ),
      ]);
      const last = stamps[200];
      const state = yield* subscription.until((current) =>
        current.rows.some((row) => row.ts === last),
      );

      expect(state.rows).toHaveLength(200);
      expect(state.rows.some((row) => row.ts === stamps[0])).toBe(false);
      expect(
        subscription.received.flatMap((event) =>
          event._tag === "activity-remove" ? [event.key] : [],
        ),
      ).toEqual([`${DEPLOYS}@${stamps[0]}`]);
    }),
  );

  it.effect("resyncs a subscriber that falls behind from a fresh snapshot", () =>
    Effect.gen(function* () {
      const flood = 200;
      const tsOf = new Map<string, SlackTs>([
        [DEPLOYS, TS_B],
        [DM_ADA, TS_C],
        [INCIDENTS, TS_A],
      ]);
      const slack = yield* start({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(history([{ ts: tsOf.get(channel_id) ?? TS_A, text: "x" }])),
        },
      });
      const connection = yield* slack.nextConnection;
      const fast = yield* slack.subscribe();
      yield* slack.play(connection, [
        snapshotFrame,
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B, reasons: ["mention"] }),
      ]);
      yield* fast.until((current) => current.rows.length === 1);

      const gate = yield* Deferred.make<void>();
      const stalled = yield* Queue.unbounded<SlackStreamEvent, Cause.Done>();
      let delivered = 0;
      yield* slack.activity.events.pipe(
        Stream.runForEach((event) =>
          Queue.offer(stalled, event).pipe(
            Effect.andThen(++delivered === 1 ? Deferred.await(gate) : Effect.void),
          ),
        ),
        Effect.forkScoped,
      );
      const first = yield* Queue.take(stalled);
      expect(first._tag).toBe("snapshot");

      yield* slack.play(connection, [
        trigger("Ev2", { channel: DM_ADA, ts: TS_C, reasons: ["dm"] }),
      ]);
      yield* fast.until((current) => current.rows.length === 2);
      const key = "C0000000001@1799999100.000200";
      yield* Effect.replicateEffect(
        slack.activity.dismiss({ key }).pipe(Effect.andThen(slack.activity.undismiss({ key }))),
        flood,
        { discard: true },
      );
      yield* slack.activity.dismiss({ key });
      yield* slack.play(connection, [
        trigger("Ev3", { channel: INCIDENTS, ts: TS_A, reasons: ["thread"] }),
      ]);
      yield* Deferred.succeed(gate, undefined);

      const received: Array<SlackStreamEvent> = [first];
      let state = applySlackStreamEvent(undefined, first);
      while (!state?.rows.some((row) => row.ref.channelId === INCIDENTS)) {
        const event = yield* Queue.take(stalled);
        received.push(event);
        state = applySlackStreamEvent(state, event);
      }

      expect(received.filter((event) => event._tag === "snapshot")).toHaveLength(2);
      expect(received.length).toBeLessThan(2 * flood);
      expect(state.rows.map((row) => row.ref.channelId)).toEqual([DM_ADA, INCIDENTS]);
      expect(state.listsVersion.dms).toBeGreaterThanOrEqual(1);
    }),
  );

  it.effect("never logs message text", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const collector = Logger.make<unknown, void>((options) => {
        lines.push(`${JSON.stringify(options.message)} ${Cause.pretty(options.cause)}`);
      });
      const text = "secret-deploy-words";
      yield* Effect.gen(function* () {
        const slack = yield* start({
          handlers: {
            slack_get_channel_history: ({ channel_id }) =>
              channel_id === INCIDENTS
                ? Effect.fail(new SlackError({ reason: "unavailable", message: text }))
                : channel_id === DEPLOYS
                  ? Effect.succeed(history([{ ts: TS_C, text }]))
                  : Effect.succeed(history([{ ts: TS_B, text }])),
            slack_search: () => Effect.fail(new SlackError({ reason: "failed", message: text })),
          },
          cursor: undefined,
        });
        const subscription = yield* slack.subscribe();
        yield* slack.play(yield* slack.nextConnection, [
          snapshotFrame,
          trigger("Ev1", { channel: INCIDENTS, ts: TS_A, reasons: ["mention"] }),
          trigger("Ev2", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
          trigger("Ev3", { channel: DM_ADA, ts: TS_B, reasons: ["dm"] }),
        ]);
        yield* subscription.until((current) => current.rows.length === 1);
      }).pipe(
        Effect.provide(Logger.layer([collector])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );

      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((line) => line.includes(text))).toEqual([]);
    }),
  );
});

const storedMessage = (
  fields: Partial<SlackStore.SlackStoredMessage> &
    Pick<SlackStore.SlackStoredMessage, "channelId" | "ts">,
): SlackStore.SlackStoredMessage => ({
  threadTs: null,
  userId: ADA,
  authorName: null,
  text: "hello",
  subtype: null,
  files: [],
  reactions: [],
  replyCount: 0,
  replyUserIds: [],
  latestReplyTs: null,
  editedTs: null,
  permalink: null,
  fetchedAt: NOW - HOUR,
  ...fields,
});

const storedDm = (
  fields: Partial<SlackStore.SlackStoredConversation> = {},
): SlackStore.SlackStoredConversation => ({
  id: DM_ADA,
  kind: "dm",
  name: "Ada Park",
  topic: null,
  teamId: TEAM,
  dmUserId: ADA,
  lastReadTs: TS_A,
  unreadCount: 0,
  latestTs: TS_A,
  readable: true,
  updatedAt: NOW,
  ...fields,
});

const conversationChanges = (events: ReadonlyArray<SlackStreamEvent>) =>
  events
    .flatMap((event) =>
      event._tag === "conversation-changed" ? [{ ref: event.ref, latestTs: event.latestTs }] : [],
    )
    .sort((a, b) => slackConversationKey(a.ref).localeCompare(slackConversationKey(b.ref)));

const changedRefs = (events: ReadonlyArray<SlackStreamEvent>) =>
  conversationChanges(events).map((change) => change.ref);

const listInvalidations = (events: ReadonlyArray<SlackStreamEvent>) =>
  events.flatMap((event) => (event._tag === "lists-invalidated" ? [event.tabs] : []));

const connected = Effect.fnUntraced(function* (options: Parameters<typeof start>[0]) {
  const slack = yield* start(options);
  const subscription = yield* slack.subscribe();
  const connection = yield* slack.nextConnection;
  yield* slack.play(connection, [snapshotFrame]);
  yield* subscription.until((current) => current.status._tag === "connected");
  return { slack, subscription, connection };
});

const threadView = (slack: Effect.Success<ReturnType<typeof start>>) =>
  slack.localCopy.messages({ channelId: DEPLOYS, threadTs: TS_A, limit: 10 });

describe("SlackActivity local copy", () => {
  it.effect("stores a new direct message and tells clients its conversation and DMs changed", () =>
    Effect.gen(function* () {
      const edited = "1799999150.000000";
      const { slack, subscription, connection } = yield* connected({
        handlers: {
          slack_get_channel_info: ({ channel_id }) =>
            Effect.succeed({
              channel: {
                id: channel_id,
                is_im: true,
                user: ADA,
                last_read: TS_A,
                latest: { ts: TS_A },
                unread_count_display: 1,
              },
            }),
          slack_get_channel_history: () =>
            Effect.succeed(
              history([
                {
                  ts: TS_B,
                  user: ADA,
                  text: "lunch?",
                  reactions: [{ name: "wave", count: 2, users: [ME, BEN] }],
                  reply_count: 1,
                  reply_users: [BEN],
                  latest_reply: TS_C,
                  edited: { ts: edited },
                  files: [{ name: "menu.pdf", permalink: "https://files.example.com/menu.pdf" }],
                },
              ]),
            ),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DM_ADA, ts: TS_B, reasons: ["dm"] }),
      ]);
      yield* subscription.settle(
        (current) =>
          current.conversationVersions?.[DM_ADA] === TS_B && current.listsVersion.dms === 1,
      );
      const state = yield* subscription.quiet;

      expect(state.rows.map((row) => row.key)).toEqual([`${DM_ADA}@${TS_B}`]);
      // The message has a reply, so its thread's page changed as well as the DM's.
      expect(conversationChanges(subscription.received)).toEqual([
        { ref: { channelId: DM_ADA }, latestTs: TS_B },
        { ref: { channelId: DM_ADA, threadTs: TS_B }, latestTs: TS_B },
      ]);
      expect(listInvalidations(subscription.received)).toEqual([["dms"]]);
      expect(
        yield* slack.localCopy.messages({ channelId: DM_ADA, threadTs: null, limit: 10 }),
      ).toEqual([
        {
          channelId: DM_ADA,
          ts: TS_B,
          threadTs: null,
          userId: ADA,
          authorName: null,
          text: "lunch?",
          subtype: null,
          files: [{ name: "menu.pdf", permalink: "https://files.example.com/menu.pdf" }],
          reactions: [{ name: "wave", count: 2, userIds: [ME, BEN] }],
          replyCount: 1,
          replyUserIds: [BEN],
          latestReplyTs: TS_C,
          editedTs: edited,
          permalink: null,
          fetchedAt: expect.any(Number),
        },
      ]);
      expect((yield* slack.localCopy.listEntries("dms")).entries).toEqual([
        { tab: "dms", channelId: DM_ADA, threadTs: null, sortTs: TS_B, reason: "dm" },
      ]);
      expect((yield* slack.localCopy.conversations([DM_ADA])).get(DM_ADA)).toMatchObject({
        latestTs: TS_B,
        lastReadTs: TS_A,
        unreadCount: 2,
      });
    }),
  );

  it.effect.each([
    { name: "a direct message", channel: DM_BEN, channelType: undefined },
    { name: "a group DM Slack will not describe", channel: GROUP_DM_C_ID, channelType: "mpim" },
  ])("lists $name that names no reason under DMs without an Activity row", (input) =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        handlers: {
          slack_get_channel_info: () =>
            Effect.fail(new SlackError({ reason: "missing-scope", message: "missing_scope" })),
          slack_get_channel_history: () =>
            Effect.succeed(history([{ ts: TS_B, user: BEN, text: "ping" }])),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", {
          channel: input.channel,
          ts: TS_B,
          ...(input.channelType === undefined ? {} : { channel_type: input.channelType }),
        }),
      ]);
      yield* subscription.settle((current) => current.listsVersion.dms === 1);
      const state = yield* subscription.quiet;

      expect(state.rows).toEqual([]);
      expect(conversationChanges(subscription.received)).toEqual([
        { ref: { channelId: input.channel }, latestTs: TS_B },
      ]);
      expect(listInvalidations(subscription.received)).toEqual([["dms"]]);
      expect((yield* slack.localCopy.listEntries("dms")).entries).toEqual([
        { tab: "dms", channelId: input.channel, threadTs: null, sortTs: TS_B, reason: "dm" },
      ]);
      expect(
        (yield* slack.localCopy.messages({
          channelId: input.channel,
          threadTs: null,
          limit: 5,
        })).map((message) => [message.ts, message.text]),
      ).toEqual([[TS_B, "ping"]]);
    }),
  );

  it.effect.each([
    { author: "someone else", userId: ADA, expected: { lastReadTs: TS_A, unreadCount: 2 } },
    { author: "the user", userId: ME, expected: { lastReadTs: TS_B, unreadCount: 0 } },
  ])("moves the DM forward for a message from $author", ({ userId, expected }) =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) => store.upsertConversations([storedDm({ unreadCount: 1 })]),
        handlers: {
          slack_get_channel_history: () =>
            Effect.succeed(history([{ ts: TS_B, user: userId, text: "hi" }])),
        },
      });
      yield* slack.play(connection, [trigger("Ev1", { channel: DM_ADA, ts: TS_B })]);
      yield* subscription.settle((current) => current.listsVersion.dms === 1);

      expect((yield* slack.localCopy.conversations([DM_ADA])).get(DM_ADA)).toEqual(
        storedDm({ latestTs: TS_B, ...expected }),
      );
    }),
  );

  it.effect("keeps the newer list position and unread count when an older message arrives", () =>
    Effect.gen(function* () {
      const newest = storedDm({ latestTs: TS_C, lastReadTs: TS_C, unreadCount: 0 });
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          Effect.all([
            store.upsertConversations([newest]),
            store.upsertListEntries([
              { tab: "dms", channelId: DM_ADA, threadTs: null, sortTs: TS_C, reason: "dm" },
            ]),
          ]),
        handlers: {
          slack_get_channel_history: () =>
            Effect.succeed(history([{ ts: TS_B, user: ADA, text: "late" }])),
        },
      });
      yield* slack.play(connection, [trigger("Ev1", { channel: DM_ADA, ts: TS_B })]);
      yield* subscription.settle((current) => current.conversationVersions?.[DM_ADA] === TS_B);
      yield* subscription.quiet;

      expect(listInvalidations(subscription.received)).toEqual([]);
      expect((yield* slack.localCopy.listEntries("dms")).entries).toEqual([
        { tab: "dms", channelId: DM_ADA, threadTs: null, sortTs: TS_C, reason: "dm" },
      ]);
      expect((yield* slack.localCopy.conversations([DM_ADA])).get(DM_ADA)).toEqual(newest);
    }),
  );

  it.effect.each([
    {
      name: "the user started",
      parent: { user: ME, reply_users: [ADA] },
      reasons: [],
      seedParent: false,
    },
    {
      name: "the user replied in",
      parent: { user: ADA, reply_users: [ADA, ME] },
      reasons: [],
      seedParent: false,
    },
    {
      name: "Slack says the user follows",
      parent: { user: ADA },
      reasons: ["thread"],
      seedParent: false,
    },
    {
      name: "the stored parent shows the user started",
      parent: undefined,
      reasons: [],
      seedParent: true,
    },
  ])("files a reply in a thread $name under Threads and changes thread and channel", (input) =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          input.seedParent
            ? store.upsertMessages([
                storedMessage({ channelId: DEPLOYS, ts: TS_A, threadTs: TS_A, userId: ME }),
              ])
            : Effect.void,
        handlers: {
          slack_get_thread_replies: () =>
            Effect.succeed(
              history([
                ...(input.parent === undefined
                  ? []
                  : [
                      {
                        ts: TS_A,
                        thread_ts: TS_A,
                        text: "parent",
                        reply_count: 1,
                        ...input.parent,
                      },
                    ]),
                { ts: TS_B, thread_ts: TS_A, user: ADA, text: "reply" },
              ]),
            ),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B, thread_ts: TS_A, reasons: input.reasons }),
      ]);
      yield* subscription.settle((current) => current.listsVersion.threads === 1);
      const state = yield* subscription.quiet;

      expect(changedRefs(subscription.received)).toEqual([
        { channelId: DEPLOYS },
        { channelId: DEPLOYS, threadTs: TS_A },
      ]);
      expect(conversationChanges(subscription.received)[1]?.latestTs).toBe(TS_B);
      expect(listInvalidations(subscription.received)).toEqual([["threads"]]);
      expect(state.listsVersion).toEqual({ dms: 0, threads: 1, channels: 0 });
      expect((yield* slack.localCopy.listEntries("threads")).entries).toEqual([
        { tab: "threads", channelId: DEPLOYS, threadTs: TS_A, sortTs: TS_B, reason: "thread" },
      ]);
      expect((yield* threadView(slack)).map((message) => message.ts)).toEqual([TS_A, TS_B]);
    }),
  );

  it.effect("stores a reply in a thread the user is not in without listing it", () =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        handlers: {
          slack_get_thread_replies: () =>
            Effect.succeed(
              history([
                { ts: TS_A, thread_ts: TS_A, user: ADA, reply_count: 2, reply_users: [BEN] },
                { ts: TS_B, thread_ts: TS_A, user: BEN, text: "reply" },
              ]),
            ),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B, thread_ts: TS_A }),
      ]);
      yield* subscription.settle(
        (current) => current.conversationVersions?.[`${DEPLOYS}/${TS_A}`] === TS_B,
      );
      yield* subscription.quiet;

      expect(changedRefs(subscription.received)).toEqual([
        { channelId: DEPLOYS },
        { channelId: DEPLOYS, threadTs: TS_A },
      ]);
      expect(listInvalidations(subscription.received)).toEqual([]);
      expect((yield* slack.localCopy.listEntries("threads")).entries).toEqual([]);
      expect(yield* threadView(slack)).toMatchObject([
        { ts: TS_A, replyCount: 2, replyUserIds: [BEN] },
        { ts: TS_B, threadTs: TS_A, userId: BEN },
      ]);
    }),
  );

  it.effect("moves a listed channel forward and keeps an unlisted channel out of Channels", () =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          store.upsertListEntries([
            {
              tab: "channels",
              channelId: DEPLOYS,
              threadTs: null,
              sortTs: TS_A,
              reason: "mention",
            },
          ]),
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            Effect.succeed(history([{ ts: channel_id === DEPLOYS ? TS_B : TS_C, user: ADA }])),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DEPLOYS, ts: TS_B }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_C }),
      ]);
      yield* subscription.settle(
        (current) =>
          current.conversationVersions?.[DEPLOYS] === TS_B &&
          current.conversationVersions?.[INCIDENTS] === TS_C,
      );
      yield* subscription.quiet;

      expect(listInvalidations(subscription.received)).toEqual([["channels"]]);
      expect((yield* slack.localCopy.listEntries("channels")).entries).toEqual([
        { tab: "channels", channelId: DEPLOYS, threadTs: null, sortTs: TS_B, reason: "mention" },
      ]);
    }),
  );

  it.effect("sends one event per conversation and one for the union of tabs per window", () =>
    Effect.gen(function* () {
      const { slack, subscription } = yield* connected({});
      const store = slack.localCopy;
      yield* store.upsertMessages([storedMessage({ channelId: DM_ADA, ts: TS_A })]);
      yield* store.upsertMessages([storedMessage({ channelId: DM_ADA, ts: TS_B })]);
      yield* store.upsertMessages([storedMessage({ channelId: INCIDENTS, ts: TS_C })]);
      yield* store.upsertListEntries([
        { tab: "dms", channelId: DM_ADA, threadTs: null, sortTs: TS_B, reason: "dm" },
      ]);
      yield* store.upsertListEntries([
        { tab: "threads", channelId: INCIDENTS, threadTs: TS_A, sortTs: TS_C, reason: "thread" },
      ]);
      yield* subscription.settle((current) => current.conversationVersions?.[INCIDENTS] === TS_C);
      yield* subscription.quiet;

      expect(conversationChanges(subscription.received)).toEqual([
        { ref: { channelId: INCIDENTS }, latestTs: TS_C },
        { ref: { channelId: DM_ADA }, latestTs: TS_B },
      ]);
      expect(listInvalidations(subscription.received)).toEqual([["dms", "threads"]]);

      const benChanges = () =>
        conversationChanges(subscription.received).filter(
          (change) => change.ref.channelId === DM_BEN,
        );
      yield* store.upsertMessages([storedMessage({ channelId: DM_BEN, ts: TS_A })]);
      yield* TestClock.adjust("50 millis");
      yield* store.upsertMessages([storedMessage({ channelId: DM_BEN, ts: TS_B })]);
      yield* subscription.settle((current) => current.conversationVersions?.[DM_BEN] === TS_B);
      yield* subscription.quiet;
      expect(benChanges()).toEqual([{ ref: { channelId: DM_BEN }, latestTs: TS_B }]);

      yield* store.upsertMessages([storedMessage({ channelId: DM_BEN, ts: TS_C })]);
      yield* TestClock.adjust("99 millis");
      yield* subscription.drain;
      expect(benChanges()).toEqual([{ ref: { channelId: DM_BEN }, latestTs: TS_B }]);
      yield* TestClock.adjust("1 millis");
      yield* subscription.drain;
      expect(benChanges()).toEqual([
        { ref: { channelId: DM_BEN }, latestTs: TS_B },
        { ref: { channelId: DM_BEN }, latestTs: TS_C },
      ]);
    }),
  );

  it.effect.each([
    {
      name: "a message",
      deleted: { channel: DEPLOYS, ts: TS_A },
      refs: [{ channelId: DEPLOYS }],
      remaining: [TS_B, TS_C],
    },
    {
      name: "a reply",
      deleted: { channel: DEPLOYS, ts: TS_C, thread_ts: TS_B },
      refs: [{ channelId: DEPLOYS }, { channelId: DEPLOYS, threadTs: TS_B }],
      remaining: [TS_A, TS_B],
    },
    {
      name: "a message the local copy never held",
      deleted: { channel: DEPLOYS, ts: "1799999250.000000" },
      refs: [],
      remaining: [TS_A, TS_B, TS_C],
    },
  ])("removes $name the stream says was deleted", (input) =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          store.upsertMessages([
            storedMessage({ channelId: DEPLOYS, ts: TS_A }),
            storedMessage({ channelId: DEPLOYS, ts: TS_B, threadTs: TS_B, replyCount: 1 }),
            storedMessage({ channelId: DEPLOYS, ts: TS_C, threadTs: TS_B }),
          ]),
      });
      yield* slack.play(connection, [
        trigger("Ev1", { kind: "message_deleted", ...input.deleted }),
      ]);
      yield* subscription.settle(
        (current) => input.refs.length === 0 || current.conversationVersions !== undefined,
      );
      yield* subscription.quiet;

      expect(changedRefs(subscription.received)).toEqual(input.refs);
      const kept = [
        ...(yield* slack.localCopy.messages({ channelId: DEPLOYS, threadTs: null, limit: 10 })),
        ...(yield* slack.localCopy.messages({ channelId: DEPLOYS, threadTs: TS_B, limit: 10 })),
      ].map((message) => message.ts);
      expect([...new Set(kept)].sort()).toEqual(input.remaining);
      expect(slack.callsTo("slack_get_channel_history")).toEqual([]);
    }),
  );

  it.effect("does not store a message whose deletion arrived while its read was pending", () =>
    Effect.gen(function* () {
      const held = yield* heldRead();
      const gate = yield* heldRead();
      const { slack, subscription, connection } = yield* connected({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            barrierRead(gate, channel_id) ?? held.hold(messageIn(TS_A)),
        },
      });
      const [heldByGate, needsPermit] = barrierFrames;
      // The stream is handled in order, so the gated read starting proves the deletion was handled.
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DEPLOYS, ts: TS_A, reasons: ["mention"] }),
        trigger("Ev2", { kind: "message_deleted", channel: DEPLOYS, ts: TS_A }),
        ...(heldByGate === undefined ? [] : [heldByGate]),
      ]);
      yield* Deferred.await(held.started);
      yield* Deferred.await(gate.started);
      yield* Deferred.succeed(held.open, undefined);
      yield* slack.play(connection, needsPermit === undefined ? [] : [needsPermit]);
      yield* subscription.until(hasBarrierRow);

      expect(
        yield* slack.localCopy.messages({ channelId: DEPLOYS, threadTs: null, limit: 5 }),
      ).toEqual([]);
      yield* Deferred.succeed(gate.open, undefined);
    }),
  );

  it.effect("re-reads a stored message when it is edited and stores the new text", () =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          store.upsertMessages([storedMessage({ channelId: DEPLOYS, ts: TS_B, text: "before" })]),
        handlers: {
          slack_get_channel_history: () =>
            Effect.succeed(history([{ ts: TS_B, user: ADA, text: "after" }])),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { kind: "message_changed", channel: DEPLOYS, ts: TS_B }),
      ]);
      yield* subscription.settle((current) => current.conversationVersions?.[DEPLOYS] === TS_B);
      const state = yield* subscription.quiet;

      expect(state.rows).toEqual([]);
      expect(
        (yield* slack.localCopy.messages({ channelId: DEPLOYS, threadTs: null, limit: 5 })).map(
          (message) => message.text,
        ),
      ).toEqual(["after"]);
    }),
  );

  it.effect("does not read a new message again when the local copy already holds it", () =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) => store.upsertMessages([storedMessage({ channelId: DM_ADA, ts: TS_B })]),
        handlers: {
          slack_get_channel_history: () => Effect.succeed(messageIn(TS_C)),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DM_ADA, ts: TS_B }),
        trigger("Ev2", { channel: INCIDENTS, ts: TS_C, reasons: ["mention"] }),
      ]);
      yield* subscription.until((current) => current.rows.length === 1);

      expect(slack.callsTo("slack_get_channel_history")).toEqual([
        expect.objectContaining({ channel_id: INCIDENTS }),
      ]);
    }),
  );

  it.effect(
    "clears the local copy when Slack reports a different account than the one stored",
    () =>
      Effect.gen(function* () {
        const slack = yield* start({
          seed: (store) =>
            store.upsertMessages([storedMessage({ channelId: DM_ADA, ts: TS_B, text: "private" })]),
        });
        const subscription = yield* slack.subscribe();
        yield* slack.play(yield* slack.nextConnection, [otherUserFrame]);
        yield* subscription.until((current) => current.status._tag === "connected");

        expect(
          yield* slack.localCopy.messages({ channelId: DM_ADA, threadTs: null, limit: 5 }),
        ).toEqual([]);
      }),
  );

  it.effect("handles a direct message mention while every local copy refresh is held", () =>
    Effect.gen(function* () {
      const first = yield* heldRead();
      const second = yield* heldRead();
      const { slack, subscription, connection } = yield* connected({
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DM_BEN
              ? first.hold(messageIn(TS_A))
              : channel_id === DEPLOYS
                ? second.hold(messageIn(TS_B))
                : Effect.succeed(messageIn(TS_C)),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", { channel: DM_BEN, ts: TS_A }),
        trigger("Ev2", { channel: DEPLOYS, ts: TS_B }),
        trigger("Ev3", { channel: DM_SLACKBOT, ts: TS_C, reasons: ["dm"] }),
      ]);
      yield* Deferred.await(first.started);
      yield* Deferred.await(second.started);
      const state = yield* subscription.until(hasBarrierRow);

      expect(state.rows.map((row) => row.ref.channelId)).toEqual([DM_SLACKBOT]);
      yield* Deferred.succeed(first.open, undefined);
      yield* Deferred.succeed(second.open, undefined);
    }),
  );

  it.effect(
    "forgets a conversation's history sync when its refresh is dropped from a full queue",
    () =>
      Effect.gen(function* () {
        const first = yield* heldRead();
        const second = yield* heldRead();
        const { slack, connection } = yield* connected({
          seed: (store) =>
            store
              .upsertMessages([storedMessage({ channelId: DEPLOYS, ts: TS_B, text: "before" })])
              .pipe(
                Effect.andThen(
                  store.setHistorySync(
                    { channelId: DEPLOYS, threadTs: null },
                    { syncedAt: 0, oldestTs: "0.000000", complete: true, newestSyncedTs: TS_B },
                  ),
                ),
              ),
          handlers: {
            slack_get_channel_history: ({ channel_id }) =>
              channel_id === DM_BEN
                ? first.hold(messageIn(TS_A))
                : channel_id === INCIDENTS
                  ? second.hold(messageIn(TS_B))
                  : Effect.succeed(messageIn(TS_C)),
          },
        });
        yield* slack.play(connection, [
          trigger("Ev1", { channel: DM_BEN, ts: TS_A }),
          trigger("Ev2", { channel: INCIDENTS, ts: TS_B }),
        ]);
        yield* Deferred.await(first.started);
        yield* Deferred.await(second.started);
        yield* slack.play(
          connection,
          Array.from({ length: 70 }, (_, index) =>
            trigger(`Ef${index}`, { channel: DM_SLACKBOT, ts: `${1799990000 + index}.000100` }),
          ),
        );
        yield* slack.play(connection, [
          trigger("Eedit", { kind: "message_changed", channel: DEPLOYS, ts: TS_B }),
        ]);

        const syncRow = slack.localCopy.historySync({ channelId: DEPLOYS, threadTs: null });
        for (let window = 0; window < 50 && Option.isSome(yield* syncRow); window++) {
          yield* TestClock.adjust(CHANGE_WINDOW);
        }
        expect(Option.isNone(yield* syncRow)).toBe(true);
        yield* Deferred.succeed(first.open, undefined);
        yield* Deferred.succeed(second.open, undefined);
      }),
  );

  it.effect.each([
    { name: "a new message Slack cannot serve", reason: "unavailable", edit: false },
    { name: "a new message Slack refuses", reason: "not-found", edit: false },
    { name: "an edit Slack cannot serve", reason: "unavailable", edit: true },
  ] as const)("leaves the local copy unchanged and stays connected after $name", (input) =>
    Effect.gen(function* () {
      const { slack, subscription, connection } = yield* connected({
        seed: (store) =>
          input.edit
            ? store.upsertMessages([storedMessage({ channelId: DM_ADA, ts: TS_B, text: "before" })])
            : Effect.void,
        handlers: {
          slack_get_channel_history: ({ channel_id }) =>
            channel_id === DM_ADA
              ? Effect.fail(new SlackError({ reason: input.reason, message: "refused" }))
              : Effect.succeed(history([{ ts: TS_C, user: BEN, text: "later" }])),
        },
      });
      yield* slack.play(connection, [
        trigger("Ev1", {
          channel: DM_ADA,
          ts: TS_B,
          reasons: ["dm"],
          ...(input.edit ? { kind: "message_changed" } : {}),
        }),
        trigger("Ev2", { channel: DM_BEN, ts: TS_C }),
      ]);
      yield* subscription.settle((current) => current.conversationVersions?.[DM_BEN] === TS_C);
      yield* TestClock.adjust("1 minute");
      const state = yield* subscription.quiet;

      expect(state.status._tag).toBe("connected");
      expect(changedRefs(subscription.received)).toEqual([{ channelId: DM_BEN }]);
      expect(
        (yield* slack.localCopy.messages({ channelId: DM_ADA, threadTs: null, limit: 5 })).map(
          (message) => message.text,
        ),
      ).toEqual(input.edit ? ["before"] : []);
      expect(
        (yield* slack.localCopy.listEntries("dms")).entries.map((entry) => entry.channelId),
      ).toEqual([DM_BEN]);
    }),
  );
});
