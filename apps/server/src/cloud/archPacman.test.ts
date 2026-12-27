import { assert, it } from "@effect/vitest";
import * as ArchPacman from "@t3tools/shared/archPacman";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { isPackagedService, upgradeService } from "./archPacman.ts";

function harness(
  options: { readonly exit?: number; readonly desktop?: boolean; readonly root?: boolean } = {},
) {
  const calls: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.UserId, options.root ? 0 : 1000),
    Layer.succeed(HostProcess.ExecutablePath, "/opt/akcode-cli/t3"),
    FileSystem.layerNoop({
      readFileString: (path) => {
        assert.equal(path, "/proc/self/cgroup");
        return Effect.succeed("0::/user.slice/app.slice/akcode.service\n");
      },
      exists: (path) => Effect.succeed(path === "/etc/arch-release"),
      readDirectory: (path) =>
        Effect.succeed(options.desktop && path.endsWith("/xsessions") ? ["xfce.desktop"] : []),
    }),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
      ...ChildProcessSpawner.make(() => Effect.die("Unexpected process spawn")),
      string: (command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") throw new Error("Unexpected pipeline");
          calls.push([command.command, ...command.args].join(" "));
          return "akcode-cli-bin 0.1.18.fork.4-1\n";
        }),
      exitCode: (command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") throw new Error("Unexpected pipeline");
          if (command.command === "pacman") return ChildProcessSpawner.ExitCode(1);
          calls.push([command.command, ...command.args].join(" "));
          return ChildProcessSpawner.ExitCode(options.exit ?? 0);
        }),
    }),
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: ({ command, args }) =>
        Effect.sync(() => {
          calls.push([command, ...args].join(" "));
          return {
            code: ChildProcessSpawner.ExitCode(0),
            stdout: String(process.pid),
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    }),
  );
  return { calls, layer };
}

it.effect(
  "uses noninteractive elevation and restarts only the package service after confirming its version",
  () => {
    const { calls, layer } = harness();
    return Effect.gen(function* () {
      assert.isTrue(yield* isPackagedService());
      yield* upgradeService("0.1.18-fork.4");
      assert.match(calls[1]!, /^sudo -n .*pacman -Syu --needed --noconfirm akcode-cli-bin$/);
      assert.equal(calls[2], "pacman -Q akcode-cli-bin");
      assert.equal(calls[3], "systemctl --user --no-block restart akcode.service");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("does not restart if the rolling repository has not caught up", () => {
  const { calls, layer } = harness({ root: true, desktop: true });
  return Effect.gen(function* () {
    const error = yield* upgradeService("0.1.18-fork.5").pipe(Effect.flip);
    assert.include(error.reason, "did not install");
    assert.match(
      calls[1]!,
      /^\/usr\/bin\/sh .*pacman -Syu --needed --noconfirm akcode-cli-bin akcode-bin$/,
    );
    assert.equal(calls.length, 3);
  }).pipe(Effect.provide(layer));
});

it.effect("returns a copyable migration command when sudo is unavailable", () => {
  const { calls, layer } = harness({ exit: 1, desktop: true });
  return Effect.gen(function* () {
    const error = yield* ArchPacman.upgrade("cli").pipe(Effect.flip);
    const command = error.message.split("\n").at(-1)!.trim();
    assert.include(command, "sudo /usr/bin/sh -ec '");
    assert.include(command, "https://github.com/akshaynexus/akcode/releases/download/pacman-repo");
    assert.include(command, "pacman -Syu --needed --noconfirm akcode-cli-bin akcode-bin");
    assert.equal(calls.length, 1);
  }).pipe(Effect.provide(layer));
});
