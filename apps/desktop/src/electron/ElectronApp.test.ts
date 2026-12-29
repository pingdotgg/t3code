// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real Linux helper and watches its output file without polling.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock, relaunchMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
  relaunchMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
    relaunch: relaunchMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";
import {
  LinuxRelaunch,
  relaunchOnLinux,
  resolveLinuxRelaunchTarget,
  type LinuxRelaunchOptions,
} from "./linuxRelaunch.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
    relaunchMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it("resolves AppImage self-relaunches and preserves explicit channel-switch targets", () => {
    assert.deepStrictEqual(
      resolveLinuxRelaunchTarget({
        executablePath: "/opt/T3 Code (Beta)/t3code",
        argv: ["/opt/T3 Code (Beta)/t3code", "--no-sandbox"],
        env: {},
      }),
      { execPath: "/opt/T3 Code (Beta)/t3code", args: ["--no-sandbox"] },
    );

    assert.deepStrictEqual(
      resolveLinuxRelaunchTarget({
        options: { execPath: "/tmp/.mount_T3/t3code", args: ["--flag"] },
        executablePath: "/tmp/.mount_T3/t3code",
        argv: ["/tmp/.mount_T3/t3code"],
        env: { APPIMAGE: "/home/user/T3-Code.AppImage" },
      }),
      { execPath: "/home/user/T3-Code.AppImage", args: ["--flag"] },
    );

    assert.deepStrictEqual(
      resolveLinuxRelaunchTarget({
        options: { execPath: "/opt/T3 Code (Nightly)/t3code", args: [] },
        executablePath: "/tmp/.mount_T3/t3code",
        argv: ["/tmp/.mount_T3/t3code", "--old-flag"],
        env: { APPIMAGE: "/home/user/T3-Code.AppImage" },
      }),
      { execPath: "/opt/T3 Code (Nightly)/t3code", args: [] },
    );
  });

  it.effect("uses the Linux relaunch helper instead of Electron.app.relaunch on Linux", () => {
    const captured: Array<LinuxRelaunchOptions> = [];
    return Effect.gen(function* () {
      const app = yield* ElectronApp.ElectronApp;
      yield* app.relaunch({ execPath: "/opt/T3 Code (Beta)/t3code", args: ["--flag"] });

      assert.strictEqual(relaunchMock.mock.calls.length, 0);
      assert.deepStrictEqual(captured, [
        {
          execPath: "/opt/T3 Code (Beta)/t3code",
          args: ["--flag"],
          cwd: "/workspace",
          env: { PATH: "/usr/bin" },
        },
      ]);
    }).pipe(
      Effect.provide(ElectronApp.layer),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code (Beta)/t3code"),
      Effect.provideService(HostProcess.Arguments, ["/opt/T3 Code (Beta)/t3code", "--ignored"]),
      Effect.provideService(HostProcess.WorkingDirectory, "/workspace"),
      Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
      Effect.provideService(LinuxRelaunch, (options) => {
        captured.push(options);
      }),
    );
  });

  it.effect.each(["darwin", "win32"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "delegates to Electron.app.relaunch on %s",
    (platform) => {
      const captured: Array<LinuxRelaunchOptions> = [];
      return Effect.gen(function* () {
        const app = yield* ElectronApp.ElectronApp;
        yield* app.relaunch({ execPath: "/Applications/T3 Code", args: ["--flag"] });

        assert.deepStrictEqual(relaunchMock.mock.calls, [
          [{ execPath: "/Applications/T3 Code", args: ["--flag"] }],
        ]);
        assert.deepStrictEqual(captured, []);
      }).pipe(
        Effect.provide(ElectronApp.layer),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(LinuxRelaunch, (options) => {
          captured.push(options);
        }),
      );
    },
  );
});

const readNoNewPrivs = () =>
  NodeFS.readFileSync("/proc/self/status", "utf8")
    .split("\n")
    .find((line) => line.startsWith("NoNewPrivs:"))
    ?.split(":")[1]
    ?.trim();

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("relaunchOnLinux", () => {
  it.live("waits for exit and preserves target, args, cwd, env, and NoNewPrivs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-linux-relaunch-" });
      const appDir = path.join(dir, "T3 Code (Beta)");
      const target = path.join(appDir, "t3code");
      const reportPath = path.join(dir, "report.txt");
      const stagingPath = path.join(dir, "report.tmp");
      yield* fileSystem.makeDirectory(appDir);
      yield* fileSystem.writeFileString(
        target,
        [
          "#!/bin/bash",
          "nnp=$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)",
          `printf '%s\\n%s\\n%s\\n%s\\n' "$nnp" "$PWD" "$T3_RELAUNCH_MARKER" "$*" > '${stagingPath}'`,
          `mv '${stagingPath}' '${reportPath}'`,
        ].join("\n") + "\n",
      );
      yield* fileSystem.chmod(target, 0o755);

      const reported = yield* Deferred.make<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(dir, (_event, name) => {
            if (name === "report.txt") Deferred.doneUnsafe(reported, Effect.void);
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      );

      // Stand in for the exiting Electron process so the test verifies the helper waits for it.
      const blocker = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn("bash", ["-c", "read -r"], {
            stdio: ["pipe", "ignore", "ignore"],
          }),
        ),
        (proc) =>
          Effect.sync(() => {
            proc.stdin?.end();
            proc.kill("SIGKILL");
          }),
      );
      assert.isNumber(blocker.pid);
      const blockerExited = new Promise<void>((resolve) => blocker.once("exit", () => resolve()));

      const helper = yield* Effect.acquireRelease(
        Effect.sync(() =>
          relaunchOnLinux({
            execPath: target,
            args: ["--flag", "arg with spaces"],
            cwd: dir,
            env: { ...process.env, T3_RELAUNCH_MARKER: "preserved" },
            waitForPid: blocker.pid,
          }),
        ),
        (proc) =>
          Effect.sync(() => {
            proc.stdin?.end();
            proc.kill("SIGKILL");
          }),
      );

      // Closing stdin while blocker is still running must not launch early.
      helper.stdin?.end();
      assert.isFalse(yield* fileSystem.exists(reportPath));

      blocker.stdin?.end();
      yield* Effect.promise(() => blockerExited);
      yield* Deferred.await(reported);

      const lines = (yield* fileSystem.readFileString(reportPath)).trimEnd().split("\n");
      assert.deepStrictEqual(lines, [readNoNewPrivs(), dir, "preserved", "--flag arg with spaces"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
