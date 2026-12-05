import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runCompare } from "./mobile-audit.ts";

describe("mobile-audit compare", () => {
  it.effect("fails --fail-on-regression when the candidate omits a baseline screen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-audit-compare-" });
      const writeCapture = Effect.fn(function* (dir: string, screen: string) {
        yield* fs.makeDirectory(path.join(root, dir, "ios"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, dir, "ios", `${screen}.audit.json`),
          JSON.stringify({ platform: "ios", screen, pixelDensity: 3, findings: [] }),
        );
      });
      yield* writeCapture("before", "settings");
      yield* writeCapture("before", "threads");
      yield* writeCapture("after", "settings");

      const compare = (failOnRegression: boolean) =>
        runCompare({
          before: path.join(root, "before"),
          after: path.join(root, "after"),
          out: path.join(root, "out"),
          beforeLabel: "before",
          afterLabel: "after",
          all: false,
          failOnRegression,
        });

      const error = yield* Effect.flip(compare(true));
      assert.include(error.message, "ios/threads");
      yield* compare(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
