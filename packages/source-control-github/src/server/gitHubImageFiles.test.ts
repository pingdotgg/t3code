import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readPullRequestImages } from "./gitHubImageFiles.ts";

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  return { fs, file: (name: string) => path.join(dir, name) };
});

it.layer(NodeServices.layer)("readPullRequestImages", (it) => {
  it.effect("returns the original bytes and verified types in input order", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* fixture;
      const images = [
        { name: "start.PNG", contentType: "image/png", bytes: png },
        { name: "photo.jpg", contentType: "image/jpeg", bytes: Uint8Array.of(0xff, 0xd8, 0xff) },
        { name: "clip.gif", contentType: "image/gif", bytes: new TextEncoder().encode("GIF89a") },
        {
          name: "end.webp",
          contentType: "image/webp",
          bytes: new TextEncoder().encode("RIFF1234WEBP"),
        },
      ];
      for (const { name, bytes } of images) yield* fs.writeFile(file(name), bytes);
      expect(yield* readPullRequestImages(images.map(({ name }) => file(name)))).toEqual(images);
    }),
  );

  it.effect("requires 1–10 absolute paths with distinct basenames", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* fixture;
      const first = file("start.png");
      yield* fs.writeFile(first, png);
      for (const paths of [[], Array.from({ length: 11 }, () => first)]) {
        expect((yield* Effect.flip(readPullRequestImages(paths))).message).toContain("1 and 10");
      }
      expect((yield* Effect.flip(readPullRequestImages(["start.png"]))).message).toContain(
        "absolute",
      );
      for (const network of [
        "//host/share/a.png",
        String.raw`\\.\pipe\a.png`,
        "/\\host/share/a.png",
      ]) {
        expect((yield* Effect.flip(readPullRequestImages([network]))).message).toContain("local");
      }
      const duplicate = yield* Effect.flip(readPullRequestImages([first, file("other/start.png")]));
      expect(duplicate.message).toContain("Duplicate");
    }),
  );

  it.effect("rejects the entire batch for a mismatched, unknown or unsupported image", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* fixture;
      const first = file("start.png");
      yield* fs.writeFile(first, png);
      yield* fs.writeFile(file("wrong.jpg"), png);
      yield* fs.writeFileString(file("fake.png"), "plain text");
      yield* fs.writeFileString(file("other.svg"), "<svg/>");
      for (const name of ["wrong.jpg", "fake.png", "other.svg"]) {
        expect((yield* Effect.flip(readPullRequestImages([first, file(name)]))).message).toContain(
          name,
        );
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)("refuses a symlink even to a valid image", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* fixture;
      yield* fs.writeFile(file("image.png"), png);
      yield* fs.symlink(file("image.png"), file("link.png"));
      expect((yield* Effect.flip(readPullRequestImages([file("link.png")]))).message).toContain(
        "regular file",
      );
    }),
  );

  it.effect("accepts the exact byte limits and rejects excess per image or in total", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* fixture;
      const limit = 10 * 1024 * 1024;
      const pair = [file("one.png"), file("two.png")];
      for (const path of pair) {
        yield* fs.writeFile(path, png);
        yield* fs.truncate(path, limit);
      }
      expect((yield* readPullRequestImages(pair)).map(({ bytes }) => bytes.length)).toEqual([
        limit,
        limit,
      ]);
      const extra = file("extra.png");
      yield* fs.writeFile(extra, png);
      expect((yield* Effect.flip(readPullRequestImages([...pair, extra]))).message).toContain(
        "20 MiB",
      );
      yield* fs.truncate(extra, limit + 1);
      expect((yield* Effect.flip(readPullRequestImages([extra]))).message).toContain("10 MiB");
    }),
  );
});
