// oxlint-disable effecttsgo/node-builtin-import -- compares Effect's file system with Node's own calls
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** What Node's own `fs.realpath` answers: the path, or the code and system call of its error. */
const nodeRealPath = (target: string) =>
  Effect.callback<string>((resume) => {
    try {
      NodeFS.realpath(target, (error, resolved) =>
        resume(Effect.succeed(error === null ? resolved : `${error.code} ${error.syscall}`)),
      );
    } catch {
      // Node throws at once for a path it cannot pass on.
      resume(Effect.succeed("BadArgument"));
    }
  });

// T3's patch of Effect resolves a path with one asynchronous call on Linux instead of one per folder.
describe.runIf(HostProcess.Platform.defaultValue() === "linux")("FileSystem.realPath", () => {
  it.live("does not wait for the event loop once per folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The temporary folder can itself be behind a link.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-real-path-" })
        .pipe(Effect.flatMap(fs.realPath));
      const deep = path.join(root, ...Array.from({ length: 40 }, () => "d"));
      yield* fs.makeDirectory(deep, { recursive: true });
      const tenAnswers = Effect.forEach(Array.from({ length: 10 }), () => fs.stat(root)).pipe(
        Effect.as("ten answers"),
      );
      assert.equal(yield* Effect.raceFirst(fs.realPath(deep), tenAnswers), deep);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { label: "a folder", target: "/folder" },
    { label: "a link", target: "/link/inside" },
    { label: "a path through a file", target: "/file/inside" },
    { label: "a missing path", target: "/missing" },
    { label: "a link to nothing", target: "/dangling" },
    { label: "links that form a loop", target: "/loop" },
    { label: "a chain of more than 40 links", target: "/chain0" },
    { label: "a folder in one that cannot be searched", target: "/locked/inside" },
    { label: "a name that is too long", target: `/${"x".repeat(300)}` },
    { label: "a NUL byte", target: "/a\0b" },
    // The native call refuses these, and Node resolves them.
    { label: "an empty path", target: undefined },
    { label: "a trailing slash after a file", target: "/file/" },
    { label: "a step back from a file", target: "/file/.." },
    { label: "more than 40 links along one path", target: "/here".repeat(45) },
    { label: "a link to a non-UTF-8 name", target: "/bad-utf8" },
    { label: "a folder whose name contains U+FFFD", target: "/valid-�" },
  ])("answers and fails as Node does for $label", ({ target }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-path-" });
      yield* fs.makeDirectory(path.join(root, "folder", "inside"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "locked"), { mode: 0o600 });
      yield* fs.writeFileString(path.join(root, "file"), "");
      yield* fs.symlink("folder", path.join(root, "link"));
      yield* fs.symlink("nothing", path.join(root, "dangling"));
      yield* fs.symlink("loop", path.join(root, "loop"));
      yield* fs.symlink(".", path.join(root, "here"));
      yield* fs.makeDirectory(path.join(root, "valid-�"));
      NodeFS.mkdirSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]));
      NodeFS.symlinkSync(Buffer.from([0xff]), path.join(root, "bad-utf8"));
      for (let link = 0; link < 45; link++) {
        yield* fs.symlink(
          link === 44 ? "folder" : `chain${link + 1}`,
          path.join(root, `chain${link}`),
        );
      }
      const asked = target === undefined ? "" : root + target;
      const answer = yield* fs.realPath(asked).pipe(
        Effect.catchTags({
          PlatformError: ({ reason }) =>
            Effect.succeed(
              reason._tag === "BadArgument"
                ? reason._tag
                : `${(reason.cause as NodeJS.ErrnoException).code} ${reason.syscall}`,
            ),
        }),
      );
      assert.equal(answer, yield* nodeRealPath(asked));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
