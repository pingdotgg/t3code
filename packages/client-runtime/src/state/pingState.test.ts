import {
  PING_STATE_IMPORTED_AT,
  type PingStateEvent,
  type PingStateUpdate,
} from "@t3tools/contracts/pingState";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  applyPingStateEvent,
  createPingStateAtoms,
  EMPTY_PING_STATE,
  followPingState,
  followPingInbox,
  saveLocalChanges,
  withLocalChanges,
  type PingStateLocalChange,
} from "./pingState.ts";
import { createAtomCommandScheduler } from "./runtime.ts";
import { createTeamRelayEnvironmentAtoms } from "./teamRelay.ts";

const DESK = EnvironmentId.make("desk");
const configWith = (sidebar: boolean) =>
  ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      pingFeatures: { ...DEFAULT_SERVER_SETTINGS.pingFeatures, sidebar },
    },
  }) as ServerConfig;

/** The Ping atoms on a connected client whose server answers these two calls. */
const openClient = Effect.fnUntraced(function* (server: {
  readonly events: () => Stream.Stream<PingStateEvent, TeamRelayError>;
  readonly update: (input: PingStateUpdate) => Effect.Effect<unknown, TeamRelayError>;
  readonly overview?: () => Effect.Effect<unknown>;
}) {
  const session = {
    client: {
      [WS_METHODS.teamRelayPingState]: server.events,
      [WS_METHODS.teamRelayPingStateUpdate]: server.update,
      [WS_METHODS.teamRelayChatOverview]: server.overview,
      [WS_METHODS.teamRelayChatSubscribe]: () => Stream.never,
    },
  } as unknown as RpcSession;
  const target = new BearerConnectionTarget({
    environmentId: DESK,
    label: "Desk",
    connectionId: "desk",
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(
      Option.some<PreparedConnection>({
        environmentId: DESK,
        label: "Desk",
        httpBaseUrl: "https://desk.example.test",
        socketUrl: "wss://desk.example.test/ws",
        httpAuthorization: { _tag: "Bearer", token: "token" },
        target,
      }),
    ),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      // Who this client is signed in as.
      RpcHttp.layerRemoteHttpClient(async () =>
        Response.json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "t3_session",
          },
          scopes: ["settings:write"],
        }),
      ),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        {} as Persistence.EnvironmentCacheStore["Service"],
      ),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const config = Atom.make<ServerConfig | null>(null);
  const ping = createTeamRelayEnvironmentAtoms(runtime, { serverConfigValueAtom: () => config });
  return { ping, registry, config };
});

const starred = (value: boolean | null, updatedAt: number) => ({
  id: "star:g:launch" as const,
  value: value === null ? null : { starred: value },
  updatedAt,
});
const docsOf = (entry: ReturnType<typeof starred>) =>
  [{ doc: "sidebar", entries: [entry] }] as const;
const snapshot = (entry: ReturnType<typeof starred>): PingStateEvent => ({
  _tag: "snapshot",
  sync: "syncing",
  docs: docsOf(entry),
});

describe("Ping state on a client", () => {
  it("shows a change made here until the server has something as new", () => {
    let synced = applyPingStateEvent(EMPTY_PING_STATE, snapshot(starred(false, 10)));
    const shown = (changes: ReadonlyArray<PingStateLocalChange>) =>
      withLocalChanges("sidebar", synced, changes)?.["star:g:launch"]?.value;
    const pending: ReadonlyArray<PingStateLocalChange> = [
      {
        update: 1,
        doc: "sidebar",
        id: "star:g:launch",
        value: { starred: true },
        savedAt: null,
        snapshot: synced.snapshot,
      },
    ];
    expect(shown(pending)).toEqual({ starred: true });

    // Saved, but the subscription hasn't caught up: no flicker back to the old value.
    const saved = saveLocalChanges(pending, 1, { doc: "sidebar", entries: [starred(true, 20)] });
    expect(shown(saved)).toEqual({ starred: true });

    // Another computer removed it afterwards, and that is newer than the saved change.
    synced = applyPingStateEvent(synced, { _tag: "changed", docs: docsOf(starred(null, 30)) });
    expect(shown(saved)).toBe(null);
  });

  it("shows a change to an imported entry as the person's own before it is saved", () => {
    const synced = applyPingStateEvent(
      EMPTY_PING_STATE,
      snapshot(starred(true, PING_STATE_IMPORTED_AT)),
    );
    const change = { update: 1, doc: "sidebar", id: "star:g:launch", savedAt: null } as const;
    const shown = withLocalChanges("sidebar", synced, [
      { ...change, value: { starred: true }, snapshot: synced.snapshot },
    ]);
    expect(shown?.["star:g:launch"]?.updatedAt).toBeGreaterThan(PING_STATE_IMPORTED_AT);
  });

  it.effect("keeps the last inbox during a relay outage and resumes after backoff", () =>
    Effect.gen(function* () {
      const away = new TeamRelayError({ reason: "unreachable", detail: "away" });
      const answers = ["first", "second"];
      const windows = yield* Queue.unbounded<string>();
      yield* followPingInbox(
        Stream.suspend(() =>
          Stream.concat(
            Stream.succeed({
              me: answers.shift()!,
              threads: [],
              activity: [],
              subscriptionId: "1",
              removed: [],
              hasMore: false,
            }),
            Stream.fail(away),
          ),
        ),
      ).pipe(
        Stream.runForEach((w) => Queue.offer(windows, "error" in w ? w.error : w.me)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(windows)).toBe("first");
      yield* TestClock.adjust("900 millis");
      expect(yield* Queue.clear(windows)).toEqual([]);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.clear(windows)).toEqual(["second"]);
    }),
  );

  it.effect("asks again after the relay went away, and keeps showing what it had", () =>
    Effect.gen(function* () {
      const answers = [
        Stream.succeed(snapshot(starred(false, 10))),
        Stream.empty,
        Stream.succeed(snapshot(starred(true, 20))),
      ];
      const away = new TeamRelayError({ reason: "unreachable", detail: "The relay is away." });
      const states = yield* Queue.unbounded<unknown>();
      yield* followPingState(
        Stream.suspend(() => Stream.concat(answers.shift() ?? Stream.never, Stream.fail(away))),
      ).pipe(
        Stream.runForEach(({ docs, sync }) =>
          Queue.offer(states, [sync, docs.sidebar?.["star:g:launch"]?.value]),
        ),
        Effect.forkScoped,
      );
      const next = Queue.take(states);
      expect(yield* next).toEqual([null, undefined]);
      expect(yield* next).toEqual(["syncing", { starred: false }]);
      expect(yield* next).toEqual(["offline", { starred: false }]);
      yield* TestClock.adjust("1 second");
      expect(yield* next).toEqual(["offline", { starred: false }]);
      yield* TestClock.adjust("2 seconds");
      expect(yield* next).toEqual(["syncing", { starred: true }]);
    }),
  );

  it.effect("tells a row only about its own entry", () =>
    Effect.gen(function* () {
      const states = yield* Queue.unbounded<ReturnType<typeof applyPingStateEvent>>();
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream: () => Stream.fromQueue(states),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const { pingEntry, pingSyncStatus } = createPingStateAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments)),
        createAtomCommandScheduler(),
        () => Atom.make(null),
      );
      const environmentId = EnvironmentId.make("desk");
      const registry = AtomRegistry.make();
      const seen: unknown[] = [];
      registry.subscribe(pingEntry(environmentId, "sidebar", "star:g:launch"), (entry) =>
        seen.push(entry),
      );
      const statuses = yield* Queue.unbounded<unknown>();
      registry.subscribe(pingSyncStatus(environmentId), (sync) =>
        Queue.offerUnsafe(statuses, sync),
      );
      const other = { ...starred(true, 15), id: "star:g:design" as const };
      const first = applyPingStateEvent(EMPTY_PING_STATE, snapshot(starred(false, 10)));
      const away = applyPingStateEvent(first, { _tag: "stopped", reason: "unreachable" });
      const back = applyPingStateEvent(away, snapshot(starred(false, 10)));
      const more = applyPingStateEvent(back, {
        _tag: "changed",
        docs: [{ doc: "sidebar", entries: [other] }],
      });
      const changed = applyPingStateEvent(more, {
        _tag: "changed",
        docs: docsOf(starred(true, 20)),
      });
      // One at a time: an atom shows only the last of what arrives together.
      for (const [state, sync] of [
        [first, "syncing"],
        [away, "offline"],
        [back, "syncing"],
        [{ ...more, sync: "offline" }, "offline"],
        [changed, "syncing"],
      ] as const) {
        yield* Queue.offer(states, state);
        expect(yield* Queue.take(statuses)).toBe(sync);
      }
      expect(seen).toEqual([
        { value: { starred: false }, updatedAt: 10 },
        { value: { starred: true }, updatedAt: 20 },
      ]);
      registry.dispose();
    }),
  );

  it.effect("waits for the notification choices, but not forever", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<PingStateEvent>();
      const { ping, registry, config } = yield* openClient({
        events: () => Stream.fromQueue(events),
        update: () => Effect.die("unused"),
      });
      const notifying = (notifications: boolean) => {
        const base = configWith(false);
        const pingFeatures = { ...base.settings.pingFeatures, notifications };
        return { ...base, settings: { ...base.settings, pingFeatures } } as ServerConfig;
      };
      registry.set(config, notifying(false));
      const seen = yield* Queue.unbounded<unknown>();
      registry.subscribe(ping.pingNotifySynced(DESK), (synced) => Queue.offerUnsafe(seen, synced), {
        immediate: true,
      });
      expect(yield* Queue.take(seen)).toBeNull();

      registry.set(config, notifying(true));
      expect(yield* Queue.take(seen)).toBe("loading");
      yield* TestClock.adjust("9 seconds");
      expect(yield* Queue.size(seen)).toBe(0);
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(seen)).toEqual({ muted: new Map(), prefs: null });

      // It came after all.
      yield* Queue.offer(events, {
        _tag: "snapshot",
        sync: "syncing",
        docs: [
          {
            doc: "sidebar",
            entries: [{ id: "mute:g:launch", value: { muted: true }, updatedAt: 1 }],
          },
          {
            doc: "notifications",
            entries: [{ id: "keywords", value: { words: ["deploy"] }, updatedAt: 1 }],
          },
        ],
      });
      yield* Queue.take(seen);
      expect(registry.get(ping.pingNotifySynced(DESK))).toEqual({
        muted: new Map([["g:launch", true]]),
        prefs: { keywords: ["deploy"] },
      });
    }),
  );

  it.effect("asks nothing more while every flag is off, until one turns on", () =>
    Effect.gen(function* () {
      const asked = yield* Queue.unbounded<string>();
      let on = false;
      const { ping, registry, config } = yield* openClient({
        events: () =>
          Stream.unwrap(
            Queue.offer(asked, on ? "on" : "off").pipe(
              Effect.as(
                on
                  ? Stream.concat(Stream.succeed(snapshot(starred(true, 10))), Stream.never)
                  : Stream.fail(new TeamRelayError({ reason: "disabled", detail: "Off." })),
              ),
            ),
          ),
        update: () => Effect.die("unused"),
      });
      registry.set(config, configWith(false));
      const seen = yield* Queue.unbounded<unknown>();
      registry.subscribe(ping.pingEntry(DESK, "sidebar", "star:g:launch"), (entry) =>
        Queue.offerUnsafe(seen, entry?.value),
      );
      registry.mount(ping.pingDocument(DESK, "sidebar"));
      expect(yield* Queue.take(asked)).toBe("off");
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.size(asked)).toBe(0);

      on = true;
      registry.set(config, configWith(true));
      expect(yield* Queue.take(seen)).toEqual({ starred: true });
      expect(yield* Queue.take(asked)).toBe("on");
      // Another setting changing doesn't start over.
      registry.set(config, configWith(true));
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(asked)).toBe(0);
    }),
  );

  it.effect("rereads a draft after another computer wins a discard", () =>
    Effect.gen(function* () {
      let version = 7;
      const id = "g:general";
      const { ping, registry } = yield* openClient({
        events: () =>
          Stream.concat(
            Stream.succeed<PingStateEvent>({
              _tag: "snapshot",
              sync: "syncing",
              docs: [
                {
                  doc: "drafts",
                  entries: [
                    {
                      id,
                      updatedAt: version,
                      value: { updatedAt: version, text: "draft " + version, attachments: [] },
                    },
                  ],
                },
              ],
            }),
            Stream.never,
          ),
        update: () =>
          Effect.fail(new TeamRelayError({ reason: "conflict", detail: "It changed." })),
      });
      const row = ping.pingEntry(DESK, "drafts", id);
      const seen = yield* Queue.unbounded<string>();
      const documents: unknown[] = [];
      registry.subscribe(ping.pingDocument(DESK, "drafts"), (doc) => documents.push(doc));
      registry.subscribe(row, (entry) => {
        if (entry) Queue.offerUnsafe(seen, entry.value.text);
      });
      expect(yield* Queue.take(seen)).toBe("draft 7");
      version = 9;
      yield* Effect.flip(
        ping.updatePingState.run(registry, {
          environmentId: DESK,
          input: {
            doc: "drafts",
            changes: [{ id, expectedUpdatedAt: 7, value: null }],
          },
        }),
      );
      // Rolling back the optimistic discard restores the previous text until the fresh snapshot.
      expect(yield* Queue.take(seen)).toBe("draft 7");
      expect(yield* Queue.take(seen)).toBe("draft 9");
      expect(documents.slice(1)).not.toContain(null);
    }),
  );

  it.effect("goes back to the last saved value when an edit is refused", () =>
    Effect.gen(function* () {
      const ready = yield* Queue.unbounded<void>();
      const answers = [
        Effect.succeed({ doc: "sidebar", entries: [starred(true, 20)] }),
        Effect.fail(new TeamRelayError({ reason: "conflict", detail: "It changed." })),
      ];
      // The subscription never gets to tell what was saved.
      const { ping, registry } = yield* openClient({
        events: () => Stream.concat(Stream.succeed(snapshot(starred(false, 10))), Stream.never),
        update: () => answers.shift() ?? Effect.die("unexpected"),
      });
      const row = ping.pingEntry(DESK, "sidebar", "star:g:launch");
      const seen: unknown[] = [];
      registry.subscribe(row, (entry) => {
        seen.push(entry);
        if (seen.length === 1) Queue.offerUnsafe(ready, undefined);
      });
      yield* Queue.take(ready);
      const edit = (value: boolean | null) =>
        ping.updatePingState.run(registry, {
          environmentId: DESK,
          input: {
            doc: "sidebar",
            changes: [{ id: "star:g:launch", value: value === null ? null : { starred: value } }],
          },
        });
      yield* edit(true);
      expect(registry.get(row)).toEqual({ value: { starred: true }, updatedAt: 20 });
      // However long that takes.
      yield* TestClock.adjust("1 hour");
      expect(registry.get(row)).toEqual({ value: { starred: true }, updatedAt: 20 });
      expect((yield* Effect.flip(edit(null))) as unknown).toMatchObject({ reason: "conflict" });
      // The refused removal showed in between.
      expect(seen).toContain(null);
      expect(registry.get(row)).toEqual({ value: { starred: true }, updatedAt: 20 });
    }),
  );

  it.effect("asks for the overview again when the sidebar is switched on or off", () =>
    Effect.gen(function* () {
      const asked = yield* Queue.unbounded<void>();
      const { ping, registry, config } = yield* openClient({
        events: () => Stream.never,
        update: () => Effect.die("unexpected"),
        overview: () =>
          Queue.offer(asked, undefined).pipe(
            Effect.as({
              me: "a".repeat(64),
              people: [],
              channels: [],
              confidentialPeers: [],
              confidentialMode: false,
            }),
          ),
      });
      registry.set(config, configWith(false));
      const answers = yield* Queue.unbounded<void>();
      registry.subscribe(ping.chatOverview({ environmentId: DESK, input: {} }), (result) => {
        if (result._tag === "Success" && !result.waiting) Queue.offerUnsafe(answers, undefined);
      });
      yield* Queue.take(answers);
      // Any other change of the settings says nothing about the times in it.
      registry.set(config, configWith(false));
      for (const on of [true, false]) {
        registry.set(config, configWith(on));
        yield* Queue.take(answers);
      }
      expect(yield* Queue.size(asked)).toBe(3);
    }),
  );

  it.effect("shows of an import only what the server says it kept", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<PingStateEvent>();
      const { ping, registry } = yield* openClient({
        events: () => Stream.fromQueue(events),
        // Removed on another computer, which this client hasn't heard yet.
        update: () => Effect.succeed({ doc: "sidebar", entries: [starred(null, 10)] }),
      });
      const row = ping.pingEntry(DESK, "sidebar", "star:g:launch");
      const seen = yield* Queue.unbounded<unknown>();
      registry.subscribe(row, (entry) => Queue.offerUnsafe(seen, entry));
      yield* ping.updatePingState.run(registry, {
        environmentId: DESK,
        input: {
          doc: "sidebar",
          import: true,
          changes: [{ id: "star:g:launch", value: { starred: true } }],
        },
      });
      yield* Queue.offer(events, snapshot(starred(false, 20)));
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: false }, updatedAt: 20 });
    }),
  );

  it.effect("lets go of a saved edit once the server tells everything anew", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<PingStateEvent>();
      const { ping, registry } = yield* openClient({
        events: () => Stream.fromQueue(events),
        update: () => Effect.succeed({ doc: "sidebar", entries: [starred(true, 20)] }),
      });
      const row = ping.pingEntry(DESK, "sidebar", "star:g:launch");
      const seen = yield* Queue.unbounded<unknown>();
      registry.subscribe(row, (entry) => Queue.offerUnsafe(seen, entry));
      yield* Queue.offer(events, snapshot(starred(false, 10)));
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: false }, updatedAt: 10 });
      yield* ping.updatePingState.run(registry, {
        environmentId: DESK,
        input: {
          doc: "sidebar",
          changes: [{ id: "star:g:launch", value: { starred: true } }],
        },
      });
      // At once, then as saved.
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: true }, updatedAt: 10 });
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: true }, updatedAt: 20 });

      // That computer is on another relay now, where this person has nothing.
      yield* Queue.offer(events, {
        _tag: "snapshot",
        sync: "syncing",
        docs: [{ doc: "sidebar", entries: [] }],
      });
      expect(yield* Queue.take(seen)).toBe(null);
    }),
  );

  it.effect("doesn't show an edit on another relay when its save is confirmed late", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<PingStateEvent>();
      const asked = yield* Deferred.make<void>();
      const confirmed = yield* Deferred.make<void>();
      const { ping, registry } = yield* openClient({
        events: () => Stream.fromQueue(events),
        update: () =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(confirmed)),
            Effect.as({ doc: "sidebar" as const, entries: [starred(true, 20)] }),
          ),
      });
      const row = ping.pingEntry(DESK, "sidebar", "star:g:launch");
      const seen = yield* Queue.unbounded<unknown>();
      registry.subscribe(row, (entry) => Queue.offerUnsafe(seen, entry));
      yield* Queue.offer(events, snapshot(starred(false, 10)));
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: false }, updatedAt: 10 });
      const saving = yield* Effect.forkChild(
        ping.updatePingState.run(registry, {
          environmentId: DESK,
          input: {
            doc: "sidebar",
            changes: [{ id: "star:g:launch", value: { starred: true } }],
          },
        }),
      );
      yield* Deferred.await(asked);
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: true }, updatedAt: 10 });

      yield* Queue.offer(events, {
        _tag: "snapshot",
        sync: "syncing",
        docs: [{ doc: "sidebar", entries: [] }],
      });
      expect(yield* Queue.take(seen)).toEqual({ value: { starred: true }, updatedAt: 0 });
      yield* Deferred.succeed(confirmed, undefined);
      yield* Fiber.join(saving);
      expect(registry.get(row)).toBe(null);
    }),
  );
});

it.effect("reports a failed first inbox load and keeps retrying", () =>
  Effect.gen(function* () {
    const away = new TeamRelayError({ reason: "unreachable", detail: "Relay connection lost." });
    let first = true;
    const seen = yield* Queue.unbounded<unknown>();
    yield* followPingInbox(
      Stream.suspend(() => {
        if (first) {
          first = false;
          return Stream.fail(away);
        }
        return Stream.succeed({
          me: "back",
          activity: [],
          threads: [],
          subscriptionId: "new",
          hasMore: false,
          removed: [],
        });
      }),
    ).pipe(
      Stream.runForEach((value) => Queue.offer(seen, value)),
      Effect.forkScoped,
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.clear(seen)).toMatchObject([{ error: away.detail }, { me: "back" }]);
  }),
);
