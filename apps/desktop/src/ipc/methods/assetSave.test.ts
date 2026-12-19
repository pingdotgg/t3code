import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { saveAsset } from "./assetSave.ts";

it.effect("streams an asset to the chosen path once, only for the app window", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const savePath = path.join(directory, "clip.mp4");
    const chosen = yield* Deferred.make<Option.Option<string>>();
    // The folder is the user's: a file of theirs with our temporary suffix is not ours to touch.
    const sibling = path.join(directory, "clip.mp4.t3download");
    yield* fs.writeFileString(sibling, "theirs");
    const dialogs: string[] = [];
    const fetched: string[] = [];
    const progress: number[] = [];
    const window = {
      id: 1,
      isDestroyed: () => false,
      setProgressBar: (value: number) => progress.push(value),
      webContents: {
        id: 1,
        session: {
          fetch: async (url: string) => {
            fetched.push(url);
            if (url.includes("missing")) return new Response("Not Found", { status: 404 });
            return url.includes("broken")
              ? new Response(
                  new ReadableStream<Uint8Array>({
                    pull: (controller) => controller.error(new Error("connection lost")),
                  }),
                )
              : new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-length": "4" } });
          },
        },
      },
    };
    const run = (url: string, key: string, sender = 1) =>
      saveAsset.handler({ url, fileName: "videos/clip.mp4", key }, { sender: { id: sender } }).pipe(
        Effect.provideService(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome(window),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Effect.provideService(ElectronDialog.ElectronDialog, {
          pickSavePath: ({ defaultPath }: { readonly defaultPath: string }) => {
            dialogs.push(defaultPath);
            return Deferred.await(chosen);
          },
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
      );

    assert.strictEqual(
      yield* run("https://host.example/api/assets/a/clip.mp4", "clip", 2),
      "failed",
    );
    assert.strictEqual(yield* run("file:///api/assets/a/clip.mp4", "clip"), "failed");
    assert.deepEqual(dialogs, []);

    // Each request mints its own signed URL, so the second save of a file arrives under another one.
    const first = yield* Effect.forkChild(
      run("https://host.example/api/assets/a/clip.mp4", "clip"),
      {
        startImmediately: true,
      },
    );
    const second = yield* Effect.forkChild(
      run("https://host.example/api/assets/b/clip.mp4", "clip"),
      { startImmediately: true },
    );
    yield* Deferred.succeed(chosen, Option.some(savePath));
    assert.deepEqual(yield* Fiber.join(first), "saved");
    assert.deepEqual(yield* Fiber.join(second), "saved");
    assert.deepEqual(dialogs, ["clip.mp4"]);
    assert.deepEqual(fetched, ["https://host.example/api/assets/a/clip.mp4"]);
    assert.deepEqual(yield* fs.readFile(savePath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(progress, [1, -1]);

    // A failed save keeps the file that was already there and leaves no partial one behind.
    assert.strictEqual(
      yield* run("https://host.example/api/assets/missing/clip.mp4", "other"),
      "failed",
    );
    assert.strictEqual(
      yield* run("https://host.example/api/assets/broken/clip.mp4", "other"),
      "failed",
    );
    assert.deepEqual((yield* fs.readDirectory(directory)).toSorted(), [
      "clip.mp4",
      "clip.mp4.t3download",
    ]);
    assert.deepEqual(yield* fs.readFile(savePath), new Uint8Array([1, 2, 3, 4]));
    assert.strictEqual(yield* fs.readFileString(sibling), "theirs");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
