import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

it.effect.each(["t3code", "T3 Code (Alpha)"])(
  "never imports T3 Code's %s settings",
  (profileName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appData = yield* fs.makeTempDirectoryScoped({ prefix: "biscuit-legacy-" });
      const leveldb = path.join(appData, profileName, "Local Storage", "leveldb");
      yield* fs.makeDirectory(leveldb, { recursive: true });
      yield* fs.writeFileString(path.join(leveldb, "000003.log"), "t3 settings");
      const userData = path.join(appData, "biscuit-code");
      yield* fs.makeDirectory(userData, { recursive: true });

      const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage.pipe(
        Effect.provide(DesktopLegacyLocalStorage.layer),
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          appDataDirectory: appData,
          isDevelopment: false,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      );
      yield* legacy.load(userData);

      assert.isTrue(Option.isNone(yield* legacy.take));
      assert.isTrue(yield* fs.exists(path.join(userData, "v1-local-storage-imported")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
