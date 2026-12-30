import { describe, expect, it } from "@effect/vitest";
import type { TeamRelayChatEvent, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { overviewChangeSignals, withLocalReads } from "./teamRelay.ts";

describe("overviewChangeSignals", () => {
  it.effect("gives every overview change a new value, so each one refreshes the overview", () =>
    Effect.gen(function* () {
      // A refresh trigger fires only when its value changes, and two `overviewChanged` events
      // compare equal: the unread counts then refreshed once and stuck after that.
      const changed: TeamRelayChatEvent = { _tag: "overviewChanged" };
      const typing: TeamRelayChatEvent = {
        _tag: "typing",
        key: "g:dm-1",
        pubkey: "b".repeat(64),
        expiresIn: 6,
      };
      const joined = { _tag: "overviewChanged", people: true } as const;
      const signals = [
        ...(yield* Stream.runCollect(
          overviewChangeSignals(Stream.fromIterable([changed, typing, joined, changed])),
        )),
      ];
      expect(signals).toHaveLength(3);
      expect(signals[1]?.people).not.toEqual(signals[0]?.people);
      expect(signals[2]?.people).toEqual(signals[1]?.people);
      expect(Equal.equals(signals[0], signals[1])).toBe(false);
      expect(Equal.equals(signals[1], signals[2])).toBe(false);
    }),
  );
});

it("keeps a read channel clear across a quick switch until the relay returns fresh counts", () => {
  const registry = AtomRegistry.make();
  const room = {
    groupId: "launch-week",
    name: "launch-week",
    kind: "public" as const,
    member: true,
    members: [],
    lastActivityAt: 42,
    mentionCount: 2,
    unreadCount: 5,
  };
  const overview: TeamRelayChatOverview = {
    me: "a".repeat(64),
    people: [],
    channels: [room],
    confidentialPeers: [],
    confidentialMode: false,
  };
  const source = Atom.make(AsyncResult.success(overview));
  const shown = withLocalReads(source);
  const unmount = registry.mount(shown);
  const counts = () => AsyncResult.getOrThrow(registry.get(shown)).channels[0];
  const read = { groupId: room.groupId, cursor: { eventId: "b".repeat(64), at: 42 } };
  try {
    expect(counts()).toMatchObject({ unreadCount: 5, mentionCount: 2 });
    registry.set(shown, { ...read, cursor: { ...read.cursor, at: 41 } });
    expect(counts()).toBe(room);
    registry.set(shown, read);
    expect(counts()).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    registry.set(shown, { ...read, failed: true });
    expect(counts()).toBe(room);
    registry.set(shown, read);
    registry.set(shown, { ...read, cursor: null });
    expect(counts()).toBe(room);
    registry.set(shown, read);
    registry.set(source, AsyncResult.success(overview, { waiting: true }));
    expect(counts()).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    const newer = { eventId: "c".repeat(64), at: 43 };
    registry.set(shown, { ...read, cursor: newer });
    registry.set(shown, { ...read, failed: true });
    expect(counts()).toMatchObject({ lastActivityAt: 43, readCursor: newer, mentionCount: 0 });
    const next = {
      ...room,
      lastActivityAt: 44,
      mentionCount: 1,
      unreadCount: 1,
      readCursor: newer,
    };
    registry.set(source, AsyncResult.success({ ...overview, channels: [next] }));
    expect(counts()).toBe(next);
  } finally {
    unmount();
    registry.dispose();
  }
});
