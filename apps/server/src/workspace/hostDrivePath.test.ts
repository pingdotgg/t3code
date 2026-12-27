import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { opensWindowsDrivePaths } from "./hostDrivePath.ts";

const translator = (stdout: string | undefined) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(stdout === undefined ? 1 : 0)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(stdout === undefined ? 1 : 0),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: stdout === undefined ? Stream.empty : Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

it.effect.each([
  { host: "Windows", platform: "win32", wslpath: undefined, opens: true },
  // A custom WSL2 kernel need not say "microsoft"; the translator still maps the drive.
  { host: "WSL", platform: "linux", wslpath: "/mnt/c/\n", opens: true },
  { host: "Linux", platform: "linux", wslpath: undefined, opens: false },
] as const)("opens Windows drive paths on $host: $opens", ({ platform, wslpath, opens }) =>
  Effect.gen(function* () {
    assert.equal(yield* opensWindowsDrivePaths(), opens);
  }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, translator(wslpath)),
  ),
);
