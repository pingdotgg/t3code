import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  consumeQuietRelaunchMarker,
  isFreshWindowMarker,
  writeQuietRelaunchMarker,
} from "./quietRelaunchMarker.ts";

describe("isFreshWindowMarker", () => {
  it("accepts valid markers within TTL and rejects expired or future-dated markers", () => {
    assert.isTrue(isFreshWindowMarker(1_000, 61_000, 30_000, 60_000));
    assert.isFalse(isFreshWindowMarker(1_000, 61_000, 61_000, 60_000));
    assert.isFalse(isFreshWindowMarker(50_000, 110_000, 30_000, 60_000));
    assert.isFalse(isFreshWindowMarker(1_000, 500_000, 70_000, 60_000));
  });
});

describe("quietRelaunchMarker", () => {
  it.effect("writes and consumes quiet-relaunch marker exactly once while fresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quiet-marker-" });
        yield* writeQuietRelaunchMarker(baseDir, "1.42.0");

        const first = yield* consumeQuietRelaunchMarker(baseDir);
        assert.isTrue(Option.isSome(first));
        if (Option.isSome(first)) {
          assert.equal(first.value.targetVersion, "1.42.0");
        }

        const second = yield* consumeQuietRelaunchMarker(baseDir);
        assert.isTrue(Option.isNone(second));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores expired quiet-relaunch marker after TTL elapses", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quiet-expired-" });
        yield* writeQuietRelaunchMarker(baseDir, "1.42.0");
        yield* TestClock.adjust("65 seconds");

        const consumed = yield* consumeQuietRelaunchMarker(baseDir);
        assert.isTrue(Option.isNone(consumed));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
