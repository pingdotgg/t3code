import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readGnomeHourCycle } from "./DesktopClockFormat.ts";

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

const read = (stdout: string, desktop = "ubuntu:GNOME") =>
  readGnomeHourCycle.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerPrinting(stdout)),
    Effect.provideService(HostProcess.Environment, { XDG_CURRENT_DESKTOP: desktop }),
  );

describe("readGnomeHourCycle", () => {
  it.effect("matches GNOME case-insensitively as a whole session token", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* read("'12h'\n", "ubuntu:gnome"), "h12");
      assert.isUndefined(yield* read("'12h'\n", "not-gnome"));
    }),
  );

  it.effect("maps GNOME's clock-format to an hour cycle", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* read("'24h'\n"), "h23");
      assert.strictEqual(yield* read("'12h'\n"), "h12");
      // A missing schema prints nothing on stdout.
      assert.isUndefined(yield* read(""));
    }),
  );

  it.effect("ignores the GNOME schema outside a GNOME session", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* read("'24h'\n", "KDE"));
    }),
  );
});
