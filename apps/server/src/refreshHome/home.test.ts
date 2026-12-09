import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ensureInitializedHome, resolveRefreshHome } from "./home.mjs";

const withHome = Effect.fn("test.refreshHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-home-" });
  return { fs, join, home, legacy: join(home, ".t3"), target: join(home, ".refresh") };
});

describe("Refresh home", () => {
  it.effect(
    "copies the default home once and preserves both legacy bytes and later Refresh writes",
    () =>
      Effect.gen(function* () {
        const { fs, join, home, legacy, target } = yield* withHome();
        const bytes = new Uint8Array([0, 0xff, 0x41, 0x80]);
        const relative = join("userdata", "statev2.sqlite");
        yield* fs.makeDirectory(join(legacy, "userdata"), { recursive: true });
        yield* fs.writeFile(join(legacy, relative), bytes);
        const resolution = resolveRefreshHome({ HOME: home });

        expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
          state: "migrated",
          baseDir: target,
          copiedFrom: legacy,
        });
        expect(Array.from(yield* fs.readFile(join(target, relative)))).toEqual(Array.from(bytes));
        expect(Array.from(yield* fs.readFile(join(legacy, relative)))).toEqual(Array.from(bytes));
        yield* fs.writeFileString(join(target, relative), "new Refresh state");

        expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
          state: "existing",
          baseDir: target,
        });
        expect(yield* fs.readFileString(join(target, relative))).toBe("new Refresh state");
        expect(Array.from(yield* fs.readFile(join(legacy, relative)))).toEqual(Array.from(bytes));
        expect((yield* fs.readDirectory(home)).sort()).toEqual([".refresh", ".t3"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates an empty default home and reuses it even if a legacy home appears later", () =>
    Effect.gen(function* () {
      const { fs, join, home, legacy, target } = yield* withHome();
      const resolution = resolveRefreshHome({ HOME: home });

      expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
        state: "fresh",
        baseDir: target,
      });
      expect(yield* fs.readDirectory(target)).toEqual([]);
      yield* fs.makeDirectory(legacy);
      yield* fs.writeFileString(join(legacy, "legacy"), "original");

      expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
        state: "existing",
        baseDir: target,
      });
      expect(yield* fs.readDirectory(target)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "selects --base-dir, REFRESH_HOME, then T3CODE_HOME without importing legacy state",
    () =>
      Effect.gen(function* () {
        const { fs, join, home, legacy } = yield* withHome();
        yield* fs.makeDirectory(legacy);
        yield* fs.writeFileString(join(legacy, "legacy"), "original");
        const t3Home = { HOME: home, T3CODE_HOME: "~/t3-selected" };
        const refreshHome = { ...t3Home, REFRESH_HOME: "~/refresh-selected" };
        const resolutions = [
          [resolveRefreshHome(refreshHome, "~/cli-selected"), "cli-selected"],
          [resolveRefreshHome(refreshHome), "refresh-selected"],
          [resolveRefreshHome(t3Home), "t3-selected"],
        ] as const;

        for (const [resolution, directory] of resolutions) {
          const target = join(home, directory);
          expect(resolution).toEqual({
            baseDir: target,
            isExplicit: true,
            legacySourceDir: legacy,
          });
          expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
            state: "fresh",
            baseDir: target,
          });
          expect(yield* fs.readDirectory(target)).toEqual([]);
        }
        expect((yield* fs.readDirectory(home)).sort()).toEqual([
          ".t3",
          "cli-selected",
          "refresh-selected",
          "t3-selected",
        ]);
        expect(yield* fs.readFileString(join(legacy, "legacy"))).toBe("original");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
