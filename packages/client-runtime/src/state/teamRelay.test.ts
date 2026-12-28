import { describe, expect, it } from "@effect/vitest";
import type { TeamRelayChatEvent } from "@t3tools/contracts/teamRelayChat";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import { overviewChangeSignals } from "./teamRelay.ts";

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
      const signals = [
        ...(yield* Stream.runCollect(
          overviewChangeSignals(Stream.fromIterable([changed, typing, changed, changed])),
        )),
      ];
      expect(signals).toHaveLength(3);
      expect(Equal.equals(signals[0], signals[1])).toBe(false);
      expect(Equal.equals(signals[1], signals[2])).toBe(false);
    }),
  );
});
