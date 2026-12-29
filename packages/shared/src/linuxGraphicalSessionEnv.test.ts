import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import {
  layerLinuxGraphicalSessionEnv,
  readLinuxGraphicalSessionEnv,
  withLinuxGraphicalSessionEnv,
} from "./linuxGraphicalSessionEnv.ts";

const makeSpawner = (
  result: { readonly stdout?: string; readonly exitCode?: number },
  onSpawn?: (command: ChildProcess.StandardCommand) => void,
) =>
  ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand") onSpawn?.(command);
    const code = ChildProcessSpawner.ExitCode(result.exitCode ?? 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(result.stdout ?? "")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

const BUSCTL_OUTPUT = JSON.stringify({
  type: "as",
  data: [
    "HOME=/home/user",
    "DISPLAY=:0",
    "WAYLAND_DISPLAY=wayland-1",
    "XAUTHORITY=/home/user/auth files/cookie",
  ],
});

describe("linuxGraphicalSessionEnv", () => {
  it.effect(
    "backfills headless Linux service env with bounded busctl teardown while honoring overrides and guards",
    () =>
      Effect.gen(function* () {
        const spawned: ChildProcess.StandardCommand[] = [];
        const spawner = makeSpawner({ stdout: BUSCTL_OUTPUT }, (command) => spawned.push(command));
        const liveLayer = layerLinuxGraphicalSessionEnv.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        );

        const backfilled = yield* withLinuxGraphicalSessionEnv({
          PATH: "/usr/bin",
          DISPLAY: "",
        }).pipe(
          Effect.provide(liveLayer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        );

        expect(spawned).toHaveLength(1);
        expect(spawned[0]?.options.forceKillAfter).toBe("1 second");
        expect(backfilled).toEqual({
          PATH: "/usr/bin",
          DISPLAY: "",
          WAYLAND_DISPLAY: "wayland-1",
          XAUTHORITY: "/home/user/auth files/cookie",
        });

        // Skips busctl when host or target already has a display, off Linux, or when unprovided.
        expect(
          yield* withLinuxGraphicalSessionEnv({ PATH: "/usr/bin" }).pipe(
            Effect.provide(liveLayer),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              PATH: "/usr/bin",
              WAYLAND_DISPLAY: "wayland-0",
            }),
          ),
        ).toEqual({ PATH: "/usr/bin" });
        expect(
          yield* withLinuxGraphicalSessionEnv({ PATH: "/usr/bin", DISPLAY: ":99" }).pipe(
            Effect.provide(liveLayer),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
          ),
        ).toEqual({ PATH: "/usr/bin", DISPLAY: ":99" });
        expect(
          yield* withLinuxGraphicalSessionEnv({ PATH: "/usr/bin" }).pipe(
            Effect.provide(liveLayer),
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
          ),
        ).toEqual({ PATH: "/usr/bin" });
        expect(
          yield* withLinuxGraphicalSessionEnv({ PATH: "/usr/bin" }).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ).toEqual({ PATH: "/usr/bin" });
        expect(spawned).toHaveLength(1);
      }),
  );

  it.effect("ignores busctl output when the process exits non-zero", () =>
    Effect.gen(function* () {
      const result = yield* readLinuxGraphicalSessionEnv().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeSpawner({
            stdout: JSON.stringify({ data: ["DISPLAY=:999"] }),
            exitCode: 42,
          }),
        ),
      );
      expect(result).toEqual({});
    }),
  );
});
