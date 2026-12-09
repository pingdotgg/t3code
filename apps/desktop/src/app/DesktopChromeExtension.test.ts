import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as DesktopChromeExtension from "./DesktopChromeExtension.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

it.layer(NodeServices.layer)("DesktopChromeExtension.sync", (it) => {
  it.effect("swaps in one whole copy when several syncs race, and clears crashed swaps", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const resourcesPath = path.join(root, "resources");
      const source = path.join(resourcesPath, "chrome-extension");
      yield* fs.makeDirectory(path.join(source, "icons"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "manifest.json"), '{"name":"T3"}');
      yield* fs.writeFileString(path.join(source, "background.js"), "// v1");
      yield* fs.writeFileString(path.join(source, "icons", "16.png"), "png");
      const stateDir = path.join(root, "userdata");

      const environment = DesktopEnvironment.DesktopEnvironment.of({
        path,
        isPackaged: true,
        resourcesPath,
        stateDir,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);
      const sync = DesktopChromeExtension.sync.pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
      );

      const first = yield* sync;
      expect(first).toBeDefined();
      const target = first!;
      const parent = path.dirname(target);
      yield* fs.makeDirectory(`${target}.staging-crashed`);

      yield* fs.writeFileString(path.join(source, "background.js"), "// v2");
      const results = yield* Effect.all([sync, sync, sync], { concurrency: "unbounded" });
      expect(new Set(results)).toEqual(new Set([target]));
      expect(yield* fs.readFileString(path.join(target, "background.js"))).toBe("// v2");
      expect(yield* fs.readFileString(path.join(target, "icons", "16.png"))).toBe("png");
      expect(
        (yield* fs.readDirectory(parent)).filter((entry) => entry !== path.basename(target)),
      ).toEqual([]);
    }),
  );
});
