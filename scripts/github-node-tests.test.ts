import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

it.live("runs the GitHub scripts' node:test suites", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = path.join(import.meta.dirname, "../.github/scripts");
    const files = (yield* fs.readDirectory(directory))
      .filter((file) => file.endsWith(".test.cjs"))
      .sort();
    assert.isNotEmpty(files);
    yield* spawner
      .exitCode(
        ChildProcess.make(process.execPath, ["--test", ...files], {
          cwd: directory,
          stdout: "inherit",
          stderr: "inherit",
        }),
      )
      .pipe(Effect.map((code) => assert.strictEqual(code, 0)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
