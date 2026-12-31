import { describe, expect, it } from "@effect/vitest";
import type { PingFeatures } from "@t3tools/contracts/pingFeatures";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  ALICE,
  ALICE_KEY,
  ALICE_LAPTOP_KEY,
  BOB_KEY,
  bobConnection,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { KIND, signEvent } from "../nostr.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import * as PingPresence from "./PingPresence.ts";
import * as PingState from "./PingState.ts";

/** One of Alice's computers with someone looking at Ping on it. */
const openComputer = Effect.fnUntraced(function* (
  fake: FakeRelay,
  key: Uint8Array,
  settings: Partial<Pick<ServerSettingsValue, "messagingDoNotDisturb">> & {
    readonly pingFeatures?: Partial<PingFeatures>;
  } = {},
) {
  const context = yield* PingPresence.layer.pipe(
    Layer.provideMerge(PingState.layer),
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provide(TeamRelay.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        fake.http,
        fake.socket,
        ServerSettings.ServerSettingsService.layerTest({
          teamRelayUrl: RELAY_URL,
          pingFeatures: { notifications: true, sidebar: true },
          ...settings,
        }),
        memorySecrets(new Map([["team-relay-nostr-key", key]])),
      ),
    ),
    Layer.fresh,
    Layer.build,
  );
  const ping = Context.get(context, PingState.PingState);
  yield* Stream.runDrain(ping.changes).pipe(Effect.forkScoped);
  yield* settle;
  const service = Context.get(context, ServerSettings.ServerSettingsService);
  return {
    ping,
    chat: Context.get(context, TeamRelayChat.TeamRelayChat),
    /** Without waiting for the other computer to hear of it. */
    setNow: service.updateSettings,
    set: (patch: Parameters<typeof service.updateSettings>[0]) =>
      service.updateSettings(patch).pipe(Effect.andThen(settle)),
    away: service.getSettings.pipe(Effect.map((current) => current.messagingAway)),
    dnd: service.getSettings.pipe(
      Effect.map((current) => [
        current.messagingDoNotDisturb,
        current.messagingDoNotDisturbFromStatus,
      ]),
    ),
  };
});

/** Lets what a change set off reach the relay and the other computer. */
const settle = Effect.gen(function* () {
  for (let second = 0; second < 5; second += 1) {
    yield* Effect.repeat(Effect.yieldNow, { times: 50 });
    yield* TestClock.adjust("1 second");
  }
  yield* Effect.repeat(Effect.yieldNow, { times: 50 });
});

const withRelay = <A, E, R>(body: (fake: FakeRelay) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeRelay({ checkLevels: true, laptops: true, appData: true });
    yield* TestClock.setTime(NOW * 1000);
    return yield* body(fake);
  });

describe("PingPresence", () => {
  it.effect("keeps Do Not Disturb and Away the same on every computer of the person", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        yield* desktop.set({ messagingDoNotDisturb: true });
        expect(yield* laptop.dnd).toEqual([true, null]);
        yield* laptop.set({ messagingDoNotDisturb: false });
        expect(yield* desktop.dnd).toEqual([false, null]);
        // Its end comes along too, so the other computer knows it isn't the person's own.
        const until = DateTime.formatIso(DateTime.makeUnsafe((NOW + 3_600) * 1000));
        yield* desktop.set({
          messagingDoNotDisturb: true,
          messagingDoNotDisturbFromStatus: { until },
        });
        expect(yield* laptop.dnd).toEqual([true, { until }]);
        yield* laptop.set({ messagingAway: true });
        expect(yield* desktop.away).toBe(true);
        expect(yield* desktop.dnd).toEqual([true, { until }]);
      }),
    ),
  );

  it.effect(
    "keeps Do Not Disturb from one computer and Away from another set at the same time",
    () =>
      withRelay((fake) =>
        Effect.gen(function* () {
          const desktop = yield* openComputer(fake, ALICE_KEY);
          const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
          yield* desktop.setNow({ messagingDoNotDisturb: true });
          yield* laptop.set({ messagingAway: true });
          yield* settle;
          for (const computer of [desktop, laptop])
            expect([yield* computer.dnd, yield* computer.away]).toEqual([[true, null], true]);
        }),
      ),
  );

  it.effect("keeps a longer Do Not Disturb when an older end passes on another computer", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const at = (seconds: number) =>
          DateTime.formatIso(DateTime.makeUnsafe((NOW + seconds) * 1000));
        const timed = (until: string) => ({
          messagingDoNotDisturb: true,
          messagingDoNotDisturbFromStatus: { until, timed: true as const },
        });
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        yield* desktop.set(timed(at(60)));
        expect(yield* laptop.dnd).toEqual([true, { until: at(60), timed: true }]);
        // The desktop is away for a moment when the laptop makes it longer.
        fake.setUnreachable(true);
        yield* fake.drop(ALICE);
        yield* laptop.set(timed(at(3_600)));
        yield* TestClock.setTime((NOW + 60) * 1000);
        // What `TeamRelayPeople` does there when the end it knows of passes.
        yield* desktop.set({
          messagingDoNotDisturb: false,
          messagingDoNotDisturbFromStatus: null,
        });
        fake.setUnreachable(false);
        yield* TestClock.adjust("1 minute");
        yield* settle;
        for (const computer of [desktop, laptop])
          expect(yield* computer.dnd).toEqual([true, { until: at(3_600), timed: true }]);
      }),
    ),
  );

  it.effect("gives way to a newer choice when an offline computer comes back", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const until = DateTime.formatIso(DateTime.makeUnsafe((NOW + 3_600) * 1000));
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        fake.setUnreachable(true);
        yield* fake.drop(ALICE);
        yield* desktop.set({ messagingDoNotDisturb: true, messagingAway: true });
        yield* laptop.set({
          messagingDoNotDisturb: true,
          messagingDoNotDisturbFromStatus: { until, timed: true },
        });
        fake.setUnreachable(false);
        yield* TestClock.adjust("1 minute");
        yield* settle;
        // Away was changed only on the desktop, so that one still counts.
        for (const computer of [desktop, laptop])
          expect([yield* computer.dnd, yield* computer.away]).toEqual([
            [true, { until, timed: true }],
            true,
          ]);
      }),
    ),
  );

  it.effect("brings along what was on before syncing, and gives way to what is there", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const desktop = yield* openComputer(fake, ALICE_KEY, { messagingDoNotDisturb: true });
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        expect(yield* laptop.dnd).toEqual([true, null]);
        expect(yield* desktop.dnd).toEqual([true, null]);
      }),
    ),
  );

  it.effect("leaves every computer to itself while the flag is off", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const pingFeatures = { sidebar: true };
        const desktop = yield* openComputer(fake, ALICE_KEY, { pingFeatures });
        const laptop = yield* openComputer(fake, ALICE_LAPTOP_KEY);
        yield* desktop.set({ messagingDoNotDisturb: true });
        expect(yield* laptop.dnd).toEqual([false, null]);
        yield* laptop.set({ messagingDoNotDisturb: true });
        yield* laptop.set({ messagingDoNotDisturb: false });
        expect(yield* desktop.dnd).toEqual([true, null]);
      }),
    ),
  );
});

describe("keywords", () => {
  it.effect("count as mentions in a channel, from the next look on", () =>
    withRelay((fake) =>
      Effect.gen(function* () {
        const bob = yield* bobConnection(fake);
        const send = (kind: number, content: string, at: number) =>
          bob.publish(
            signEvent(BOB_KEY, { kind, tags: [["h", "launch"]], created_at: at, content }),
          );
        yield* send(KIND.groupCreate, "", NOW - 10);
        yield* fake.addMember("launch", "p-alice");
        yield* send(KIND.chat, "The Deploy is out", NOW - 5);
        yield* send(KIND.chat, "redeployed", NOW - 4);
        const desktop = yield* openComputer(fake, ALICE_KEY);
        const counts = desktop.chat.overview.pipe(
          Effect.map(({ channels }) => {
            const channel = channels.find(({ groupId }) => groupId === "launch");
            return [channel?.unreadCount, channel?.mentionCount];
          }),
        );
        expect(yield* counts).toEqual([2, 0]);
        yield* desktop.ping.update({
          doc: "notifications",
          changes: [{ id: "keywords", value: { words: ["deploy"] } }],
        });
        yield* settle;
        expect(yield* counts).toEqual([2, 1]);
        yield* desktop.set({ pingFeatures: { notifications: false } });
        expect(yield* counts).toEqual([2, 0]);
      }),
    ),
  );
});
