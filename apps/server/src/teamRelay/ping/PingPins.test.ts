import { describe, expect, it } from "@effect/vitest";
import { PING_PINS_MAX_COUNT } from "@t3tools/contracts/pingFiles";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import {
  ALICE,
  ALICE_KEY,
  BOB_KEY,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { channelPinsTags, KIND, signEvent, tagValue, type NostrEvent } from "../nostr.ts";
import { openRelayConnection, type RelayConnection } from "../relayConnection.ts";
import type { RelayWire } from "../TeamRelaySocket.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import * as PingPins from "./PingPins.ts";
import {
  applyPinChange,
  isNewerListRefusal,
  newestPinEvent,
  nextPinCreatedAt,
  pinIdsFromEvent,
  publishChannelPin,
} from "./PingPinsLogic.ts";

const makeStubConnection = (options: {
  readonly stored: Array<NostrEvent>;
  readonly onPublish: (event: NostrEvent, attempt: number) => Effect.Effect<void, TeamRelayError>;
}): RelayConnection => {
  let attempts = 0;
  return {
    pubkey: ALICE,
    closed: Effect.never,
    query: () => Effect.succeed([...options.stored]),
    publish: (event) => options.onPublish(event, ++attempts),
    subscribe: () => Effect.void,
  };
};

const openPins = (fake: FakeRelay, filesEnabled: boolean) => {
  const files = new Map<string, Uint8Array>([["team-relay-nostr-key", ALICE_KEY]]);
  const base = Layer.mergeAll(
    fake.http,
    fake.socket,
    ServerSettings.ServerSettingsService.layerTest({
      teamRelayUrl: RELAY_URL,
      pingFeatures: { files: filesEnabled },
    }),
    memorySecrets(files),
  );
  return PingPins.layer.pipe(
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provide(TeamRelay.layer),
    Layer.provideMerge(base),
    Layer.fresh,
    Layer.build,
    Effect.map((context) => ({
      pins: Context.get(context, PingPins.PingPins),
      chat: Context.get(context, TeamRelayChat.TeamRelayChat),
    })),
  );
};

describe("PingPinsLogic", () => {
  const M1 = "1".repeat(64);
  const M2 = "2".repeat(64);

  it("picks the single newest kind 39010 event across all authors and enforces the 100-pin cap", () => {
    const older = signEvent(ALICE_KEY, {
      kind: KIND.groupPins,
      created_at: 100,
      tags: channelPinsTags({ groupId: "general", pins: [M1] }),
      content: "",
    });
    const newer = signEvent(BOB_KEY, {
      kind: KIND.groupPins,
      created_at: 105,
      tags: channelPinsTags({ groupId: "general", pins: [M2, M1] }),
      content: "",
    });
    expect(newestPinEvent([older, newer], "general")?.id).toBe(newer.id);
    expect(pinIdsFromEvent(newer)).toEqual([M2, M1]);
    // Always live + 1 when a live list exists, even when now is far ahead (contract rule).
    expect(nextPinCreatedAt(100, newer)).toBe(106);
    expect(nextPinCreatedAt(2000, newer)).toBe(106);
    expect(nextPinCreatedAt(2000, null)).toBe(2000);

    const full = Array.from({ length: PING_PINS_MAX_COUNT }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    const overCap = applyPinChange(full, "f".repeat(64), true);
    expect(overCap.ok).toBe(false);
    // Re-pinning an existing id or unpinning at the cap still succeeds.
    expect(applyPinChange(full, full[5]!, true)).toMatchObject({ ok: true });
    expect(applyPinChange(full, full[5]!, false)).toMatchObject({ ok: true });
  });

  it.effect("retries once on an invalid newer-list refusal after re-reading the live list", () =>
    Effect.gen(function* () {
      const stored: Array<NostrEvent> = [
        signEvent(ALICE_KEY, {
          kind: KIND.groupPins,
          created_at: 100,
          tags: channelPinsTags({ groupId: "general", pins: [M1] }),
          content: "",
        }),
      ];
      const bobConcurrent = signEvent(BOB_KEY, {
        kind: KIND.groupPins,
        created_at: 110,
        tags: channelPinsTags({ groupId: "general", pins: [M2, M1] }),
        content: "",
      });
      const published: Array<NostrEvent> = [];
      const connection = makeStubConnection({
        stored,
        onPublish: (event, attempt) => {
          published.push(event);
          if (attempt === 1) {
            stored.push(bobConcurrent);
            return Effect.fail(
              new TeamRelayError({
                reason: "refused",
                detail: "invalid: a newer pin list already exists",
              }),
            );
          }
          stored.push(event);
          return Effect.void;
        },
      });
      const M3 = "3".repeat(64);
      const result = yield* publishChannelPin({
        connection,
        secretKey: ALICE_KEY,
        groupId: "general",
        eventId: M3,
        pinned: true,
        nowSeconds: Effect.succeed(105),
      });

      expect(published).toHaveLength(2);
      expect(published[1]!.created_at).toBe(111);
      expect(result.pins).toEqual([M3, M2, M1]);
    }),
  );

  it.effect(
    "retries through the real openRelayConnection when a concurrent pin list arrives first, without erasing either pin",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const M3 = "3".repeat(64);
          const stored: Array<NostrEvent> = [
            signEvent(ALICE_KEY, {
              kind: KIND.groupPins,
              created_at: 1000,
              tags: channelPinsTags({ groupId: "general", pins: [M1] }),
              content: "",
            }),
          ];
          const bobConcurrent = signEvent(BOB_KEY, {
            kind: KIND.groupPins,
            created_at: 1001,
            tags: channelPinsTags({ groupId: "general", pins: [M2, M1] }),
            content: "",
          });
          let injectedConcurrent = false;
          const published: Array<NostrEvent> = [];
          const out = yield* Queue.unbounded<ReadonlyArray<unknown>, TeamRelayError>();
          yield* Queue.offer(out, ["AUTH", "challenge-1"]);

          const wire: RelayWire = {
            receive: Queue.take(out),
            send: (message) =>
              Effect.gen(function* () {
                const [verb, a] = message;
                if (verb === "AUTH") {
                  yield* Queue.offer(out, ["OK", (a as NostrEvent).id, true, ""]);
                  return;
                }
                if (verb === "REQ" && typeof a === "string") {
                  for (const event of stored) yield* Queue.offer(out, ["EVENT", a, event]);
                  yield* Queue.offer(out, ["EOSE", a]);
                  return;
                }
                if (verb === "EVENT") {
                  const event = a as NostrEvent;
                  published.push(event);
                  // Simulate Bob publishing created_at=1001 after Alice read live=1000.
                  if (!injectedConcurrent) {
                    injectedConcurrent = true;
                    stored.push(bobConcurrent);
                  }
                  const live = newestPinEvent(stored, tagValue(event, "h") ?? "");
                  if (live && event.created_at <= live.created_at) {
                    yield* Queue.offer(out, [
                      "OK",
                      event.id,
                      false,
                      "invalid: a newer pin list already exists",
                    ]);
                    return;
                  }
                  stored.push(event);
                  yield* Queue.offer(out, ["OK", event.id, true, ""]);
                }
              }),
          };

          const connection = yield* openRelayConnection(wire, RELAY_URL, ALICE_KEY);
          // Even though now=2000 is far ahead of live=1000, Alice's first attempt uses 1001,
          // so the relay refuses it against Bob's 1001, openRelayConnection strips "invalid:",
          // and publishChannelPin retries with 1002 keeping both M2 and M3.
          const result = yield* publishChannelPin({
            connection,
            secretKey: ALICE_KEY,
            groupId: "general",
            eventId: M3,
            pinned: true,
            nowSeconds: Effect.succeed(2000),
          });

          expect(published).toHaveLength(2);
          expect(published[0]!.created_at).toBe(1001);
          expect(published[1]!.created_at).toBe(1002);
          expect(result.pins).toEqual([M3, M2, M1]);
        }),
      ),
  );

  it.effect(
    "surfaces relay refusal plainly when kind 39010 is not accepted and never retries non-newer refusals",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const connection = makeStubConnection({
          stored: [],
          onPublish: () => {
            attempts += 1;
            return Effect.fail(
              new TeamRelayError({
                reason: "refused",
                detail: "restricted: kind 39010 is not accepted",
              }),
            );
          },
        });
        const exit = yield* Effect.exit(
          publishChannelPin({
            connection,
            secretKey: ALICE_KEY,
            groupId: "general",
            eventId: M1,
            pinned: true,
            nowSeconds: Effect.succeed(100),
          }),
        );
        expect(attempts).toBe(1);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error : null;
          expect(error).toBeInstanceOf(TeamRelayError);
          expect(isNewerListRefusal(error as TeamRelayError)).toBe(false);
          expect((error as TeamRelayError).detail).toContain("39010");
        }
      }),
  );
});

describe("PingPins service", () => {
  it.effect("refuses calls while pingFeatures.files is off", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { pins } = yield* openPins(fake, false);
      const listExit = yield* Effect.exit(pins.list({ groupId: "general" }));
      const setExit = yield* Effect.exit(
        pins.set({ groupId: "general", eventId: "a".repeat(64), pinned: true }),
      );
      expect(Exit.isFailure(listExit)).toBe(true);
      expect(Exit.isFailure(setExit)).toBe(true);
      if (Exit.isFailure(listExit) && listExit.cause.reasons[0]?._tag === "Fail") {
        expect(listExit.cause.reasons[0].error.reason).toBe("disabled");
      }
    }),
  );

  it.effect("lists loaded pins in newest-pin-first order and hides purged or deleted ids", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { pins, chat } = yield* openPins(fake, true);
      const { groupId } = yield* chat.act({
        _tag: "createChannel",
        name: "general",
        private: false,
      });
      yield* fake.addMember(groupId!, "bob");
      const m1 = signEvent(ALICE_KEY, {
        kind: KIND.chat,
        created_at: NOW,
        tags: [["h", groupId!]],
        content: "First pinned",
      });
      const m2 = signEvent(BOB_KEY, {
        kind: KIND.chat,
        created_at: NOW + 1,
        tags: [["h", groupId!]],
        content: "Second pinned",
      });
      const purgedId = "9".repeat(64);
      const pinList = signEvent(ALICE_KEY, {
        kind: KIND.groupPins,
        created_at: NOW + 5,
        tags: channelPinsTags({ groupId: groupId!, pins: [m2.id, purgedId, m1.id] }),
        content: "",
      });
      fake.events.push(m1, m2, pinList);

      const result = yield* pins.list({ groupId: groupId! });
      expect(result.pins).toEqual([m2.id, m1.id]);
      expect(result.messages.map((m) => m.content)).toEqual(["Second pinned", "First pinned"]);
      expect(result.messages.every((m) => m.pinned === true)).toBe(true);
    }),
  );

  it.effect("propagates relay errors on list instead of pretending there are no pins", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { pins, chat } = yield* openPins(fake, true);
      const { groupId } = yield* chat.act({
        _tag: "createChannel",
        name: "general",
        private: false,
      });
      fake.setRefuseQuery((filters) =>
        filters.some((f) => Array.isArray(f.kinds) && f.kinds.includes(KIND.groupPins))
          ? "restricted: kind 39010 is not accepted"
          : null,
      );

      const exit = yield* Effect.exit(pins.list({ groupId: groupId! }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
        expect(exit.cause.reasons[0].error.detail).toContain("39010");
      }
    }),
  );
});
