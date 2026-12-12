import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { listSystemFontFamilies } from "./DesktopSystemFonts.ts";

const spawnerWithStdout = (stdout: Stream.Stream<Uint8Array>, spawned: string[] = []) =>
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      spawned.push(command._tag === "StandardCommand" ? command.command : "");
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

const list = (
  platform: NodeJS.Platform,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  listSystemFontFamilies().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, platform),
  );

describe("listSystemFontFamilies", () => {
  it.effect("reads one family per line on macOS", () =>
    Effect.gen(function* () {
      const stdout = Stream.make(new TextEncoder().encode("Avenir Next\nSF Pro\n\nZapfino\n"));
      assert.deepStrictEqual(yield* list("darwin", spawnerWithStdout(stdout)), [
        "Avenir Next",
        "SF Pro",
        "Zapfino",
      ]);
    }),
  );

  it.effect("asks nothing where a running renderer cannot draw a new font", () =>
    Effect.gen(function* () {
      const spawned: string[] = [];
      const spawner = spawnerWithStdout(Stream.make(new TextEncoder().encode("Arial\n")), spawned);
      assert.deepStrictEqual(yield* list("win32", spawner), []);
      assert.deepStrictEqual(yield* list("linux", spawner), []);
      assert.deepStrictEqual(spawned, []);
    }),
  );

  it.effect("reports no fonts when the query hangs", () =>
    Effect.gen(function* () {
      const fiber = yield* list("darwin", spawnerWithStdout(Stream.never)).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), []);
    }),
  );
});
