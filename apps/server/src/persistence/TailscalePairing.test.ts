import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "./Sqlite.ts";
import * as TailscalePairing from "./TailscalePairing.ts";

const options = { ownerId: "42", host: "host.tail.ts.net", deviceLimit: 3 };

it.effect(
  "admits each peer once and respects the window limit across concurrent SQLite clients",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tailscale-pairing-" });
      const filename = path.join(dir, "statev2.sqlite");
      const first = yield* Layer.build(Sqlite.layerFromPath(filename));
      const second = yield* Layer.build(Sqlite.layerFromPath(filename));
      const expiresAt = DateTime.add(yield* DateTime.now, { minutes: 5 });
      const window = yield* TailscalePairing.openWindow({ ...options, expiresAt }).pipe(
        Effect.provide(first),
      );
      const race = (peerIds: ReadonlyArray<string>) =>
        Effect.forEach(
          peerIds,
          (peerId, i) =>
            TailscalePairing.claimDevice({ id: window.id, peerId }).pipe(
              Effect.provide(i % 2 === 0 ? first : second),
            ),
          { concurrency: "unbounded" },
        );
      expect((yield* race(["phone", "phone", "phone", "phone"])).filter(Boolean)).toHaveLength(1);
      expect(yield* TailscalePairing.readWindow().pipe(Effect.provide(second))).toEqual(
        Option.some({ ...window, remaining: 2 }),
      );
      expect((yield* race(["tablet", "laptop", "desktop", "watch"])).filter(Boolean)).toHaveLength(
        2,
      );
      expect(yield* TailscalePairing.readWindow().pipe(Effect.provide(first))).toEqual(
        Option.none(),
      );
      expect(yield* race(["fresh", "phone"])).toEqual([false, false]);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("invalidates stale claims after replacement, closure and expiry", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const input = { ...options, expiresAt: DateTime.add(now, { minutes: 5 }) };
    const claim = (id: string, peerId = "phone") => TailscalePairing.claimDevice({ id, peerId });
    const original = yield* TailscalePairing.openWindow(input);
    expect(yield* claim(original.id)).toBe(true);
    for (const changes of [
      { deviceLimit: 0 },
      { deviceLimit: 101 },
      { expiresAt: DateTime.add(now, { hours: 2 }) },
      { expiresAt: now },
      { ownerId: "" },
      { host: " " },
    ]) {
      const error = yield* Effect.flip(TailscalePairing.openWindow({ ...input, ...changes }));
      expect(error._tag).toBe("InvalidTailscalePairingWindowError");
    }
    expect(yield* claim(original.id)).toBe(false);
    const replacement = yield* TailscalePairing.openWindow({ ...input, ownerId: "99" });
    expect(yield* claim(original.id, "tablet")).toBe(false);
    expect(yield* claim(replacement.id, "")).toBe(false);
    expect(yield* claim(replacement.id)).toBe(true);
    expect(yield* TailscalePairing.closeWindow()).toBe(true);
    expect(yield* claim(replacement.id, "tablet")).toBe(false);
    expect(yield* TailscalePairing.readWindow()).toEqual(Option.none());
    const expiring = yield* TailscalePairing.openWindow(input);
    yield* TestClock.adjust("5 minutes");
    expect(yield* claim(expiring.id)).toBe(false);
    expect(yield* TailscalePairing.readWindow()).toEqual(Option.none());
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, NodeCrypto.layer, TestClock.layer()))),
);
