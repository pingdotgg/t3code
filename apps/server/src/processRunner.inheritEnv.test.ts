import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "./processRunner.ts";

const ENV = { PATH: "C:\\isolated", JARVIS_COPY: "work" };
const ARGS = ["a value", "x & y"];

it.effect.each([
  { inheritEnv: false, env: ENV, extendEnv: false },
  { inheritEnv: false, env: undefined, extendEnv: false },
  { inheritEnv: true, env: ENV, extendEnv: true },
  { inheritEnv: true, env: undefined, extendEnv: undefined },
  { inheritEnv: undefined, env: ENV, extendEnv: true },
  { inheritEnv: undefined, env: undefined, extendEnv: undefined },
])("spawns with inheritEnv=$inheritEnv and env=$env", ({ inheritEnv, env, extendEnv }) =>
  Effect.gen(function* () {
    const commands: ChildProcess.Command[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        commands.push(command);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    yield* ProcessRunner.ProcessRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({ command: "jarvis.cmd", args: ARGS, inheritEnv, env }),
      ),
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\host", PRIVATE: "host" }),
      Effect.provideService(SpawnExecutableResolution, () => "C:\\host\\jarvis.cmd"),
    );
    expect(commands).toHaveLength(1);
    const command = commands[0];
    if (command === undefined || !ChildProcess.isStandardCommand(command)) {
      throw new Error("Expected a single standard command");
    }
    expect(command.options.extendEnv).toBe(extendEnv);
    expect(command.options.env).toEqual(inheritEnv === false ? (env ?? {}) : env);
    if (inheritEnv === false) {
      expect(command.command).toBe("jarvis.cmd");
      expect(command.args).toEqual(ARGS);
      expect(command.options.shell).toBe(false);
    } else {
      expect(command.command).toContain("C:\\host\\jarvis.cmd");
      expect(command.args).toEqual([]);
      expect(command.options.shell).toBe(true);
    }
  }),
);
