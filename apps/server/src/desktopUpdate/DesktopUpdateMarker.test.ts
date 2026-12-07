import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";

const remainingWait = (fileSystem: Partial<FileSystem.FileSystem>) =>
  DesktopUpdateMarker.DesktopUpdateMarker.use((marker) => marker.remainingWait("/marker")).pipe(
    Effect.provide(DesktopUpdateMarker.layer.pipe(Layer.provide(FileSystem.layerNoop(fileSystem)))),
  );

describe("DesktopUpdateMarker", () => {
  it.effect.each([
    ["partly elapsed", '{"startedAt":0,"expiresAt":60000}', 8000, Option.some(52000)],
    ["expired", '{"startedAt":0,"expiresAt":60000}', 60000, Option.none()],
    ["malformed", "not json", 0, Option.none()],
  ] as const)("%s", ([name, contents, now, expected]) =>
    Effect.gen(function* () {
      let removed = false;
      yield* TestClock.setTime(now);
      const remaining = yield* remainingWait({
        readFileString: () => Effect.succeed(contents),
        remove: () =>
          Effect.sync(() => {
            removed = true;
          }),
      });
      assert.deepStrictEqual(remaining, expected);
      assert.isFalse(removed, `${name}: the launcher must never delete the shared marker`);
    }),
  );

  it.effect("a missing marker allows launch", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* remainingWait({})));
    }),
  );
});
