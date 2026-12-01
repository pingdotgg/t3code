// @effect-diagnostics nodeBuiltinImport:off -- Stands in for Electron's non-CLOEXEC descriptors around a real spawn.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";

import * as LinuxRelaunch from "./LinuxRelaunch.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe("linuxRelaunchTarget", () => {
  it("relaunches the AppImage only for an executable inside its mount", () => {
    const env = { APPIMAGE: "/home/me/T3-Code.AppImage", APPDIR: "/tmp/.mount_T3abc" };
    assert.strictEqual(
      LinuxRelaunch.linuxRelaunchTarget("/tmp/.mount_T3abc/t3code", env),
      "/home/me/T3-Code.AppImage",
    );
    assert.strictEqual(
      LinuxRelaunch.linuxRelaunchTarget("/tmp/.mount_T3abcd/t3code", env),
      "/tmp/.mount_T3abcd/t3code",
    );
    assert.strictEqual(
      LinuxRelaunch.linuxRelaunchTarget("/opt/T3 Code/t3code", { APPIMAGE: env.APPIMAGE }),
      "/opt/T3 Code/t3code",
    );
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("spawnRelaunchAfterExit", () => {
  it.live("starts the app once this process exits, without no_new_privs or leaked fds", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-linux-relaunch-" });
      const exitedMarker = path.join(dir, "parent-exited");
      const reportPath = path.join(dir, "report.txt");
      const appPath = path.join(dir, "t3code");
      yield* fileSystem.writeFileString(
        appPath,
        [
          "#!/bin/sh",
          `{ [ -e '${exitedMarker}' ] && echo after-exit || echo before-exit`,
          '  printf "arg:%s\\n" "$@"',
          "  grep NoNewPrivs /proc/self/status",
          "  ls /proc/self/fd",
          `} > '${reportPath}'`,
          "",
        ].join("\n"),
      );
      yield* fileSystem.chmod(appPath, 0o755);

      // Electron holds files without O_CLOEXEC, which Node cannot, so fd 7 stands in for them.
      const relaunched = yield* Deferred.make<void>();
      const realSpawn = childProcess.spawn;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          childProcess.spawn = (command, args, options) => {
            const spawned = realSpawn(
              "bash",
              ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
              options,
            );
            spawned.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
            return spawned;
          };
          NodeModule.syncBuiltinESMExports();
        }),
        () =>
          Effect.sync(() => {
            childProcess.spawn = realSpawn;
            NodeModule.syncBuiltinESMExports();
          }),
      );

      const child = LinuxRelaunch.spawnRelaunchAfterExit(appPath, ["two words", "--flag"]);
      if (child === undefined) return assert.fail("the relaunch helper did not start");

      // Closing the pipe is what this process exiting does.
      yield* fileSystem.writeFileString(exitedMarker, "");
      child.stdin?.end();
      yield* Deferred.await(relaunched);

      const report = (yield* fileSystem.readFileString(reportPath)).trim().split("\n");
      const ownNoNewPrivs = (yield* fileSystem.readFileString("/proc/self/status"))
        .split("\n")
        .find((line) => line.startsWith("NoNewPrivs:"));
      assert.deepStrictEqual(report.slice(0, 4), [
        "after-exit",
        "arg:two words",
        "arg:--flag",
        ownNoNewPrivs,
      ]);
      assert.notInclude(report.slice(4), "7", `relaunched app inherited fd 7: ${report.join(" ")}`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
