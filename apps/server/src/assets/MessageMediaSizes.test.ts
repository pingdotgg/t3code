import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { keepViewedImage, readViewedImageSize } from "./MessageMediaSizes.ts";

const PNG_3X2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==",
  "base64",
);

it.layer(NodeServices.layer)("readViewedImageSize", (it) => {
  it.effect("reads the image a tool opened, but never touches a network path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "viewed-image-" });
      yield* fileSystem.writeFile(path.join(root, "shot 100%25#1.png"), PNG_3X2);
      const opened: string[] = [];
      const read = (viewedPath: string) =>
        readViewedImageSize(viewedPath, root).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            realPath: (file) => {
              opened.push(file);
              return fileSystem.realPath(file);
            },
          }),
        );

      assert.deepEqual(yield* read("shot 100%25#1.png"), { width: 3, height: 2 });
      assert.lengthOf(opened, 1);

      // Windows signs in to a share's host as soon as anything opens the path.
      for (const share of [
        "\\\\host\\share\\x.png",
        "//host/share/x.png",
        "file://host/share/x.png",
      ]) {
        assert.isNull(yield* read(share));
      }
      assert.lengthOf(opened, 1);
    }),
  );
});

it.effect("[#41918] keeps what each read saw after its file is rewritten or deleted", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    const threadId = ThreadId.make("thread-1");
    const read = (viewedImagePath: string, received?: string) => {
      const output = received && [{ type: "image", mimeType: "image/jpeg", data: btoa(received) }];
      return keepViewedImage({ threadId, viewedImagePath, output }, cwd);
    };
    yield* fileSystem.writeFileString(`${cwd}/shot.png`, "first");
    const first = yield* read("shot.png");
    assert.equal(yield* read("shot.png"), first);
    // The next command rewrote the file before the server saw the second read finish.
    yield* fileSystem.writeFileString(`${cwd}/shot.png`, "third");
    const copies = [first, yield* read("shot.png", "second"), yield* read("shot.png")];
    yield* fileSystem.remove(`${cwd}/shot.png`);
    const kept = yield* Effect.forEach(copies, (copy) => fileSystem.readFileString(copy!));
    assert.deepEqual(kept, ["first", "second", "third"]);
    assert.deepEqual(
      copies.map((copy) => copy!.split(/[\\/]/).at(-1)),
      ["shot.png", "shot.jpg", "shot.png"],
    );
    assert.isNull(yield* read(`${secretsDir}/key.png`, "private"));
  }).pipe(
    Effect.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-kept-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
