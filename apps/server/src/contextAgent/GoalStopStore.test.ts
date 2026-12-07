import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GoalStopStore from "./GoalStopStore.ts";

const stop = (name: string, closing: GoalStopStore.GoalStopClosing): GoalStopStore.GoalStop => ({
  threadId: ThreadId.make(`thread:${name}`),
  closing,
  appUrl: "http://engine.test/",
  sessionId: `engine-${name}`,
});

/** The stops a server starting now finds. */
const found = Effect.flatMap(GoalStopStore.GoalStopStore, (store) => store.list).pipe(
  Effect.provide(GoalStopStore.layer),
);

const layerStateDirectory = ServerConfig.layerTest(process.cwd(), {
  prefix: "goal-stop-store-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

describe("GoalStopStore", () => {
  it.effect("keeps the stops left to send in the state directory for the next server", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* found, []);
      yield* Effect.gen(function* () {
        const store = yield* GoalStopStore.GoalStopStore;
        yield* store.add(stop("first", "archived"));
        yield* store.add(stop("taken", "deleted"));
        // The same thread put away the same way again is still one stop.
        yield* store.add(stop("first", "archived"));
        yield* store.remove(stop("taken", "deleted"));
        yield* store.add(stop("first", "settled"));
        assert.deepEqual(yield* store.list, [stop("first", "archived"), stop("first", "settled")]);
      }).pipe(Effect.provide(GoalStopStore.layer));
      assert.deepEqual(yield* found, [stop("first", "archived"), stop("first", "settled")]);
    }).pipe(Effect.provide(layerStateDirectory)),
  );

  it.effect("starts with no stops when the file cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "context-agent-goal-stops.json"), "{ not json");
      assert.deepEqual(yield* found, []);
    }).pipe(Effect.provide(layerStateDirectory)),
  );
});
