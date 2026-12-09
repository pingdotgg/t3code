import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as AppleCalendar from "./AppleCalendar.ts";

const encoder = new TextEncoder();
const text = (value: string) => (value ? Stream.make(encoder.encode(value)) : Stream.empty);

type HelperOutput = { stdout?: string; exitCode: number; exit?: Deferred.Deferred<void> };

function makeProcess(result: HelperOutput) {
  const exitCode = (result.exit ? Deferred.await(result.exit) : Effect.void).pipe(
    Effect.as(ChildProcessSpawner.ExitCode(result.exitCode)),
  );
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdout: text(result.stdout ?? ""),
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function setup(result: HelperOutput, options: { platform?: string; exists?: boolean } = {}) {
  const commands: Array<ReadonlyArray<string>> = [];
  const layer = AppleCalendar.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: options.platform ?? "darwin",
          isPackaged: true,
          resourcesPath: "/app/Resources",
          path: { join: (...parts: string[]) => parts.join("/") },
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        FileSystem.layerNoop({ exists: () => Effect.succeed(options.exists ?? true) }),
        Layer.succeed(HostProcess.Environment, {}),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const { command: executable, args } = command as unknown as {
              command: string;
              args: ReadonlyArray<string>;
            };
            commands.push([executable, ...args]);
            return Effect.succeed(makeProcess(result));
          }),
        ),
      ),
    ),
  );
  return { commands, layer };
}

const meeting = {
  title: "Standup",
  startMs: 1,
  endMs: 2,
  allDay: false,
  calendar: "Work",
  color: "#1badf8",
  url: "https://teams.microsoft.com/l/meetup-join/x",
};

describe("AppleCalendar", () => {
  it.effect.each([
    [
      { stdout: JSON.stringify({ access: "granted", events: [meeting] }), exitCode: 0 },
      { access: "granted", events: [meeting] },
    ],
    [
      { stdout: '{"access":"denied","events":[]}', exitCode: 0 },
      { access: "denied", events: [] },
    ],
    [{ exitCode: 1 }, { access: "unavailable", events: [] }],
    [
      { stdout: "not json", exitCode: 0 },
      { access: "unavailable", events: [] },
    ],
  ] as const)("maps helper output %j to %j", ([output, expected]) => {
    const { layer, commands } = setup(output);
    return Effect.gen(function* () {
      const calendar = yield* AppleCalendar.AppleCalendar;
      assert.deepEqual(yield* calendar.events, expected);
      assert.deepEqual(commands, [
        ["/app/Resources/apple-calendar/t3-apple-calendar", "events", "--request"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    ["linux", true],
    ["darwin", false],
  ] as const)(
    "reports unavailable without running a helper on %s (exists: %s)",
    ([platform, exists]) => {
      const { layer, commands } = setup({ exitCode: 0 }, { platform, exists });
      return Effect.gen(function* () {
        const calendar = yield* AppleCalendar.AppleCalendar;
        assert.deepEqual(yield* calendar.events, { access: "unavailable", events: [] });
        assert.lengthOf(commands, 0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("shares one helper between reads that start while the first is running", () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<void>();
      const { layer, commands } = setup({
        stdout: '{"access":"granted","events":[]}',
        exitCode: 0,
        exit,
      });
      return yield* Effect.gen(function* () {
        const calendar = yield* AppleCalendar.AppleCalendar;
        const first = yield* calendar.events.pipe(Effect.forkChild({ startImmediately: true }));
        const second = yield* calendar.events.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(exit, undefined);
        assert.deepEqual(yield* Fiber.join(first), { access: "granted", events: [] });
        assert.deepEqual(yield* Fiber.join(second), { access: "granted", events: [] });
        assert.lengthOf(commands, 1);
        yield* calendar.events;
        assert.lengthOf(commands, 2);
      }).pipe(Effect.provide(layer));
    }),
  );
});
