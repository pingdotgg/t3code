import { assert, it } from "@effect/vitest";
import * as ArchPacman from "@t3tools/shared/archPacman";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  activateAkcodeService,
  isAkcodeUserService,
  readActiveAkcodeVersion,
} from "./archPacman.ts";

function harness(
  options: {
    readonly exit?: number;
    readonly desktop?: boolean;
    readonly root?: boolean;
    readonly repoConfigured?: boolean;
    readonly installedVersion?: string;
    readonly mainPid?: string;
  } = {},
) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const layer = Layer.mergeAll(
    Path.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.UserId, options.root ? 0 : 1000),
    Layer.succeed(HostProcess.ExecutablePath, "/home/akshay/.t3/runtime/versions/1.0.7/t3"),
    FileSystem.layerNoop({
      readFileString: (path) => {
        if (path === "/proc/self/cgroup") {
          return Effect.succeed("0::/user.slice/app.slice/akcode.service\n");
        }
        const value = files.get(path);
        return value !== undefined
          ? Effect.succeed(value)
          : Effect.fail(new Error(`ENOENT: ${path}`) as never);
      },
      makeDirectory: () => Effect.void,
      writeFileString: (path, data) =>
        Effect.sync(() => {
          files.set(path, data);
        }),
      rename: (from, to) =>
        Effect.sync(() => {
          const data = files.get(from);
          if (data !== undefined) {
            files.delete(from);
            files.set(to, data);
          }
        }),
      exists: (path) => Effect.succeed(path === "/etc/arch-release" || files.has(path)),
      readDirectory: (path) =>
        Effect.succeed(options.desktop && path.endsWith("/xsessions") ? ["xfce.desktop"] : []),
    }),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
      ...ChildProcessSpawner.make(() => Effect.die("Unexpected process spawn")),
      string: (command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") throw new Error("Unexpected pipeline");
          if (command.command === "pacman-conf") {
            return options.repoConfigured
              ? "https://github.com/akshaynexus/akcode/releases/download/pacman-repo\n"
              : "";
          }
          calls.push([command.command, ...command.args].join(" "));
          return `akcode-cli-bin ${options.installedVersion ?? "1.0.7"}-1\n`;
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
            stdout: options.mainPid ?? String(process.pid),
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
  return { calls, files, layer };
}

it.effect(
  "activates a user-space runtime for akcode.service without sudo or pacman and restarts the user unit",
  () => {
    const { calls, layer } = harness();
    return Effect.gen(function* () {
      assert.isTrue(yield* isAkcodeUserService());
      yield* activateAkcodeService({
        baseDir: "/home/akshay/.t3",
        targetVersion: "1.0.8",
        onHandoffAccepted: () =>
          Effect.sync(() => {
            calls.push("handoff-accepted");
          }),
      });
      assert.equal(yield* readActiveAkcodeVersion("/home/akshay/.t3"), "1.0.8");
      assert.deepEqual(calls, [
        "systemctl --user show --property=MainPID --value akcode.service",
        "handoff-accepted",
        "systemctl --user --no-block restart akcode.service",
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses to restart akcode.service when another process owns it", () => {
  const { calls, layer } = harness({ mainPid: "999999" });
  return Effect.gen(function* () {
    const error = yield* activateAkcodeService({
      baseDir: "/home/akshay/.t3",
      targetVersion: "1.0.8",
    }).pipe(Effect.flip);
    assert.include(error.reason, "does not own akcode.service");
    assert.equal(calls.length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "runs pacman directly without re-adding the repo when [akcode] is already configured",
  () => {
    const { calls, layer } = harness({
      root: true,
      repoConfigured: true,
      installedVersion: "1.0.8",
    });
    return Effect.gen(function* () {
      yield* ArchPacman.upgrade("cli", "1.0.7");
      assert.deepEqual(calls, [
        "/usr/bin/pacman -Syu --needed --noconfirm akcode-cli-bin",
        "pacman -Q akcode-cli-bin",
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("returns a copyable command when sudo is unavailable", () => {
  const { calls, layer } = harness({ exit: 1, desktop: true, repoConfigured: true });
  return Effect.gen(function* () {
    const error = yield* ArchPacman.upgrade("cli").pipe(Effect.flip);
    const command = error.message.split("\n").at(-1)!.trim();
    assert.equal(command, "sudo pacman -Syu --needed --noconfirm akcode-cli-bin akcode-bin");
    assert.equal(calls.length, 1);
  }).pipe(Effect.provide(layer));
});
