import { describe, expect, it } from "@effect/vitest";
import {
  pingStateValue,
  type PingStateDocument,
  type PingStateDocumentEntries,
  type PingStateEvent,
  type PingStateUpdate,
} from "@t3tools/contracts/pingState";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  ALICE_KEY,
  ALICE_LAPTOP,
  ALICE,
  ALICE_LAPTOP_KEY,
  bobConnection,
  CAROL,
  CAROL_KEY,
  makeFakeRelay,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import { KIND, nip44ConversationKey, nip44Encrypt, signEvent, tagValue } from "../nostr.ts";
import {
  entriesOf,
  newerEntries,
  withEntries,
  type PingDocument,
  type RawEntry,
} from "./pingDocuments.ts";
import * as PingState from "./PingState.ts";

import { openComputer } from "./PingScheduled.testkit.ts";

const idsIn = (docs: ReadonlyArray<PingStateDocumentEntries>) =>
  docs.flatMap((doc) => doc.entries.map((entry) => entry.id));

/** Waits until one of this computer's documents holds `id`, as a client would see it. */
const watch = Effect.fnUntraced(function* (ping: PingState.PingState["Service"]) {
  const events = yield* Queue.unbounded<PingStateEvent>();
  yield* ping.changes.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (doc: PingStateDocument, id: string): Effect.Effect<unknown> =>
    Queue.take(events).pipe(
      Effect.flatMap((event) => {
        const entry = ("docs" in event ? event.docs : [])
          .filter((item) => item.doc === doc)
          .flatMap((item): ReadonlyArray<{ id: string; value: unknown }> => item.entries)
          .find((item) => item.id === id);
        return entry ? Effect.succeed(entry.value) : until(doc, id);
      }),
    );
  // The snapshot: this computer is connected and listening.
  const snapshot = yield* Queue.take(events);
  return { until, ids: "docs" in snapshot ? idsIn(snapshot.docs) : [] };
});

/** Time as computers have it: what one timer sets off is done before the next one is due. */
const pass = Effect.fnUntraced(function* (duration: Duration.Input) {
  const total = Duration.toMillis(duration);
  const step = Math.max(1_000, total / 500);
  for (let passed = 0; passed < total; passed += step) {
    yield* Effect.repeat(Effect.yieldNow, { times: 50 });
    yield* TestClock.adjust(Math.min(step, total - passed));
  }
  yield* Effect.repeat(Effect.yieldNow, { times: 50 });
});

const withRelay = <A, E, R>(
  options: Parameters<typeof makeFakeRelay>[0],
  body: (fake: FakeRelay) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeRelay(options);
    yield* TestClock.setTime(NOW * 1000);
    return yield* body(fake);
  });

const section = (name: string, order: number) => ({ name, order });
const setSection = (id: string, name = id) =>
  ({
    doc: "sidebar",
    changes: [{ id: `section:${id}`, value: section(name, 1) }],
  }) as const satisfies PingStateUpdate;
const draft = (id: string, text = "hi") =>
  ({
    doc: "drafts",
    changes: [{ id, value: { text, attachments: [], updatedAt: NOW } }],
  }) as const satisfies PingStateUpdate;

const appDataBy = (fake: FakeRelay, pubkey: string) =>
  fake.events.filter(
    (event) =>
      event.kind === KIND.appData &&
      event.pubkey === pubkey &&
      !tagValue(event, "d")?.includes("/hello/"),
  );
const hellosBy = (fake: FakeRelay, pubkey: string) =>
  fake.events.filter(
    (event) => event.pubkey === pubkey && tagValue(event, "d")?.includes("/hello/"),
  );
/** One of Alice's computers saying what it holds in its sidebar, without running it. */
const publishSidebar = Effect.fnUntraced(function* (
  fake: FakeRelay,
  key: Uint8Array,
  created_at: number,
  entries: ReadonlyArray<readonly [id: string, updatedAt: number, value: unknown]>,
) {
  const connection = yield* bobConnection(fake, key);
  yield* connection.publish(
    signEvent(key, {
      kind: KIND.appData,
      tags: [["d", `thehub/ping/sidebar/0/${ALICE}`]],
      created_at,
      content: nip44Encrypt(JSON.stringify({ v: 1, entries }), nip44ConversationKey(key, ALICE)),
    }),
  );
});
/** A third computer of Alice's. */
const TOWER_KEY = CAROL_KEY;
const TOWER = CAROL;

describe("merging Ping state", () => {
  const entry = (value: unknown, updatedAt: number): RawEntry => ({ value, updatedAt });
  const mergeAll = (...sides: ReadonlyArray<Record<string, RawEntry>>) => {
    let held: PingDocument = new Map();
    for (const side of sides) {
      const newer = newerEntries("later", held, Object.entries(side));
      held = withEntries("later", held, newer).document;
    }
    return Object.fromEntries(entriesOf(held));
  };

  it("ends the same whichever order computers hear from each other", () => {
    const item = (text: string) => ({ text, state: "in_progress", createdAt: 1 });
    const a = {
      edited: entry(item("a"), 1),
      removed: entry(null, 5),
      tie: entry(item("a"), 3),
      onlyA: entry(item("a"), 1),
    };
    const b = {
      edited: entry(item("b"), 2),
      removed: entry(item("b"), 4),
      tie: entry(item("b"), 3),
      onlyB: entry(item("b"), 1),
    };
    const c = { edited: entry(item("c"), 1), tie: entry(null, 3) };
    const expected = {
      edited: b.edited,
      removed: a.removed,
      // All in the same millisecond: the greater JSON text, so an item beats its removal.
      tie: b.tie,
      onlyA: a.onlyA,
      onlyB: b.onlyB,
    };
    for (const order of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
      [a, b, a, c, b],
    ])
      expect(mergeAll(...order)).toEqual(expected);
  });
});

describe("PingState", () => {
  it.effect("replaces nothing on the relay before it could read what was there", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY);
          yield* ping.update(setSection("work"));
          yield* pass("1 second");
        }).pipe(Effect.scoped);
        const sent = appDataBy(fake, ALICE).length;
        expect(sent).toBeGreaterThan(0);

        // Installed again, so only the relay has the section, and the relay doesn't answer.
        fake.setRefuseQuery((filters) =>
          filters.some(({ kinds, limit }) => limit !== 0 && `${kinds}` === `${KIND.appData}`)
            ? "error: too busy"
            : null,
        );
        const desktop = yield* openComputer(fake, ALICE_KEY);
        yield* desktop.ping.update(setSection("home"));
        yield* pass("10 seconds");
        expect(appDataBy(fake, ALICE)).toHaveLength(sent);

        const onDesktop = yield* watch(desktop.ping);
        fake.setRefuseQuery(undefined);
        yield* pass("1 minute");
        yield* onDesktop.until("sidebar", "section:work");
        yield* pass("1 second");
        const both = ["section:home", "section:work"];
        expect(Object.keys(yield* desktop.ping.read("sidebar")).sort()).toEqual(both);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        expect((yield* watch(laptop.ping)).ids.sort()).toEqual(both);
      }),
    ),
  );

  it.effect.each([
    { first: "the removal", removedAt: 20, heldAt: 10 },
    { first: "the item", removedAt: 10, heldAt: 20 },
  ])("keeps an old removal while a computer still has the item, reading $first first", (order) =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        fake.people.set(TOWER, fake.people.get(ALICE)!);
        const files = new Map<string, Uint8Array>();
        // Each time the desktop starts, and until it sent what it had to.
        const sidebar = Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
          const entries = yield* ping.read("sidebar");
          yield* pass("1 second");
          return entries;
        }).pipe(Effect.scoped);
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
          yield* ping.update(setSection("work"));
          yield* pass("1 second");
        }).pipe(Effect.scoped);
        const made = NOW * 1000;
        const item = ["section:work", made, section("work", 1)] as const;
        const removal = ["section:work", made + 1, null] as const;
        const day = 24 * 60 * 60;
        // The relay tells the newest event first.
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW + order.removedAt, [removal]);
        yield* publishSidebar(fake, TOWER_KEY, NOW + order.heldAt, [item]);
        yield* TestClock.setTime((NOW + 181 * day) * 1000);
        for (let start = 0; start < 3; start++)
          expect((yield* sidebar)["section:work"]).toMatchObject({ value: null });

        // Once no computer has the item any more, the removal has done its work.
        yield* publishSidebar(fake, TOWER_KEY, NOW + 181 * day, [removal]);
        expect(yield* sidebar).toEqual({});
        yield* publishSidebar(fake, TOWER_KEY, NOW + 182 * day, []);
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW + 182 * day, []);
        expect(yield* sidebar).toEqual({});
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        expect((yield* watch(laptop.ping)).ids).toEqual([]);
      }),
    ),
  );

  it.effect("finds a new computer that only listens, without a channel to see it in", () =>
    withRelay({ checkLevels: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY);
        yield* watch(desktop.ping);
        yield* desktop.ping.update(setSection("work"));
        yield* pass("1 second");

        fake.people.set(ALICE_LAPTOP, fake.people.get(ALICE)!);
        const files = new Map<string, Uint8Array>();
        yield* Effect.gen(function* () {
          // The desktop hears of it even when they have different features on.
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY, {
            files,
            features: { notifications: true, drafts: true },
          });
          const onLaptop = yield* watch(laptop.ping);
          expect(onLaptop.ids).toEqual([]);
          expect(yield* onLaptop.until("sidebar", "section:work")).toEqual(section("work", 1));
        }).pipe(Effect.scoped);
        expect(hellosBy(fake, ALICE_LAPTOP)).toHaveLength(1);
        // Once is enough: the relay keeps every event.
        yield* watch((yield* openComputer(fake, ALICE_LAPTOP_KEY, { files })).ping);
        yield* pass("1 second");
        expect(hellosBy(fake, ALICE_LAPTOP)).toHaveLength(1);
      }),
    ),
  );

  it.effect("stops connecting once the last flag is off, even with something unsent", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, settings } = yield* openComputer(fake, ALICE_KEY, {
          features: { drafts: true },
        });
        const turn = (drafts: boolean) => settings.updateSettings({ pingFeatures: { drafts } });
        yield* ping.update(draft("g:launch"));
        yield* turn(false);
        yield* pass("1 second");
        let attempts = fake.connectionAttempts();
        yield* fake.drop(ALICE);
        yield* pass("10 minutes");
        expect(fake.connectionAttempts()).toBe(attempts);

        // And when it was already trying to connect again.
        fake.setRefuseAppData(() => "rate-limited: slow down");
        yield* turn(true);
        yield* ping.update(draft("g:launch", "more"));
        fake.setUnreachable(true);
        attempts = fake.connectionAttempts();
        yield* fake.drop(ALICE);
        yield* pass("10 seconds");
        expect(fake.connectionAttempts()).toBeGreaterThan(attempts);
        yield* turn(false);
        yield* pass("1 second");
        attempts = fake.connectionAttempts();
        yield* pass("10 minutes");
        expect(fake.connectionAttempts()).toBe(attempts);

        // Turned on again, what was left is sent, with nobody looking.
        expect(appDataBy(fake, ALICE)).toEqual([]);
        fake.setRefuseAppData(undefined);
        fake.setUnreachable(false);
        yield* turn(true);
        yield* pass("2 minutes");
        yield* fake.next((event) => event.kind === KIND.appData);
      }),
    ),
  );

  it.effect("sends a saved edit however long the relay is away, with nobody looking", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const files = new Map<string, Uint8Array>();
        // One event for each edit: what goes to the laptop, not to this computer itself.
        const sent = fake.next(
          (event) => tagValue(event, "d") === `thehub/ping/sidebar/0/${ALICE_LAPTOP}`,
        );
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
          fake.setRefuseAppData(() => "rate-limited: slow down");
          yield* ping.update(setSection("work"));
          yield* pass("5 seconds");
          // It connects again, can't read, and loses that connection too.
          fake.setRefuseQuery(() => "error: too busy");
          yield* fake.drop(ALICE);
          yield* pass("10 seconds");
          fake.setUnreachable(true);
          yield* fake.drop(ALICE);
          yield* pass("3 hours");
          fake.setRefuseAppData(undefined);
          fake.setRefuseQuery(undefined);
          fake.setUnreachable(false);
          yield* pass("2 minutes");
          yield* sent;

          fake.setRefuseAppData(() => "rate-limited: slow down");
          yield* ping.update(setSection("home"));
          yield* pass("5 seconds");
        }).pipe(Effect.scoped);
        // Nor does it take someone opening Ping after this computer restarts.
        fake.setRefuseAppData(undefined);
        yield* openComputer(fake, ALICE_KEY, { files });
        yield* pass("2 minutes");
        yield* sent;
      }),
    ),
  );

  it.effect("listens again after the relay closed that, and reads what it missed", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping } = yield* openComputer(fake, ALICE_KEY);
        const { until } = yield* watch(ping);
        const item = (id: string) => [`section:${id}`, NOW * 1000, section(id, 1)] as const;
        const connections = fake.connectionAttempts();
        let asked = 0;
        fake.setRefuseQuery((filters) => {
          const listening = filters.some((filter) => filter.limit === 0);
          if (listening) asked++;
          return listening ? "error: too many subscriptions" : null;
        });
        yield* fake.closeSubscriptions(ALICE, "ping-state");
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [item("work")]);
        yield* pass("10 minutes");
        yield* until("sidebar", "section:work");
        // Refused every time, it asks less and less.
        expect(asked).toBeGreaterThan(2);
        expect(asked).toBeLessThan(50);

        fake.setRefuseQuery(undefined);
        yield* pass("2 minutes");
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW + 1, [item("work"), item("home")]);
        yield* until("sidebar", "section:home");
        // All of it on the connection that chat uses too; the laptop opened two.
        expect(fake.connectionAttempts()).toBe(connections + 2);
      }),
    ),
  );

  it.effect("reads what a feature missed when the relay closed its first subscription", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, settings } = yield* openComputer(fake, ALICE_KEY, {
          features: { drafts: true },
        });
        yield* watch(ping);
        yield* pass("1 second");
        let refused = false;
        fake.setRefuseQuery((filters) => {
          const listening = filters.some(
            ({ kinds, limit }) => limit === 0 && `${kinds}` === `${KIND.appData}`,
          );
          if (!listening || refused) return null;
          refused = true;
          return "error: too many subscriptions";
        });
        yield* settings.updateSettings({ pingFeatures: { sidebar: true } });
        // Long enough to read what is there, not to listen again.
        yield* Effect.repeat(Effect.yieldNow, { times: 500 });
        expect(refused).toBe(true);
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [
          ["section:work", NOW * 1000, section("work", 1)],
        ]);
        yield* pass("2 minutes");
        expect(Object.keys(yield* ping.read("sidebar"))).toEqual(["section:work"]);
      }),
    ),
  );

  it.effect("takes in a change again after this computer couldn't save it", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        let full = false;
        const { ping } = yield* openComputer(fake, ALICE_KEY, { isDiskFull: () => full });
        yield* watch(ping);
        yield* pass("1 second");
        full = true;
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [
          ["section:work", NOW * 1000, section("work", 1)],
        ]);
        yield* pass("5 seconds");
        expect(yield* ping.read("sidebar")).toEqual({});
        full = false;
        yield* pass("2 minutes");
        expect(Object.keys(yield* ping.read("sidebar"))).toEqual(["section:work"]);
      }),
    ),
  );

  it.effect("shares one new connection with chat after the relay dropped both", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, chat } = yield* openComputer(fake, ALICE_KEY);
        const { until } = yield* watch(ping);
        const refreshed = yield* Queue.unbounded<unknown>();
        yield* chat.subscribe({ conversation: null }, { present: true }).pipe(
          Stream.runForEach((event) =>
            event._tag === "overviewChanged" && event.people
              ? Queue.offer(refreshed, event)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* pass("1 second");
        yield* Queue.clear(refreshed);
        const connections = fake.connectionAttempts();
        yield* fake.drop(ALICE);
        yield* pass("5 seconds");
        yield* Queue.take(refreshed);
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [
          ["section:work", NOW * 1000, section("work", 1)],
        ]);
        yield* until("sidebar", "section:work");
        yield* pass("5 minutes");
        // The laptop's own connection is the other one.
        expect(fake.connectionAttempts()).toBe(connections + 2);
      }),
    ),
  );

  it.effect("goes along with someone who is looking when the relay's address changes", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, chat, settings } = yield* openComputer(fake, ALICE_KEY);
        const { until } = yield* watch(ping);
        yield* settings.updateSettings({ teamRelayUrl: `${RELAY_URL}moved` });
        // Chat closes the old connection itself, which that connection doesn't tell.
        yield* chat.overview;
        yield* pass("2 seconds");
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [
          ["section:work", NOW * 1000, section("work", 1)],
        ]);
        yield* until("sidebar", "section:work");
      }),
    ),
  );

  it.effect("says hello once when a feature turns on before the first hello got through", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, settings } = yield* openComputer(fake, ALICE_KEY, {
          features: { drafts: true },
        });
        fake.setRefuseAppData(() => "rate-limited: slow down");
        yield* watch(ping);
        yield* settings.updateSettings({ pingFeatures: { later: true } });
        yield* pass("5 seconds");
        fake.setRefuseAppData(undefined);
        yield* pass("5 minutes");
        expect(hellosBy(fake, ALICE)).toHaveLength(1);
      }),
    ),
  );

  it.effect.each(["explicit read", "first visit"])(
    "a first Threads visit loses to an older %s on another computer",
    (source) =>
      withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
        Effect.gen(function* () {
          const desktop = yield* openComputer(fake, ALICE_KEY);
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
          yield* watch(desktop.ping);
          yield* watch(laptop.ping);
          const mark = { id: "prefs", value: { readAt: 1000 } } as const;
          const baseline = {
            doc: "threads",
            import: true,
            changes: [{ id: "prefs", value: { readAt: 2000 }, expectedUpdatedAt: null }],
          } as const;
          const prior = source === "first visit" ? baseline : { doc: "threads" as const };
          yield* desktop.ping.update({ ...prior, changes: [mark] });
          const first = yield* laptop.ping.update(baseline);
          expect.soft(first.entries[0]?.updatedAt).toBe(1);
          yield* pass("5 seconds");
          for (const { ping } of [desktop, laptop]) {
            expect((yield* ping.read("threads")).prefs).toMatchObject(mark);
            yield* ping.update(baseline);
            expect((yield* ping.read("threads")).prefs).toMatchObject(mark);
          }
        }),
      ),
  );

  it.effect("keeps what two of a person's computers each changed", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        const onDesktop = yield* watch(desktop.ping);
        const onLaptop = yield* watch(laptop.ping);

        yield* desktop.ping.update({
          doc: "sidebar",
          changes: [{ id: "section:work", value: section("Secret project", 1) }],
        });
        yield* laptop.ping.update({
          doc: "sidebar",
          changes: [{ id: "section:home", value: section("Home", 2) }],
        });
        yield* onDesktop.until("sidebar", "section:work");
        yield* onLaptop.until("sidebar", "section:home");
        yield* pass("1 second");
        yield* onDesktop.until("sidebar", "section:home");
        yield* onLaptop.until("sidebar", "section:work");

        const read = yield* desktop.ping.read("sidebar");
        expect(read).toEqual(yield* laptop.ping.read("sidebar"));
        expect(Object.keys(read).sort()).toEqual(["section:home", "section:work"]);
        expect(pingStateValue(read, "section:home")?.name).toBe("Home");
        // The relay stores only ciphertext.
        expect(fake.events.some((event) => event.content.includes("Secret project"))).toBe(false);

        // A removal beats the other computer's older value.
        yield* pass("1 second");
        yield* laptop.ping.update({
          doc: "sidebar",
          changes: [{ id: "section:work", value: null }],
        });
        yield* pass("1 second");
        expect(yield* onDesktop.until("sidebar", "section:work")).toBe(null);
      }),
    ),
  );

  it.effect("sends everything to a computer that signs in later and only listens", () =>
    withRelay({ checkLevels: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const alice = yield* bobConnection(fake, ALICE_KEY);
        yield* alice.publish(
          signEvent(ALICE_KEY, {
            kind: KIND.groupCreate,
            tags: [["h", "launch"]],
            created_at: NOW,
            content: "",
          }),
        );
        const desktop = yield* openComputer(fake, ALICE_KEY);
        yield* watch(desktop.ping);
        yield* desktop.ping.update(setSection("work"));
        yield* pass("1 second");

        fake.people.set(ALICE_LAPTOP, fake.people.get(ALICE)!);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        const onLaptop = yield* watch(laptop.ping);
        expect(onLaptop.ids).toEqual([]);
        // The relay lists a new key in every channel of its person.
        yield* fake.addMember("launch", "p-alice");
        expect(yield* onLaptop.until("sidebar", "section:work")).toEqual(section("work", 1));
      }),
    ),
  );

  it.effect("sends again after the relay was too busy, without another edit", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        const onLaptop = yield* watch(laptop.ping);
        fake.setRefuseAppData(() => "rate-limited: slow down");
        yield* desktop.ping.update(setSection("work"));
        yield* pass("2 seconds");
        expect(appDataBy(fake, ALICE)).toEqual([]);
        fake.setRefuseAppData(undefined);
        yield* pass("2 seconds");
        expect(yield* onLaptop.until("sidebar", "section:work")).toEqual(section("work", 1));

        // Nor does it take someone looking at Ping there once the connection is gone.
        fake.setRefuseAppData(() => "error: could not store event");
        yield* desktop.ping.update(setSection("home"));
        yield* pass("2 seconds");
        yield* fake.drop(ALICE);
        fake.setRefuseAppData(undefined);
        yield* pass("2 seconds");
        expect(yield* onLaptop.until("sidebar", "section:home")).toEqual(section("home", 1));
      }),
    ),
  );

  it.effect("passes on what another computer couldn't deliver, and only on a new connection", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        fake.people.set(TOWER, fake.people.get(ALICE)!);
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const onDesktop = yield* watch(desktop.ping);
        yield* desktop.ping.update(setSection("home"));
        yield* pass("1 second");
        const sent = appDataBy(fake, ALICE).length;

        // The laptop goes away before it reached the tower.
        fake.setRefuseAppData((event) =>
          event.pubkey === ALICE_LAPTOP && tagValue(event, "d")?.endsWith(TOWER)
            ? "error: could not store event"
            : null,
        );
        yield* Effect.gen(function* () {
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
          yield* laptop.ping.update(setSection("work"));
          yield* pass("1 second");
        }).pipe(Effect.scoped);
        yield* onDesktop.until("sidebar", "section:work");
        yield* pass("20 seconds");
        expect(appDataBy(fake, ALICE)).toHaveLength(sent);

        yield* fake.drop(ALICE);
        yield* watch(desktop.ping);
        const tower = yield* openComputer(fake, TOWER_KEY);
        const onTower = yield* watch(tower.ping);
        if (!onTower.ids.includes("section:work"))
          expect(yield* onTower.until("sidebar", "section:work")).toEqual(section("work", 1));
      }),
    ),
  );

  it.effect("replaces its own newer event after losing its files and some time", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY);
          yield* ping.update(setSection("work"));
          yield* pass("1 second");
        }).pipe(Effect.scoped);
        yield* TestClock.setTime((NOW - 3600) * 1000);
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY);
          yield* ping.update(setSection("home"));
          yield* pass("1 second");
        }).pipe(Effect.scoped);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        expect((yield* watch(laptop.ping)).ids.sort()).toEqual(["section:home", "section:work"]);
      }),
    ),
  );

  it.effect("stops syncing a document while its flag is off", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        const onDesktop = yield* watch(desktop.ping);
        const onLaptop = yield* watch(laptop.ping);
        yield* desktop.ping.update(draft("g:launch", "from the desktop"));
        yield* desktop.settings.updateSettings({ pingFeatures: { drafts: false } });
        yield* pass("20 seconds");
        expect(appDataBy(fake, ALICE)).toEqual([]);
        yield* laptop.ping.update(draft("g:design", "from the laptop"));
        yield* pass("20 seconds");

        yield* desktop.settings.updateSettings({ pingFeatures: { drafts: true } });
        yield* onDesktop.until("drafts", "g:design");
        yield* onLaptop.until("drafts", "g:launch");
        expect(Object.keys(yield* desktop.ping.read("drafts")).sort()).toEqual([
          "g:design",
          "g:launch",
        ]);
      }),
    ),
  );

  it.effect("sends a draft while someone keeps typing", () =>
    withRelay({ checkLevels: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping } = yield* openComputer(fake, ALICE_KEY);
        for (const text of ["a", "ab", "abc", "abcd", "abcde"]) {
          yield* ping.update(draft("g:launch", text));
          yield* pass("2 seconds");
        }
        yield* fake.next((event) => event.kind === KIND.appData);
        expect(appDataBy(fake, ALICE)).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "keeps everything when two computers' changes don't fit together, and syncs once they do",
    () =>
      withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
        Effect.gen(function* () {
          const desktop = yield* openComputer(fake, ALICE_KEY);
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
          const onDesktop = yield* watch(desktop.ping);
          const onLaptop = yield* watch(laptop.ping);
          fake.setRefuseAppData((event) =>
            event.pubkey === ALICE_LAPTOP ? "rate-limited: slow down" : null,
          );
          yield* laptop.ping.update(setSection("home", "h".repeat(40_000)));
          yield* desktop.ping.update(setSection("work", "w".repeat(40_000)));
          yield* pass("1 second");
          yield* onLaptop.until("sidebar", "section:work");
          fake.setRefuseAppData(undefined);

          // The laptop has both now: too much to send, or to add to, but nothing is lost.
          const more = yield* Effect.flip(laptop.ping.update(setSection("more")));
          expect(more.reason).toBe("too-large");
          yield* laptop.ping.update(setSection("home", "h".repeat(39_000)));
          yield* pass("1 minute");
          expect(Object.keys(yield* laptop.ping.read("sidebar")).sort()).toEqual([
            "section:home",
            "section:work",
          ]);
          expect(appDataBy(fake, ALICE_LAPTOP)).toEqual([]);

          yield* desktop.ping.update({
            doc: "sidebar",
            changes: [{ id: "section:work", value: null }],
          });
          yield* pass("1 second");
          expect(yield* onLaptop.until("sidebar", "section:work")).toBe(null);
          yield* pass("1 second");
          expect(yield* onDesktop.until("sidebar", "section:home")).toEqual(
            section("h".repeat(39_000), 1),
          );
        }),
      ),
  );

  it.effect("drops confidential drafts another computer sent", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping } = yield* openComputer(fake, ALICE_KEY);
        const { until } = yield* watch(ping);
        const laptop = yield* bobConnection(fake, ALICE_LAPTOP_KEY);
        const value = draft("g:launch").changes[0].value;
        const content = JSON.stringify({
          v: 1,
          entries: [
            [`c:${"b".repeat(64)}`, NOW, value],
            ["g:launch", NOW, value],
          ],
        });
        yield* laptop.publish(
          signEvent(ALICE_LAPTOP_KEY, {
            kind: KIND.appData,
            tags: [["d", `thehub/ping/drafts/0/${ALICE}`]],
            created_at: NOW,
            content: nip44Encrypt(content, nip44ConversationKey(ALICE_LAPTOP_KEY, ALICE)),
          }),
        );
        yield* until("drafts", "g:launch");
        expect(Object.keys(yield* ping.read("drafts"))).toEqual(["g:launch"]);
      }),
    ),
  );

  it.effect("changes nothing when one entry isn't what the caller last saw", () =>
    withRelay({ checkLevels: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping } = yield* openComputer(fake, ALICE_KEY);
        const claim = (expectedUpdatedAt: number | null, text: string) =>
          ping.update({
            doc: "drafts",
            changes: [
              { ...draft("g:other", text).changes[0] },
              { ...draft("g:launch", text).changes[0], expectedUpdatedAt },
            ],
          });
        const first = (yield* claim(null, "one")).entries[1]!.updatedAt;
        for (const wrong of [null, first - 1])
          expect((yield* Effect.flip(claim(wrong, "two"))).reason).toBe("conflict");
        const texts = Effect.map(ping.read("drafts"), (entries) => [
          pingStateValue(entries, "g:other")?.text,
          pingStateValue(entries, "g:launch")?.text,
        ]);
        expect(yield* texts).toEqual(["one", "one"]);
        yield* claim(first, "two");
        expect(yield* texts).toEqual(["two", "two"]);
        // Removed counts as not there.
        yield* ping.update({ doc: "drafts", changes: [{ id: "g:launch", value: null }] });
        yield* claim(null, "three");
        expect(yield* texts).toEqual(["three", "three"]);
      }),
    ),
  );

  it.effect("lets an import give way to all a person set or removed, before or after it", () =>
    withRelay({ checkLevels: true, laptops: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        // The laptop has renamed one section and removed another, a month ago.
        const then = (NOW - 30 * 24 * 60 * 60) * 1000;
        yield* publishSidebar(fake, ALICE_LAPTOP_KEY, NOW, [
          ["section:work", then, section("Team", 1)],
          ["section:home", then, null],
        ]);
        fake.setRefuseQuery((filters) =>
          filters.some(({ kinds, limit }) => limit !== 0 && `${kinds}` === `${KIND.appData}`)
            ? "error: too busy"
            : null,
        );
        const desktop = yield* openComputer(fake, ALICE_KEY);
        yield* watch(desktop.ping);
        const names = Effect.fnUntraced(function* (ping: PingState.PingState["Service"]) {
          const read = yield* ping.read("sidebar");
          return ["work", "home", "misc"].map(
            (id) => pingStateValue(read, `section:${id}`)?.name ?? null,
          );
        });
        const bringIn = desktop.ping.update({
          doc: "sidebar",
          import: true,
          changes: ["work", "home", "misc"].map((id) => ({
            id: `section:${id}` as const,
            value: section(id, 1),
            expectedUpdatedAt: null,
          })),
        });
        // Before this computer could read what the laptop did.
        yield* bringIn;
        expect(yield* names(desktop.ping)).toEqual(["work", "home", "misc"]);
        fake.setRefuseQuery(undefined);
        yield* pass("1 minute");
        expect(yield* names(desktop.ping)).toEqual(["Team", null, "misc"]);
        yield* bringIn;
        expect(yield* names(desktop.ping)).toEqual(["Team", null, "misc"]);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        yield* watch(laptop.ping);
        expect(yield* names(laptop.ping)).toEqual(["Team", null, "misc"]);

        // Even setting what was brought in makes it theirs, and a removal is final as well.
        const { entries } = yield* desktop.ping.update(setSection("misc"));
        expect(entries[0]!.updatedAt).toBeGreaterThan(1);
        yield* desktop.ping.update({
          doc: "sidebar",
          changes: [{ id: "section:misc", value: null }],
        });
        yield* pass("5 seconds");
        yield* bringIn;
        yield* pass("5 seconds");
        expect(yield* names(desktop.ping)).toEqual(["Team", null, null]);
        expect(yield* names(laptop.ping)).toEqual(["Team", null, null]);
      }),
    ),
  );

  it.effect("still saves here when the relay refuses app data", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const files = new Map<string, Uint8Array>();
        const change = {
          doc: "later",
          changes: [
            {
              id: "item-1",
              value: { conversationKey: "g:launch", state: "in_progress", createdAt: NOW },
            },
          ],
        } as const;
        yield* Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
          yield* ping.update(change);
          yield* pass("1 second");
          const now = yield* ping.changes.pipe(Stream.take(1), Stream.runCollect);
          expect(now[0]).toMatchObject({ _tag: "snapshot", sync: "unsupported" });
        }).pipe(Effect.scoped);
        const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
        expect(pingStateValue(yield* ping.read("later"), "item-1")).toEqual(
          change.changes[0].value,
        );
      }),
    ),
  );

  it.effect("refuses a document whose flag is off, and drafts of confidential messages", () =>
    withRelay({ checkLevels: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const { ping, settings } = yield* openComputer(fake, ALICE_KEY, { features: {} });
        expect((yield* Effect.flip(ping.update(draft("g:launch")))).reason).toBe("disabled");
        expect((yield* Effect.flip(ping.read("drafts"))).reason).toBe("disabled");
        expect((yield* ping.changes.pipe(Stream.runDrain, Effect.flip)).reason).toBe("disabled");

        yield* settings.updateSettings({ pingFeatures: { notifications: true } });
        // Muted conversations are in the sidebar's document.
        yield* ping.update(setSection("work"));
        yield* settings.updateSettings({ pingFeatures: { drafts: true } });
        yield* ping.update(draft("g:launch"));
        const confidential = ping.update(draft(`c:${"b".repeat(64)}`));
        expect((yield* Effect.flip(confidential)).reason).toBe("refused");
        expect(Object.keys(yield* ping.read("drafts"))).toEqual(["g:launch"]);
        // The other flags stayed as they were.
        expect((yield* Effect.flip(ping.read("later"))).reason).toBe("disabled");
        expect(Object.keys(yield* ping.read("sidebar"))).toEqual(["section:work"]);

        const listening = () =>
          fake.subscriptionsOf(ALICE).filter((id) => id.startsWith("ping-state"));
        expect(listening()).toHaveLength(2);
        yield* settings.updateSettings({ pingFeatures: { notifications: false, drafts: false } });
        yield* pass("1 second");
        expect(listening()).toEqual([]);
      }),
    ),
  );
  it.effect(
    "sends overdue posts on the host after restart, respects cancellation and keeps refusals",
    () =>
      withRelay({ checkLevels: true, appData: true }, (fake) =>
        Effect.gen(function* () {
          const files = new Map<string, Uint8Array>();
          const sendAt = NOW * 1000 + 6000;
          yield* Effect.gen(function* () {
            const { ping, chat } = yield* openComputer(fake, ALICE_KEY, { files });
            const { groupId } = yield* chat.act({
              _tag: "createChannel",
              name: "Launch",
              private: false,
            });
            const value = {
              groupId: groupId!,
              content: "Hello",
              attachments: [],
              sendAt,
              state: "pending",
              hostKey: ALICE,
            } as const;
            const save = yield* ping.update({
              doc: "scheduled",
              changes: ["go", "cancel", "bad"].map((id) => ({
                id,
                expectedUpdatedAt: null,
                value: id === "bad" ? { ...value, groupId: "missing" } : value,
              })),
            });
            const cancel = (stamp: number) =>
              ping.update({
                doc: "scheduled",
                changes: [{ id: "cancel", value: null, expectedUpdatedAt: stamp }],
              });
            expect((yield* Effect.flip(cancel(1))).reason).toBe("conflict");
            yield* cancel(save.entries[1]!.updatedAt);
            yield* pass("2 seconds");
          }).pipe(Effect.scoped);
          yield* pass("10 seconds");
          const { ping } = yield* openComputer(fake, ALICE_KEY, { files });
          yield* pass("2 seconds");
          const posts = fake.events.filter((e) => e.kind === KIND.chat);
          expect(posts).toHaveLength(1);
          const result = yield* ping.read("scheduled");
          expect(result.go?.value).toMatchObject({ state: "sent", eventId: posts[0]!.id });
          expect(result.go!.updatedAt).toBeGreaterThan(sendAt);
          expect(result.bad?.value).toMatchObject({
            state: "failed",
            error: expect.stringContaining("no such channel"),
          });
          expect(result.cancel?.value).toBeNull();
        }),
      ),
  );

  it.effect(
    "marks a reminder once for both computers, leaves it in Activity and refuses confidential content",
    () =>
      withRelay({ checkLevels: true, appData: true, laptops: true }, (fake) =>
        Effect.gen(function* () {
          const { ping } = yield* openComputer(fake, ALICE_KEY);
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
          yield* watch(ping);
          yield* watch(laptop.ping);
          const value = {
            text: "check",
            createdAt: NOW * 1000,
            state: "in_progress",
            remindAt: NOW * 1000 + 5000,
          } as const;
          const denied = yield* Effect.flip(
            ping.update({
              doc: "later",
              changes: [{ id: "secret", value: { ...value, conversationKey: "c:" + CAROL } }],
            }),
          );
          expect(denied.reason).toBe("refused");
          yield* ping.update({ doc: "later", changes: [{ id: "task", value }] });
          yield* pass("12 seconds");
          const task = (yield* ping.read("later")).task;
          expect(task?.value).toMatchObject({
            ...value,
            notifiedBy: [ALICE, ALICE_LAPTOP].sort()[0],
          });
          expect((yield* laptop.ping.read("later")).task).toEqual(task);
        }),
      ),
  );
});
