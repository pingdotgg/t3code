import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { LEGACY_PROJECT_FILE_NAME } from "@l3tools/shared/legacyT3";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as L3ProjectFileLoader from "./L3ProjectFileLoader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(L3ProjectFileLoader.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "l3code-project-file-",
  });
});

const writeProjectFile = Effect.fn("writeProjectFile")(function* (cwd: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.writeFileString(path.join(cwd, "l3.json"), contents).pipe(Effect.orDie);
});

it.layer(layerTest)("L3ProjectFileLoader", (it) => {
  describe("load", () => {
    it.effect("reads the legacy project file only if the current file is absent", () =>
      Effect.gen(function* () {
        const loader = yield* L3ProjectFileLoader.L3ProjectFileLoader;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const legacyPath = path.join(cwd, LEGACY_PROJECT_FILE_NAME);
        const legacyContents = '{"worktreeSubmodules":"none"}';
        yield* fileSystem.writeFileString(legacyPath, legacyContents);

        expect(yield* loader.load(cwd)).toEqual(Option.some({ worktreeSubmodules: "none" }));
        expect(yield* fileSystem.exists(path.join(cwd, "l3.json"))).toBe(false);

        yield* writeProjectFile(cwd, '{"worktreeSubmodules":"top-level"}');
        expect(yield* loader.load(cwd)).toEqual(Option.some({ worktreeSubmodules: "top-level" }));

        yield* writeProjectFile(cwd, "{ not json");
        expect(yield* loader.load(cwd)).toEqual(Option.none());
        expect(yield* fileSystem.readFileString(legacyPath)).toBe(legacyContents);
      }),
    );

    it.effect("returns none for malformed JSON without failing", () =>
      Effect.gen(function* () {
        const loader = yield* L3ProjectFileLoader.L3ProjectFileLoader;
        const cwd = yield* makeTempDir;
        yield* writeProjectFile(cwd, "{ not json");

        const loaded = yield* loader.load(cwd);

        expect(Option.isNone(loaded)).toBe(true);
      }),
    );
  });
});
