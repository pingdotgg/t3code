import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readIsMetered } from "./DesktopNetworkCost.ts";

const spawnerPrinting = (stdout: string) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

const read = (platform: NodeJS.Platform, stdout: string) =>
  readIsMetered.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerPrinting(stdout)),
    Effect.provideService(HostProcess.Platform, platform),
  );

describe("readIsMetered", () => {
  it.effect("reads the Windows connection cost", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* read("win32", "Fixed\r\n"));
      assert.isTrue(yield* read("win32", "Variable\r\n"));
      assert.isFalse(yield* read("win32", "Unrestricted\r\n"));
      assert.isFalse(yield* read("win32", "Unknown\r\n"));
      // No profile with internet access prints nothing.
      assert.isFalse(yield* read("win32", ""));
    }),
  );

  it.effect("reads NetworkManager's metered state on Linux", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* read("linux", "u 1\n"));
      assert.isTrue(yield* read("linux", "u 3\n"));
      assert.isFalse(yield* read("linux", "u 0\n"));
      assert.isFalse(yield* read("linux", "u 2\n"));
      assert.isFalse(yield* read("linux", "u 4\n"));
    }),
  );
});
