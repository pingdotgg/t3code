import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readGtkPrimaryPasteEnabled } from "./DesktopPrimaryPaste.ts";

const encoder = new TextEncoder();

const spawnerWithStdout = (
  stdout: Stream.Stream<Uint8Array> | ((command: string) => Stream.Stream<Uint8Array>),
) =>
  ChildProcessSpawner.make((command) =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout:
          typeof stdout === "function"
            ? stdout(command._tag === "StandardCommand" ? command.command : "")
            : stdout,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

const notFound = PlatformError.systemError({
  _tag: "NotFound",
  module: "ChildProcess",
  method: "spawn",
  description: "not found",
});

const read = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  desktop = "ubuntu:GNOME",
) =>
  readGtkPrimaryPasteEnabled.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Environment, { XDG_CURRENT_DESKTOP: desktop }),
  );

describe("readGtkPrimaryPasteEnabled", () => {
  it.effect("uses GNOME's effective primary paste setting in mixed-case sessions", () =>
    Effect.gen(function* () {
      const spawner = spawnerWithStdout((command) =>
        command === "gsettings" ? Stream.make(encoder.encode("false\n")) : Stream.empty,
      );
      assert.isFalse(yield* read(spawner, "ubuntu:Gnome"));
      assert.isTrue(yield* read(spawner, "not-gnome"));
    }),
  );

  it.effect("is disabled only when gsettings prints false", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* read(spawnerWithStdout(Stream.make(encoder.encode("false\n")))));
      assert.isTrue(yield* read(spawnerWithStdout(Stream.make(encoder.encode("true\n")))));
      // A missing schema prints nothing on stdout.
      assert.isTrue(yield* read(spawnerWithStdout(Stream.empty)));
    }),
  );

  it.effect("stays enabled when gsettings cannot run", () =>
    Effect.gen(function* () {
      const missing = ChildProcessSpawner.make(() => Effect.fail(notFound));
      assert.isTrue(yield* read(missing));
    }),
  );
});
