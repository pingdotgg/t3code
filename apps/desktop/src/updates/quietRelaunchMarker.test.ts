import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  consumeDetachedBackendHandoff,
  consumeQuietRelaunchMarker,
  isFreshWindowMarker,
  writeDetachedBackendHandoff,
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

  it.effect("writes and consumes Phase 2 detached-backend handoff record", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detached-handoff-" });
        yield* writeDetachedBackendHandoff(baseDir, {
          pid: 4242,
          port: 3773,
          httpBaseUrl: "http://127.0.0.1:3773/",
          serverVersion: "1.41.0",
          protocolVersion: 1,
          targetVersion: "1.42.0",
          desktopBootstrapSecret: "handoff-secret",
          desktopBootstrapToken: "handoff-token",
        });

        const handoff = yield* consumeDetachedBackendHandoff(baseDir);
        assert.isTrue(Option.isSome(handoff));
        if (Option.isSome(handoff)) {
          assert.equal(handoff.value.pid, 4242);
          assert.equal(handoff.value.port, 3773);
          assert.equal(handoff.value.serverVersion, "1.41.0");
          assert.equal(handoff.value.desktopBootstrapSecret, "handoff-secret");
          assert.equal(handoff.value.desktopBootstrapToken, "handoff-token");
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
