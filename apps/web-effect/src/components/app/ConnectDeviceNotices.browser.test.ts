import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { advanceSeenThrough } from "./ConnectDeviceNotices.ts";

const KEY = "t3code:connect-devices-seen-through";
const STUDIO = EnvironmentId.make("studio");

it.live("devices apps/web already announced are not announced again after the switch", () =>
  Effect.gen(function* () {
    // As apps/web's NewConnectDeviceToast saves it: the newest approval seen, per environment.
    window.localStorage.setItem(KEY, JSON.stringify({ studio: 1_700, laptop: 900 }));
    yield* Effect.addFinalizer(() => Effect.sync(() => window.localStorage.removeItem(KEY)));

    assert.strictEqual(yield* advanceSeenThrough(STUDIO, [1_600, 1_800]), 1_700);
    assert.deepStrictEqual(JSON.parse(window.localStorage.getItem(KEY) ?? "null"), {
      studio: 1_800,
      laptop: 900,
    });
    // An environment this client never looked at starts from its current devices, unannounced.
    assert.isNull(yield* advanceSeenThrough(EnvironmentId.make("desk"), [500]));
    assert.strictEqual(yield* advanceSeenThrough(EnvironmentId.make("desk"), [500]), 500);
  }).pipe(Effect.scoped),
);
