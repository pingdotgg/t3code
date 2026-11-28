import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as GitWorkTreeBinding from "./gitWorkTreeBinding.ts";

const directory = (ino: bigint): FileSystem.File.Info => ({
  type: "Directory",
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 1n,
  ino: Option.some(ino),
  mode: 0o755,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
});

// Paths that differ only in case: one directory on a case-insensitive volume, two otherwise.
const verifyCaseVariant = (sameDirectory: boolean) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const checkout = path.join(path.sep, "work", "checkout");
    const reported = path.join(path.sep, "work", "Checkout");
    const fileSystem = FileSystem.makeNoop({
      realPath: (target) => Effect.succeed(target),
      lstat: (target) =>
        target === path.join(checkout, ".git")
          ? Effect.succeed(directory(9n))
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "lstat",
              }),
            ),
      stat: (target) => Effect.succeed(directory(target === reported && !sameDirectory ? 2n : 1n)),
    });
    const binding = GitWorkTreeBinding.make(
      () => Effect.die("verify does not run Git"),
      fileSystem,
      path,
      "darwin",
    );
    return yield* Effect.exit(
      binding.verify("test", checkout, reported, path.join(checkout, ".git")),
    );
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("refuses a work tree whose name differs from the checkout only in case", () =>
  Effect.gen(function* () {
    assert.isTrue(Exit.isFailure(yield* verifyCaseVariant(false)));
  }),
);

it.effect("binds a work tree Git names in another case on a case-insensitive volume", () =>
  Effect.gen(function* () {
    const exit = yield* verifyCaseVariant(true);
    assert.isTrue(Exit.isSuccess(exit));
  }),
);
