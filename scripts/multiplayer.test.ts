import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { publish, readNew } from "./multiplayer.ts";

it.layer(NodeServices.layer)("multiplayer room", (it) => {
  it.effect("keeps simultaneous posts, skips incomplete files and replays once per reader", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const room = yield* fs.makeTempDirectoryScoped();
      const seen = new Set<string>();
      const a = { author: "Alice", prompt: "one", reply: "" };
      const b = { author: "Bob", prompt: "two", reply: "local answer" };
      const partial = path.join(room, "00000000-0000-0000-0000-000000000000.turn.json");
      yield* fs.writeFileString(partial, "{");
      yield* Effect.all([publish(room, a), publish(room, b)], { concurrency: 2 });
      const posts = yield* readNew(room, seen);
      expect(posts).toHaveLength(2);
      expect(posts).toEqual(expect.arrayContaining([a, b]));
      expect(yield* readNew(room, seen)).toEqual([]);
      yield* fs.writeFileString(
        partial,
        '{"author":"Peer","prompt":"/ask hello","reply":"","runner":"someone-else"}',
      );
      expect(yield* readNew(room, seen)).toEqual([
        { author: "Peer", prompt: "/ask hello", reply: "" },
      ]);
      expect(yield* readNew(room, new Set())).toHaveLength(3);
    }),
  );
});
