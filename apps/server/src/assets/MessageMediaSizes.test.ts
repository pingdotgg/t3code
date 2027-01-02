import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { mediaCopyPath, removeThreadCopies } from "./MediaCopies.ts";
import { readMessageMedia, readViewedImageSize } from "./MessageMediaSizes.ts";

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

it.layer(NodeServices.layer)("readMessageMedia", (it) => {
  it.effect("[#54039] keeps what each reply showed after its file is rewritten or deleted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { attachmentsDir, secretsDir } = yield* ServerConfig.ServerConfig;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "reply-image-" });
      const shot = `${root}/shot.png`;
      const reply = Effect.fnUntraced(function* (id: string, text: string) {
        const media: { mediaCopies?: Record<string, string> } = {};
        yield* readMessageMedia({ threadId: "thread", id, text }, root, media);
        return media.mediaCopies;
      });
      const keptBy = Effect.fnUntraced(function* (id: string, text: string, key = shot) {
        const copy = (yield* reply(id, text))?.[key];
        return copy === undefined
          ? null
          : yield* fileSystem.readFileString(mediaCopyPath(attachmentsDir, copy)!);
      });

      yield* fileSystem.writeFileString(shot, "first");
      assert.equal(yield* keptBy("one", `![Shot](${shot})`), "first");
      const first = mediaCopyPath(
        attachmentsDir,
        (yield* reply("one", `![Shot](${shot})`))![shot]!,
      )!;
      yield* fileSystem.writeFileString(shot, "second");
      // A reply sent again with more in it keeps the image it had.
      assert.equal(yield* keptBy("one", `![Shot](${shot}) and more`), "first");
      // Two ways to write one path share a copy.
      const both = `![Shot](shot.png) ![Shot](${shot})`;
      assert.equal(yield* keptBy("two", both, "shot.png"), "second");
      assert.equal(yield* keptBy("two", both), "second");
      yield* fileSystem.remove(shot);
      assert.equal(yield* fileSystem.readFileString(first), "first");
      assert.isUndefined(yield* reply("three", `![Shot](${shot})`));

      if (symlinksSupported) {
        // The file a link leads to decides what it is, and the server's own files are never kept.
        yield* fileSystem.writeFileString(`${root}/real.jpg`, "linked");
        yield* fileSystem.symlink(`${root}/real.jpg`, shot);
        assert.equal(yield* keptBy("four", `![Shot](${shot})`), "linked");
        yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
        yield* fileSystem.writeFileString(`${secretsDir}/key.png`, "private");
        yield* fileSystem.remove(shot);
        yield* fileSystem.symlink(`${secretsDir}/key.png`, shot);
        assert.isNull(yield* keptBy("five", `![Shot](${shot})`));
      }

      yield* removeThreadCopies("another thread", new Set());
      assert.isTrue(yield* fileSystem.exists(first));
      yield* removeThreadCopies("thread", new Set());
      assert.isFalse(yield* fileSystem.exists(first));
    }).pipe(
      Effect.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-kept-" })),
    ),
  );
});
