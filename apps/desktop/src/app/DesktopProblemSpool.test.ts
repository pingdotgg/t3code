import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as DesktopProblemSpool from "./DesktopProblemSpool.ts";

const withSpool = <A, E>(
  body: (input: {
    readonly dir: string;
    readonly open: () => Effect.Effect<
      DesktopProblemSpool.DesktopProblemSpool["Service"],
      never,
      FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
    >;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      let clock = 1_000;
      const open = () =>
        DesktopProblemSpool.makeWith({ dir, now: Effect.sync(() => (clock += 1_000)) }).pipe(
          Effect.orDie,
        );
      return yield* body({ dir, open });
    }),
  ).pipe(Effect.provide([NodeServices.layer, SecureRandom.layerWebCrypto]));

describe("DesktopProblemSpool", () => {
  it.effect("keeps a recorded problem until it is dismissed", () =>
    withSpool(({ open }) =>
      Effect.gen(function* () {
        const spool = yield* open();
        const recorded = yield* spool.record({
          kind: "crash",
          crash: { process: "renderer", reason: "oom", exitCode: null, frames: [] },
        });
        const pending = yield* spool.pending;
        assert.deepStrictEqual(pending, [recorded]);
        assert.match(recorded.id, /^[0-9a-f-]{36}$/);
        yield* spool.dismiss(recorded.id);
        assert.deepStrictEqual(yield* spool.pending, []);
      }),
    ),
  );

  it.effect("lists newest first and keeps at most the newest 20", () =>
    withSpool(({ open }) =>
      Effect.gen(function* () {
        const spool = yield* open();
        const ids: string[] = [];
        for (let index = 0; index < 22; index += 1) {
          ids.push((yield* spool.record({ kind: "hang", crash: null })).id);
        }
        const pending = yield* spool.pending;
        assert.strictEqual(pending.length, 20);
        assert.strictEqual(pending[0]!.id, ids.at(-1));
        assert.strictEqual(pending.at(-1)!.id, ids[2]);
      }),
    ),
  );

  it.effect("finds an unclean exit from the last session's marker", () =>
    withSpool(({ open }) =>
      Effect.gen(function* () {
        const first = yield* open();
        assert.deepStrictEqual(yield* first.startSession, []);
        // No endSession: the app died.
        const second = yield* open();
        const found = yield* second.startSession;
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0]!.kind, "unclean-exit");
        assert.deepStrictEqual(yield* second.pending, found);
        yield* second.endSession;
        const third = yield* open();
        assert.deepStrictEqual(yield* third.startSession, []);
      }),
    ),
  );

  it.effect("ignores a file it cannot read", () =>
    withSpool(({ dir, open }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spool = yield* open();
        yield* fs.writeFileString(path.join(dir, "not-a-report.json"), "{");
        assert.deepStrictEqual(yield* spool.pending, []);
      }),
    ),
  );
});
