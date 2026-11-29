// @effect-diagnostics nodeBuiltinImport:off - NodeServices supplies the filesystem and path services for the launcher.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ExternalLauncher from "./externalLauncher.ts";

const defaultPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const windowsPowerShell = String.raw`Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const mountedPowerShell = "/custom-mount/d/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const missing = PlatformError.systemError({
  _tag: "NotFound",
  module: "ChildProcess",
  method: "spawn",
});
const target = "http://localhost:3773";

it.effect.each([
  {
    lookup: "SYSTEMROOT",
    env: { SYSTEMROOT: "D:\\Windows", windir: "E:\\Windows" },
    drive: "D",
    executable: mountedPowerShell,
  },
  { lookup: "windir", env: { windir: "D:\\Windows" }, drive: "D", executable: mountedPowerShell },
  { lookup: "PATH", env: {}, drive: "C", executable: "powershell.exe" },
])("opens the WSL browser via $lookup with the requested URL", ({ env, drive, executable }) =>
  Effect.gen(function* () {
    const spawned: ChildProcess.StandardCommand[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          throw new Error("Expected a standard command");
        spawned.push(command);
        if (command.command === defaultPowerShell) return yield* missing;
        if (command.command === "wslpath" && executable === "powershell.exe") return yield* missing;
        assert.include(["wslpath", executable], command.command);
        const stdout =
          command.command === "wslpath"
            ? Stream.make(new TextEncoder().encode(mountedPowerShell + "\n"))
            : Stream.empty;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout,
          stderr: Stream.empty,
          all: stdout,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    yield* ExternalLauncher.ExternalLauncher.use((launcher) => launcher.launchBrowser(target)).pipe(
      Effect.provide(ExternalLauncher.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { ...env, WSL_DISTRO_NAME: "Ubuntu" } }),
        ),
      ),
    );
    assert.deepEqual(
      spawned.map((command) => command.command),
      [defaultPowerShell, "wslpath", executable],
    );
    assert.deepEqual(spawned[1]?.args, ["-u", `${drive}:\\${windowsPowerShell}`]);
    const encoded = String(spawned[2]?.args.at(-1));
    assert.include(Buffer.from(encoded, "base64").toString("utf16le"), `Start '${target}'`);
  }).pipe(Effect.provide(NodeServices.layer)),
);
